import * as vscode from "vscode"
import * as cp from "child_process"
import { promisify } from "util"
import * as path from "path"
import * as fs from "node:fs"
import { createMirror, removeMirror, writeBufferToMirror } from "./mirror"
import { parseJsonErrors, toVscodeDiagnostic, VCompilerDiagnostic } from "./parse"
import { resolvedCommand } from "../vCommand"
import { processLaunchCommand } from "../processExecution"

const execFileAsync = promisify(cp.execFile)

export interface CompilerWorkerOptions {
	debounceMs?: number
}

function openDocuments(): vscode.TextDocument[] {
	try {
		const docs = (vscode.workspace as unknown as { textDocuments?: vscode.TextDocument[] })
			.textDocuments
		return Array.isArray(docs) ? docs : []
	} catch {
		return []
	}
}

function wordAt(document: vscode.TextDocument, position: vscode.Position): string | undefined {
	const line = document.lineAt(position.line).text
	const left = line.slice(0, position.character)
	const right = line.slice(position.character)
	const l = /[A-Za-z0-9_]+$/.exec(left)?.[0] ?? ""
	const r = /^[A-Za-z0-9_]+/.exec(right)?.[0] ?? ""
	const word = l + r
	return word || undefined
}

async function listVFiles(root: string): Promise<string[]> {
	const out: string[] = []
	function walk(dir: string) {
		let entries: fs.Dirent[]
		try {
			entries = fs.readdirSync(dir, { withFileTypes: true })
		} catch {
			return
		}
		for (const e of entries) {
			if (e.name === ".git" || e.name === "node_modules" || e.name === "vc") continue
			const full = path.join(dir, e.name)
			if (e.isDirectory()) walk(full)
			else if (/\.(v|vsh|vh|vv)$/.test(e.name)) out.push(full)
		}
	}
	walk(root)
	return out
}

export class CompilerWorker {
	private mirrors = new Map<string, string>()
	private cache = new Map<string, vscode.Diagnostic[]>()
	/** Previous cache keys per root, for atomic replacement. */
	private rootKeys = new Map<string, Set<string>>()

	constructor(_options: CompilerWorkerOptions = {}) {}

	dispose(): void {
		for (const m of this.mirrors.values()) removeMirror(m)
		this.mirrors.clear()
		this.cache.clear()
		this.rootKeys.clear()
	}

	invalidate(uri?: vscode.Uri): void {
		if (uri) {
			this.cache.delete(uri.toString())
		} else {
			this.cache.clear()
			this.rootKeys.clear()
		}
	}

	private runCheck(target: string, cwd: string): VCompilerDiagnostic[] {
		const setting = vscode.workspace.getConfiguration("v").get<string>("executablePath", "v")
		const cmd = resolvedCommand(setting, cwd) ?? "v"
		const launch = processLaunchCommand(cmd, ["-check", "-json-errors", target])
		try {
			const res = cp.spawnSync(launch.command, launch.args, {
				cwd,
				encoding: "utf8",
				timeout: 120000,
				windowsHide: true,
			})
			const stdout = res.stdout ?? ""
			const stderr = res.stderr ?? ""
			return parseJsonErrors(`${stdout}\n${stderr}`, cwd)
		} catch {
			return []
		}
	}

	private async runCheckAsync(target: string, cwd: string): Promise<VCompilerDiagnostic[]> {
		const setting = vscode.workspace.getConfiguration("v").get<string>("executablePath", "v")
		const cmd = resolvedCommand(setting, cwd) ?? "v"
		const launch = processLaunchCommand(cmd, ["-check", "-json-errors", target])
		try {
			const { stdout, stderr } = await execFileAsync(launch.command, launch.args, {
				cwd,
				timeout: 120000,
				windowsHide: true,
			} as never)
			return parseJsonErrors(`${stdout ?? ""}\n${stderr ?? ""}`, cwd)
		} catch (e: unknown) {
			const out = (e as { stdout?: string; stderr?: string }) ?? {}
			const combined = `${out.stdout ?? ""}\n${out.stderr ?? ""}`
			if (combined.trim()) return parseJsonErrors(combined, cwd)
			return []
		}
	}

	private workspaceRoot(uri: vscode.Uri): string {
		const folder = vscode.workspace.getWorkspaceFolder(uri)
		return folder?.uri.fsPath ?? path.dirname(uri.fsPath)
	}

	private ensureMirror(root: string, force = false): string {
		if (force) {
			const existing = this.mirrors.get(root)
			if (existing) removeMirror(existing)
			this.mirrors.delete(root)
		}
		let m = this.mirrors.get(root)
		if (!m) {
			m = createMirror(root)
			this.mirrors.set(root, m)
		}
		return m
	}

	/** Sync a single mirror file with the open buffer or disk. Returns false if source deleted. */
	private syncMirrorFile(_root: string, mirror: string, rel: string, uri: vscode.Uri): boolean {
		const mirrorFile = path.join(mirror, rel)
		const doc = openDocuments().find((d) => d.uri.toString() === uri.toString())
		try {
			if (doc) {
				writeBufferToMirror(mirror, rel, doc.getText())
				return true
			}
			if (uri.scheme !== "file") return true
			if (!fs.existsSync(uri.fsPath)) {
				try {
					fs.rmSync(mirrorFile, { force: true })
				} catch {
					/* ignore */
				}
				return false
			}
			fs.mkdirSync(path.dirname(mirrorFile), { recursive: true })
			fs.copyFileSync(uri.fsPath, mirrorFile)
			return true
		} catch {
			return true
		}
	}

	checkProject(rootUri?: vscode.Uri): vscode.Diagnostic[] {
		const root = rootUri?.fsPath ?? vscode.workspace.workspaceFolders?.[0]?.uri.fsPath
		if (!root) return []
		const mirror = this.ensureMirror(root, true)
		const diags = this.runCheck(mirror, mirror)
		return this.applyProjectDiags(root, mirror, diags)
	}

	async checkProjectAsync(rootUri?: vscode.Uri): Promise<vscode.Diagnostic[]> {
		const root = rootUri?.fsPath ?? vscode.workspace.workspaceFolders?.[0]?.uri.fsPath
		if (!root) return []
		const mirror = this.ensureMirror(root, true)
		const diags = await this.runCheckAsync(mirror, mirror)
		return this.applyProjectDiags(root, mirror, diags)
	}

	private applyProjectDiags(
		root: string,
		mirror: string,
		diags: VCompilerDiagnostic[],
	): vscode.Diagnostic[] {
		const touched = new Set<string>()
		const out: vscode.Diagnostic[] = []
		const grouped = new Map<string, vscode.Diagnostic[]>()
		for (const d of diags) {
			const { uri, diagnostic } = toVscodeDiagnostic(d, mirror)
			const rel = path.relative(mirror, uri.fsPath)
			if (rel.startsWith("..")) continue
			const origPath = path.join(root, rel)
			const origUri = vscode.Uri.file(origPath)
			const key = origUri.toString()
			const arr = grouped.get(key) ?? []
			arr.push(diagnostic)
			grouped.set(key, arr)
			touched.add(key)
			out.push(diagnostic)
		}
		for (const [key, arr] of grouped) this.cache.set(key, arr)
		const prev = this.rootKeys.get(root) ?? new Set<string>()
		for (const key of prev) {
			if (!touched.has(key)) this.cache.delete(key)
		}
		this.rootKeys.set(root, touched)
		return out
	}

	checkFile(uri: vscode.Uri): vscode.Diagnostic[] {
		this.cache.delete(uri.toString())
		const root = this.workspaceRoot(uri)
		const mirror = this.ensureMirror(root)
		const rel = path.relative(root, uri.fsPath)
		if (rel.startsWith("..")) {
			const diags = this.runCheck(uri.fsPath, root)
			const fileDiags = diags
				.map((d) => toVscodeDiagnostic(d, root))
				.filter((r) => r.uri.toString() === uri.toString())
				.map((r) => r.diagnostic)
			this.cache.set(uri.toString(), fileDiags)
			return fileDiags
		}
		const alive = this.syncMirrorFile(root, mirror, rel, uri)
		if (!alive) {
			this.cache.delete(uri.toString())
			return []
		}
		const mirrorFile = path.join(mirror, rel)
		const diags = this.runCheck(mirrorFile, mirror)
		const fileDiags: vscode.Diagnostic[] = []
		for (const d of diags) {
			const { uri: dUri, diagnostic } = toVscodeDiagnostic(d, mirror)
			const rel2 = path.relative(mirror, dUri.fsPath)
			const origPath = path.join(root, rel2)
			if (origPath === uri.fsPath) fileDiags.push(diagnostic)
		}
		this.cache.set(uri.toString(), fileDiags)
		return fileDiags
	}

	async checkFileAsync(uri: vscode.Uri): Promise<vscode.Diagnostic[]> {
		this.cache.delete(uri.toString())
		const root = this.workspaceRoot(uri)
		const mirror = this.ensureMirror(root)
		const rel = path.relative(root, uri.fsPath)
		if (rel.startsWith("..")) {
			const diags = await this.runCheckAsync(uri.fsPath, root)
			const fileDiags = diags
				.map((d) => toVscodeDiagnostic(d, root))
				.filter((r) => r.uri.toString() === uri.toString())
				.map((r) => r.diagnostic)
			this.cache.set(uri.toString(), fileDiags)
			return fileDiags
		}
		const alive = this.syncMirrorFile(root, mirror, rel, uri)
		if (!alive) {
			this.cache.delete(uri.toString())
			return []
		}
		const mirrorFile = path.join(mirror, rel)
		const diags = await this.runCheckAsync(mirrorFile, mirror)
		const fileDiags: vscode.Diagnostic[] = []
		for (const d of diags) {
			const { uri: dUri, diagnostic } = toVscodeDiagnostic(d, mirror)
			const rel2 = path.relative(mirror, dUri.fsPath)
			const origPath = path.join(root, rel2)
			if (origPath === uri.fsPath) fileDiags.push(diagnostic)
		}
		this.cache.set(uri.toString(), fileDiags)
		return fileDiags
	}

	private findWord(uri: vscode.Uri, position: vscode.Position): string | undefined {
		const doc = openDocuments().find((d) => d.uri.toString() === uri.toString())
		if (!doc) return undefined
		return wordAt(doc, position)
	}

	private declPattern(name: string): RegExp {
		const esc = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
		return new RegExp(
			`^\\s*(?:pub\\s+)?(?:fn\\s+(?:\\([^)]*\\)\\s+)?${esc}\\b|(?:struct|enum|union|interface|const|type)\\s+${esc}\\b)`,
		)
	}

	getDefinition(uri: vscode.Uri, position: vscode.Position): vscode.Location | null {
		const word = this.findWord(uri, position)
		if (!word) return null
		const root = this.workspaceRoot(uri)
		const files = this.vFilesSync(root)
		const pat = this.declPattern(word)
		for (const f of files) {
			let text: string
			try {
				text = fs.readFileSync(f, "utf8")
			} catch {
				continue
			}
			const lines = text.split(/\r?\n/)
			for (let i = 0; i < lines.length; i++) {
				if (pat.test(lines[i] ?? "")) {
					return new vscode.Location(
						vscode.Uri.file(f),
						new vscode.Range(i, 0, i, (lines[i] ?? "").length),
					)
				}
			}
		}
		return null
	}

	getReferences(uri: vscode.Uri, position: vscode.Position): vscode.Location[] {
		const word = this.findWord(uri, position)
		if (!word) return []
		const root = this.workspaceRoot(uri)
		const files = this.vFilesSync(root)
		const esc = word.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
		const re = new RegExp(`\\b${esc}\\b`)
		const out: vscode.Location[] = []
		for (const f of files) {
			let text: string
			try {
				text = fs.readFileSync(f, "utf8")
			} catch {
				continue
			}
			const lines = text.split(/\r?\n/)
			for (let i = 0; i < lines.length; i++) {
				const line = lines[i] ?? ""
				let m: RegExpExecArray | null
				const g = new RegExp(`\\b${esc}\\b`, "g")
				while ((m = g.exec(line)) !== null) {
					void re
					out.push(
						new vscode.Location(
							vscode.Uri.file(f),
							new vscode.Range(i, m.index, i, m.index + word.length),
						),
					)
					if (out.length > 200) return out
				}
			}
		}
		return out
	}

	rename(
		uri: vscode.Uri,
		position: vscode.Position,
		newName: string,
	): vscode.WorkspaceEdit | null {
		const word = this.findWord(uri, position)
		if (!word || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(newName)) return null
		const refs = this.getReferences(uri, position)
		if (refs.length === 0) return null
		const edit = new vscode.WorkspaceEdit()
		for (const r of refs) edit.replace(r.uri, r.range, newName)
		return edit
	}

	completeMembers(_uri: vscode.Uri, _position: vscode.Position): vscode.CompletionItem[] {
		const items: vscode.CompletionItem[] = []
		for (const kw of [
			"println",
			"assert",
			"panic",
			"mut",
			"pub",
			"fn",
			"struct",
			"enum",
			"interface",
			"const",
			"if",
			"else",
			"for",
			"in",
			"match",
			"return",
			"import",
			"module",
			"defer",
			"go",
			"spawn",
			"or",
			"none",
			"true",
			"false",
		]) {
			const item = new vscode.CompletionItem(kw, vscode.CompletionItemKind.Keyword)
			items.push(item)
		}
		return items
	}

	hover(uri: vscode.Uri, position: vscode.Position): vscode.Hover | null {
		const loc = this.getDefinition(uri, position)
		if (!loc) return null
		return new vscode.Hover(`\`${loc.uri.fsPath}:${loc.range.start.line + 1}\``)
	}

	private vFilesSync(root: string): string[] {
		const docFiles = openDocuments()
			.filter((d) => d.uri.scheme === "file" && /\.(v|vsh|vh|vv)$/.test(d.uri.fsPath))
			.map((d) => d.uri.fsPath)
		if (docFiles.length > 0) {
			const inRoot = docFiles.filter((f) => !path.relative(root, f).startsWith(".."))
			if (inRoot.length > 0) return inRoot
		}
		const out: string[] = []
		function walk(dir: string) {
			let entries: fs.Dirent[]
			try {
				entries = fs.readdirSync(dir, { withFileTypes: true })
			} catch {
				return
			}
			for (const e of entries) {
				if (e.name === ".git" || e.name === "node_modules" || e.name === "vc") continue
				const full = path.join(dir, e.name)
				if (e.isDirectory()) {
					if (out.length < 500) walk(full)
				} else if (/\.(v|vsh|vh|vv)$/.test(e.name)) {
					out.push(full)
					if (out.length >= 500) return
				}
			}
		}
		try {
			walk(root)
		} catch {
			/* ignore */
		}
		return out
	}
}

let singleton: CompilerWorker | undefined
export function getCompilerWorker(): CompilerWorker {
	if (!singleton) singleton = new CompilerWorker()
	return singleton
}
export const compilerWorker = getCompilerWorker()

export function checkProject(rootUri?: vscode.Uri): vscode.Diagnostic[] {
	return getCompilerWorker().checkProject(rootUri)
}
export function checkFile(uri: vscode.Uri): vscode.Diagnostic[] {
	return getCompilerWorker().checkFile(uri)
}
export function getDefinition(uri: vscode.Uri, position: vscode.Position): vscode.Location | null {
	return getCompilerWorker().getDefinition(uri, position)
}
export function getReferences(uri: vscode.Uri, position: vscode.Position): vscode.Location[] {
	return getCompilerWorker().getReferences(uri, position)
}
export function rename(
	uri: vscode.Uri,
	position: vscode.Position,
	newName: string,
): vscode.WorkspaceEdit | null {
	return getCompilerWorker().rename(uri, position, newName)
}
export function completeMembers(
	uri: vscode.Uri,
	position: vscode.Position,
): vscode.CompletionItem[] {
	return getCompilerWorker().completeMembers(uri, position)
}
export function hover(uri: vscode.Uri, position: vscode.Position): vscode.Hover | null {
	return getCompilerWorker().hover(uri, position)
}
void listVFiles

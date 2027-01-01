import * as vscode from "vscode"
import * as cp from "child_process"
import { promisify } from "util"
import * as path from "path"
import * as fs from "node:fs"
import {
	createMirrorAsync,
	isIgnored,
	isMirrorInput,
	mirrorFileKey,
	pruneMirrorAsync,
	removeMirror,
	writeBufferToMirror,
} from "./mirror"
import { parseJsonErrors, toVscodeDiagnostic, VCompilerDiagnostic } from "./parse"
import { findWordOccurrences, isDeclarationOccurrence } from "./symbols"
import type { WordOccurrence } from "./symbols"
import { resolvedVCommand } from "../vExecutable"
import { processLaunchCommand } from "../processExecution"
import { applyProfileFlags } from "../profiles"

const execFileAsync = promisify(cp.execFile)

/** Compare URIs and paths the way the host filesystem does. */
function fileKey(file: string): string {
	const normalized = path.normalize(file)
	return process.platform === "win32" ? normalized.toLowerCase() : normalized
}

function isVSource(file: string): boolean {
	return /\.(v|vsh|vh|vv)$/.test(file)
}

/**
 * Resolve the V compiler the way tasks and VLS do, including a managed tool
 * installation. `v.executablePath` alone misses the managed executable, which
 * lives outside PATH in extension storage.
 */
export function resolveCompilerCommand(workspaceFolder?: string): string | undefined {
	return resolvedVCommand(
		workspaceFolder ? vscode.Uri.file(workspaceFolder) : undefined,
		workspaceFolder,
	)
}

export interface CompilerWorkerOptions {
	debounceMs?: number
	/** Replaces the compiler invocation with a deterministic check in tests. */
	runCheck?: (target: string, cwd: string) => Promise<VCompilerDiagnostic[]>
	/** Parent directory for mirrors; defaults to the OS temp directory. */
	mirrorParent?: string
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

/** Parse one `v where` result line (`<file>:<line>: <decl>`) into a file/line pair. */
export function parseVWhere(
	output: string,
	cwd: string,
): { file: string; line: number } | undefined {
	for (const raw of output.split(/\r?\n/)) {
		const line = raw.trim()
		if (!line) continue
		const m = /^(.+?):(\d+):/.exec(line)
		if (m?.[1] && m?.[2]) {
			const file = path.isAbsolute(m[1]) ? m[1] : path.join(cwd, m[1])
			const lineNo = Number(m[2])
			if (Number.isInteger(lineNo) && lineNo > 0) return { file, line: lineNo }
		}
	}
	return undefined
}

export class CompilerWorker {
	/** One mirror per workspace root, keyed by fileKey(root). */
	private mirrors = new Map<string, string>()
	/** Serializes mirror creation/removal per root so concurrent checks share
	 * one mirror and forced recreations never orphan an in-flight one. */
	private mirrorChains = new Map<string, Promise<void>>()
	private cache = new Map<string, vscode.Diagnostic[]>()
	/** Previous cache keys per root, for atomic replacement. */
	private rootKeys = new Map<string, Set<string>>()
	private readonly runCheck: CompilerWorkerOptions["runCheck"]
	private readonly mirrorParent?: string
	private disposed = false

	constructor(options: CompilerWorkerOptions = {}) {
		this.runCheck = options.runCheck
		this.mirrorParent = options.mirrorParent
	}

	dispose(): void {
		this.disposed = true
		for (const m of this.mirrors.values()) removeMirror(m)
		this.mirrors.clear()
		this.mirrorChains.clear()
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

	private async runCheckAsync(
		target: string,
		cwd: string,
		resolveRoot = cwd,
	): Promise<VCompilerDiagnostic[]> {
		if (this.runCheck) return this.runCheck(target, cwd)
		const cmd = resolveCompilerCommand(resolveRoot)
		if (!cmd) return []
		// Diagnostics must check the same program the tasks/debugger build: the
		// selected build profile is resolved from the original resource before
		// the check arguments are added.
		const args = applyProfileFlags(
			["-check", "-json-errors", target],
			undefined,
			resolveRoot ? vscode.Uri.file(resolveRoot) : undefined,
		)
		const launch = processLaunchCommand(cmd, args)
		try {
			const { stdout, stderr } = await execFileAsync(launch.command, launch.args, {
				cwd,
				timeout: 120000,
				windowsHide: true,
				windowsVerbatimArguments: launch.windowsVerbatimArguments,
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

	private async ensureMirror(root: string): Promise<string> {
		const key = fileKey(root)
		const previous = this.mirrorChains.get(key) ?? Promise.resolve()
		const operation = previous.then(async () => {
			if (this.disposed) throw new Error("CompilerWorker disposed")
			const existing = this.mirrors.get(key)
			if (existing) return existing
			const created = await createMirrorAsync(root, this.mirrorParent)
			if (this.disposed) {
				removeMirror(created)
				throw new Error("CompilerWorker disposed")
			}
			this.mirrors.set(key, created)
			return created
		})
		const chain = operation.then(
			() => undefined,
			() => undefined,
		)
		this.mirrorChains.set(key, chain)
		void chain.then(() => {
			if (this.mirrorChains.get(key) === chain) this.mirrorChains.delete(key)
		})
		return operation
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

	/** The open buffer for a file, when the editor has one. */
	private documentFor(file: string): vscode.TextDocument | undefined {
		const key = fileKey(file)
		return openDocuments().find((d) => d.uri.scheme === "file" && fileKey(d.uri.fsPath) === key)
	}

	/** Current contents of a file: the open buffer wins over the saved file. */
	private readText(file: string): string | undefined {
		const doc = this.documentFor(file)
		if (doc) return doc.getText()
		try {
			return fs.readFileSync(file, "utf8")
		} catch {
			return undefined
		}
	}

	private openDocumentVersions(): Map<string, number> {
		const versions = new Map<string, number>()
		for (const doc of openDocuments()) {
			if (doc.uri.scheme === "file") versions.set(fileKey(doc.uri.fsPath), doc.version)
		}
		return versions
	}

	private versionsStillCurrent(versions: Map<string, number>): boolean {
		const current = this.openDocumentVersions()
		if (current.size !== versions.size) return false
		for (const [key, version] of versions) {
			if (current.get(key) !== version) return false
		}
		return true
	}

	/** Refresh every compiler input in the mirror before a check.
	 *
	 * Refreshing only the requested file's directory left imported modules,
	 * C headers and v.mod stale, and dropped unsaved buffers from those other
	 * directories. The walk uses async I/O and overlays open buffers, so the
	 * compiler sees the same project in both the file and project check paths.
	 */
	private async syncMirrorProject(root: string, mirror: string): Promise<void> {
		const overlays = new Map<string, { rel: string; content: string }>()
		for (const doc of openDocuments()) {
			if (doc.uri.scheme !== "file") continue
			const rel = path.relative(root, doc.uri.fsPath)
			if (rel.startsWith("..") || path.isAbsolute(rel)) continue
			overlays.set(mirrorFileKey(rel), { rel, content: doc.getText() })
		}
		const seen = new Set<string>()
		const walk = async (directory: string): Promise<void> => {
			let entries: fs.Dirent[]
			try {
				entries = await fs.promises.readdir(directory, { withFileTypes: true })
			} catch {
				return
			}
			for (const entry of entries) {
				if (isIgnored(entry.name)) continue
				const full = path.join(directory, entry.name)
				if (entry.isDirectory()) {
					await walk(full)
					continue
				}
				if (!entry.isFile() || !isMirrorInput(entry.name)) continue
				const rel = path.relative(root, full)
				const key = mirrorFileKey(rel)
				seen.add(key)
				const overlay = overlays.get(key)
				if (overlay) {
					writeBufferToMirror(mirror, rel, overlay.content)
					continue
				}
				try {
					const target = path.join(mirror, rel)
					await fs.promises.mkdir(path.dirname(target), { recursive: true })
					await fs.promises.copyFile(full, target)
				} catch {
					// Skip files that vanished or became unreadable.
				}
			}
		}
		await walk(root)
		// Buffers for files not on disk still belong to the project.
		for (const [key, overlay] of overlays) {
			if (!seen.has(key)) {
				seen.add(key)
				writeBufferToMirror(mirror, overlay.rel, overlay.content)
			}
		}
		// Reconcile the mirror with the current source tree: deleted files must
		// not linger as stale siblings during a reused-mirror check.
		await pruneMirrorAsync(mirror, seen)
	}

	/**
	 * What to hand the compiler for one document. V expands sibling files of a
	 * module for a normal `.v` input; a test file (driver.v) or a script is its
	 * own compilation unit.
	 */
	private checkTarget(file: string): string {
		return /\.v$/.test(file) && !file.endsWith("_test.v") ? path.dirname(file) : file
	}

	checkProject(rootUri?: vscode.Uri): vscode.Diagnostic[] {
		// Non-blocking: serve the cache and refresh in the background. The live
		// diagnostics path uses checkProjectAsync; no compiler invocation here
		// may block the extension host.
		const root = rootUri?.fsPath ?? vscode.workspace.workspaceFolders?.[0]?.uri.fsPath
		if (!root) return []
		const prev = this.rootKeys.get(root)
		const out: vscode.Diagnostic[] = []
		if (prev) {
			for (const key of prev) {
				const arr = this.cache.get(key)
				if (arr) out.push(...arr)
			}
		}
		void this.checkProjectAsync(rootUri).catch(() => undefined)
		return out
	}

	async checkProjectAsync(rootUri?: vscode.Uri): Promise<vscode.Diagnostic[]> {
		const root = rootUri?.fsPath ?? vscode.workspace.workspaceFolders?.[0]?.uri.fsPath
		if (!root) return []
		const mirror = await this.ensureMirror(root)
		await this.syncMirrorProject(root, mirror)
		const diags = await this.runCheckAsync(mirror, mirror, root)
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
		// Non-blocking: serve the cache and refresh in the background. The live
		// diagnostics path uses checkFileAsync; no compiler invocation here may
		// block the extension host.
		const cached = this.cache.get(uri.toString())
		void this.checkFileAsync(uri).catch(() => undefined)
		return cached ? [...cached] : []
	}

	async checkFileAsync(uri: vscode.Uri): Promise<vscode.Diagnostic[]> {
		return (await this.checkFileGroupAsync(uri)).get(uri.toString()) ?? []
	}

	/** Check one document and return diagnostics for every open document the
	 * compiler checked alongside it.
	 *
	 * V checks a whole module (`v -check <dir>`), so an edit to one file can
	 * introduce or clear errors in its open siblings. Publishing only the
	 * triggering URI leaves those siblings stale until they are edited too.
	 */
	async checkFileGroupAsync(uri: vscode.Uri): Promise<Map<string, vscode.Diagnostic[]>> {
		this.cache.delete(uri.toString())
		const root = this.workspaceRoot(uri)
		const mirror = await this.ensureMirror(root)
		const rel = path.relative(root, uri.fsPath)
		if (rel.startsWith("..") || path.isAbsolute(rel)) {
			const target = this.checkTarget(uri.fsPath)
			const diags = await this.runCheckAsync(
				target,
				path.dirname(uri.fsPath),
				path.dirname(uri.fsPath),
			)
			const fileDiags = diags
				.map((d) => toVscodeDiagnostic(d, root))
				.filter((r) => r.uri.toString() === uri.toString())
				.map((r) => r.diagnostic)
			this.cache.set(uri.toString(), fileDiags)
			return new Map([[uri.toString(), fileDiags]])
		}
		// The compiler needs the whole project, not just the module of the
		// document that triggered this check: imports, headers and v.mod all
		// take part, and their unsaved buffers must be overlaid as well.
		await this.syncMirrorProject(root, mirror)
		const alive = this.syncMirrorFile(root, mirror, rel, uri)
		if (!alive) {
			this.cache.delete(uri.toString())
			return new Map([[uri.toString(), []]])
		}
		const mirrorFile = path.join(mirror, rel)
		const target = this.checkTarget(mirrorFile)
		const diags = await this.runCheckAsync(target, mirror, root)
		const grouped = new Map<string, vscode.Diagnostic[]>()
		for (const d of diags) {
			const { uri: dUri, diagnostic } = toVscodeDiagnostic(d, mirror)
			const rel2 = path.relative(mirror, dUri.fsPath)
			if (rel2.startsWith("..") || path.isAbsolute(rel2)) continue
			const origUri = vscode.Uri.file(path.join(root, rel2))
			const key = origUri.toString()
			const arr = grouped.get(key) ?? []
			arr.push(diagnostic)
			grouped.set(key, arr)
		}
		// Open siblings in the checked module must also be refreshed: an error
		// that just appeared or disappeared there is part of this check result.
		const moduleCheck = /\.v$/.test(uri.fsPath) && !uri.fsPath.endsWith("_test.v")
		const moduleDir = path.dirname(uri.fsPath)
		const result = new Map<string, vscode.Diagnostic[]>()
		for (const doc of openDocuments()) {
			if (doc.uri.scheme !== "file") continue
			const key = doc.uri.toString()
			const inModule =
				moduleCheck &&
				path.dirname(doc.uri.fsPath) === moduleDir &&
				path.relative(root, doc.uri.fsPath).startsWith("..") === false
			if (key === uri.toString() || inModule || grouped.has(key)) {
				const arr = grouped.get(key) ?? []
				result.set(key, arr)
				this.cache.set(key, arr)
			}
		}
		if (!result.has(uri.toString())) {
			const arr = grouped.get(uri.toString()) ?? []
			result.set(uri.toString(), arr)
			this.cache.set(uri.toString(), arr)
		}
		return result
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
		return this.textSearchDefinition(uri, word)
	}

	/** Ask the compiler (`v where`) for a symbol, scoped to the workspace. */
	private async whereDefinition(word: string, root: string): Promise<vscode.Location | null> {
		if (!/^[A-Za-z_][A-Za-z0-9_.]*$/.test(word)) return null
		const cmd = resolveCompilerCommand(root)
		if (!cmd) return null
		const launch = processLaunchCommand(cmd, ["where", word, "-dir", root])
		try {
			const { stdout, stderr } = await execFileAsync(launch.command, launch.args, {
				cwd: root,
				timeout: 30000,
				windowsHide: true,
				windowsVerbatimArguments: launch.windowsVerbatimArguments,
			} as never)
			const hit = parseVWhere(`${stdout ?? ""}\n${stderr ?? ""}`, root)
			if (!hit) return null
			let endCol = 0
			try {
				const text = fs.readFileSync(hit.file, "utf8")
				endCol = (text.split(/\r?\n/)[hit.line - 1] ?? "").length
			} catch {
				/* ignore */
			}
			return new vscode.Location(
				vscode.Uri.file(hit.file),
				new vscode.Range(hit.line - 1, 0, hit.line - 1, endCol),
			)
		} catch {
			return null
		}
	}

	/** Compiler-oracle definition: `v where` first, text search as fallback. */
	async getDefinitionAsync(
		uri: vscode.Uri,
		position: vscode.Position,
	): Promise<vscode.Location | null> {
		const word = this.findWord(uri, position)
		if (!word) return null
		const root = this.workspaceRoot(uri)
		return (await this.whereDefinition(word, root)) ?? this.textSearchDefinition(uri, word)
	}

	private textSearchDefinition(uri: vscode.Uri, word: string): vscode.Location | null {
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
		const esc = word.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
		const out: vscode.Location[] = []
		for (const f of this.vFilesSync(root)) {
			const text = this.readText(f)
			if (text === undefined) continue
			const lines = text.split(/\r?\n/)
			for (let i = 0; i < lines.length; i++) {
				const g = new RegExp(`\\b${esc}\\b`, "g")
				let m: RegExpExecArray | null
				while ((m = g.exec(lines[i] ?? "")) !== null) {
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

	/** Whether the word under the cursor is code (or interpolation) there.
	 *
	 * `wordAt` sees only characters; without this check a rename started on a
	 * comment or a plain string would rewrite a real declaration elsewhere
	 * while leaving the selected text unchanged.
	 */
	private isCodePosition(uri: vscode.Uri, position: vscode.Position, word: string): boolean {
		const doc = openDocuments().find((d) => d.uri.toString() === uri.toString())
		if (!doc) return false
		return findWordOccurrences(doc.getText(), word).some(
			(o) =>
				o.line === position.line &&
				position.character >= o.character &&
				position.character < o.character + word.length &&
				o.context !== "comment" &&
				o.context !== "string",
		)
	}

	rename(
		uri: vscode.Uri,
		position: vscode.Position,
		newName: string,
	): vscode.WorkspaceEdit | null {
		const word = this.findWord(uri, position)
		if (!word || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(newName)) return null
		// Capture versions before reading the buffer for the context check: a
		// test (or an adversarial provider) can change the buffer on read, and
		// that change must still make the planned ranges stale.
		const versions = this.openDocumentVersions()
		if (!this.isCodePosition(uri, position, word)) return null
		const root = this.workspaceRoot(uri)
		const occurrences: {
			file: string
			lineText: string
			occurrence: WordOccurrence
		}[] = []
		// Rename is a workspace-wide edit: scanning a truncated file list could
		// miss a second declaration or leave references unchanged, so it walks
		// the whole project rather than the bounded list used by navigation.
		for (const file of this.vFilesSync(root, Infinity)) {
			const text = this.readText(file)
			if (text === undefined) continue
			const lines = text.split(/\r?\n/)
			for (const occurrence of findWordOccurrences(text, word)) {
				occurrences.push({ file, lineText: lines[occurrence.line] ?? "", occurrence })
			}
		}
		// The fallback has no type information. Allow the rename only when the
		// text identifies exactly one declaration and no occurrence could name
		// something else (a member, a field key, an import).
		let declarations = 0
		for (const { lineText, occurrence } of occurrences) {
			if (occurrence.context === "comment" || occurrence.context === "string") continue
			if (occurrence.memberAccess || occurrence.named) return null
			if (/^\s*(?:import|module)\b/.test(lineText)) return null
			if (/@\[[^\]]*$/.test(lineText.slice(0, occurrence.character + word.length)))
				return null
			if (isDeclarationOccurrence(lineText, occurrence, word)) declarations++
		}
		if (declarations !== 1) return null
		const edit = new vscode.WorkspaceEdit()
		const planned: { file: string; line: number; character: number }[] = []
		for (const { file, occurrence } of occurrences) {
			if (occurrence.context === "comment" || occurrence.context === "string") continue
			edit.replace(
				vscode.Uri.file(file),
				new vscode.Range(
					occurrence.line,
					occurrence.character,
					occurrence.line,
					occurrence.character + word.length,
				),
				newName,
			)
			planned.push({ file, line: occurrence.line, character: occurrence.character })
		}
		if (planned.length === 0) return null
		// The edit is applied to live buffers after we return: refuse it when a
		// document moved while the ranges were being computed, or when a range
		// no longer covers the word.
		if (!this.versionsStillCurrent(versions)) return null
		for (const p of planned) {
			const lineText = (this.readText(p.file) ?? "").split(/\r?\n/)[p.line] ?? ""
			if (lineText.slice(p.character, p.character + word.length) !== word) return null
		}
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

	private vFilesSync(root: string, limit = 500): string[] {
		const out: string[] = []
		const seen = new Set<string>()
		const add = (file: string): void => {
			const key = fileKey(file)
			if (seen.has(key)) return
			seen.add(key)
			out.push(file)
		}
		// Buffers first: an unsaved file must be found even when it is not on disk.
		for (const doc of openDocuments()) {
			if (doc.uri.scheme !== "file" || !isVSource(doc.uri.fsPath)) continue
			if (path.relative(root, doc.uri.fsPath).startsWith("..")) continue
			add(doc.uri.fsPath)
		}
		const walk = (dir: string): void => {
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
					if (out.length < limit) walk(full)
				} else if (isVSource(e.name)) {
					add(full)
					if (out.length >= limit) return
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

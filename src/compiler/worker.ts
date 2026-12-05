import * as vscode from "vscode"
import * as cp from "child_process"
import * as path from "path"
import * as fs from "node:fs"
import { createMirror, removeMirror, writeBufferToMirror } from "./mirror"
import { parseJsonErrors, toVscodeDiagnostic, VCompilerDiagnostic } from "./parse"
import { resolvedCommand } from "../vCommand"
import { processLaunchCommand } from "../processExecution"

export interface CompilerWorkerOptions {
	debounceMs?: number
}

export class CompilerWorker {
	private mirrors = new Map<string, string>()
	private cache = new Map<string, vscode.Diagnostic[]>()

	constructor(_options: CompilerWorkerOptions = {}) {}

	dispose(): void {
		for (const m of this.mirrors.values()) removeMirror(m)
		this.mirrors.clear()
		this.cache.clear()
	}

	invalidate(uri?: vscode.Uri): void {
		if (uri) {
			this.cache.delete(uri.toString())
		} else {
			this.cache.clear()
		}
	}

	private runCheck(target: string, cwd: string): VCompilerDiagnostic[] {
		const setting = vscode.workspace.getConfiguration("v").get<string>("executablePath", "v")
		const cmd = resolvedCommand(setting, cwd) ?? "v"
		const launch = processLaunchCommand(cmd, ["-check", "-json-errors", target])
		let stdout = ""
		let stderr = ""
		try {
			const res = cp.spawnSync(launch.command, launch.args, {
				cwd,
				encoding: "utf8",
				timeout: 120000,
				windowsHide: true,
			})
			stdout = res.stdout ?? ""
			stderr = res.stderr ?? ""
			const combined = stdout + "\n" + stderr
			return parseJsonErrors(combined, cwd)
		} catch {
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

	checkProject(rootUri?: vscode.Uri): vscode.Diagnostic[] {
		const root = rootUri?.fsPath ?? vscode.workspace.workspaceFolders?.[0]?.uri.fsPath
		if (!root) return []
		const mirror = this.ensureMirror(root, true)
		const diags = this.runCheck(mirror, mirror)
		// Replace cache atomically: clear old entries for this root, then set new.
		for (const key of [...this.cache.keys()]) {
			if (key.startsWith("file://") && key.includes(root)) {
				// best-effort clear
			}
		}
		const touched = new Set<string>()
		const out: vscode.Diagnostic[] = []
		for (const d of diags) {
			const { uri, diagnostic } = toVscodeDiagnostic(d, mirror)
			const rel = path.relative(mirror, uri.fsPath)
			const origPath = path.join(root, rel)
			const origUri = vscode.Uri.file(origPath)
			// replace rather than append
			this.cache.set(origUri.toString(), [diagnostic])
			touched.add(origUri.toString())
			out.push(diagnostic)
		}
		// Clear files with no current diagnostics
		for (const key of [...this.cache.keys()]) {
			if (
				key.startsWith("file://") &&
				!touched.has(key) &&
				key.includes(root.replace(/\\\\/g, "/"))
			) {
				this.cache.delete(key)
			}
		}
		return out
	}

	checkFile(uri: vscode.Uri): vscode.Diagnostic[] {
		this.cache.delete(uri.toString())
		const cached = this.cache.get(uri.toString())
		if (cached) return cached
		const root = this.workspaceRoot(uri)
		const mirror = this.ensureMirror(root)
		const rel = path.relative(root, uri.fsPath)
		const mirrorFile = path.join(mirror, rel)
		const doc = vscode.workspace.textDocuments.find((d) => d.uri.toString() === uri.toString())
		if (doc) {
			writeBufferToMirror(mirror, rel, doc.getText())
		} else {
			try {
				fs.mkdirSync(path.dirname(mirrorFile), { recursive: true })
				if (fs.existsSync(uri.fsPath)) fs.copyFileSync(uri.fsPath, mirrorFile)
			} catch {
				/* ignore */
			}
		}
		const diags = this.runCheck(mirrorFile, mirror)
		const fileDiags: vscode.Diagnostic[] = []
		for (const d of diags) {
			const { uri: dUri, diagnostic } = toVscodeDiagnostic(d, mirror)
			const rel2 = path.relative(mirror, dUri.fsPath)
			const origPath = path.join(root, rel2)
			if (origPath === uri.fsPath) {
				fileDiags.push(diagnostic)
			}
		}
		this.cache.set(uri.toString(), fileDiags)
		return fileDiags
	}

	getDefinition(_uri: vscode.Uri, _position: vscode.Position): vscode.Location | null {
		return null
	}
	getReferences(_uri: vscode.Uri, _position: vscode.Position): vscode.Location[] {
		return []
	}
	rename(
		_uri: vscode.Uri,
		_position: vscode.Position,
		_newName: string,
	): vscode.WorkspaceEdit | null {
		return null
	}
	completeMembers(_uri: vscode.Uri, _position: vscode.Position): vscode.CompletionItem[] {
		return []
	}
	hover(_uri: vscode.Uri, _position: vscode.Position): vscode.Hover | null {
		return null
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

import * as vscode from "vscode"
import * as fs from "node:fs"
import * as path from "node:path"
import { readCompileFlagsFile } from "./profiles"
import { resolvedVCommand } from "./vExecutable"

const IGNORED_DIRS = new Set([".git", "node_modules", "vc", "build", "out", ".cache", "dist"])
const MAX_FLAG_SOURCE_FILES = 200
const MODULE_FLAG_CACHE_MS = 1000
const moduleFlagCache = new Map<string, { time: number; dirs: string[] }>()

function isDirectory(dir: string): boolean {
	try {
		return fs.statSync(dir).isDirectory()
	} catch {
		return false
	}
}

/** The module root used to expand `@VMODROOT` in #include / #flag directives.
 *
 * Prefer the workspace folder; for a loose file walk up to the nearest v.mod.
 */
export function moduleRoot(uri: vscode.Uri): string {
	const folder = vscode.workspace.getWorkspaceFolder(uri)
	if (folder) return folder.uri.fsPath
	let dir = path.dirname(uri.fsPath)
	for (;;) {
		if (fs.existsSync(path.join(dir, "v.mod"))) return dir
		const parent = path.dirname(dir)
		if (parent === dir) return path.dirname(uri.fsPath)
		dir = parent
	}
}

function uniquePaths(paths: string[]): string[] {
	const seen = new Set<string>()
	const out: string[] = []
	for (const p of paths) {
		const key =
			process.platform === "win32" ? path.normalize(p).toLowerCase() : path.normalize(p)
		if (seen.has(key)) continue
		seen.add(key)
		out.push(p)
	}
	return out
}

/** Expand a `#flag -I` path that uses `@VMODROOT` or is already absolute. */
function expandFlagPath(raw: string, uri: vscode.Uri): string | undefined {
	if (path.isAbsolute(raw)) return raw
	if (raw.startsWith("@VMODROOT")) {
		const rest = raw.slice("@VMODROOT".length).replace(/^[/\\]/, "")
		return path.join(moduleRoot(uri), rest)
	}
	if (raw.startsWith("@")) return undefined
	return undefined
}

/** Collect `-I` / `--include-directory` values from one line of #flag flags. */
export function parseIncludeFlags(line: string): string[] {
	if (!line.includes("#flag")) return []
	const flagRe = /(?:^|\s)(?:-I\s*|--include-directory(?:=|\s+))("[^"]+"|'[^']+'|[^\s]+)/g
	const out: string[] = []
	let match: RegExpExecArray | null
	while ((match = flagRe.exec(line)) !== null) {
		const raw = match[1]?.replace(/^["']|["']$/g, "")
		if (raw) out.push(raw)
	}
	return out
}

/** All candidates a `#flag -I` value may refer to. */
function flagPathCandidates(raw: string, uri: vscode.Uri): string[] {
	const expanded = expandFlagPath(raw, uri)
	if (expanded) return [expanded]
	return uniquePaths([path.join(path.dirname(uri.fsPath), raw), path.join(moduleRoot(uri), raw)])
}

function moduleFlagDirs(uri: vscode.Uri, root: string): string[] {
	const now = Date.now()
	const cached = moduleFlagCache.get(root)
	if (cached && now - cached.time < MODULE_FLAG_CACHE_MS) return cached.dirs
	const rawFlags: string[] = []
	const visitFile = (file: string): void => {
		try {
			const text = fs.readFileSync(file, "utf8")
			for (const line of text.split(/\r?\n/)) rawFlags.push(...parseIncludeFlags(line))
		} catch {
			/* unreadable */
		}
	}
	const walk = (dir: string): void => {
		let entries: fs.Dirent[]
		try {
			entries = fs.readdirSync(dir, { withFileTypes: true })
		} catch {
			return
		}
		for (const entry of entries) {
			if (rawFlags.length >= MAX_FLAG_SOURCE_FILES * 4) return
			const full = path.join(dir, entry.name)
			if (entry.isDirectory()) {
				if (!IGNORED_DIRS.has(entry.name)) walk(full)
			} else if (entry.isFile() && (entry.name.endsWith(".v") || entry.name === "v.mod")) {
				visitFile(full)
			}
		}
	}
	walk(root)
	const configFlags = readCompileFlagsFile(root)
	if (configFlags) rawFlags.push(...configFlags)
	const dirs: string[] = []
	for (const raw of rawFlags) dirs.push(...flagPathCandidates(raw, uri))
	const result = uniquePaths(dirs).filter(isDirectory)
	moduleFlagCache.set(root, { time: now, dirs: result })
	return result
}

/** Include directories supplied by the C compiler / V toolchain environment. */
function compilerIncludeDirs(root: string): string[] {
	const dirs: string[] = []
	for (const key of ["C_INCLUDE_PATH", "CPATH", "INCLUDE"]) {
		const value = process.env[key]
		if (value) dirs.push(...value.split(path.delimiter).filter(Boolean))
	}
	let vRoot = process.env.VROOT || process.env.VEXEROOT
	if (!vRoot) {
		try {
			const cmd = resolvedVCommand(vscode.Uri.file(root), root)
			if (cmd && path.isAbsolute(cmd)) {
				const dir = path.dirname(cmd)
				if (isDirectory(path.join(dir, "thirdparty"))) vRoot = dir
				else if (isDirectory(path.join(path.dirname(dir), "thirdparty"))) {
					vRoot = path.dirname(dir)
				}
			}
		} catch {
			/* no compiler root available */
		}
	}
	if (vRoot) dirs.push(path.join(vRoot, "thirdparty"))
	if (process.platform !== "win32") dirs.push("/usr/include", "/usr/local/include")
	return dirs
}

/** All include directories that apply to one V document, in search order. */
export function includeSearchDirs(uri: vscode.Uri, documentText = ""): string[] {
	const root = moduleRoot(uri)
	const dirs = [
		path.dirname(uri.fsPath),
		root,
		...documentText
			.split(/\r?\n/)
			.flatMap(parseIncludeFlags)
			.flatMap((raw) => flagPathCandidates(raw, uri)),
		...moduleFlagDirs(uri, root),
		...compilerIncludeDirs(root),
	]
	return uniquePaths(dirs).filter(isDirectory)
}

/** Resolve one include path the way the V compiler does.
 *
 * `@VMODROOT/...` is relative to the module root, not to the source file;
 * other `@...` expressions are compiler variables we cannot expand here, so
 * they are reported as unresolved rather than as missing files. Quoted
 * includes are searched next to the source, in `#flag -I` directories, and in
 * the compiler's include directories. Diagnostics and Go to Definition share
 * this answer so they cannot disagree.
 */
export function resolveIncludePath(
	uri: vscode.Uri,
	include: string,
	documentText = "",
): string | undefined {
	if (path.isAbsolute(include)) return include
	if (include.startsWith("@VMODROOT")) {
		const rest = include.slice("@VMODROOT".length).replace(/^[/\\]/, "")
		return path.join(moduleRoot(uri), rest)
	}
	if (include.startsWith("@")) return undefined
	const direct = path.join(path.dirname(uri.fsPath), include)
	if (fs.existsSync(direct)) return direct
	for (const dir of includeSearchDirs(uri, documentText)) {
		const candidate = path.join(dir, include)
		if (fs.existsSync(candidate)) return candidate
	}
	return direct
}

/** Diagnostics for missing #include / #flag paths in V files. */
export function cInteropDiagnostics(document: vscode.TextDocument): vscode.Diagnostic[] {
	const out: vscode.Diagnostic[] = []
	const text = document.getText()
	const lines = text.split(/\r?\n/)
	lines.forEach((line, i) => {
		const inc = /#include\s+"([^"]+)"/.exec(line)
		if (inc?.[1]) {
			const full = resolveIncludePath(document.uri, inc[1], text)
			if (full !== undefined && !fs.existsSync(full)) {
				const range = new vscode.Range(
					i,
					line.indexOf(inc[1]),
					i,
					line.indexOf(inc[1]) + inc[1].length,
				)
				const d = new vscode.Diagnostic(
					range,
					`C include not found: ${inc[1]}`,
					vscode.DiagnosticSeverity.Warning,
				)
				d.source = "v"
				out.push(d)
			}
		}
		for (const p of parseIncludeFlags(line)) {
			if (!flagPathCandidates(p, document.uri).some((full) => fs.existsSync(full))) {
				const range = new vscode.Range(i, 0, i, line.length)
				const d = new vscode.Diagnostic(
					range,
					`C include path not found: ${p}`,
					vscode.DiagnosticSeverity.Warning,
				)
				d.source = "v"
				out.push(d)
			}
		}
	})
	return out
}

export class CIncludeDefinitionProvider implements vscode.DefinitionProvider {
	provideDefinition(
		document: vscode.TextDocument,
		position: vscode.Position,
	): vscode.Location | undefined {
		const line = document.lineAt(position.line).text
		const inc = /#include\s+"([^"]+)"/.exec(line)
		if (!inc?.[1]) return undefined
		const start = line.indexOf(inc[1])
		const end = start + inc[1].length
		if (position.character < start || position.character > end) return undefined
		const full = resolveIncludePath(document.uri, inc[1], document.getText())
		if (!full || !fs.existsSync(full)) return undefined
		return new vscode.Location(vscode.Uri.file(full), new vscode.Position(0, 0))
	}
}

export class CInteropController {
	private collection = vscode.languages.createDiagnosticCollection("v-cinterop")
	activate(context: vscode.ExtensionContext): void {
		context.subscriptions.push(this.collection)
		context.subscriptions.push(
			vscode.languages.registerDefinitionProvider(
				{ language: "v" },
				new CIncludeDefinitionProvider(),
			),
		)
		const check = (doc: vscode.TextDocument) => {
			if (doc.languageId !== "v" || doc.uri.scheme !== "file") return
			this.collection.set(doc.uri, cInteropDiagnostics(doc))
		}
		context.subscriptions.push(vscode.workspace.onDidOpenTextDocument(check))
		context.subscriptions.push(
			vscode.workspace.onDidChangeTextDocument((e) => check(e.document)),
		)
		context.subscriptions.push(vscode.workspace.onDidSaveTextDocument(check))
		for (const doc of vscode.workspace.textDocuments) check(doc)
	}
	dispose(): void {
		this.collection.dispose()
	}
}

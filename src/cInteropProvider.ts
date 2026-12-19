import * as vscode from "vscode"
import * as fs from "node:fs"
import * as path from "node:path"

/** The module root used to expand `@VMODROOT` in #include / #flag directives.
 *
 * Prefer the workspace folder; for a loose file walk up to the nearest v.mod.
 */
function moduleRoot(uri: vscode.Uri): string {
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

/** Resolve one include path the way the V compiler does.
 *
 * `@VMODROOT/...` is relative to the module root, not to the source file;
 * other `@...` expressions are compiler variables we cannot expand here, so
 * they are reported as unresolved rather than as missing files. Diagnostics
 * and Go to Definition share this answer so they cannot disagree.
 */
export function resolveIncludePath(uri: vscode.Uri, include: string): string | undefined {
	if (path.isAbsolute(include)) return include
	if (include.startsWith("@VMODROOT")) {
		const rest = include.slice("@VMODROOT".length).replace(/^[/\\]/, "")
		return path.join(moduleRoot(uri), rest)
	}
	if (include.startsWith("@")) return undefined
	return path.join(path.dirname(uri.fsPath), include)
}

/** Diagnostics for missing #include / #flag paths in V files. */
export function cInteropDiagnostics(document: vscode.TextDocument): vscode.Diagnostic[] {
	const out: vscode.Diagnostic[] = []
	const lines = document.getText().split(/\r?\n/)
	lines.forEach((line, i) => {
		const inc = /#include\s+"([^"]+)"/.exec(line)
		if (inc?.[1]) {
			const full = resolveIncludePath(document.uri, inc[1])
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
		const flag = /#flag\s+(?:-I|--include-directory=)(\S+)/.exec(line)
		if (flag?.[1]) {
			const p = flag[1].replace(/^["']|["']$/g, "")
			const full = resolveIncludePath(document.uri, p)
			if (full !== undefined && !fs.existsSync(full)) {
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
		const full = resolveIncludePath(document.uri, inc[1])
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

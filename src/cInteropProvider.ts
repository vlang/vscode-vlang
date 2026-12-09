import * as vscode from "vscode"
import * as fs from "node:fs"
import * as path from "node:path"

/** Diagnostics for missing #include / #flag paths in V files. */
export function cInteropDiagnostics(document: vscode.TextDocument): vscode.Diagnostic[] {
	const out: vscode.Diagnostic[] = []
	const dir = path.dirname(document.uri.fsPath)
	const lines = document.getText().split(/\r?\n/)
	lines.forEach((line, i) => {
		const inc = /#include\s+"([^"]+)"/.exec(line)
		if (inc?.[1]) {
			const full = path.isAbsolute(inc[1]) ? inc[1] : path.join(dir, inc[1])
			if (!fs.existsSync(full)) {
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
			const full = path.isAbsolute(p) ? p : path.join(dir, p)
			if (!fs.existsSync(full)) {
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
		const dir = path.dirname(document.uri.fsPath)
		const full = path.isAbsolute(inc[1]) ? inc[1] : path.join(dir, inc[1])
		if (!fs.existsSync(full)) return undefined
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

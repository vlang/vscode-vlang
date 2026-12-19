import * as vscode from "vscode"

// Fields v's `vmod.Manifest` accepts in a v.mod file. Keeping this in sync
// avoids warning on ordinary manifests (repo_url, base_url, ...). "repo" is
// kept as a legacy alias for manifests written before repo_url existed.
const VALID_FIELDS = new Set([
	"name",
	"base_url",
	"description",
	"version",
	"license",
	"repo_url",
	"repo_branch",
	"repo",
	"author",
	"backend",
	"require_vprod",
	"value_semantics",
	"catalog",
	"workspaces",
	"dependencies",
])

export function validateVMod(content: string): { line: number; message: string }[] {
	const out: { line: number; message: string }[] = []
	const lines = content.split(/\r?\n/)
	let inDeps = false
	lines.forEach((line, i) => {
		const trimmed = line.trim()
		if (trimmed.startsWith("dependencies:")) {
			inDeps = true
			return
		}
		if (trimmed === "}" || trimmed.startsWith("}")) {
			inDeps = false
		}
		const fieldMatch = /^([A-Za-z_]+)\s*:/.exec(trimmed)
		if (fieldMatch && fieldMatch[1] && !inDeps) {
			const field = fieldMatch[1].toLowerCase()
			if (!VALID_FIELDS.has(field)) {
				out.push({ line: i, message: `Unknown v.mod field '${fieldMatch[1]}'` })
			}
		}
		// version syntax check
		const versionMatch = /^\s*version\s*:\s*['"]?([^'"\n]+)['"]?\s*$/.exec(line)
		if (versionMatch && versionMatch[1]) {
			const v = versionMatch[1].trim()
			if (!/^\d+(\.\d+){0,2}(-[A-Za-z0-9.]+)?$/.test(v) && v !== "none") {
				out.push({ line: i, message: `Invalid version syntax '${v}'` })
			}
		}
	})
	return out
}

export class VModValidationProvider {
	private collection: vscode.DiagnosticCollection
	constructor() {
		this.collection = vscode.languages.createDiagnosticCollection("v-mod")
	}
	activate(context: vscode.ExtensionContext): void {
		context.subscriptions.push(this.collection)
		const check = (doc: vscode.TextDocument) => {
			if (doc.languageId !== "v.mod") return
			const diags = validateVMod(doc.getText()).map((d) => {
				const range = new vscode.Range(d.line, 0, d.line, 1000)
				const diag = new vscode.Diagnostic(
					range,
					d.message,
					vscode.DiagnosticSeverity.Warning,
				)
				diag.source = "v"
				return diag
			})
			this.collection.set(doc.uri, diags)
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

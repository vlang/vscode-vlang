import * as vscode from "vscode"

export const legend = new vscode.SemanticTokensLegend(
	["macro", "keyword", "function", "variable", "type", "namespace", "comment"],
	["declaration", "readonly"],
)

export class VSemanticTokensProvider implements vscode.DocumentSemanticTokensProvider {
	provideDocumentSemanticTokens(document: vscode.TextDocument): vscode.SemanticTokens {
		const builder = new vscode.SemanticTokensBuilder(legend)
		const text = document.getText()
		const lines = text.split(/\r?\n/)
		for (let i = 0; i < lines.length; i++) {
			const line = lines[i]
			// Highlight compile-time $ forms
			const re = /\$(if|for|embed_file|tmpl|compile_time|else)\b/g
			let m: RegExpExecArray | null
			while ((m = re.exec(line!)) !== null) {
				builder.push(i, m.index, (m[0] as string).length, 0, 0)
			}
			// C interop C.name
			const cRe = /\bC\.[A-Za-z_][A-Za-z0-9_]*/g
			let cm: RegExpExecArray | null
			while ((cm = cRe.exec(line!)) !== null) {
				builder.push(i, cm.index, (cm[0] as string).length, 5, 0)
			}
		}
		return builder.build()
	}
}

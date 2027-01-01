import * as vscode from "vscode"

export const legend = new vscode.SemanticTokensLegend(
	["macro", "keyword", "function", "variable", "type", "namespace", "comment"],
	["declaration", "readonly"],
)

interface SemanticToken {
	line: number
	char: number
	length: number
	type: number
	modifiers: number
}

export class VSemanticTokensProvider implements vscode.DocumentSemanticTokensProvider {
	provideDocumentSemanticTokens(document: vscode.TextDocument): vscode.SemanticTokens {
		const builder = new vscode.SemanticTokensBuilder(legend)
		const text = document.getText()
		const lines = text.split(/\r?\n/)
		const tokens: SemanticToken[] = []
		for (let i = 0; i < lines.length; i++) {
			const line = lines[i]!
			// Highlight compile-time $ forms
			const re = /\$(if|for|embed_file|tmpl|compile_time|else)\b/g
			let m: RegExpExecArray | null
			while ((m = re.exec(line)) !== null) {
				tokens.push({ line: i, char: m.index, length: m[0].length, type: 0, modifiers: 0 })
			}
			// C interop C.name
			const cRe = /\bC\.[A-Za-z_][A-Za-z0-9_]*/g
			let cm: RegExpExecArray | null
			while ((cm = cRe.exec(line)) !== null) {
				tokens.push({
					line: i,
					char: cm.index,
					length: cm[0].length,
					type: 5,
					modifiers: 0,
				})
			}
		}
		// VS Code delta-encodes tokens in document order; pushing $if tokens
		// before C. tokens on the same line sends backwards character deltas.
		tokens.sort((a, b) => a.line - b.line || a.char - b.char)
		for (const token of tokens) {
			builder.push(token.line, token.char, token.length, token.type, token.modifiers)
		}
		return builder.build()
	}
}

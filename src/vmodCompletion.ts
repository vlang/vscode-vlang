import * as vscode from "vscode"

const FIELDS = ["Module", "Description", "Version", "License", "Dependencies", "Name"]

export class VModCompletionProvider implements vscode.CompletionItemProvider {
	provideCompletionItems(
		document: vscode.TextDocument,
		position: vscode.Position,
	): vscode.CompletionItem[] {
		const line = document.lineAt(position.line).text
		if (/^\s*[A-Za-z]*$/.test(line.slice(0, position.character))) {
			return FIELDS.map((f) => {
				const item = new vscode.CompletionItem(f, vscode.CompletionItemKind.Field)
				item.insertText = f + ": "
				return item
			})
		}
		return []
	}
}

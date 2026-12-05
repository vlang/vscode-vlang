import * as vscode from "vscode"

export class DependencyQuickFixProvider implements vscode.CodeActionProvider {
	provideCodeActions(
		document: vscode.TextDocument,
		_range: vscode.Range,
		context: vscode.CodeActionContext,
	): vscode.CodeAction[] {
		const actions: vscode.CodeAction[] = []
		for (const diag of context.diagnostics) {
			if (
				diag.message.toLowerCase().includes("cannot find module") ||
				diag.message.toLowerCase().includes("unresolved import")
			) {
				const modMatch = /['"]([^'"]+)['"]/.exec(diag.message)
				const mod = modMatch ? modMatch[1] : ""
				const action = new vscode.CodeAction(
					`V: Install Module ${mod}`,
					vscode.CodeActionKind.QuickFix,
				)
				action.command = {
					command: "v.vpm.install",
					title: "Install Module",
					arguments: [],
				}
				actions.push(action)
			}
		}
		if (document.languageId !== "v") return actions
		return actions
	}
}

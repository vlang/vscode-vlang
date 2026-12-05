import * as vscode from "vscode"
import * as fs from "node:fs"
import * as path from "node:path"

export function isContributorWorkspace(): boolean {
	if (vscode.workspace.getConfiguration("v.repo").get<boolean>("contributorMode", false))
		return true
	const root = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath
	if (!root) return false
	if (!fs.existsSync(path.join(root, "cmd", "v"))) return false
	if (!fs.existsSync(path.join(root, "vlib"))) return false
	const vmod = path.join(root, "v.mod")
	if (!fs.existsSync(vmod)) return false
	try {
		const text = fs.readFileSync(vmod, "utf8")
		return /name\s*:\s*"v"/.test(text)
	} catch {
		return false
	}
}

export function registerContributorCommands(context: vscode.ExtensionContext): void {
	if (!isContributorWorkspace()) return
	const shellOut = (args: string[]) => {
		const term = vscode.window.createTerminal("V Contributor")
		term.show()
		term.sendText(["v", ...args].join(" "))
	}
	const cmds: [string, string[]][] = [
		["v.contributor.rebuild", ["self"]],
		["v.contributor.testCompiler", ["test-self"]],
		["v.contributor.runFullSuite", ["test-all"]],
	]
	for (const [cmd, args] of cmds) {
		context.subscriptions.push(vscode.commands.registerCommand(cmd, () => shellOut(args)))
	}
}

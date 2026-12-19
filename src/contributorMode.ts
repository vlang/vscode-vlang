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

const COMMANDS: [string, string[]][] = [
	["v.contributor.rebuild", ["self"]],
	["v.contributor.testCompiler", ["test-self"]],
	["v.contributor.runFullSuite", ["test-all"]],
	["v.contributor.cleanCode", ["test-cleancode"]],
	["v.contributor.formatCheck", ["test-fmt"]],
	["v.contributor.markdownCheck", ["check-md", "."]],
	["v.contributor.vetVlib", ["vet", "vlib"]],
	["v.contributor.missingDocs", ["missdoc", "."]],
	["v.contributor.fetchUpstream", []],
	["v.contributor.installFmtHook", ["git-fmt-hook", "install"]],
	["v.contributor.removeFmtHook", ["git-fmt-hook", "remove"]],
	["v.contributor.buildTools", ["should-compile-all", "cmd/tools"]],
	["v.contributor.buildExamples", ["should-compile-all", "examples"]],
]

export function registerContributorCommands(context: vscode.ExtensionContext): void {
	if (!isContributorWorkspace()) return
	const shellOut = (args: string[]) => {
		const term = vscode.window.createTerminal("V Contributor")
		term.show()
		if (args.length === 0) {
			term.sendText(
				"git fetch upstream || echo \"No 'upstream' remote - add one with: git remote add upstream https://github.com/vlang/v.git\"",
			)
		} else {
			term.sendText(["v", ...args].join(" "))
		}
	}
	for (const [cmd, args] of COMMANDS) {
		context.subscriptions.push(vscode.commands.registerCommand(cmd, () => shellOut(args)))
	}
	// bisect uses oldv
	context.subscriptions.push(
		vscode.commands.registerCommand("v.contributor.bisect", () => {
			const term = vscode.window.createTerminal("V Bisect")
			term.show()
			term.sendText("oldv bisect")
		}),
	)
}

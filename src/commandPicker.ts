import { extname } from "node:path"
import { commands, window, workspace, type ExtensionContext } from "vscode"

const showCommandsId = "v.showCommands"

interface CommandContributions {
	commands: { command: string; title: string; category: string }[]
	menus: { commandPalette: { command: string; when?: string }[] }
}

export function registerCommandPicker(context: ExtensionContext): void {
	const { commands: contributed, menus } = context.extension.packageJSON
		.contributes as CommandContributions
	const paletteConditions = new Map(
		menus.commandPalette.map(({ command, when }) => [command, when]),
	)
	const items = contributed
		.filter(({ command, category }) => category === "V" && command !== showCommandsId)
		.map(({ command, title }) => ({ command, label: title }))
		.sort((a, b) => a.label.localeCompare(b.label))

	context.subscriptions.push(
		commands.registerCommand(showCommandsId, async () => {
			const editor = window.activeTextEditor
			const language = editor?.document.languageId
			const uri = editor?.document.uri
			const extension = uri ? extname(uri.path) : ""
			const isV = language === "v"

			// VS Code evaluates when clauses internally. Mirror the conditions used
			// by this extension's Command Palette entries when building its picker.
			const conditions = new Map<string, boolean>([
				["editorLangId == v", isV],
				["editorLangId == v && resourceScheme == file", isV && uri?.scheme === "file"],
				["editorLangId == json", language === "json"],
				["editorLangId == xml", language === "xml"],
				[
					"editorLangId == csv || (editorLangId == plaintext && resourceExtname == .csv)",
					language === "csv" || (language === "plaintext" && extension === ".csv"),
				],
				[
					"editorHasSelection",
					editor?.selections.some((selection) => !selection.isEmpty) ?? false,
				],
				["resourceExtname == .c", extension === ".c"],
				[
					"editorLangId == v && config.v.vls.enable",
					isV && workspace.getConfiguration("v.vls", uri).get("enable", true),
				],
			])
			const available = items.filter(({ command }) => {
				const when = paletteConditions.get(command)
				return when === undefined || conditions.get(when) === true
			})
			const selected = await window.showQuickPick(available, {
				title: "V Commands",
				placeHolder: "Search V commands by name",
			})
			if (selected) await commands.executeCommand(selected.command)
		}),
	)
}

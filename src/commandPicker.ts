import { commands, type ExtensionContext } from "vscode"

/** Every command this extension contributes carries this category. */
export const commandCategory = "Vlang"

/**
 * `Vlang: Show Commands` opens the Command Palette already filtered to this
 * extension's commands. VS Code itself evaluates each command's `when` clause
 * and does the fuzzy matching, so the list is exactly what the palette offers in
 * the current editor and further typing narrows it the usual way.
 */
export function registerCommandPicker(context: ExtensionContext): void {
	context.subscriptions.push(
		commands.registerCommand("v.showCommands", () =>
			commands.executeCommand("workbench.action.quickOpen", `>${commandCategory}: `),
		),
	)
}

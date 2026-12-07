import * as vscode from "vscode"

// VLS advertises these through executeCommandProvider, and vscode-languageclient
// registers them automatically. The middleware is where the client turns the
// returned LSP locations into VS Code's navigation list; without it a lens
// click only changes colour.
export const vlsNavigationCommands = [
	"vls.showReferences",
	"vls.showImplementations",
	"vls.showFields",
	"vls.showInheritors",
	"vls.showSuperinterfaces",
] as const

export type VlsNavigationCommand = (typeof vlsNavigationCommands)[number]

export function isVlsNavigationCommand(name: string): name is VlsNavigationCommand {
	return (vlsNavigationCommands as readonly string[]).includes(name)
}

export interface LspPosition {
	line: number
	character: number
}

export interface LspLocation {
	uri: string
	range: { start: LspPosition; end: LspPosition }
}

export interface LocationConverter {
	asLocation(value: LspLocation): vscode.Location
}

export type CommandNext = (name: string, args: unknown[]) => Promise<unknown>

/** Resolve a lens command and open VS Code's references picker. */
export async function handleVlsNavigationCommand(
	name: string,
	args: unknown[],
	next: CommandNext,
	converter: LocationConverter,
): Promise<unknown> {
	if (!isVlsNavigationCommand(name)) {
		return next(name, args)
	}
	const [uri, line, character] = args
	if (typeof uri !== "string" || typeof line !== "string" || typeof character !== "string") {
		void vscode.window.showInformationMessage("Invoke this command from a VLS code lens.")
		return undefined
	}
	try {
		const result = await next(name, args)
		const locations = (Array.isArray(result) ? result : []).map((location) =>
			converter.asLocation(location as LspLocation),
		)
		await vscode.commands.executeCommand(
			"editor.action.showReferences",
			vscode.Uri.parse(uri),
			new vscode.Position(Number(line), Number(character)),
			locations,
		)
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error)
		void vscode.window.showErrorMessage(`VLS: ${message}`)
	}
	return undefined
}

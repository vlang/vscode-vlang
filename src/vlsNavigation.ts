import * as vscode from "vscode"

// VLS resolves these lenses over workspace/executeCommand and returns LSP
// Locations. The client is the side that opens the editor's navigation list;
// without these handlers a lens click only changes colour.
export const vlsNavigationCommands = [
	"vls.showReferences",
	"vls.showImplementations",
	"vls.showFields",
	"vls.showInheritors",
	"vls.showSuperinterfaces",
] as const

export type VlsNavigationCommand = (typeof vlsNavigationCommands)[number]

export interface LspPosition {
	line: number
	character: number
}

export interface LspLocation {
	uri: string
	range: { start: LspPosition; end: LspPosition }
}

/** The narrow slice of a language client the navigation lenses need. */
export interface VlsNavigationClient {
	sendRequest<T>(method: string, params: unknown): Promise<T>
	protocol2CodeConverter: { asLocation(value: LspLocation): vscode.Location }
}

/** Ask VLS for the locations behind a lens and show VS Code's picker. */
export async function showVlsNavigation(
	command: VlsNavigationCommand,
	arguments_: unknown[],
	client: VlsNavigationClient,
): Promise<void> {
	const [uri, line, character] = arguments_
	if (typeof uri !== "string" || typeof line !== "string" || typeof character !== "string") {
		throw new Error("Invalid VLS navigation lens arguments.")
	}
	const result = await client.sendRequest<LspLocation[] | null>("workspace/executeCommand", {
		command,
		arguments: [uri, line, character],
	})
	const locations = (Array.isArray(result) ? result : []).map((location) =>
		client.protocol2CodeConverter.asLocation(location),
	)
	await vscode.commands.executeCommand(
		"editor.action.showReferences",
		vscode.Uri.parse(uri),
		new vscode.Position(Number(line), Number(character)),
		locations,
	)
}

/** Register the navigation commands a running VLS expects its client to own. */
export function registerVlsNavigationCommands(
	context: vscode.ExtensionContext,
	getClient: () => VlsNavigationClient | undefined,
): void {
	for (const command of vlsNavigationCommands) {
		context.subscriptions.push(
			vscode.commands.registerCommand(command, async (...args: unknown[]) => {
				const client = getClient()
				if (!client) {
					void vscode.window.showInformationMessage("VLS is not running.")
					return
				}
				try {
					await showVlsNavigation(command, args, client)
				} catch (error) {
					const message = error instanceof Error ? error.message : String(error)
					void vscode.window.showErrorMessage(`VLS: ${message}`)
				}
			}),
		)
	}
}

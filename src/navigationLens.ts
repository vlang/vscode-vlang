import * as vscode from "vscode"
import type {
	ExecuteCommandSignature,
	LanguageClient,
	Location as LspLocation,
} from "vscode-languageclient/node"

/** The message to show when a VLS navigation lens command returns no locations. */
const emptyMessages = new Map([
	["vls.showReferences", "No references found."],
	["vls.showImplementations", "No implementations found."],
	["vls.showInheritors", "No inheritors found."],
	["vls.showSuperinterfaces", "No superinterfaces found."],
	["vls.showFields", "No fields found."],
])

/** Parse the `[uri, line, character]` strings that VLS attaches to a navigation lens. */
function lensPosition(args: unknown[]): { uri: string; position: vscode.Position } | undefined {
	if (args.length !== 3 || typeof args[0] !== "string") return undefined
	const line = Number(args[1])
	const character = Number(args[2])
	if (!Number.isInteger(line) || !Number.isInteger(character) || line < 0 || character < 0) {
		return undefined
	}
	return { uri: args[0], position: new vscode.Position(line, character) }
}

/**
 * Run a VLS command. VLS only returns locations for its navigation lenses, so show
 * them here: one is opened, several are peeked. Other commands go to `next` unchanged.
 */
export async function executeVlsCommand(
	client: Pick<LanguageClient, "protocol2CodeConverter">,
	name: string,
	args: unknown[],
	next: ExecuteCommandSignature,
): Promise<unknown> {
	// VLS answers `vls.pickReferences` with its own message box instead of locations.
	const request = name === "vls.pickReferences" ? "vls.showReferences" : name
	const emptyMessage = emptyMessages.get(request)
	const target = emptyMessage && lensPosition(args)
	if (!target) return (await next(name, args)) as unknown
	const locations = (await next(request, args)) as LspLocation[] | null | undefined
	const converter = client.protocol2CodeConverter
	await vscode.commands.executeCommand(
		"editor.action.goToLocations",
		converter.asUri(target.uri),
		target.position,
		(locations ?? []).map((location) => converter.asLocation(location)),
		"peek",
		emptyMessage,
	)
	return undefined
}

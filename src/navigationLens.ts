import * as vscode from "vscode"
import type { LanguageClient, Location as LspLocation } from "vscode-languageclient/node"

const referenceCommands = new Set(["vls.pickReferences", "vls.showReferences"])

/** Whether VLS sends this navigation lens command for the client to display. */
export function isReferenceCommand(name: string): boolean {
	return referenceCommands.has(name)
}

function referencePosition(
	args: unknown[],
): { uri: string; line: number; character: number } | undefined {
	if (args.length < 3 || typeof args[0] !== "string") return undefined
	const line = Number(args[1])
	const character = Number(args[2])
	if (!Number.isInteger(line) || !Number.isInteger(character) || line < 0 || character < 0) {
		return undefined
	}
	return { uri: args[0], line, character }
}

/** Fetch reference locations from VLS and show them in VS Code's References peek. */
export async function showReferences(client: LanguageClient, args: unknown[]): Promise<boolean> {
	const position = referencePosition(args)
	if (!position) return false
	const locations = await client.sendRequest<LspLocation[]>("workspace/executeCommand", {
		command: "vls.showReferences",
		arguments: args,
	})
	if (!locations || locations.length === 0) {
		void vscode.window.showInformationMessage("No references found.")
		return true
	}
	await vscode.commands.executeCommand(
		"editor.action.showReferences",
		client.protocol2CodeConverter.asUri(position.uri),
		new vscode.Position(position.line, position.character),
		locations.map((location) => client.protocol2CodeConverter.asLocation(location)),
	)
	return true
}

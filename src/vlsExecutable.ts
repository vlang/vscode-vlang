import type { WorkspaceFolder } from "vscode"
import { effectiveToolSetting } from "./managedTools"
import { migratedSetting } from "./settings"
import { resolvedCommand } from "./vCommand"

/** Resolve the VLS executable the way a server start does.
 *
 * Kept in its own module so consumers that only need the path (Doctor, the
 * environment status command) do not pull in the language client runtime.
 */
export function getVls(folder?: WorkspaceFolder): string {
	const setting =
		migratedSetting("v.vls", "command", "vls", "command", "", folder?.uri).trim() || "vls"
	const resolved = resolvedCommand(effectiveToolSetting("vls", setting), folder?.uri.fsPath)
	if (!resolved) {
		throw new Error(`VLS not found: ${setting}. Set v.vls.command or install VLS.`)
	}
	return resolved
}

/** Which settings, when changed, need a new language server process.
 *
 * Pure and `vscode`-free so the decision is testable without an editor, the way
 * `taskSpec.ts`, `vCommand.ts` and `coverageProfile.ts` are.
 */

/** The part of a configuration change the decision reads.
 *
 * `vscode.ConfigurationChangeEvent` satisfies it, and a test can build one from
 * a list of changed keys without an editor.
 */
export interface SettingChange {
	affectsConfiguration(section: string): boolean
}

/** Settings that decide what the server runs, so a change needs a restart.
 *
 * `v.vls.command`, `v.vls.args`, `v.executablePath` and their deprecated
 * `vls.*` aliases name the VLS binary and the V compiler it is pointed at; a
 * running server cannot be re-pointed at another process, so the manager stops
 * it and starts the new one. `v.vls.enable` starts or stops the client.
 *
 * Diagnostics, inlay hints, ownership, inspections, call hierarchy, and code
 * actions are applied live by VLS. CodeLens, presentation, and semantic-token
 * settings affect provider results already cached by VS Code; the supported
 * VLS does not request those providers to refresh after configuration changes.
 * Restarting discards that stale provider state.
 */
export const serverRestartSettings: readonly string[] = [
	"v.vls.enable",
	"v.vls.command",
	"v.vls.args",
	"v.executablePath",
	"vls.command",
	"vls.args",
	"vls.vCommand",
	"v.vls.semanticTokens",
	"v.vls.codeLens",
	"v.vls.presentation",
	"vls.semanticTokens",
	"vls.codeLens",
	"vls.presentation",
]

/** Whether this configuration change requires the server to be restarted. */
export function requiresServerRestart(change: SettingChange): boolean {
	return serverRestartSettings.some((setting) => change.affectsConfiguration(setting))
}

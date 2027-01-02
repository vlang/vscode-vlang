import type { Memento } from "vscode"
import type { ToolName } from "./toolInstallation"
import { isExecutable } from "./vCommand"

// Managed executables live in this machine's extension storage. Their paths stay
// in globalState, which Settings Sync does not share, instead of in settings.
let store: Pick<Memento, "get"> | undefined

const toolNames = ["v", "vls"] as const
const listeners = new Set<(tool: ToolName) => void>()
/** The managed executables the listeners last heard about. */
const announced = new Map<ToolName, string | undefined>()

export function managedToolKey(tool: ToolName): string {
	return `tools.managed.${tool}`
}

export function initializeManagedTools(memento: Pick<Memento, "get"> | undefined): void {
	store = memento
	for (const tool of toolNames) announced.set(tool, managedToolExecutable(tool))
}

/** Hear about a managed executable that was installed, replaced or removed.
 *
 * Selecting one for an automatic setting writes only globalState, so no
 * configuration event tells the consumers that resolved the previous one.
 */
export function onDidChangeManagedTool(listener: (tool: ToolName) => void): { dispose(): void } {
	listeners.add(listener)
	return { dispose: () => listeners.delete(listener) }
}

/** Report the managed executables that changed since the last report.
 *
 * globalState has no change event, so this runs after this window's own
 * updates, and when the window regains focus for those of another window.
 */
export function announceManagedTools(): void {
	for (const tool of toolNames) {
		const executable = managedToolExecutable(tool)
		if (announced.get(tool) === executable) continue
		announced.set(tool, executable)
		for (const listener of [...listeners]) listener(tool)
	}
}

/** The default command names select a managed installation before PATH. */
export function isAutomaticCommand(tool: ToolName, configured: string): boolean {
	const value = configured.trim()
	return value === "" || value === tool
}

export function automaticCommand(tool: ToolName): string {
	return tool === "v" ? "v" : ""
}

export function managedToolExecutable(tool: ToolName): string | undefined {
	const executable = store?.get<unknown>(managedToolKey(tool))
	return typeof executable === "string" && isExecutable(executable) ? executable : undefined
}

/** Replace an automatic setting with this machine's managed executable, if any. */
export function effectiveToolSetting(tool: ToolName, configured: string): string {
	return (isAutomaticCommand(tool, configured) && managedToolExecutable(tool)) || configured
}

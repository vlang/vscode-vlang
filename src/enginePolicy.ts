import type { SettingChange } from "./serverRestart"

export interface DiagnosticsEngineState {
	/** The selected language engine (`v.engine`). */
	engine: string
	/** Who owns the Problems panel (`v.diagnostics.engine`). */
	diagnosticsEngine: string
	/** Whether a VLS client is currently answering requests. */
	vlsRunning: boolean
	/** Whether the health monitor has switched to the compiler after failures. */
	overridden: boolean
}

/** Whether a configuration event changes the selected language engine. */
export function engineChanged(change: SettingChange): boolean {
	return change.affectsConfiguration("v.engine")
}

/** Whether VLS may publish diagnostics, given the diagnostics owner.
 *
 * An explicit compiler owner must silence the VLS collection: otherwise both
 * engines publish into Problems even though the user chose one owner.
 */
export function vlsDiagnosticsAllowed(diagnosticsEngine: string, enabled: boolean): boolean {
	return enabled && diagnosticsEngine !== "compiler"
}

/** Whether VLS may start, given the engine and the VLS-specific toggle. */
export function isVlsEngineEnabled(engine: string, vlsEnabled: boolean): boolean {
	return engine !== "compiler" && vlsEnabled
}

/** Which VLS lifecycle action a configuration event requires, if any. */
export function vlsEngineAction(
	change: SettingChange,
	enabled: boolean,
	hasManager: boolean,
): "start" | "stop" | "none" {
	if (!engineChanged(change) && !change.affectsConfiguration("v.vls.enable")) return "none"
	if (enabled && !hasManager) return "start"
	if (!enabled && hasManager) return "stop"
	return "none"
}

/** Whether the compiler should publish diagnostics right now. */
export function shouldPublishCompilerDiagnostics(state: DiagnosticsEngineState): boolean {
	// An explicit diagnostics owner wins over the general engine setting.
	if (state.diagnosticsEngine === "compiler") return true
	if (state.diagnosticsEngine === "vls") return false
	// v.engine is authoritative for the whole extension: a VLS client that is
	// still winding down after a switch to "compiler" must not suppress the
	// compiler diagnostics that replace it. In auto mode the compiler covers
	// windows without a running server and the crash fallback window.
	return state.engine === "compiler" || state.overridden || !state.vlsRunning
}

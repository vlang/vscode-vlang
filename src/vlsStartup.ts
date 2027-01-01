import { VlsHealthMonitor } from "./vlsHealth"

/** The part of VlsManager the startup sequence needs. */
export interface VlsStartupManager {
	isRunning(): boolean
	restart(): Promise<boolean>
	dispose(): void
}

export interface VlsStartupOptions {
	/** Construct the manager, wiring health and running-state callbacks. */
	createManager(
		onCrash: (reason: string) => void,
		onStateChange: (running: boolean) => void,
	): VlsStartupManager
	healthMonitor: Pick<VlsHealthMonitor, "clearOverride" | "recordCrash">
	/** Publish the manager to the rest of the extension. */
	adoptManager(manager: VlsStartupManager): void
	/** Notify diagnostics ownership once the manager has been adopted. */
	onAdopted?(): void
	log?(message: string): void
}

/** Start VLS and reconcile diagnostics ownership once it is adopted.
 *
 * The Running state change fires during `restart()`, while `vlsManager` is
 * still unset. Whoever observes that event therefore still believes the
 * compiler owns diagnostics and leaves its collection untouched. Calling
 * `onAdopted` after the assignment is what clears stale compiler diagnostics
 * when VLS takes over.
 */
export async function startVlsManager(options: VlsStartupOptions): Promise<boolean> {
	const { createManager, healthMonitor, adoptManager, onAdopted, log } = options
	const manager = createManager(
		(reason) => {
			log?.(`VLS health: ${reason}`)
			healthMonitor.recordCrash(new Error(reason))
			onAdopted?.()
		},
		() => onAdopted?.(),
	)
	if (await manager.restart()) {
		adoptManager(manager)
		healthMonitor.clearOverride()
		onAdopted?.()
		return true
	}
	log?.("Failed to start VLS.")
	healthMonitor.recordCrash(new Error("VLS failed to start"))
	manager.dispose()
	return false
}

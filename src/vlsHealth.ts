import * as vscode from "vscode"

export type EngineOverride = "compiler" | null

export class VlsHealthMonitor {
	private crashed = 0
	private override: EngineOverride = null
	private notified = false

	constructor(
		private readonly notify: (msg: string) => void = (m) => vscode.window.showWarningMessage(m),
	) {}

	recordCrash(_err?: Error): void {
		this.crashed += 1
		if (this.crashed >= 2 && !this.notified) {
			this.override = "compiler"
			this.notified = true
			this.notify("VLS unavailable. Using V compiler fallback. Diagnostics may be slower.")
		}
	}

	recordInitError(_err: Error): void {
		this.recordCrash()
	}

	getOverride(): EngineOverride {
		return this.override
	}

	clearOverride(): void {
		this.override = null
		this.crashed = 0
		this.notified = false
	}

	isOverridden(): boolean {
		return this.override === "compiler"
	}
}

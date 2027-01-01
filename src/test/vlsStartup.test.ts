import * as assert from "node:assert/strict"
import { describe, it } from "node:test"
import type * as vscode from "vscode"
import { CompilerDiagnosticsController } from "../compilerDiagnostics"
import type { CompilerWorker } from "../compiler/worker"
import { startVlsManager, type VlsStartupManager } from "../vlsStartup"
import { shouldPublishCompilerDiagnostics } from "../enginePolicy"
import {
	Diagnostic,
	Range,
	resetVscode,
	state,
	Uri,
	workspace,
	workspaceEvents,
} from "./fixtures/vscode"

class FakeVlsManager implements VlsStartupManager {
	running = false
	disposed = false
	constructor(private readonly onStateChange: (running: boolean) => void) {}
	isRunning(): boolean {
		return this.running
	}
	async restart(): Promise<boolean> {
		// VS Code fires the Running state change while start() is still in
		// progress, before the caller has assigned its manager reference.
		this.running = true
		this.onStateChange(true)
		return true
	}
	dispose(): void {
		this.disposed = true
	}
}

function diagnosticsCollection(): Map<string, unknown> {
	const last = state.diagnosticCollections[state.diagnosticCollections.length - 1]
	assert.ok(last, "expected a diagnostic collection")
	return last
}

function context(): vscode.ExtensionContext {
	return { subscriptions: [] } as unknown as vscode.ExtensionContext
}

describe("VLS startup diagnostics ownership", () => {
	it("clears compiler diagnostics when VLS becomes the owner during startup", async () => {
		resetVscode()
		let vlsManager: VlsStartupManager | undefined
		const override = { active: false }
		const healthMonitor = {
			clearOverride() {
				override.active = false
			},
			recordCrash() {
				override.active = true
			},
		}
		const controller = new CompilerDiagnosticsController(
			{
				checkFileAsync: async () => [],
				checkFileGroupAsync: async (uri: vscode.Uri) => new Map([[uri.toString(), []]]),
				checkProjectAsync: async () => [],
				invalidate() {},
				dispose() {},
			} as unknown as CompilerWorker,
			() =>
				shouldPublishCompilerDiagnostics({
					engine: "auto",
					diagnosticsEngine: "auto",
					vlsRunning: vlsManager?.isRunning() ?? false,
					overridden: override.active,
				}),
		)
		controller.activate(context())
		const main = {
			uri: Uri.file("/w/main.v"),
			languageId: "v",
			version: 1,
			getText: () => "",
		}
		;(workspace.textDocuments as unknown as (typeof main)[]).push(main)
		workspaceEvents.open.fire(main)
		// The compiler published diagnostics before the VLS start began.
		diagnosticsCollection().set(main.uri.toString(), [
			new Diagnostic(new Range(0, 0, 0, 3), "stale compiler error", 0),
		])

		const started = await startVlsManager({
			createManager: (onCrash, onStateChange) => {
				void onCrash
				return new FakeVlsManager(onStateChange)
			},
			healthMonitor,
			adoptManager: (manager) => {
				vlsManager = manager
			},
			onAdopted: () => controller.onEngineStateChanged(),
		})

		assert.equal(started, true)
		assert.ok(vlsManager?.isRunning())
		assert.equal(
			diagnosticsCollection().get(main.uri.toString()),
			undefined,
			"stale compiler diagnostics must be cleared once VLS owns diagnostics",
		)
		controller.dispose()
	})

	it("disposes a failed manager instead of adopting it", async () => {
		resetVscode()
		let adopted = false
		let crashed = false
		const manager = new FakeVlsManager(() => {})
		manager.restart = async () => false
		const started = await startVlsManager({
			createManager: () => manager,
			healthMonitor: {
				clearOverride() {},
				recordCrash() {
					crashed = true
				},
			},
			adoptManager: () => {
				adopted = true
			},
			log() {},
		})
		assert.equal(started, false)
		assert.equal(manager.disposed, true)
		assert.equal(crashed, true)
		assert.equal(adopted, false)
	})
})

import * as assert from "node:assert/strict"
import { describe, it } from "node:test"
import type * as vscode from "vscode"
import { CompilerDiagnosticsController } from "../compilerDiagnostics"
import type { CompilerWorker } from "../compiler/worker"
import {
	Diagnostic,
	Range,
	resetVscode,
	state,
	Uri,
	workspace,
	workspaceEvents,
} from "./fixtures/vscode"

function uri(file: string): vscode.Uri {
	return Uri.file(file) as unknown as vscode.Uri
}

function diagnostic(message: string): vscode.Diagnostic {
	return new Diagnostic(new Range(0, 0, 0, 5), message, 0) as unknown as vscode.Diagnostic
}

function messages(entry: unknown): string[] {
	return (entry as vscode.Diagnostic[]).map((d) => d.message)
}

function workerStub(check: (target: vscode.Uri) => Promise<vscode.Diagnostic[]>): CompilerWorker {
	return {
		checkFileAsync: check,
		checkFileGroupAsync: async (target: vscode.Uri) =>
			new Map([[target.toString(), await check(target)]]),
		checkProjectAsync: async () => [],
		invalidate() {},
		dispose() {},
	} as unknown as CompilerWorker
}

function groupWorkerStub(
	check: (target: vscode.Uri) => Promise<Map<string, vscode.Diagnostic[]>>,
): CompilerWorker {
	return {
		checkFileAsync: async (target: vscode.Uri) =>
			(await check(target)).get(target.toString()) ?? [],
		checkFileGroupAsync: check,
		checkProjectAsync: async () => [],
		invalidate() {},
		dispose() {},
	} as unknown as CompilerWorker
}

function collection(): Map<string, unknown> {
	const last = state.diagnosticCollections[state.diagnosticCollections.length - 1]
	assert.ok(last, "the controller created a diagnostic collection")
	return last
}

function context(): vscode.ExtensionContext {
	return { subscriptions: [] } as unknown as vscode.ExtensionContext
}

function sleep(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms))
}

describe("compiler diagnostics publishing", () => {
	it("keeps the newest check when an older check for the same document finishes last", async () => {
		resetVscode()
		const pending: ((diags: vscode.Diagnostic[]) => void)[] = []
		const controller = new CompilerDiagnosticsController(
			workerStub(() => new Promise((resolve) => pending.push(resolve))),
			() => true,
		)
		const file = uri("/w/main.v")
		const older = controller.checkNowAsync(file)
		const newer = controller.checkNowAsync(file)
		pending[1]?.([diagnostic("newer")])
		await newer
		pending[0]?.([diagnostic("older")])
		await older
		assert.deepEqual(messages(collection().get(file.toString())), ["newer"])
		controller.dispose()
	})

	it("does not publish a check that finishes after compiler diagnostics were disabled", async () => {
		resetVscode()
		let enabled = true
		let finish: (diags: vscode.Diagnostic[]) => void = () => {}
		const controller = new CompilerDiagnosticsController(
			workerStub(() => new Promise((resolve) => (finish = resolve))),
			() => enabled,
		)
		const file = uri("/w/main.v")
		const check = controller.checkNowAsync(file)
		enabled = false
		finish([diagnostic("stale")])
		await check
		assert.equal(collection().get(file.toString()), undefined)
		controller.dispose()
	})

	it("drops an in-flight check when its document closes", async () => {
		resetVscode()
		let finish: (diags: vscode.Diagnostic[]) => void = () => {}
		const controller = new CompilerDiagnosticsController(
			workerStub(() => new Promise((resolve) => (finish = resolve))),
			() => true,
		)
		controller.activate(context())
		const file = uri("/w/main.v")
		const check = controller.checkNowAsync(file)
		workspaceEvents.close.fire({ uri: file, languageId: "v" })
		finish([diagnostic("after close")])
		await check
		assert.equal(collection().get(file.toString()), undefined)
		controller.dispose()
	})
})

describe("compiler diagnostics scheduling", () => {
	it("does not run the V compiler for a non-V document", async () => {
		resetVscode()
		const checked: string[] = []
		const controller = new CompilerDiagnosticsController(
			workerStub(async (target) => {
				checked.push(target.toString())
				return []
			}),
			() => true,
		)
		controller.activate(context())
		const notes = { uri: uri("/w/notes.txt"), languageId: "plaintext" }
		workspaceEvents.open.fire(notes)
		workspaceEvents.change.fire({ document: notes })
		workspaceEvents.save.fire(notes)
		await sleep(350)
		assert.deepEqual(checked, [])
		controller.dispose()
	})

	it("still checks an open V file", async () => {
		resetVscode()
		const checked: string[] = []
		const controller = new CompilerDiagnosticsController(
			workerStub(async (target) => {
				checked.push(target.toString())
				return []
			}),
			() => true,
		)
		controller.activate(context())
		const main = { uri: uri("/w/main.v"), languageId: "v" }
		workspaceEvents.change.fire({ document: main })
		await sleep(350)
		assert.deepEqual(checked, [main.uri.toString()])
		controller.dispose()
	})

	it("cancels a debounced check when its document closes first", async () => {
		resetVscode()
		const checked: string[] = []
		const controller = new CompilerDiagnosticsController(
			workerStub(async (target) => {
				checked.push(target.toString())
				return []
			}),
			() => true,
		)
		controller.activate(context())
		const main = { uri: uri("/w/main.v"), languageId: "v" }
		workspaceEvents.change.fire({ document: main })
		workspaceEvents.close.fire(main)
		await sleep(350)
		assert.deepEqual(checked, [])
		controller.dispose()
	})

	it("rechecks on an engine takeover and clears when VLS owns diagnostics", async () => {
		resetVscode()
		let compilerOwns = false
		const checked: string[] = []
		const controller = new CompilerDiagnosticsController(
			workerStub(async (target) => {
				checked.push(target.toString())
				return [diagnostic("fallback")]
			}),
			() => compilerOwns,
		)
		controller.activate(context())
		const main = { uri: uri("/w/main.v"), languageId: "v", version: 1, getText: () => "" }
		;(workspace.textDocuments as unknown as (typeof main)[]).push(main)
		collection().set(main.uri.toString(), [diagnostic("stale")])

		compilerOwns = true
		controller.onEngineStateChanged()
		await sleep(10)
		assert.deepEqual(checked, [main.uri.toString()])

		compilerOwns = false
		controller.onEngineStateChanged()
		assert.equal(collection().get(main.uri.toString()), undefined)
		controller.dispose()
	})

	it("republishes diagnostics for open module siblings after a module-wide check", async () => {
		resetVscode()
		const main = { uri: uri("/w/main.v"), languageId: "v", version: 1, getText: () => "" }
		const helper = { uri: uri("/w/helper.v"), languageId: "v", version: 1, getText: () => "" }
		;(workspace.textDocuments as unknown as (typeof main)[]).push(main, helper)
		let broken = true
		const controller = new CompilerDiagnosticsController(
			groupWorkerStub(async (target) => {
				const group = new Map<string, vscode.Diagnostic[]>([[target.toString(), []]])
				group.set(helper.uri.toString(), broken ? [diagnostic("unknown symbol")] : [])
				return group
			}),
			() => true,
		)
		controller.activate(context())
		collection().set(helper.uri.toString(), [diagnostic("old error")])

		workspaceEvents.change.fire({ document: main })
		await sleep(350)
		assert.deepEqual(messages(collection().get(helper.uri.toString())), ["unknown symbol"])

		broken = false
		workspaceEvents.change.fire({ document: main })
		await sleep(350)
		assert.deepEqual(collection().get(helper.uri.toString()), [])
		controller.dispose()
	})

	it("drops a module-wide check superseded by a newer edit", async () => {
		resetVscode()
		const main = { uri: uri("/w/main.v"), languageId: "v", version: 1, getText: () => "" }
		const helper = { uri: uri("/w/helper.v"), languageId: "v", version: 1, getText: () => "" }
		;(workspace.textDocuments as unknown as (typeof main)[]).push(main, helper)
		const pending: ((group: Map<string, vscode.Diagnostic[]>) => void)[] = []
		const controller = new CompilerDiagnosticsController(
			groupWorkerStub(() => new Promise((resolve) => pending.push(resolve))),
			() => true,
		)
		controller.activate(context())
		const older = controller.checkNowAsync(main.uri)
		workspaceEvents.change.fire({ document: main })
		const newer = controller.checkNowAsync(main.uri)
		pending[1]?.(new Map([[helper.uri.toString(), []]]))
		await newer
		pending[0]?.(new Map([[helper.uri.toString(), [diagnostic("stale sibling error")]]]))
		await older
		assert.deepEqual(collection().get(helper.uri.toString()), [])
		controller.dispose()
	})

	it("handles a non-file V document explicitly instead of mirroring its parent directory", async () => {
		resetVscode()
		const checked: string[] = []
		const controller = new CompilerDiagnosticsController(
			workerStub(async (target) => {
				checked.push(target.toString())
				return []
			}),
			() => true,
		)
		controller.activate(context())
		const untitled = { uri: uri("Untitled-1"), languageId: "v" }
		;(untitled.uri as { scheme: string }).scheme = "untitled"
		collection().set(untitled.uri.toString(), [diagnostic("stale")])
		workspaceEvents.open.fire(untitled)
		await sleep(350)
		assert.deepEqual(checked, [])
		assert.equal(collection().get(untitled.uri.toString()), undefined)
		controller.dispose()
	})
})

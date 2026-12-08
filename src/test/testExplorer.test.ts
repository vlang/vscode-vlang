import * as assert from "node:assert/strict"
import { describe, it } from "node:test"
import type * as vscode from "vscode"
import { VTestExplorer } from "../testExplorer"
import { debugEvents, resetVscode } from "./fixtures/vscode"

function delay(ms: number): Promise<boolean> {
	return new Promise((resolve) => setTimeout(() => resolve(false), ms))
}

function cancellationToken(): { token: vscode.CancellationToken; cancel(): void } {
	const listeners: (() => void)[] = []
	let cancelled = false
	return {
		token: {
			get isCancellationRequested() {
				return cancelled
			},
			onCancellationRequested(listener: () => void) {
				listeners.push(listener)
				return { dispose() {} }
			},
		} as unknown as vscode.CancellationToken,
		cancel() {
			cancelled = true
			for (const listener of listeners) listener()
		},
	}
}

/** The debug session as VS Code resolved it: `program` is the compiled binary. */
const resolvedSession = {
	id: "session-1",
	name: "Debug main_test.v",
	configuration: { program: "/tmp/v-debug-1-main_test.exe" },
}

function waitFor(
	explorer: VTestExplorer,
	filePath: string,
	token: vscode.CancellationToken,
): { done: Promise<void>; dispose(): void } {
	// Before the fix this method returned the promise itself; the regression
	// test drives whichever shape the method has.
	const waiting = (
		explorer as unknown as {
			waitForDebugSession(
				file: string,
				token: vscode.CancellationToken,
			): Promise<void> | { done: Promise<void>; dispose(): void }
		}
	).waitForDebugSession(filePath, token)
	if (waiting instanceof Promise) return { done: waiting, dispose() {} }
	return waiting
}

describe("test explorer debug session wait", () => {
	it("settles when the resolved debug session terminates", async () => {
		resetVscode()
		const explorer = new VTestExplorer()
		const { token } = cancellationToken()
		const waiting = waitFor(explorer, "/w/main_test.v", token)
		debugEvents.start.fire(resolvedSession)
		debugEvents.terminate.fire(resolvedSession)
		assert.equal(
			await Promise.race([waiting.done.then(() => true), delay(200)]),
			true,
			"the waiter must settle when the resolved session terminates",
		)
		waiting.dispose()
		explorer.dispose()
	})

	it("ignores a different debug session", async () => {
		resetVscode()
		const explorer = new VTestExplorer()
		const { token } = cancellationToken()
		const waiting = waitFor(explorer, "/w/main_test.v", token)
		debugEvents.start.fire({ ...resolvedSession, id: "other", name: "Debug other_test.v" })
		debugEvents.terminate.fire({ ...resolvedSession, id: "other", name: "Debug other_test.v" })
		assert.equal(await Promise.race([waiting.done.then(() => true), delay(100)]), false)
		waiting.dispose()
		explorer.dispose()
	})

	it("settles when the run is cancelled", async () => {
		resetVscode()
		const explorer = new VTestExplorer()
		const { token, cancel } = cancellationToken()
		const waiting = waitFor(explorer, "/w/main_test.v", token)
		cancel()
		assert.equal(await Promise.race([waiting.done.then(() => true), delay(200)]), true)
		waiting.dispose()
		explorer.dispose()
	})
})

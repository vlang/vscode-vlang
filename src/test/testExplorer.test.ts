import * as assert from "node:assert/strict"
import { describe, it } from "node:test"
import type * as vscode from "vscode"
import { uniqueDebugSessionName, VTestExplorer } from "../testExplorer"
import { debugEvents, resetVscode, state } from "./fixtures/vscode"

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

const sessionName = uniqueDebugSessionName("/w/main_test.v", 1)

/** The debug session as VS Code resolved it: `program` is the compiled binary. */
const resolvedSession = {
	id: "session-1",
	name: sessionName,
	configuration: { program: "/tmp/v-debug-1-main_test.exe" },
}

function waitFor(
	explorer: VTestExplorer,
	name: string,
	token: vscode.CancellationToken,
): { done: Promise<void>; dispose(): void } {
	// Before the fix this method returned the promise itself; the regression
	// test drives whichever shape the method has.
	const waiting = (
		explorer as unknown as {
			waitForDebugSession(
				name: string,
				token: vscode.CancellationToken,
			): Promise<void> | { done: Promise<void>; dispose(): void }
		}
	).waitForDebugSession(name, token)
	if (waiting instanceof Promise) return { done: waiting, dispose() {} }
	return waiting
}

describe("test explorer debug session wait", () => {
	it("settles when the resolved debug session terminates", async () => {
		resetVscode()
		const explorer = new VTestExplorer()
		const { token } = cancellationToken()
		const waiting = waitFor(explorer, sessionName, token)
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
		const waiting = waitFor(explorer, sessionName, token)
		debugEvents.start.fire({ ...resolvedSession, id: "other", name: "Debug other_test.v #1" })
		debugEvents.terminate.fire({
			...resolvedSession,
			id: "other",
			name: "Debug other_test.v #1",
		})
		assert.equal(await Promise.race([waiting.done.then(() => true), delay(100)]), false)
		waiting.dispose()
		explorer.dispose()
	})

	it("settles when the run is cancelled", async () => {
		resetVscode()
		const explorer = new VTestExplorer()
		const { token, cancel } = cancellationToken()
		const waiting = waitFor(explorer, sessionName, token)
		cancel()
		assert.equal(await Promise.race([waiting.done.then(() => true), delay(200)]), true)
		waiting.dispose()
		explorer.dispose()
	})

	it("stops only the matching session on cancellation", async () => {
		resetVscode()
		const explorer = new VTestExplorer()
		const { token, cancel } = cancellationToken()
		const waiting = waitFor(explorer, sessionName, token)
		debugEvents.start.fire(resolvedSession)
		cancel()
		assert.deepEqual(state.stoppedSessions, [resolvedSession])
		waiting.dispose()
		explorer.dispose()
	})

	it("does not stop unrelated debugging when cancelled before its session starts", async () => {
		resetVscode()
		const explorer = new VTestExplorer()
		const { token, cancel } = cancellationToken()
		const waiting = waitFor(explorer, sessionName, token)
		debugEvents.start.fire({ ...resolvedSession, id: "other", name: "Debug other.v #2" })
		cancel()
		assert.deepEqual(state.stoppedSessions, [])
		waiting.dispose()
		explorer.dispose()
	})

	it("stops a matching debug session that starts after cancellation settled the wait", async () => {
		resetVscode()
		const explorer = new VTestExplorer()
		const { token, cancel } = cancellationToken()
		const waiting = waitFor(explorer, sessionName, token)
		cancel()
		assert.equal(await Promise.race([waiting.done.then(() => true), delay(200)]), true)
		waiting.dispose()
		debugEvents.start.fire(resolvedSession)
		assert.deepEqual(state.stoppedSessions, [resolvedSession])
		// The one-shot guard cleans up after stopping the late session.
		debugEvents.start.fire({ ...resolvedSession, id: "session-2" })
		assert.deepEqual(state.stoppedSessions, [resolvedSession])
		explorer.dispose()
	})

	// Finding 4852807975: the basename alone named two different test files the
	// same, so both waits latched the first session and both settled together.
	it("names each launch uniquely while keeping the basename visible", () => {
		assert.equal(uniqueDebugSessionName("/a/main_test.v", 1), "Debug main_test.v #1")
		assert.notEqual(
			uniqueDebugSessionName("/a/main_test.v", 1),
			uniqueDebugSessionName("/b/main_test.v", 2),
		)
	})

	it("keeps same-named test files on separate waits", async () => {
		resetVscode()
		const explorer = new VTestExplorer()
		const { token } = cancellationToken()
		const first = waitFor(explorer, uniqueDebugSessionName("/a/main_test.v", 1), token)
		const second = waitFor(explorer, uniqueDebugSessionName("/b/main_test.v", 2), token)
		const firstSession = {
			...resolvedSession,
			id: "first",
			name: uniqueDebugSessionName("/a/main_test.v", 1),
		}
		debugEvents.start.fire(firstSession)
		debugEvents.terminate.fire(firstSession)
		assert.equal(
			await Promise.race([first.done.then(() => true), delay(200)]),
			true,
			"the launched session settles its own wait",
		)
		assert.equal(
			await Promise.race([second.done.then(() => true), delay(100)]),
			false,
			"the other file's wait stays pending",
		)
		first.dispose()
		second.dispose()
		explorer.dispose()
	})
})

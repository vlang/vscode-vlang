import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "path"
import * as vscode from "vscode"
import {
	parseFailedAssert,
	parsePanicMessage,
	parseTestFile,
	parseTestFileStatus,
	parseTestOutput,
	selectionForItemId,
	testRunArgs,
	VTest,
} from "./testDiscovery"
import { runTestProcess } from "./testProcess"
import { coverageArgsForRun } from "./coverageProfile"
import { vCommandForProgram } from "./vExecutable"
import { applyProfileFlags } from "./profiles"

/** How long to wait for a `v test` run before giving it up. */
const runTimeoutMs = 120_000

/** How long to keep the one-shot guard for a debug session that starts after
 * cancellation, so an abandoned launch cannot leak a listener forever. */
const lateSessionGuardMs = 30_000

/** The id prefix for a test item, so a file and its tests are told apart. */
const filePrefix = "file:"
const testPrefix = "test:"

function testItemId(filePath: string, test: VTest): string {
	return `${testPrefix}${filePath}::${test.name}`
}

function fileItemId(filePath: string): string {
	return `${filePrefix}${filePath}`
}

/** The name a debug session for a test file is launched with.
 *
 * Shared by the launch configuration and the wait, so the two cannot drift.
 */
function debugSessionName(filePath: string): string {
	return `Debug ${path.basename(filePath)}`
}

/** A name unique to one launch.
 *
 * The basename alone collides for `/a/main_test.v` and `/b/main_test.v`, and a
 * leftover session of the same name could settle the wrong wait. The counter
 * keeps the name unique per launch while still surviving configuration
 * resolution, which is the only field the wait can match on.
 */
export function uniqueDebugSessionName(filePath: string, sequence: number): string {
	return `${debugSessionName(filePath)} #${sequence}`
}

/** The V tests in a workspace, shown in the Test Explorer.
 *
 * A test is a `test_`-prefixed function in a `_test.v` file. There is no test
 * framework, so the file layout is the whole contract and the discovery is a
 * search for `_test.v` files plus a read of each one.
 *
 * Running a test executes `v test` on its file with `VTEST_ONLY_FN` set to the
 * selected function, which is the filter the Test Explorer's selection already
 * models.
 */
export class VTestExplorer implements vscode.Disposable {
	private readonly controller: vscode.TestController
	private readonly items = new Map<string, vscode.TestItem>()
	private readonly disposables: vscode.Disposable[] = []
	private refreshPending: Promise<void> = Promise.resolve()
	private debugSessionCounter = 0

	constructor() {
		this.controller = vscode.tests.createTestController("v", "V")
		this.controller.createRunProfile(
			"Run",
			vscode.TestRunProfileKind.Run,
			(request, token) => void this.runTests(request, token),
		)
		this.controller.createRunProfile(
			"Debug",
			vscode.TestRunProfileKind.Debug,
			(request, token) => void this.debugTests(request, token),
		)
		this.controller.createRunProfile(
			"Run with Coverage",
			vscode.TestRunProfileKind.Run,
			(request, token) => void this.coverageTests(request, token),
		)
		this.disposables.push(this.controller)
		this.disposables.push(
			vscode.workspace.onDidChangeWorkspaceFolders(() => void this.refresh()),
			vscode.workspace.onDidCreateFiles(() => void this.refresh()),
			vscode.workspace.onDidDeleteFiles(() => void this.refresh()),
			vscode.workspace.onDidSaveTextDocument((document) => {
				if (document.fileName.endsWith("_test.v")) {
					void this.refresh()
				}
			}),
		)
	}

	/** Rebuild the tree from the files on disk.
	 *
	 * Cheap enough to run on every save, and it keeps the tree honest without
	 * tracking which file changed into which item. Refreshes are serialized so
	 * two saves in a row cannot interleave a rebuild with itself.
	 */
	refresh(): Promise<void> {
		const next = this.refreshPending.then(() => this.refreshNow())
		this.refreshPending = next.catch(() => undefined)
		return next
	}

	private async refreshNow(): Promise<void> {
		const files = await vscode.workspace.findFiles("**/*_test.v", "**/node_modules/**")
		const seen = new Set<string>()
		const seenTests = new Set<string>()
		for (const file of files) {
			const filePath = file.fsPath
			seen.add(filePath)
			const content = await vscode.workspace.fs.readFile(file).then(
				(buffer) => buffer.toString(),
				() => "",
			)
			const tests = parseTestFile(content)
			for (const test of tests) {
				seenTests.add(testItemId(filePath, test))
			}
			const fileItem = this.fileItem(filePath, file)
			const existing = this.items.get(fileItemId(filePath))
			if (existing) {
				existing.children.replace(
					tests.map((test) => this.testItem(filePath, test, fileItem)),
				)
			} else {
				fileItem.children.replace(
					tests.map((test) => this.testItem(filePath, test, fileItem)),
				)
				this.controller.items.add(fileItem)
			}
		}
		// Drop items for files that are gone, so a deleted test file does not leave
		// a stale entry behind. Test items are pruned the same way: replacing a
		// file's children orphans the removed ones in this map.
		for (const [id] of this.items) {
			if (id.startsWith(filePrefix)) {
				if (!seen.has(id.slice(filePrefix.length))) {
					this.controller.items.delete(id)
					this.items.delete(id)
				}
			} else if (id.startsWith(testPrefix) && !seenTests.has(id)) {
				const rest = id.slice(testPrefix.length)
				const separator = rest.lastIndexOf("::")
				const parent = this.items.get(
					`${filePrefix}${separator < 0 ? "" : rest.slice(0, separator)}`,
				)
				parent?.children.delete(id)
				this.items.delete(id)
			}
		}
	}

	private fileItem(filePath: string, file: vscode.Uri): vscode.TestItem {
		const id = fileItemId(filePath)
		const existing = this.items.get(id)
		if (existing) {
			return existing
		}
		const item = this.controller.createTestItem(id, path.basename(filePath), file)
		this.items.set(id, item)
		return item
	}

	private testItem(filePath: string, test: VTest, parent: vscode.TestItem): vscode.TestItem {
		const id = testItemId(filePath, test)
		const existing = this.items.get(id)
		if (existing) {
			// The test moved since the item was created: the range is what the
			// editor jumps to, so it follows the declaration, not the old line.
			existing.range = new vscode.Range(test.line - 1, 0, test.line - 1, 0)
			return existing
		}
		const item = this.controller.createTestItem(id, test.name, parent.uri)
		item.range = new vscode.Range(test.line - 1, 0, test.line - 1, 0)
		this.items.set(id, item)
		return item
	}

	/** Mark the items of one file run from what the run printed.
	 *
	 * A `v test` run exits non-zero when a test fails, so this runs on both the
	 * success output and the output carried by the `execFile` rejection: a
	 * failed run still names its passed and failed tests. Only when the output
	 * holds neither outcomes nor a file-level status — a compile error, a
	 * timeout, a missing compiler — are the items errored with the reason.
	 */
	private async reportFileResults(
		run: vscode.TestRun,
		items: vscode.TestItem[],
		output: string,
		errorMessage?: string,
	): Promise<void> {
		const outcomes = parseTestOutput(output)
		const status = parseTestFileStatus(output)
		const byName = new Map(outcomes.map((outcome) => [outcome.name, outcome]))
		const failed = outcomes.some((outcome) => !outcome.passed)
		const panicMessage = parsePanicMessage(output)
		for (const item of items) {
			const testName = selectionForItemId(item.id)?.name
			if (testName === undefined) {
				if (outcomes.length > 0) {
					if (failed) {
						run.failed(item, new vscode.TestMessage("One or more tests failed."))
					} else {
						run.passed(item)
					}
				} else if (status === "passed") {
					run.passed(item)
				} else {
					run.errored(
						item,
						new vscode.TestMessage(errorMessage ?? "This test did not run."),
					)
				}
				continue
			}
			const outcome = byName.get(testName)
			if (outcome) {
				if (outcome.passed) {
					run.passed(item)
				} else {
					run.failed(item, new vscode.TestMessage(outcome.message ?? "Failed"))
					// Failed-assert diff view
					const parsed = parseFailedAssert(outcome.message ?? "")
					if (parsed) {
						await this.openFailedAssertDiff(parsed.left, parsed.right, testName)
					}
				}
			} else if (panicMessage) {
				// Panic in an earlier test marked this one as skipped.
				run.skipped(item)
				// Annotate via a failed? TestRun has no skip message; use errored with message?
				// Keep skipped but show message in output channel.
				run.appendOutput(`[skipped] ${testName}: ${panicMessage}\r\n`, undefined, item)
			} else if (status === "passed") {
				run.passed(item)
			} else {
				run.errored(item, new vscode.TestMessage(errorMessage ?? "This test did not run."))
			}
		}
	}

	private async openFailedAssertDiff(
		left: string,
		right: string,
		testName: string,
	): Promise<void> {
		try {
			const dir = fs.mkdtempSync(path.join(os.tmpdir(), "v-assert-"))
			const leftPath = path.join(dir, "left.txt")
			const rightPath = path.join(dir, "right.txt")
			fs.writeFileSync(leftPath, left)
			fs.writeFileSync(rightPath, right)
			const leftUri = vscode.Uri.file(leftPath)
			const rightUri = vscode.Uri.file(rightPath)
			await vscode.commands.executeCommand(
				"vscode.diff",
				leftUri,
				rightUri,
				`Assert diff: ${testName}`,
			)
		} catch {
			// ignore
		}
	}

	/** Group a Test Explorer selection by file, preserving whole-file runs. */
	private groupByFile(
		selected: readonly vscode.TestItem[],
	): Map<string, { wholeFile: boolean; names: Set<string> }> {
		const byFile = new Map<string, { wholeFile: boolean; names: Set<string> }>()
		for (const item of selected) {
			const selection = selectionForItemId(item.id)
			if (!selection) {
				continue
			}
			const entry = byFile.get(selection.filePath) ?? { wholeFile: false, names: new Set() }
			if (selection.name === undefined) {
				entry.wholeFile = true
			} else {
				entry.names.add(selection.name)
			}
			byFile.set(selection.filePath, entry)
		}
		return byFile
	}

	/** The `-run-only` filter for one file group, if it names a single test. */
	private nameFilterFor(selection: {
		wholeFile: boolean
		names: Set<string>
	}): string | undefined {
		return !selection.wholeFile && selection.names.size === 1
			? [...selection.names][0]
			: undefined
	}

	/** Run one file group and report its outcomes to the run. */
	private async executeAndReport(
		run: vscode.TestRun,
		items: vscode.TestItem[],
		vCommand: string,
		args: string[],
		cwd: string | undefined,
		token: vscode.CancellationToken,
	): Promise<boolean> {
		// All test modes must compile the same program as task-based runs:
		// apply the resource-scoped build profile in this shared path.
		const profiledArgs = applyProfileFlags(
			args,
			undefined,
			cwd ? vscode.Uri.file(cwd) : undefined,
		)
		const result = await runTestProcess(vCommand, profiledArgs, cwd, runTimeoutMs, token)
		if (result.cancelled || token.isCancellationRequested) {
			for (const item of items) {
				run.skipped(item)
			}
			return false
		}
		const output = `${result.stdout}\n${result.stderr}`
		if (
			result.code === 0 ||
			parseTestOutput(output).length > 0 ||
			parseTestFileStatus(output) !== undefined
		) {
			// A failing run still names its tests; only the items with no
			// outcome take the failure message, which names the timeout
			// when the run never finished.
			await this.reportFileResults(
				run,
				items,
				output,
				result.timedOut
					? `The test run timed out after ${runTimeoutMs / 1000} seconds.`
					: undefined,
			)
		} else {
			const compilerError = (output.match(/[^\n]*:\d+:\d+:\s*error:[^\n]*/) || [])[0]
			const message = result.timedOut
				? `The test run timed out after ${runTimeoutMs / 1000} seconds.`
				: result.code === null
					? "Could not start the test process."
					: compilerError
						? compilerError.trim()
						: `The test run failed (exit code ${result.code}).`
			for (const item of items) {
				run.errored(item, new vscode.TestMessage(message))
			}
		}
		return true
	}

	/** Run the selected tests.
	 *
	 * A test runs `v test` on its own file with `-run-only` set to its name, so
	 * the filter the Test Explorer already provides is the one V understands. A
	 * file item runs every test in it. Selection is read from the item ids
	 * rather than the labels: a label is a display name, while the id says
	 * whether the item is a file or one test inside it.
	 */
	private async runTests(
		request: vscode.TestRunRequest,
		token: vscode.CancellationToken,
	): Promise<void> {
		const run = this.controller.createTestRun(request)
		const selected = request.include ?? [...this.controller.items].map(([, item]) => item)
		const byFile = this.groupByFile(selected)

		for (const [filePath, selection] of byFile) {
			if (token.isCancellationRequested) {
				break
			}
			const folder = vscode.workspace.getWorkspaceFolder(vscode.Uri.file(filePath))
			const vCommand = vCommandForProgram(filePath, folder)
			const args = testRunArgs(filePath, this.nameFilterFor(selection))
			const items = selected.filter(
				(item) => selectionForItemId(item.id)?.filePath === filePath,
			)

			for (const item of items) {
				run.started(item)
			}
			if (
				!(await this.executeAndReport(
					run,
					items,
					vCommand,
					args,
					folder?.uri.fsPath,
					token,
				))
			) {
				break
			}
		}
		run.end()
	}

	/** Debug the selected tests.
	 *
	 * Each file group launches a real `v` debug session on the test file (the
	 * compiler builds `_test.v` files into a runnable test binary, with debug
	 * info), filtered to the selected test through `VTEST_ONLY_FN`. Breakpoints
	 * in the test or the code it exercises work live in that session. Because a
	 * debug session does not hand its pass/fail back to the Test Explorer, the
	 * group is executed once more afterwards purely to report outcomes; the
	 * debugging itself happened in the terminated session.
	 */
	private async debugTests(
		request: vscode.TestRunRequest,
		token: vscode.CancellationToken,
	): Promise<void> {
		const run = this.controller.createTestRun(request)
		const selected = request.include ?? [...this.controller.items].map(([, item]) => item)
		const byFile = this.groupByFile(selected)

		for (const [filePath, selection] of byFile) {
			if (token.isCancellationRequested) {
				break
			}
			const folder = vscode.workspace.getWorkspaceFolder(vscode.Uri.file(filePath))
			const vCommand = vCommandForProgram(filePath, folder)
			const nameFilter = this.nameFilterFor(selection)
			const items = selected.filter(
				(item) => selectionForItemId(item.id)?.filePath === filePath,
			)
			for (const item of items) {
				run.started(item)
			}
			const environment = nameFilter
				? [{ name: "VTEST_ONLY_FN", value: nameFilter }]
				: undefined
			// The wait is set up before the launch: the session's start event can
			// fire while `startDebugging` is still resolving.
			this.debugSessionCounter++
			const sessionName = uniqueDebugSessionName(filePath, this.debugSessionCounter)
			const waiting = this.waitForDebugSession(sessionName, token)
			const launched = await vscode.debug.startDebugging(folder, {
				type: "v",
				request: "launch",
				name: sessionName,
				program: filePath,
				...(environment ? { environment } : {}),
			})
			if (!launched) {
				waiting.dispose()
				for (const item of items) {
					run.errored(item, new vscode.TestMessage("Could not start the debug session."))
				}
				continue
			}
			await waiting.done
			waiting.dispose()
			if (token.isCancellationRequested) {
				for (const item of items) {
					run.skipped(item)
				}
				break
			}
			await this.executeAndReport(
				run,
				items,
				vCommand,
				testRunArgs(filePath, nameFilter),
				folder?.uri.fsPath,
				token,
			)
		}
		run.end()
	}

	/** Wait until the debug session launched as `name` ends or the run is cancelled.
	 *
	 * The session is tracked by id, not by `configuration.program`: the V debug
	 * provider compiles the test file and both launch branches replace
	 * `program` with the temporary binary, so the source path in the launch
	 * request never appears in the resolved configuration. The per-launch
	 * unique name survives resolution and ties the started session to this
	 * wait, so a leftover same-named session cannot settle it; a session that
	 * terminates before the caller awaits is recorded as terminated instead of
	 * being missed.
	 */
	private waitForDebugSession(
		name: string,
		token: vscode.CancellationToken,
	): { done: Promise<void>; dispose(): void } {
		let targetId: string | undefined
		let targetSession: vscode.DebugSession | undefined
		let terminated = false
		let settled = false
		let cancelledNoSession = false
		let guardTimer: NodeJS.Timeout | undefined
		let resolveDone: () => void = () => {}
		const done = new Promise<void>((resolve) => (resolveDone = resolve))
		const settle = () => {
			if (settled) return
			settled = true
			resolveDone()
		}
		const clearGuardTimer = () => {
			if (guardTimer) clearTimeout(guardTimer)
			guardTimer = undefined
		}
		const stopMatchingSession = () => {
			// stopDebugging() with no argument stops the *active* session, which
			// can belong to unrelated debugging. Only stop the session this wait
			// actually matched; before it starts there is nothing safe to stop.
			if (targetSession) void vscode.debug.stopDebugging(targetSession)
		}
		const start = vscode.debug.onDidStartDebugSession((session) => {
			if (targetId !== undefined || session.name !== name) return
			targetId = session.id
			targetSession = session
			if (cancelledNoSession) {
				// Cancellation already settled the wait before the launch
				// appeared. Stop this exact session and release the guard.
				void vscode.debug.stopDebugging(session)
				clearGuardTimer()
				start.dispose()
				return
			}
			if (terminated) settle()
		})
		const terminate = vscode.debug.onDidTerminateDebugSession((session) => {
			if (targetId === undefined && session.name === name) {
				targetId = session.id
				targetSession = session
			}
			if (session.id === targetId) {
				terminated = true
				settle()
			}
		})
		const onCancel = () => {
			stopMatchingSession()
			if (!settled && !targetSession) {
				cancelledNoSession = true
				// Keep only the one-shot start listener so a later session is
				// stopped, bounded so an abandoned launch cannot leak it.
				terminate.dispose()
				cancel.dispose()
				guardTimer = setTimeout(() => {
					guardTimer = undefined
					start.dispose()
				}, lateSessionGuardMs)
				guardTimer.unref?.()
			}
			settle()
		}
		const cancel = token.onCancellationRequested(onCancel)
		const dispose = () => {
			if (cancelledNoSession && !targetSession) return
			clearGuardTimer()
			start.dispose()
			terminate.dispose()
			cancel.dispose()
		}
		if (token.isCancellationRequested) onCancel()
		return { done, dispose }
	}

	/** Run the selected tests with coverage instrumentation.
	 *
	 * The run passes `-coverage` into a fresh temp directory (the same flags the
	 * task-based coverage run uses) and reports outcomes normally; the directory
	 * is echoed to the run output with a `v cover` hint so the raw counters can
	 * be turned into a report.
	 */
	private async coverageTests(
		request: vscode.TestRunRequest,
		token: vscode.CancellationToken,
	): Promise<void> {
		const run = this.controller.createTestRun(request)
		const selected = request.include ?? [...this.controller.items].map(([, item]) => item)
		const byFile = this.groupByFile(selected)
		const coverageDir = fs.mkdtempSync(path.join(os.tmpdir(), "v-coverage-"))

		for (const [filePath, selection] of byFile) {
			if (token.isCancellationRequested) {
				break
			}
			const folder = vscode.workspace.getWorkspaceFolder(vscode.Uri.file(filePath))
			const vCommand = vCommandForProgram(filePath, folder)
			const args = coverageArgsForRun(
				testRunArgs(filePath, this.nameFilterFor(selection)),
				coverageDir,
			)
			const items = selected.filter(
				(item) => selectionForItemId(item.id)?.filePath === filePath,
			)
			for (const item of items) {
				run.started(item)
			}
			const cont = await this.executeAndReport(
				run,
				items,
				vCommand,
				args,
				folder?.uri.fsPath,
				token,
			)
			if (!cont) break
		}
		run.appendOutput(
			`Coverage counters: ${coverageDir}\r\nAnalyze with: v cover ${coverageDir}\r\n`,
		)
		run.end()
	}

	dispose(): void {
		for (const disposable of this.disposables) {
			disposable.dispose()
		}
		this.items.clear()
	}
}

/** Register the V test explorer.
 *
 * Discovery is asynchronous and best-effort: a workspace with no `_test.v` files
 * simply shows an empty tree, and a file that cannot be read is skipped rather than
 * failing activation.
 */
export function registerTestExplorer(context: vscode.ExtensionContext): void {
	const explorer = new VTestExplorer()
	context.subscriptions.push(explorer)
	void explorer.refresh()
}

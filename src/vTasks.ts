import { ChildProcessWithoutNullStreams, spawn } from "child_process"
import * as vscode from "vscode"
import {
	activeBuildTaskSpec,
	activeRunTaskSpec,
	codeLensTaskSpec,
	saveDocuments,
	shouldSaveTaskDocument,
	taskCoverageRoot,
	taskWorkingDirectory,
	taskActionTitle,
	VTaskAction,
	workspaceTaskSpec,
} from "./taskSpec"
import { configuredCommand, resolvedCommand, serverCommand } from "./vCommand"
import { effectiveToolSetting } from "./managedTools"
import { CoverageDecorationController } from "./coverageDecoration"
import { coverageArgsForRun } from "./coverageProfile"
import {
	isTerminalInterrupt,
	processLaunchCommand,
	processTreeKillCommand,
} from "./processExecution"
import { migratedSetting } from "./settings"

interface VTaskDefinition extends vscode.TaskDefinition {
	type: "v"
	action: VTaskAction
}

interface VTaskTarget {
	coverageRoot: string
	cwd: string
	scope: vscode.WorkspaceFolder | vscode.TaskScope
}

function terminalText(value: string): string {
	return value.replace(/\r?\n/g, "\r\n")
}

/** Quote a command token in `task.detail` so paths with spaces stay parseable. */
function quoteTaskArg(arg: string): string {
	return /[\s"]/.test(arg) ? `"${arg.replace(/["\\]/g, "\\$&")}"` : arg
}

function displayProcessArgument(value: string): string {
	return /^[a-zA-Z0-9_./:-]+$/.test(value) ? value : JSON.stringify(value)
}

class VProcessTerminal implements vscode.Pseudoterminal {
	private readonly writeEmitter = new vscode.EventEmitter<string>()
	private readonly closeEmitter = new vscode.EventEmitter<number>()
	readonly onDidWrite = this.writeEmitter.event
	readonly onDidClose = this.closeEmitter.event
	private childProcess: ChildProcessWithoutNullStreams | undefined
	private finished = false
	private terminationRequested = false

	constructor(
		private readonly command: string,
		private readonly args: string[],
		private readonly cwd: string,
		private readonly onStart?: () => void,
		private readonly onExit?: () => void,
	) {}

	open(): void {
		this.onStart?.()
		const displayedCommand = [this.command, ...this.args].map(displayProcessArgument).join(" ")
		this.writeEmitter.fire(`> ${displayedCommand}\r\n`)
		const launch = processLaunchCommand(this.command, this.args)
		this.childProcess = spawn(launch.command, launch.args, {
			cwd: this.cwd,
			detached: process.platform !== "win32",
			windowsVerbatimArguments: launch.windowsVerbatimArguments,
		})
		this.childProcess.stdout.setEncoding("utf8")
		this.childProcess.stderr.setEncoding("utf8")
		this.childProcess.stdout.on("data", (chunk: string) => {
			this.writeEmitter.fire(terminalText(chunk))
		})
		this.childProcess.stderr.on("data", (chunk: string) => {
			this.writeEmitter.fire(terminalText(chunk))
		})
		this.childProcess.on("error", (error) => {
			this.writeEmitter.fire(`${error.message}\r\n`)
			this.finish(1)
		})
		this.childProcess.on("close", (code) => this.finish(code ?? 1))
	}

	close(): void {
		this.terminateProcessTree()
	}

	handleInput(data: string): void {
		if (isTerminalInterrupt(data)) {
			this.terminateProcessTree()
			return
		}
		if (!this.terminationRequested && this.childProcess?.stdin.writable) {
			this.childProcess.stdin.write(data)
		}
	}

	private terminateProcessTree(): void {
		if (this.finished || this.terminationRequested) {
			return
		}
		this.terminationRequested = true
		const processId = this.childProcess?.pid
		const treeKill = processId ? processTreeKillCommand(processId) : undefined
		if (treeKill) {
			const terminator = spawn(treeKill.command, treeKill.args, { windowsHide: true })
			let usedFallback = false
			const killDirectChild = () => {
				if (!usedFallback && !this.finished) {
					usedFallback = true
					this.childProcess?.kill()
				}
			}
			terminator.on("error", killDirectChild)
			terminator.on("close", (code) => {
				if (code !== 0) {
					killDirectChild()
				}
			})
			return
		}
		if (processId) {
			try {
				process.kill(-processId, "SIGTERM")
				return
			} catch {
				// Fall through to terminating the direct child.
			}
		}
		if (this.childProcess) {
			this.childProcess.kill()
		} else {
			this.finish(1)
		}
	}

	private finish(code: number): void {
		if (this.finished) {
			return
		}
		this.finished = true
		this.onExit?.()
		this.closeEmitter.fire(code)
		this.writeEmitter.dispose()
		this.closeEmitter.dispose()
	}
}

function vCommandSetting(folder?: vscode.WorkspaceFolder): string {
	return effectiveToolSetting(
		"v",
		migratedSetting("v", "executablePath", "vls", "vCommand", "v", folder?.uri),
	)
}

function configuredVCommand(folder?: vscode.WorkspaceFolder): string {
	return configuredCommand(vCommandSetting(folder), folder?.uri.fsPath)
}

function resolvedVCommand(folder?: vscode.WorkspaceFolder): string | undefined {
	return resolvedCommand(vCommandSetting(folder), folder?.uri.fsPath)
}

export function vCommandForServer(folder?: vscode.WorkspaceFolder): string | undefined {
	return serverCommand(vCommandSetting(folder), folder?.uri.fsPath)
}

async function showMissingVCompiler(folder?: vscode.WorkspaceFolder): Promise<void> {
	const configured = vCommandSetting(folder).trim()
	const message = configured
		? `The configured V compiler was not found or is not executable: ${configured}`
		: 'V compiler not found. Set "v.executablePath" or add "v" to PATH.'
	const selection = await vscode.window.showErrorMessage(message, "Open Settings")
	if (selection === "Open Settings") {
		await vscode.commands.executeCommand("workbench.action.openSettings", "v.executablePath")
	}
}

function workspaceFolderForScope(
	scope: vscode.WorkspaceFolder | vscode.TaskScope | undefined,
): vscode.WorkspaceFolder | undefined {
	return scope !== undefined && typeof scope !== "number" ? scope : undefined
}

function createVTask(
	action: VTaskAction,
	target: VTaskTarget,
	coverage: CoverageDecorationController,
	args = workspaceTaskSpec(action).args,
	name = workspaceTaskSpec(action).name,
): vscode.Task {
	const folder = workspaceFolderForScope(target.scope)
	const command = resolvedVCommand(folder) || configuredVCommand(folder)
	const definition: VTaskDefinition = {
		type: "v",
		action,
	}
	const task = new vscode.Task(
		definition,
		target.scope,
		name,
		"V",
		action === "test"
			? new vscode.CustomExecution(() => {
					const resource = folder?.uri || vscode.Uri.file(target.coverageRoot)
					const run = coverage.isEnabled(resource)
						? coverage.createRun(command, target.coverageRoot)
						: undefined
					return Promise.resolve(
						new VProcessTerminal(
							command,
							coverageArgsForRun(args, run?.directory),
							target.cwd,
							run ? () => coverage.beginRun(run) : undefined,
							run ? () => void coverage.endRun(run) : undefined,
						),
					)
				})
			: new vscode.ProcessExecution(command, args, { cwd: target.cwd }),
		["$vls"],
	)
	task.detail = [command, ...args].map(quoteTaskArg).join(" ")
	task.presentationOptions = {
		clear: true,
		echo: true,
		focus: false,
		panel: vscode.TaskPanelKind.Dedicated,
		reveal: vscode.TaskRevealKind.Always,
		showReuseMessage: true,
	}
	if (action === "build" || action === "prod") {
		task.group = vscode.TaskGroup.Build
	} else if (action === "test") {
		task.group = vscode.TaskGroup.Test
		task.runOptions = { reevaluateOnRerun: true }
	}
	return task
}

function folderTarget(folder: vscode.WorkspaceFolder): VTaskTarget {
	return {
		coverageRoot: folder.uri.fsPath,
		cwd: folder.uri.fsPath,
		scope: folder,
	}
}

function activeFileUri(): vscode.Uri | undefined {
	const document = vscode.window.activeTextEditor?.document
	if (!document || document.uri.scheme !== "file") {
		return undefined
	}
	if (document.languageId !== "v" && !document.fileName.endsWith(".vsh")) {
		return undefined
	}
	return document.uri
}

function targetForUri(uri: vscode.Uri): VTaskTarget {
	const folder = vscode.workspace.getWorkspaceFolder(uri)
	return {
		coverageRoot: taskCoverageRoot(uri.fsPath, folder?.uri.fsPath),
		cwd: taskWorkingDirectory(uri.fsPath, folder?.uri.fsPath),
		scope: folder || vscode.TaskScope.Global,
	}
}

function activeWorkspaceTarget(): VTaskTarget | undefined {
	const uri = activeFileUri()
	if (uri) {
		const folder = vscode.workspace.getWorkspaceFolder(uri)
		if (folder) {
			return folderTarget(folder)
		}
		return targetForUri(uri)
	}
	const folder = vscode.workspace.workspaceFolders?.[0]
	return folder ? folderTarget(folder) : undefined
}

async function saveTaskDocuments(
	target: VTaskTarget,
	targetFilePath = target.cwd,
): Promise<boolean> {
	const documents = vscode.workspace.textDocuments.filter((document) => {
		return (
			document.uri.scheme === "file" &&
			shouldSaveTaskDocument(targetFilePath, target.coverageRoot, {
				filePath: document.uri.fsPath,
				languageId: document.languageId,
				isDirty: document.isDirty,
			})
		)
	})
	return saveDocuments(documents)
}

function taskFolder(task: vscode.Task): vscode.WorkspaceFolder | undefined {
	return workspaceFolderForScope(task.scope)
}

function codeLensUri(argument: unknown): vscode.Uri | undefined {
	if (typeof argument !== "string" || argument.trim() === "") {
		return undefined
	}
	try {
		const uri =
			argument.includes("://") || argument.startsWith("file:")
				? vscode.Uri.parse(argument, true)
				: vscode.Uri.file(argument)
		return uri.scheme === "file" ? uri : undefined
	} catch {
		return undefined
	}
}

async function runPaletteTask(action: VTaskAction, manager: VTaskManager): Promise<void> {
	const workspaceTarget = activeWorkspaceTarget()
	if (!workspaceTarget) {
		vscode.window.showErrorMessage(
			`V: ${taskActionTitle(action)} requires an open workspace or V file.`,
		)
		return
	}
	const uri = activeFileUri()
	if (action === "prod" && uri?.fsPath.endsWith(".vsh")) {
		void vscode.window.showErrorMessage(
			"V: Optimized builds require a V module. Use Vlang: Run to execute a .vsh script.",
		)
		return
	}
	if (!(await saveTaskDocuments(workspaceTarget, uri?.fsPath))) {
		vscode.window.showErrorMessage(
			`V: ${taskActionTitle(action)} was cancelled because one or more V files were not saved.`,
		)
		return
	}

	const workspaceSpec = workspaceTaskSpec(action)
	let target = workspaceTarget
	let args = workspaceSpec.args
	let name = workspaceSpec.name
	if ((action === "run" || action === "prod") && uri) {
		target = targetForUri(uri)
		const runSpec =
			action === "prod"
				? activeBuildTaskSpec(uri.fsPath, target.cwd)
				: activeRunTaskSpec(uri.fsPath, target.cwd)
		args = runSpec.args
		name = runSpec.name
	} else if (action === "test" && uri?.fsPath.endsWith("_test.v")) {
		target = targetForUri(uri)
		args = ["-nocolor", "test", uri.fsPath]
		name = "Test Active File"
	} else if ((action === "check" || action === "vet" || action === "fmt") && uri) {
		// The last argument is the target, so it is replaced rather than appended to.
		target = targetForUri(uri)
		args = [...workspaceSpec.args.slice(0, -1), uri.fsPath]
		name = `${workspaceSpec.name} Active File`
	}

	const task = createVTask(action, target, manager.coverage, args, name)
	const key = `${action}:${target.cwd}:${args.join("\0")}`
	await manager.executeVTask(task, taskFolder(task), key)
}

export async function runCodeLensCommand(
	command: string,
	args: unknown[],
	manager: VTaskManager,
): Promise<void> {
	const uri = codeLensUri(args[0])
	if (!uri) {
		vscode.window.showErrorMessage("V: This command requires a local V source file.")
		return
	}
	const target = targetForUri(uri)
	if (!(await saveTaskDocuments(target, uri.fsPath))) {
		vscode.window.showErrorMessage(
			"V: The command was cancelled because one or more V files were not saved.",
		)
		return
	}

	const testName = typeof args[1] === "string" ? args[1].trim() : ""
	const spec = codeLensTaskSpec(command, uri.fsPath, testName, target.cwd)
	const task = createVTask(spec.action, target, manager.coverage, spec.args, spec.name)
	const key = `${command}:${uri.fsPath}:${testName}`
	await manager.executeVTask(task, taskFolder(task), key)
}

class VTaskProvider implements vscode.TaskProvider {
	constructor(private readonly coverage: CoverageDecorationController) {}

	provideTasks(): vscode.Task[] {
		const tasks: vscode.Task[] = []
		for (const folder of vscode.workspace.workspaceFolders || []) {
			for (const action of ["build", "run", "test", "prod", "check", "vet", "fmt"] as const) {
				tasks.push(createVTask(action, folderTarget(folder), this.coverage))
			}
		}
		return tasks
	}

	resolveTask(task: vscode.Task): vscode.Task | undefined {
		const action: unknown = task.definition.action
		if (
			action !== "build" &&
			action !== "run" &&
			action !== "test" &&
			action !== "prod" &&
			action !== "check" &&
			action !== "vet" &&
			action !== "fmt"
		) {
			return undefined
		}
		const folder = workspaceFolderForScope(task.scope) || vscode.workspace.workspaceFolders?.[0]
		if (!folder) {
			return undefined
		}
		return createVTask(action, folderTarget(folder), this.coverage)
	}
}

export class VTaskManager implements vscode.Disposable {
	private readonly activeExecutions = new Map<string, vscode.TaskExecution>()
	private pendingExecution: Promise<void> = Promise.resolve()
	private disposed = false

	constructor(readonly coverage: CoverageDecorationController) {}

	executeVTask(
		task: vscode.Task,
		folder: vscode.WorkspaceFolder | undefined,
		executionKey: string,
	): Promise<vscode.TaskExecution | undefined> {
		const launch = this.pendingExecution.then(async () => {
			if (this.disposed) return undefined
			if (!resolvedVCommand(folder)) {
				void showMissingVCompiler(folder)
				return undefined
			}
			const previous = this.activeExecutions.get(executionKey)
			// Only terminate a previous execution that is still running. The test
			// harness resolves on onDidEndTaskProcess, which fires before
			// onDidEndTask clears this map, so an already-finished execution can
			// still be present here. Terminating it logs "Task to terminate not
			// found" and, on macOS, races the next task's terminal teardown.
			if (previous && vscode.tasks.taskExecutions.includes(previous)) previous.terminate()
			else if (previous) this.activeExecutions.delete(executionKey)
			const execution = await vscode.tasks.executeTask(task)
			if (this.disposed) {
				execution.terminate()
				return undefined
			}
			this.activeExecutions.set(executionKey, execution)
			return execution
		})
		// Serialize task starts so a second invocation sees and terminates the first.
		this.pendingExecution = launch.then(
			() => undefined,
			() => undefined,
		)
		return launch
	}

	endExecution(execution: vscode.TaskExecution): void {
		for (const [key, activeExecution] of this.activeExecutions) {
			if (activeExecution === execution) {
				this.activeExecutions.delete(key)
			}
		}
	}

	dispose(): void {
		this.disposed = true
		for (const execution of this.activeExecutions.values()) {
			execution.terminate()
		}
		this.activeExecutions.clear()
	}
}

export function registerVTasks(context: vscode.ExtensionContext): VTaskManager {
	const coverage = new CoverageDecorationController()
	const manager = new VTaskManager(coverage)
	context.subscriptions.push(vscode.tasks.registerTaskProvider("v", new VTaskProvider(coverage)))
	context.subscriptions.push(
		vscode.commands.registerCommand("vls.build", () => runPaletteTask("build", manager)),
		vscode.commands.registerCommand("vls.run", () => runPaletteTask("run", manager)),
		vscode.commands.registerCommand("vls.test", () => runPaletteTask("test", manager)),
		vscode.commands.registerCommand("v.prod", () => runPaletteTask("prod", manager)),
		vscode.commands.registerCommand("vls.check", () => runPaletteTask("check", manager)),
		vscode.commands.registerCommand("vls.vet", () => runPaletteTask("vet", manager)),
		vscode.commands.registerCommand("vls.fmt", () => runPaletteTask("fmt", manager)),
		vscode.commands.registerCommand("vls.coverage.clear", () => coverage.clear()),
		// The process ends before onDidEndTask fires. Clearing the execution here
		// keeps a finished task from being terminated when the next task with
		// the same key starts, which races the terminal teardown on macOS.
		vscode.tasks.onDidEndTaskProcess((event) => {
			manager.endExecution(event.execution)
		}),
		vscode.tasks.onDidEndTask((event) => {
			manager.endExecution(event.execution)
		}),
		manager,
		coverage,
	)
	return manager
}

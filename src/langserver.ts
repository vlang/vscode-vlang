import * as vscode from "vscode"
import {
	CloseAction,
	ErrorAction,
	LanguageClient,
	LanguageClientOptions,
	State,
} from "vscode-languageclient/node"
import { vlsOutputChannel } from "./logger"
import { effectiveToolSetting, managedToolExecutable } from "./managedTools"
import { processLaunchCommand } from "./processExecution"
import { requiresServerRestart } from "./serverRestart"
import { isVlsEngineEnabled, vlsDiagnosticsAllowed } from "./enginePolicy"
import { migratedSetting } from "./settings"
import { resolvedCommand } from "./vCommand"
import { runCodeLensCommand, VTaskManager, vCommandForServer } from "./vTasks"
import type { ToolName } from "./toolInstallation"
import { requireSupportedVls, UnsupportedVlsError } from "./vlsSupport"
import { vDocumentSelector } from "./documentSelector"

function featureEnabled(feature: "inlayHints.enabled" | "diagnostics"): boolean {
	const enabled = migratedSetting(
		"v.vls",
		feature,
		"vls",
		feature === "diagnostics" ? "diagnostics.enabled" : feature,
		true,
	)
	if (feature !== "diagnostics") return enabled
	// The same gate is used by the publish middleware and by the settings sent
	// to the server, so switching to compiler ownership also clears VLS results.
	const owner = vscode.workspace.getConfiguration("v.diagnostics").get<string>("engine", "auto")
	return vlsDiagnosticsAllowed(owner, enabled)
}

/** Whether the V language server is enabled in settings. */
export function isVlsEnabled(): boolean {
	const engine = vscode.workspace.getConfiguration("v").get<string>("engine", "auto")
	const vlsEnabled = vscode.workspace.getConfiguration("v.vls").get<boolean>("enable", true)
	return isVlsEngineEnabled(engine, vlsEnabled)
}

export { getVls } from "./vlsExecutable"

function migratedArraySetting(
	section: string,
	key: string,
	aliasSection: string,
	aliasKey: string,
	folder?: vscode.Uri,
): string[] {
	return migratedSetting(section, key, aliasSection, aliasKey, [] as string[], folder)
}

async function sendSettings(client: LanguageClient): Promise<void> {
	const folder = vscode.workspace.workspaceFolders?.[0]?.uri
	const inlayHints = {
		enabled: featureEnabled("inlayHints.enabled"),
		variableTypes: migratedSetting(
			"v.vls",
			"inlayHints.variableTypes",
			"vls",
			"inlayHints.variableTypes",
			true,
			folder,
		),
		parameterNames: migratedSetting(
			"v.vls",
			"inlayHints.parameterNames",
			"vls",
			"inlayHints.parameterNames",
			true,
			folder,
		),
	}
	await client.sendNotification("workspace/didChangeConfiguration", {
		settings: {
			vls: {
				inlayHints,
				diagnostics: { enabled: featureEnabled("diagnostics") },
				defines: migratedArraySetting("v.vls", "defines", "vls", "defines", folder),
				coverageDirectory: migratedSetting(
					"v.vls",
					"coverageDirectory",
					"vls",
					"coverageDirectory",
					"",
					folder,
				),
			},
			defines: migratedArraySetting("v.vls", "defines", "vls", "defines", folder),
			coverageDirectory: migratedSetting(
				"v.vls",
				"coverageDirectory",
				"vls",
				"coverageDirectory",
				"",
				folder,
			),
		},
	})
}

/** Owns the client and serializes starts, configuration changes and shutdown. */
export class VlsManager implements vscode.Disposable {
	private onCrash: ((reason: string) => void) | undefined
	/** Notified whenever the running/not-running state changes, so consumers
	 * that own diagnostics can recheck or clear on an engine transition. */
	private onStateChange: ((running: boolean) => void) | undefined
	private client: LanguageClient | undefined
	private clientDisposables: vscode.Disposable[] = []
	private pending: Promise<void> = Promise.resolve()
	private disposed = false
	private readonly abort = new AbortController()
	private updatingConfiguration = false
	private unsupported = false
	/** Managed builds the running server uses; another window may replace them. */
	private runningManaged: { tool: ToolName; executable: string }[] = []
	private notifiedReplacement = false
	private recoveryTimer: ReturnType<typeof setTimeout> | undefined
	private crashTimes: number[] = []
	private readonly status = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 9)
	private readonly subscriptions: vscode.Disposable[]

	constructor(
		private readonly tasks: VTaskManager,
		onCrash?: (reason: string) => void,
		onStateChange?: (running: boolean) => void,
	) {
		this.onCrash = onCrash
		this.onStateChange = onStateChange
		this.status.name = "V Language Server"
		this.status.command = "v.vls.openOutput"
		this.subscriptions = [
			this.status,
			vscode.window.onDidChangeWindowState((state) => {
				if (state.focused) this.checkReplacedTools()
			}),
			// The restart lives here rather than behind a confirmation prompt:
			// the prompt asked after this restart had already been queued, so
			// "No" could not prevent it and "Yes" queued a second one. A change
			// to the process the server runs always restarts it, exactly once.
			vscode.workspace.onDidChangeConfiguration((event) => {
				if (!this.updatingConfiguration && requiresServerRestart(event)) {
					void this.restart()
				}
			}),
		]
	}

	/** Whether the latest start rejected the configured VLS as unsupported. */
	async rejectedUnsupported(): Promise<boolean> {
		// A server that never answers `initialize` must not hold back other checks.
		let timer: ReturnType<typeof setTimeout> | undefined
		const timeout = new Promise<void>((resolve) => {
			timer = setTimeout(resolve, 30_000)
		})
		try {
			await Promise.race([this.pending, timeout])
		} finally {
			clearTimeout(timer)
		}
		return this.unsupported
	}

	/** Restart the server, reporting whether it is running afterwards.
	 *
	 * Restarts are explicit `restart()` calls plus the automatic restart on
	 * process-defining settings changes (see the constructor). The boolean
	 * return is what tells a failed start apart from a running server, so a
	 * failed start keeps the first-open retry instead of disposing it.
	 */
	restart(): Promise<boolean> {
		this.cancelRecovery()
		this.crashTimes = []
		return this.queueRestart()
	}

	/** Change a tool path and its arguments while the old server is stopped. */
	async updateConfiguration(update: () => Promise<void>): Promise<void> {
		const operation = this.pending.then(async () => {
			await this.stopClient()
			if (this.disposed) return
			this.updatingConfiguration = true
			try {
				await update()
			} finally {
				this.updatingConfiguration = false
			}
		})
		this.pending = operation.catch(() => undefined)
		try {
			await operation
		} finally {
			await this.restart()
		}
	}

	private queueRestart(recovering = false): Promise<boolean> {
		const operation = this.pending.then(async (): Promise<boolean> => {
			try {
				await this.stopClient()
				if (this.disposed) return false
				this.unsupported = false
				if (!vscode.workspace.getConfiguration("v.vls").get<boolean>("enable", true)) {
					this.setStatus("Disabled")
					return false
				}
				if (recovering) {
					const now = Date.now()
					this.crashTimes = this.crashTimes.filter((time) => now - time < 180_000)
					if (this.crashTimes.length >= 5) {
						try {
							this.onCrash?.("VLS repeatedly crashed")
						} catch {
							/* ignore */
						}
						throw new Error(
							"The server repeatedly crashed. Check the output, then run Vlang: Restart VLS.",
						)
					}
					this.crashTimes.push(now)
				}
				await this.startClient()
				// A start that reports no client — a missing executable, a disabled
				// server — is a failed start, not a success: the caller keeps its
				// retry instead of disposing it.
				return this.client !== undefined
			} catch (error) {
				await this.stopClient()
				if (this.disposed) return false
				const message = error instanceof Error ? error.message : String(error)
				this.setStatus("Error", message)
				vlsOutputChannel.error(message)
				if (error instanceof UnsupportedVlsError) {
					this.unsupported = true
					// Only a server that named itself VLS can be replaced by the install
					// command. For any other rejection that command would build VLS in
					// place of whatever `v.vls.command` points at, so those fall through
					// to the generic error, which offers the settings instead.
					if (error.updatable) {
						this.status.command = "v.vls.update"
						void vscode.window
							.showErrorMessage(
								`VLS: ${message}`,
								"Install or Update VLS",
								"Show Output",
							)
							.then((action) => {
								if (action === "Install or Update VLS")
									void vscode.commands.executeCommand("v.vls.update")
								else if (action === "Show Output") vlsOutputChannel.show()
							})
						return false
					}
				}
				void vscode.window
					.showErrorMessage(`VLS: ${message}`, "Open Settings", "Show Output")
					.then((action) => {
						if (action === "Open Settings") {
							void vscode.commands.executeCommand(
								"workbench.action.openSettings",
								"v.vls",
							)
						} else if (action === "Show Output") {
							vlsOutputChannel.show()
						}
					})
				return false
			}
		})
		this.pending = operation.then(
			() => undefined,
			() => undefined,
		)
		return operation
	}

	private async startClient(): Promise<void> {
		this.setStatus("Starting")
		const folder =
			(vscode.window.activeTextEditor
				? vscode.workspace.getWorkspaceFolder(vscode.window.activeTextEditor.document.uri)
				: undefined) ?? vscode.workspace.workspaceFolders?.[0]
		const setting =
			migratedSetting("v.vls", "command", "vls", "command", "", folder?.uri).trim() || "vls"
		const command = resolvedCommand(effectiveToolSetting("vls", setting), folder?.uri.fsPath)
		if (!command) {
			this.setStatus(
				"Not installed",
				`Executable not found: ${setting}. Click to install or configure VLS.`,
			)
			this.status.command = "v.vls.update"
			// No client is assigned, so the restart reports a failed start and the
			// caller keeps its retry.
			return
		}
		const args = migratedSetting("v.vls", "args", "vls", "args", [] as string[], folder?.uri)
		await requireSupportedVls(command, { args, signal: this.abort.signal })
		if (this.disposed) return
		const vCommand = vCommandForServer(folder)
		const env = { ...process.env, VLS_V_COMMAND: vCommand }
		this.runningManaged = (
			[
				["vls", command],
				["v", vCommand],
			] as const
		).flatMap(([tool, executable]) =>
			executable && managedToolExecutable(tool) === executable ? [{ tool, executable }] : [],
		)
		this.notifiedReplacement = false
		const options: LanguageClientOptions = {
			documentSelector: [...vDocumentSelector],
			outputChannel: vlsOutputChannel,
			// Configuration changes restart the client through our queue. Send settings
			// after startup only; an independent synchronizer can race the old shutdown.
			errorHandler: {
				error: (error) => {
					this.scheduleRecovery(nextClient, error.message)
					return { action: ErrorAction.Continue, handled: true }
				},
				closed: () => {
					this.scheduleRecovery(nextClient, "Connection closed")
					return {
						action: CloseAction.DoNotRestart,
						handled: true,
						message: "VLS connection closed. Recovery is handled by the extension.",
					}
				},
			},
			middleware: {
				handleDiagnostics: (uri, diagnostics, next) => {
					next(uri, featureEnabled("diagnostics") ? diagnostics : [])
				},
				provideInlayHints: (document, range, token, next) => {
					return featureEnabled("inlayHints.enabled") ? next(document, range, token) : []
				},
				executeCommand: async (name, commandArgs, next) => {
					if (name === "vls.runFile" || name === "vls.runTests") {
						await runCodeLensCommand(name, commandArgs, this.tasks)
						return undefined
					}
					return (await next(name, commandArgs)) as unknown
				},
			},
		}
		// VLS dynamically registers its file watcher; a second static watcher duplicates events.
		// The configured server may be a `.bat`/`.cmd` launcher, which Node
		// cannot spawn directly on Windows. The client forwards its options
		// bag to `spawn`, so the verbatim flag for the pre-quoted command line
		// travels with it.
		const launch = processLaunchCommand(command, args)
		const nextClient = new LanguageClient(
			"vls",
			"V Language Server",
			{
				command: launch.command,
				args: launch.args,
				options: {
					env,
					...(launch.windowsVerbatimArguments === true
						? { windowsVerbatimArguments: true as const }
						: {}),
				},
			},
			options,
		)
		this.client = nextClient
		this.clientDisposables.push(
			nextClient.onDidChangeState(({ newState }) => {
				if (this.disposed) return
				this.setStatus(
					newState === State.Running
						? "Active"
						: newState === State.Starting
							? "Starting"
							: "Stopped",
				)
				this.onStateChange?.(newState === State.Running)
			}),
		)
		vlsOutputChannel.info(`Starting ${command}`)
		await nextClient.start()
		await sendSettings(nextClient)
	}

	/** Send the current feature settings to the running server.
	 *
	 * The manager owns the client, so it owns the channel: a caller that holds a
	 * client of its own can send settings to one that has already been replaced.
	 * Nothing is sent while no server is running, because `initialize` is what
	 * carries the settings on start.
	 *
	 * The send runs on the same queue as the restarts rather than beside it: it
	 * waits for the in-flight restart, then reads the client, so it can neither
	 * target a client that is still starting nor one a concurrent restart
	 * already replaced. A send that still fails — the client stopped in between
	 * — is logged, never rejected, because a settings push must not break the
	 * recovery it raced.
	 */
	async sendSettingsNow(): Promise<void> {
		const operation = this.pending.then(async () => {
			const client = this.client
			if (!client || client.state !== State.Running) {
				return
			}
			try {
				await sendSettings(client)
			} catch (error) {
				vlsOutputChannel.warn(
					`VLS settings update: ${error instanceof Error ? error.message : String(error)}`,
				)
			}
		})
		this.pending = operation.then(
			() => undefined,
			() => undefined,
		)
		await this.pending
	}

	/** Whether a server is actually running.
	 *
	 * A client that exists is not necessarily running: it can be starting, or
	 * stopping. Consumers ask this to defer to the server rather than duplicate
	 * it, so the answer has to mean "it can answer a request now".
	 */
	isRunning(): boolean {
		return this.client?.state === State.Running
	}

	/** Ask VLS to generate tests for the active file from a coverage run. */
	async generateTests(): Promise<void> {
		if (!this.isRunning() || !this.client) {
			void vscode.window.showInformationMessage("VLS is not running.")
			return
		}
		const editor = vscode.window.activeTextEditor
		if (!editor || editor.document.languageId !== "v") {
			void vscode.window.showInformationMessage("Open a V file to generate tests for.")
			return
		}
		try {
			await this.client.sendRequest("workspace/executeCommand", {
				command: "vls.generateTest",
				arguments: [editor.document.uri.toString()],
			})
		} catch (error) {
			void vscode.window.showErrorMessage(
				`VLS: ${error instanceof Error ? error.message : String(error)}`,
			)
		}
	}

	private scheduleRecovery(failedClient: LanguageClient, reason: string): void {
		// An expected shutdown, a client already replaced by a restart, or an
		// error followed by close must not count as a crash. Apply the recovery
		// guards before notifying the health monitor: two calls activate the
		// compiler override, so one disconnect must not turn into a fallback.
		if (this.disposed || this.client !== failedClient || this.recoveryTimer) return
		try {
			this.onCrash?.(`VLS disconnected: ${reason}`)
		} catch {
			/* ignore */
		}
		vlsOutputChannel.warn(`VLS disconnected: ${reason}. Scheduling recovery.`)
		// Let languageclient finish clearing the failed transport before disposing it.
		this.recoveryTimer = setTimeout(() => {
			this.recoveryTimer = undefined
			if (!this.disposed && this.client === failedClient) void this.queueRestart(true)
		}, 100)
	}

	private cancelRecovery(): void {
		if (this.recoveryTimer) clearTimeout(this.recoveryTimer)
		this.recoveryTimer = undefined
	}

	private async stopClient(): Promise<void> {
		const previous = this.client
		this.client = undefined
		if (previous) this.onStateChange?.(false)
		for (const disposable of this.clientDisposables.splice(0)) disposable.dispose()
		try {
			await previous?.dispose()
		} catch (error) {
			vlsOutputChannel.warn(`VLS shutdown: ${String(error)}`)
		}
		this.runningManaged = []
	}

	/**
	 * Updating V or VLS in another window replaces the build this server was started
	 * with, and deletes the old one. The server keeps it until this window reloads.
	 */
	private checkReplacedTools(): void {
		if (this.disposed || this.notifiedReplacement || !this.client) return
		const replaced = this.runningManaged.filter(
			({ tool, executable }) => managedToolExecutable(tool) !== executable,
		)
		if (replaced.length === 0) return
		this.notifiedReplacement = true
		const names = replaced.map(({ tool }) => tool.toUpperCase()).join(" and ")
		void vscode.window
			.showInformationMessage(
				`${names} ${replaced.length > 1 ? "were" : "was"} updated. Reload the window to apply the changes.`,
				"Reload Window",
			)
			.then((action) => {
				if (action) void vscode.commands.executeCommand("workbench.action.reloadWindow")
			})
	}

	private setStatus(state: string, detail?: string): void {
		this.status.command = "v.vls.openOutput"
		this.status.text = `$(symbol-method) VLS: ${state}`
		this.status.tooltip = detail || "V Language Server — click to show output"
		this.status.show()
	}

	shutdown(): Promise<void> {
		this.disposed = true
		this.abort.abort()
		this.cancelRecovery()
		this.pending = this.pending.then(() => this.stopClient())
		return this.pending
	}

	dispose(): void {
		void this.shutdown()
		for (const disposable of this.subscriptions) disposable.dispose()
	}
}

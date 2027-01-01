import { registerCommands, registerNumberHover, registerVlsCommands } from "commands"
import { registerCodeActions } from "./codeActions"
import { registerCommandPicker } from "./commandPicker"
import { createExtensionAPI } from "./extensionAPI"
import { vDocumentSelector } from "./documentSelector"
import { registerDebugger } from "./debugger"
import { registerFolding } from "./folding"
import { GgColorProvider } from "./ggColors"
import { VSemanticTokensProvider, legend } from "./semanticTokens"
import { EmbedHoverProvider } from "./embedHover"
import { VebRoutesProvider } from "./vebRoutes"
import { VProjectProvider } from "./projectView"
import { TodoTreeProvider } from "./todoTree"
import { VModCompletionProvider } from "./vmodCompletion"
import { VModValidationProvider } from "./vmodValidation"
import { DependencyQuickFixProvider } from "./dependencyQuickFix"
import { CInteropController } from "./cInteropProvider"
import { showDuplicateFunctions } from "./duplicateAnalysis"
import { showProfileReport } from "./profiler"
import { getCompilerWorker } from "./compiler/worker"
import { registerContributorCommands } from "./contributorMode"
import { registerDocumentFormatting } from "./formatProvider"
import { isVlsEnabled, VlsManager } from "langserver"
import { startVlsManager } from "./vlsStartup"
import { registerStatusBar } from "./statusBar"
import { registerSelectExecutable } from "./selectExecutable"
import { log, outputChannel, vlsOutputChannel } from "logger"
import { registerMcpServers } from "mcp"
import { PathIntellisenseProvider } from "./pathIntellisense"
import { detectTemplateScriptKind, isVebTemplateFile, parseVebDirective } from "./vebTemplate"
import { ImportCostController } from "./importCost"
import { ErrorLensController } from "./errorLens"
import { registerVlsMcpServers } from "./vlsMcp"
import { registerSkillCommands } from "skills"
import { registerTestExplorer } from "testExplorer"
import { requiresServerRestart } from "./serverRestart"
import { shouldPublishCompilerDiagnostics, vlsEngineAction } from "./enginePolicy"
import { resolvedVCommand, vSetting } from "./vExecutable"
import { detectTerminalShell, terminalCommand } from "./processExecution"
import vscode, { ConfigurationChangeEvent, ExtensionContext, workspace } from "vscode"
import { installV, isVInstalled } from "./utils"
import { registerVTasks, VTaskManager } from "./vTasks"
import { CompilerDiagnosticsController } from "./compilerDiagnostics"
import { isPlainModuleName } from "./vpm"
import { VlsHealthMonitor } from "./vlsHealth"
import { runDoctorAsync } from "./doctor"
import { registerTestGutter } from "./testGutter"
import { ToolManager } from "./toolManager"

/** The owner of the language server, once it has been started.
 *
 * Held rather than constructed unconditionally: the server stays off when the
 * user has disabled it, and `undefined` is what says so.
 */
let vlsManager: VlsManager | undefined
const vlsHealthMonitor = new VlsHealthMonitor()
/** Set once the compiler diagnostics controller exists; VLS and health
 * callbacks go through it so diagnostics follow engine ownership. */
let onEngineStateChanged: (() => void) | undefined

/** The API other extensions can use to resolve the V compiler.
 *
 * Exported rather than registered, because VS Code makes an extension's exports
 * available to other extensions through `vscode.extensions.getExtension(...)`.
 * There is nothing to register and nothing to keep in sync.
 */
export const api = createExtensionAPI()

/** Whether the window is worth starting the toolchain for.
 *
 * The extension also activates for JSON, XML and CSV files (decoder commands),
 * where starting VLS, probing for updates and prompting to install V would be
 * pure overhead. Those commands stay registered; only the heavy startup waits
 * until a V document is open or the workspace holds V sources.
 */
async function workspaceTouchesV(): Promise<boolean> {
	if (
		vscode.workspace.textDocuments.some(
			(document) => document.languageId === "v" || document.languageId === "v.mod",
		)
	) {
		return true
	}
	if (!vscode.workspace.workspaceFolders?.length) {
		return false
	}
	const hits = await vscode.workspace.findFiles(
		"{**/*.v,**/*.vsh,**/*.vh,**/*.vv,**/v.mod}",
		null,
		1,
	)
	return hits.length > 0
}

/** Keep the tree views' `when` clause in sync with workspace relevance.
 *
 * Registering a tree provider does not define a context key; without this the
 * VEB Routes, TODOs and V Project views stay hidden even in a V workspace.
 */
export function setWorkspaceHasVFiles(relevant: boolean): void {
	void vscode.commands.executeCommand("setContext", "workspaceHasVFiles", relevant)
}

/** Start the language server, reporting the failures its own recovery cannot. */
async function startVls(taskManager: VTaskManager): Promise<boolean> {
	return startVlsManager({
		createManager: (onCrash, onStateChange) =>
			new VlsManager(taskManager, onCrash, onStateChange),
		healthMonitor: vlsHealthMonitor,
		adoptManager: (manager) => {
			vlsManager = manager as VlsManager
		},
		onAdopted: () => onEngineStateChanged?.(),
		log,
	})
}

/** Whether compiler diagnostics should publish right now. */
function shouldRunCompilerDiagnostics(): boolean {
	return shouldPublishCompilerDiagnostics({
		engine: vscode.workspace.getConfiguration("v").get<string>("engine", "auto"),
		diagnosticsEngine: vscode.workspace
			.getConfiguration("v.diagnostics")
			.get<string>("engine", "auto"),
		vlsRunning: vlsManager?.isRunning() ?? false,
		overridden: vlsHealthMonitor.isOverridden(),
	})
}

export async function activate(context: ExtensionContext): Promise<void> {
	// Register output channels so users can open them even without VLS.
	context.subscriptions.push(outputChannel, vlsOutputChannel)
	context.subscriptions.push(
		vscode.languages.registerColorProvider({ language: "v" }, new GgColorProvider()),
	)
	context.subscriptions.push(
		vscode.window.registerTreeDataProvider("v.vebRoutes", new VebRoutesProvider()),
	)
	const projectProvider = new VProjectProvider()
	context.subscriptions.push(vscode.window.registerTreeDataProvider("v.project", projectProvider))
	context.subscriptions.push(
		vscode.window.registerTreeDataProvider("v.todos", new TodoTreeProvider()),
	)
	context.subscriptions.push(
		vscode.languages.registerCompletionItemProvider(
			{ language: "v.mod" },
			new VModCompletionProvider(),
		),
	)
	const vmodValidation = new VModValidationProvider()
	context.subscriptions.push(vmodValidation)
	vmodValidation.activate(context)
	const cInterop = new CInteropController()
	context.subscriptions.push(cInterop)
	cInterop.activate(context)
	// Compiler fallback navigation: active only when VLS is not running.
	const compilerActive = () =>
		vlsHealthMonitor.isOverridden() || !(vlsManager?.isRunning() ?? false)
	context.subscriptions.push(
		vscode.languages.registerDefinitionProvider(
			{ language: "v" },
			{
				provideDefinition: (doc, pos) =>
					compilerActive()
						? getCompilerWorker().getDefinitionAsync(doc.uri, pos)
						: undefined,
			},
		),
		vscode.languages.registerReferenceProvider(
			{ language: "v" },
			{
				provideReferences: (doc, pos) =>
					compilerActive() ? getCompilerWorker().getReferences(doc.uri, pos) : [],
			},
		),
		vscode.languages.registerRenameProvider(
			{ language: "v" },
			{
				provideRenameEdits: (doc, pos, newName) =>
					compilerActive()
						? getCompilerWorker().rename(doc.uri, pos, newName)
						: undefined,
			},
		),
		vscode.languages.registerCompletionItemProvider(
			{ language: "v" },
			{
				provideCompletionItems: (doc, pos) =>
					compilerActive() ? getCompilerWorker().completeMembers(doc.uri, pos) : [],
			},
		),
	)
	context.subscriptions.push(
		vscode.languages.registerHoverProvider({ language: "v" }, new EmbedHoverProvider()),
		// EmbedHoverProvider only handles $embed_file/$tmpl. Ordinary symbol
		// hovers come from the compiler worker while VLS is unavailable.
		vscode.languages.registerHoverProvider(
			{ language: "v" },
			{
				provideHover: (doc, pos) =>
					compilerActive() ? getCompilerWorker().hover(doc.uri, pos) : undefined,
			},
		),
	)
	context.subscriptions.push(
		vscode.languages.registerCodeActionsProvider(
			{ language: "v" },
			new DependencyQuickFixProvider(),
		),
	)
	context.subscriptions.push(
		vscode.languages.registerDocumentSemanticTokensProvider(
			{ language: "v" },
			new VSemanticTokensProvider(),
			legend,
		),
	)
	registerCommandPicker(context)
	const taskManager = registerVTasks(context)

	// Register the debugger so a V program can be launched under gdb. The compile
	// step happens inside the factory, so no task needs to be defined first.
	registerDebugger(context)
	registerNumberHover(context)
	// Fold blocks, import runs and //#region markers. This takes over the
	// document's folding from the editor, so it has to cover all three itself.
	registerFolding(context)
	// A lens over each `fn test_` that runs it through the same task path as the
	// run lens, and the status bar for the resolved toolchain. Both are offered
	// while VLS is off, because neither depends on it.
	registerTestGutter(context, taskManager)
	registerSelectExecutable(context)
	// Formatting with the configured compiler, which defers to VLS while the
	// server is up and answers when it is not. The server check reads `vlsManager`
	// lazily because the manager is constructed further down.
	registerDocumentFormatting(context, () => vlsManager?.isRunning() ?? false)

	// Own the managed V and VLS builds and their update checks. Its constructor
	// calls initializeManagedTools, so a managed executable is preferred over PATH
	// by the VLS start, tasks, and run commands below.
	const toolManager = new ToolManager(context, async (update) => update())
	context.subscriptions.push(toolManager)
	// The health bar probes the toolchain at registration time, so register it
	// only after managed tools are initialized; otherwise a managed V is
	// reported as missing before it can be resolved.
	registerStatusBar(context)
	// The update check phones home, so it waits for a V window like the rest
	// of the heavy startup below.
	const vRelevant = await workspaceTouchesV()
	setWorkspaceHasVFiles(vRelevant)
	if (vRelevant) {
		void toolManager.check()
	}

	// Offer the compiler to agents. Registered before the language server starts so
	// the two are available at the same time regardless of how startup goes.
	registerMcpServers(context)
	registerVlsMcpServers(context)

	context.subscriptions.push(
		vscode.languages.registerCompletionItemProvider(
			{ language: "v" },
			new PathIntellisenseProvider(),
			"/",
			"\\",
			'"',
			"'",
			"`",
		),
		vscode.languages.registerCompletionItemProvider(
			{ language: "html" },
			new PathIntellisenseProvider(),
			"/",
			"\\",
			'"',
			"'",
		),
		vscode.languages.registerHoverProvider(
			{ language: "html" },
			{
				provideHover(document, position) {
					if (!isVebTemplateFile(document.uri.fsPath)) return undefined
					const line = document.lineAt(position.line).text
					const directive = parseVebDirective(line, position.line)
					if (!directive) return undefined
					const kind = vscode.workspace
						.getConfiguration("v.templates")
						.get<boolean>("jsxAutoDetect", true)
						? detectTemplateScriptKind(document.uri.fsPath, document.getText())
						: "html"
					return new vscode.Hover(
						`VEB \`${directive.kind}\`${directive.value ? ` — ${directive.value}` : ""} (template script: ${kind})`,
					)
				},
			},
		),
	)

	const errorLens = new ErrorLensController()
	context.subscriptions.push(errorLens)
	const compilerDiagnostics = new CompilerDiagnosticsController(
		undefined,
		shouldRunCompilerDiagnostics,
	)
	context.subscriptions.push(compilerDiagnostics)
	compilerDiagnostics.activate(context)
	onEngineStateChanged = () => compilerDiagnostics.onEngineStateChanged()

	const importCost = new ImportCostController()
	context.subscriptions.push(importCost)
	context.subscriptions.push(
		vscode.commands.registerCommand("v.errorLens.toggle", async () => {
			const config = vscode.workspace.getConfiguration("v.errorLens")
			const current = config.get<boolean>("enabled", true)
			await config.update("enabled", !current, vscode.ConfigurationTarget.Global)
		}),
	)
	// This needs the V compiler, which may be absent or older than the command is,
	// so it reports its own unavailability rather than failing activation.
	registerSkillCommands(context)
	// Show the tests in the Test Explorer. Discovery is best-effort, so a workspace
	// with no `_test.v` files shows an empty tree rather than failing activation.
	registerTestExplorer(context)
	// Offer code actions that generate tests. The coverage-aware one reads the
	// controller the V test task drives, so it is registered where that task is.
	registerCodeActions(context, taskManager.coverage)

	// Check for V only if it's not installed and this window wants it.
	if (vRelevant && !(await isVInstalled())) {
		const selection = await vscode.window.showInformationMessage(
			"The V programming language is not detected on this system. Would you like to install it?",
			{ modal: true }, // Modal makes the user have to choose before continuing
			"Yes",
			"No",
		)

		if (selection === "Yes") {
			await installV()
		}
	}

	// Register commands regardless of whether VLS is enabled
	await registerCommands(context)
	registerContributorCommands(context)
	/** Terminal commands need the same resource-scoped, managed-aware compiler
	 * as tasks; raw `v.executablePath` misses managed installs and a path with
	 * spaces would be split into two shell words. */
	const vShellCommand = (args: string[]): string => {
		const editor = vscode.window.activeTextEditor
		const folder = editor ? vscode.workspace.getWorkspaceFolder(editor.document.uri) : undefined
		const resource = folder?.uri ?? editor?.document.uri
		const cmd = resolvedVCommand(resource, folder?.uri.fsPath) ?? vSetting(resource)
		return terminalCommand(cmd, args, detectTerminalShell(vscode.env?.shell))
	}
	const shellOut = async (args: string[]) => {
		let line: string
		try {
			line = vShellCommand(args)
		} catch (error) {
			void vscode.window.showErrorMessage(
				`Cannot run terminal command: ${error instanceof Error ? error.message : String(error)}`,
			)
			return
		}
		const term = vscode.window.createTerminal("V")
		term.show()
		term.sendText(line)
	}
	for (const [cmd, args] of [
		["v.vpm.outdated", ["outdated"]],
		["v.vpm.upgradeAll", ["upgrade"]],
		["v.watch", ["watch", "run"]],
		["v.vself", ["self"]],
		["v.repl", ["repl"]],
		["v.newProject", ["new"]],
	] as [string, string[]][]) {
		context.subscriptions.push(vscode.commands.registerCommand(cmd, () => shellOut(args)))
	}
	const promptModule = async (
		cmd: string,
		verb: string,
		placeHolder: string,
		preset?: string,
	): Promise<void> => {
		const name = (
			await vscode.window.showInputBox({
				placeHolder,
				prompt: `Module to ${verb} (v ${cmd})`,
				value: preset ?? "",
			})
		)?.trim()
		if (!name) return
		// The preset can come from a workspace's v.mod, and this text is typed
		// into a terminal: only a plain module name cannot carry shell syntax.
		if (!isPlainModuleName(name)) {
			void vscode.window.showErrorMessage(`Not a VPM module name: ${name}`)
			return
		}
		await shellOut([cmd, name])
	}
	for (const [cmd, verb, placeHolder] of [
		["v.vpm.install", "install", "author.module or module"],
		["v.vpm.update", "update", "installed module"],
		["v.vpm.remove", "remove", "installed module"],
		["v.vpm.why", "explain", "module name"],
	] as [string, string, string][]) {
		context.subscriptions.push(
			vscode.commands.registerCommand(cmd, (preset?: string) =>
				promptModule(cmd.replace("v.vpm.", ""), verb, placeHolder, preset),
			),
		)
	}
	context.subscriptions.push(
		vscode.commands.registerCommand("v.where", async () => {
			const input = await vscode.window.showInputBox({
				placeHolder: "fn main, struct User, method Repo.save, ...",
				prompt: "Symbol to locate (v where)",
			})
			if (!input) return
			let line: string
			try {
				line = vShellCommand(["where", ...input.split(/\s+/)])
			} catch (error) {
				void vscode.window.showErrorMessage(
					`Cannot run terminal command: ${error instanceof Error ? error.message : String(error)}`,
				)
				return
			}
			const term = vscode.window.createTerminal("V")
			term.show()
			term.sendText(line)
		}),
	)
	context.subscriptions.push(
		vscode.commands.registerCommand("v.profile", () => shellOut(["-profile", "run", "."])),
		vscode.commands.registerCommand("v.showTimings", () =>
			shellOut(["-show-timings", "run", "."]),
		),
		vscode.commands.registerCommand("v.flameGraph", () => showProfileReport()),
		vscode.commands.registerCommand("v.profileReport", () => showProfileReport()),
		vscode.commands.registerCommand("v.duplicateFunctions", () => showDuplicateFunctions()),
		vscode.commands.registerCommand("v.scratch", async () => {
			const doc = await vscode.workspace.openTextDocument({
				language: "v",
				content: "fn main() {\n\tprintln('scratch')\n}\n",
			})
			await vscode.window.showTextDocument(doc)
		}),
	)
	context.subscriptions.push(
		vscode.commands.registerCommand("v.generateCompileFlags", async () => {
			const { writeCompileFlagsFile } = await import("./profiles")
			await writeCompileFlagsFile()
			vscode.window.showInformationMessage("Generated .vscode/v-compile-flags.json")
		}),
	)
	context.subscriptions.push(
		vscode.commands.registerCommand("v.selectBuildProfile", async () => {
			const { profileNames, setSelectedProfileName } = await import("./profiles")
			const pick = await vscode.window.showQuickPick(profileNames(), {
				placeHolder: "Select build profile",
			})
			if (pick) await setSelectedProfileName(pick)
		}),
	)
	context.subscriptions.push(
		vscode.commands.registerCommand("v.engine.status", () => {
			vscode.window.showInformationMessage(
				`V engine: ${vscode.workspace.getConfiguration("v").get("engine")}`,
			)
		}),
	)
	context.subscriptions.push(
		vscode.commands.registerCommand("v.doctor", async () => {
			const result = await runDoctorAsync()
			const panel = vscode.window.createWebviewPanel(
				"vDoctor",
				"V Doctor",
				vscode.ViewColumn.One,
				{},
			)
			panel.webview.html = `<pre>${result.markdown.replace(/</g, "&lt;")}</pre>`
		}),
	)

	// Only start the language server if the user enabled it in settings.
	// VlsManager owns the client: it version-gates the server, serializes starts
	// and configuration changes, and recovers a crashed server instead of leaving
	// no intellisense with only an error toast. The failure path lives in
	// `startVls`, for the errors recovery cannot handle on its own. In a window
	// with no V relevance the start waits for the first V document instead of
	// paying for a server nothing will talk to.
	// Retry trigger when no server is running: the next V document retries
	// the start, so installing VLS or correcting its command needs no manual
	// restart. Installed once and dropped once a start succeeds.
	let vlsRetry: vscode.Disposable | undefined
	// Compiler detection ran only for a window holding V sources at
	// activation; a V file opened later gets one check of its own.
	let toolsChecked = vRelevant
	const ensureVlsRetry = () => {
		if (vlsRetry || vlsManager) {
			return
		}
		vlsRetry = vscode.workspace.onDidOpenTextDocument(async (document) => {
			if (document.languageId !== "v" && document.languageId !== "v.mod") {
				return
			}
			setWorkspaceHasVFiles(true)
			if (!toolsChecked) {
				toolsChecked = true
				void toolManager.check()
			}
			if (vlsManager || !isVlsEnabled()) {
				return
			}
			// A failed start keeps the trigger: the next V document retries,
			// and Vlang: Restart VLS is always available in between.
			if (await startVls(taskManager)) {
				vlsRetry?.dispose()
				vlsRetry = undefined
			}
		})
		context.subscriptions.push(vlsRetry)
	}
	const dropVlsRetry = () => {
		vlsRetry?.dispose()
		vlsRetry = undefined
	}
	if (isVlsEnabled()) {
		// In a window with no V relevance the start waits for the first V
		// document instead of paying for a server nothing will talk to. When the
		// workspace already holds V sources the start runs eagerly, and a failed
		// eager start keeps the same retry rather than staying stopped.
		if (vRelevant && !(await startVls(taskManager))) {
			ensureVlsRetry()
		} else if (!vRelevant) {
			ensureVlsRetry()
		}
	} else {
		log("VLS is disabled in settings.")
	}

	registerVlsCommands(
		context,
		async () => {
			if (!isVlsEnabled()) {
				void vscode.window.showInformationMessage("VLS is disabled in settings.")
				return
			}
			if (!vlsManager) {
				vlsManager = new VlsManager(taskManager, undefined, () => onEngineStateChanged?.())
			}
			vlsHealthMonitor.clearOverride()
			await vlsManager.restart()
			onEngineStateChanged?.()
		},
		() => vlsManager?.isRunning() ?? false,
	)

	context.subscriptions.push(
		vscode.commands.registerCommand("v.vls.generateTest", async () => {
			if (vlsManager) {
				await vlsManager.generateTests()
			} else {
				void vscode.window.showInformationMessage("VLS is not running.")
			}
		}),
	)

	const inlayHintsEmitter = new vscode.EventEmitter<void>()
	context.subscriptions.push(inlayHintsEmitter)
	context.subscriptions.push(
		vscode.languages.registerInlayHintsProvider([...vDocumentSelector], {
			onDidChangeInlayHints: inlayHintsEmitter.event,
			provideInlayHints: () => [],
		}),
	)

	// React to configuration changes: enable/disable or request restart.
	context.subscriptions.push(
		workspace.onDidChangeConfiguration(async (e: ConfigurationChangeEvent) => {
			const vlsEnabled = isVlsEnabled()

			if (
				e.affectsConfiguration("v.vls.inlayHints") ||
				e.affectsConfiguration("vls.inlayHints")
			) {
				inlayHintsEmitter.fire()
			}
			if (vlsManager) {
				if (
					e.affectsConfiguration("v.vls") ||
					e.affectsConfiguration("vls") ||
					e.affectsConfiguration("v.diagnostics.engine") ||
					e.affectsConfiguration("v.executablePath")
				) {
					await vlsManager.sendSettingsNow()
				}
			}

			// v.engine is a lifecycle switch, not just a diagnostics preference:
			// switching to "compiler" stops VLS, switching back starts it.
			const vlsAction = vlsEngineAction(e, vlsEnabled, vlsManager !== undefined)
			if (vlsAction === "start") {
				if (await startVls(taskManager)) {
					dropVlsRetry()
				} else {
					ensureVlsRetry()
				}
			} else if (vlsAction === "stop") {
				vlsManager?.dispose()
				vlsManager = undefined
				vlsHealthMonitor.clearOverride()
				onEngineStateChanged?.()
				dropVlsRetry()
				log("VLS has been stopped.")
			} else if (vlsEnabled && !vlsManager && requiresServerRestart(e)) {
				// No manager is left to observe this change — a failed start
				// disposes it — so a corrected command, arguments or compiler
				// path retries the start now instead of waiting for the next V
				// document. A failed retry keeps the document-open trigger.
				if (await startVls(taskManager)) {
					dropVlsRetry()
				} else {
					ensureVlsRetry()
				}
			}
			// Command and argument changes need no prompt here: the manager
			// restarts for them on its own, exactly once. Asking after that
			// restart was already queued made "No" unable to prevent it and
			// "Yes" queue a second one.
		}),
	)
}

export function deactivate(): Promise<void> | undefined {
	vlsManager?.dispose()
	return undefined
}

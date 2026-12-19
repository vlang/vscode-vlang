import { execFile as _execFile } from "child_process"
import { promisify } from "util"
import * as vscode from "vscode"
import { ConfigurationChangeEvent, ExtensionContext, WorkspaceFolder, workspace } from "vscode"
import { log } from "./logger"
import {
	answerWithin,
	BoundedAnswer,
	describeServer,
	ExecutableIdentity,
	executableIdentity,
	McpToolCatalog,
	mcpServerArgs,
	parseToolCatalog,
	probeIdentityHeld,
	sameExecutableIdentity,
} from "./mcpProbe"
import { processLaunchCommand } from "./processExecution"
import { vCommandFor } from "./vExecutable"

const execFile = promisify(_execFile)

const PROVIDER_ID = "vCompiler"

/** How long to wait for `v mcp tools` before answering without a server.
 *
 * This is not a deadline for the compiler. A first probe builds the MCP tool,
 * which can take minutes; the probe keeps running and the provider is asked
 * again when it answers. This is only how long the editor waits before moving on.
 */
const probeTimeoutMs = 10_000

/** A ceiling on one probe, so a wedged compiler cannot keep the cache forever. */
const probeBuildTimeoutMs = 300_000

/** One probe result per compiler path.
 *
 * Probing spawns the compiler, which compiles nothing but is not free, and
 * `v.executablePath` rarely changes while a window is open. A cached answer is
 * only served while the binary it came from is still the same file: a compiler
 * updated in place fails the identity check and is probed again instead of
 * serving agents its old tool list.
 */
const catalogCache = new Map<
	string,
	{ catalog: Promise<McpToolCatalog | undefined>; identity: ExecutableIdentity | undefined }
>()
/** Ask a compiler for its MCP tool list.
 *
 * `v mcp` is recent, so a compiler may not have it. Every failure is the same
 * answer: this compiler cannot serve MCP, and the folder simply gets no server.
 */
async function probeCatalog(vCommand: string): Promise<McpToolCatalog | undefined> {
	try {
		// The configured compiler may be a `.bat`/`.cmd` launcher, which Node
		// cannot spawn directly on Windows; the launch goes through `cmd.exe`.
		const launch = processLaunchCommand(vCommand, ["mcp", "tools"])
		// The first probe on a compiler that has never built its tools compiles
		// the MCP server. Killing that at `probeTimeoutMs` would discard the work
		// and repeat it on every attempt, so the hard ceiling is much larger: the
		// caller only stops waiting, and hears the answer when it arrives.
		const { stdout } = await execFile(launch.command, launch.args, {
			timeout: probeBuildTimeoutMs,
			windowsVerbatimArguments: launch.windowsVerbatimArguments,
		})
		return parseToolCatalog(stdout)
	} catch (error) {
		log(`No V MCP server in ${vCommand}: ${error}`)
		return undefined
	}
}

function catalogFor(
	vCommand: string,
	onLateAnswer: () => void,
): Promise<BoundedAnswer<McpToolCatalog>> {
	const identity = executableIdentity(vCommand)
	const cached = catalogCache.get(vCommand)
	if (cached && sameExecutableIdentity(identity, cached.identity)) {
		return answerWithin(cached.catalog, probeTimeoutMs, onLateAnswer)
	}
	// Only a compiler that actually answered is trusted: a failure is the case
	// where the answer changes — the user installs a newer V while the session
	// is running — and caching it would mute MCP until a restart.
	const pending = probeCatalog(vCommand).then((catalog) => {
		const settled = executableIdentity(vCommand)
		// A cold probe can outlive a compiler update: its answer then belongs
		// to the binary that started it, so it is not cached as the new one's.
		if (catalog === undefined || !probeIdentityHeld(identity, settled)) {
			if (catalogCache.get(vCommand)?.catalog === pending) {
				catalogCache.delete(vCommand)
			}
			return catalog
		}
		catalogCache.set(vCommand, { catalog: pending, identity: settled })
		return catalog
	})
	catalogCache.set(vCommand, { catalog: pending, identity })
	return answerWithin(pending, probeTimeoutMs, onLateAnswer)
}

/** Stop trusting a probe.
 *
 * A new `v.executablePath` may point at a different compiler, and the user may
 * have replaced the binary at the same path, so the answer has to be asked again.
 */
export function forgetCatalog(): void {
	catalogCache.clear()
}

interface FolderServer {
	folder: WorkspaceFolder
	vCommand: string
	root: string
	readOnly: boolean
}

/** The server to offer for each open folder.
 *
 * Each folder gets its own, because the server's tools answer about one project.
 * `v.mcp.*` are resource-scoped, so each folder reads its own read-only mode
 * and root: one project's agent must not inherit another's write access.
 * An empty list means MCP is switched off.
 */
function foldersToServe(): FolderServer[] {
	return (workspace.workspaceFolders ?? []).flatMap((folder) => {
		const settings = workspace.getConfiguration("v.mcp", folder.uri)
		if (!settings.get<boolean>("enable", true)) {
			return []
		}
		const readOnly = settings.get<boolean>("readOnly", true)
		const rootOverride = settings.get<string>("root", "").trim()
		return [
			{
				folder,
				vCommand: vCommandFor(folder),
				root: rootOverride || folder.uri.fsPath,
				readOnly,
			},
		]
	})
}

/** Offer the V compiler as an MCP server for every workspace folder.
 *
 * The server calls the V parser, checker and formatter in process, so it answers
 * correctly about code that does not compile yet, which a language server working
 * from a failed parse cannot.
 *
 * Nothing is started here. VS Code asks for the definitions and starts a server
 * only when an agent actually calls one of its tools.
 */
export function registerMcpServers(context: ExtensionContext): void {
	const changed = new vscode.EventEmitter<void>()
	context.subscriptions.push(changed)

	context.subscriptions.push(
		workspace.onDidChangeConfiguration((event: ConfigurationChangeEvent) => {
			if (!event.affectsConfiguration("v.mcp")) {
				if (!event.affectsConfiguration("v.executablePath")) {
					return
				}
				forgetCatalog()
			}
			changed.fire()
		}),
		workspace.onDidChangeWorkspaceFolders(() => changed.fire()),
	)

	context.subscriptions.push(
		vscode.lm.registerMcpServerDefinitionProvider(PROVIDER_ID, {
			onDidChangeMcpServerDefinitions: changed.event,
			provideMcpServerDefinitions: async () => {
				const servers = foldersToServe()
				// Probe every folder at once: folders usually share one compiler, and
				// waiting for each in turn multiplies the editor's bound by the folder
				// count. The cached promise makes concurrent probes share one build.
				const probes = await Promise.all(
					servers.map(async (server) => ({
						server,
						probe: await catalogFor(server.vCommand, () => changed.fire()),
					})),
				)
				const definitions = []
				for (const { server, probe } of probes) {
					const { folder, vCommand, root, readOnly } = server
					if (!probe.value) {
						// A slow compiler is not an old one: the build is still running
						// and the change event above asks again once it has answered.
						log(
							probe.waiting
								? `No MCP server for ${folder.name} yet: ${vCommand} is still building its MCP tools.`
								: `No MCP server for ${folder.name}: this V has no \`v mcp\`.`,
						)
						continue
					}
					const catalog = probe.value
					// `cwd` is a property rather than a constructor argument, and the
					// environment is left alone so the server inherits the extension host's.
					const definition = new vscode.McpStdioServerDefinition(
						describeServer(folder.name, catalog, readOnly),
						vCommand,
						mcpServerArgs({ root, readOnly }),
					)
					definition.cwd = folder.uri
					definitions.push(definition)
				}
				return definitions
			},
			// No authentication and nothing to prompt for: the server is a local
			// process the user already has, started with a path the user configured.
			resolveMcpServerDefinition: (definition) => Promise.resolve(definition),
		}),
	)
}

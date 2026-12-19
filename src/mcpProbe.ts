/** The V compiler exposes itself to agents over MCP with `v mcp serve`.
 *
 * Everything here is pure so the detection and the command line can be tested
 * without a compiler, a workspace or an editor. The editor wiring lives in
 * `mcp.ts`.
 */

import * as fs from "fs"

/** What `v mcp tools` reported about one V compiler. */
export interface McpToolCatalog {
	/** Every tool the server registers, in the order the compiler listed them. */
	tools: string[]
	/** The subset that writes files. */
	writers: string[]
}

const catalogLine = /^(v_[a-z0-9_]+)\t(true|false)\t/

/** Read the tool list `v mcp tools` prints.
 *
 * Returns `undefined` when the output is not a tool list, which is how a
 * compiler without `v mcp` is recognised: it prints its own usage text, or
 * complains that `mcp` is an unknown command, and neither looks like this.
 */
export function parseToolCatalog(stdout: string): McpToolCatalog | undefined {
	const tools: string[] = []
	const writers: string[] = []
	for (const line of stdout.split("\n")) {
		const match = catalogLine.exec(line.trimEnd())
		if (!match || match[1] === undefined || match[2] === undefined) {
			continue
		}
		tools.push(match[1])
		if (match[2] === "false") {
			writers.push(match[1])
		}
	}
	if (tools.length === 0) {
		return undefined
	}
	return { tools, writers }
}

/** A probe answer that may not have arrived yet. */
export interface BoundedAnswer<T> {
	/** The answer, when it arrived within the deadline. */
	value?: T
	/** The deadline passed while the probe was still running. */
	waiting: boolean
}

/** Wait at most `timeoutMs` for `answer`.
 *
 * A compiler that has never built its MCP tool spends minutes compiling it on
 * the first `v mcp tools`, far longer than the editor should block. The wait is
 * therefore bounded but the work is not cancelled: when the answer arrives
 * after the deadline, `onLateAnswer` is called with it, so the caller can ask
 * again and get the now-cached answer instead of restarting the build.
 */
export async function answerWithin<T>(
	answer: Promise<T | undefined>,
	timeoutMs: number,
	onLateAnswer: (value: T) => void,
): Promise<BoundedAnswer<T>> {
	let settled = false
	let timer: ReturnType<typeof setTimeout> | undefined
	const tracked = answer.then((value) => {
		settled = true
		return value
	})
	const deadline = new Promise<undefined>((resolve) => {
		timer = setTimeout(() => resolve(undefined), timeoutMs)
	})
	const value = await Promise.race([tracked, deadline])
	if (timer !== undefined) {
		clearTimeout(timer)
	}
	if (value !== undefined) {
		return { value, waiting: false }
	}
	if (settled) {
		// The probe answered `undefined`: a final no, not a slow yes.
		return { waiting: false }
	}
	void tracked.then((late) => {
		if (late !== undefined) {
			onLateAnswer(late)
		}
	})
	return { waiting: true }
}

/** What identifies the binary a probe answer came from.
 *
 * The catalog cache is keyed by executable path, so a compiler replaced in
 * place — same path, new binary — must not keep serving the old answer. The
 * modification time and size are the cheap check; a rewrite changes at least
 * one of them.
 */
export interface ExecutableIdentity {
	mtimeMs: number
	size: number
}

/** The current identity of an executable.
 *
 * Returns `undefined` when the path cannot be statted as a file, which is
 * when there is nothing trustworthy to pin an answer to.
 */
export function executableIdentity(executable: string): ExecutableIdentity | undefined {
	try {
		const stat = fs.statSync(executable)
		return stat.isFile() ? { mtimeMs: stat.mtimeMs, size: stat.size } : undefined
	} catch {
		return undefined
	}
}

/** Whether two identities name the same executable bytes. */
export function sameExecutableIdentity(
	current: ExecutableIdentity | undefined,
	cached: ExecutableIdentity | undefined,
): boolean {
	return current?.mtimeMs === cached?.mtimeMs && current?.size === cached?.size
}

/** Whether a finished probe still describes the executable at its path.
 *
 * A cold probe can run for minutes while the compiler is rebuilt or replaced
 * in place. Its answer then belongs to the binary that started it, so it must
 * not be cached as the answer of the one now at the path.
 */
export function probeIdentityHeld(
	started: ExecutableIdentity | undefined,
	settled: ExecutableIdentity | undefined,
): boolean {
	return (
		started !== undefined && settled !== undefined && sameExecutableIdentity(started, settled)
	)
}

export interface McpServerOptions {
	/** The workspace folder the server resolves relative paths against. */
	root: string
	/** Omit every tool that writes a file. */
	readOnly?: boolean
	/** Print the server's model instructions and exit, instead of serving. */
	instructions?: boolean
}

/** The argument list for `v mcp serve`.
 *
 * `--root` is always passed. The server defaults it to the working directory,
 * which for an MCP server is whatever the client happened to launch from, so
 * relying on the default would put the server's idea of the project outside the
 * folder the user has open.
 *
 * `--read-only` is the default because the three tools that write a file are
 * the only part of this that can lose work. Read-only tools carry a
 * `readOnlyHint` annotation, so an editor approves them without asking.
 */
export function mcpServerArgs(options: McpServerOptions): string[] {
	const args = ["mcp", "serve", "--root", options.root]
	if (options.readOnly !== false) {
		args.push("--read-only")
	}
	if (options.instructions) {
		args.push("--instructions")
	}
	return args
}

/** A label for the status of one workspace folder's server.
 *
 * Each folder gets its own server definition, so the label has to say which one.
 *
 * `readOnly` is passed in rather than derived from the catalog, because the
 * catalog always lists every tool the compiler has. `--read-only` decides which
 * ones the server registers, and that is the part a user needs to know.
 */
export function describeServer(
	folderName: string,
	catalog: McpToolCatalog,
	readOnly: boolean,
): string {
	const mode = readOnly ? "read-only" : `${catalog.writers.length} tools can write files`
	return `V Compiler (${folderName}): ${catalog.tools.length} tools, ${mode}`
}

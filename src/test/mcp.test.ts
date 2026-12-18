import * as assert from "assert"
import * as fs from "fs"
import * as os from "os"
import * as path from "path"
import { describe, it } from "node:test"
import {
	answerWithin,
	describeServer,
	executableIdentity,
	McpToolCatalog,
	mcpServerArgs,
	parseToolCatalog,
	probeIdentityHeld,
} from "../mcpProbe"

/** Two lines from `v mcp tools`, one read-only and one that writes. */
const catalogSample = [
	"v_project_info\ttrue\tDescribe the V project this server is pointed at.",
	"v_symbols\ttrue\tList what a file declares.",
	"v_edit_replace\tfalse\tReplace a range of lines in a file.",
	"v_rename_symbol\tfalse\tRename a symbol across files.",
	"v_format\tfalse\tFormat a file.",
].join("\n")

describe("V MCP server", () => {
	it("reads the tool list a V compiler reports", () => {
		const catalog = parseToolCatalog(catalogSample)
		assert.ok(catalog)
		assert.deepStrictEqual(catalog.tools, [
			"v_project_info",
			"v_symbols",
			"v_edit_replace",
			"v_rename_symbol",
			"v_format",
		])
		// The three that write are the only part of this that can lose work, which is
		// what `--read-only` exists to withhold.
		assert.deepStrictEqual(catalog.writers, ["v_edit_replace", "v_rename_symbol", "v_format"])
	})

	it("recognises a compiler that has no `v mcp`", () => {
		// A compiler without `v mcp` rejects the subcommand and prints nothing, or
		// prints usage text. Neither is a tool list, and mistaking either for one
		// would offer a server that cannot start.
		assert.strictEqual(parseToolCatalog(""), undefined)
		assert.strictEqual(parseToolCatalog("\n\n"), undefined)
		assert.strictEqual(
			parseToolCatalog("Usage:\n  v mcp serve [options]\n       v mcp tools\n"),
			undefined,
		)
		assert.strictEqual(parseToolCatalog("unknown command `mcp`\n"), undefined)
		// The description column is free text, so only the first two columns decide.
		assert.strictEqual(parseToolCatalog("v_check\ttrue"), undefined)
		// CRLF is what the compiler prints on Windows.
		assert.ok(parseToolCatalog(catalogSample.replace(/\n/g, "\r\n")))
	})

	it("passes --root so the server does not guess the project directory", () => {
		assert.deepStrictEqual(mcpServerArgs({ root: "/w/app" }), [
			"mcp",
			"serve",
			"--root",
			"/w/app",
			"--read-only",
		])
		// `--root` stays when writing tools are allowed, or the server would fall back
		// to whatever directory the client launched it from.
		assert.deepStrictEqual(mcpServerArgs({ root: "/w/app", readOnly: false }), [
			"mcp",
			"serve",
			"--root",
			"/w/app",
		])
		assert.deepStrictEqual(mcpServerArgs({ root: "/w/app", instructions: true }), [
			"mcp",
			"serve",
			"--root",
			"/w/app",
			"--read-only",
			"--instructions",
		])
	})

	it("names each folder's server so two of them are told apart", () => {
		const catalog = parseToolCatalog(catalogSample)
		assert.ok(catalog)
		// Two folders are open, so both labels appear in the MCP list at once.
		assert.notStrictEqual(
			describeServer("app", catalog, true),
			describeServer("lib", catalog, true),
		)
		// The mode comes from the flag, not the catalog: the catalog lists every tool
		// the compiler has either way, so a read-only server would otherwise be
		// reported as writable.
		assert.ok(describeServer("app", catalog, true).includes("read-only"))
		assert.ok(describeServer("app", catalog, false).includes("3 tools can write files"))
		// The same compiler reports the same count in both modes, so the label is the
		// only place that says which one is running.
		assert.strictEqual(
			describeServer("app", catalog, true).split(",")[0],
			describeServer("app", catalog, false).split(",")[0],
		)
	})

	it("does not wait for a slow compiler, and reports its answer when it arrives", async () => {
		// A first `v mcp tools` compiles the MCP tool, which takes far longer than
		// the editor should block. The wait ends, but the work is not cancelled:
		// its answer must still reach the caller, or the next attempt restarts it.
		let resolveProbe!: (catalog: McpToolCatalog | undefined) => void
		const probe = new Promise<McpToolCatalog | undefined>((resolve) => {
			resolveProbe = resolve
		})
		const late: McpToolCatalog[] = []
		assert.deepStrictEqual(await answerWithin(probe, 1, (catalog) => late.push(catalog)), {
			waiting: true,
		})
		assert.deepStrictEqual(late, [])
		resolveProbe({ tools: ["v_check"], writers: [] })
		await new Promise((done) => setImmediate(done))
		assert.deepStrictEqual(late, [{ tools: ["v_check"], writers: [] }])
	})

	it("returns a fast answer without a late callback", async () => {
		const catalog = { tools: ["v_check"], writers: [] }
		let late = 0
		assert.deepStrictEqual(await answerWithin(Promise.resolve(catalog), 10_000, () => late++), {
			value: catalog,
			waiting: false,
		})
		assert.strictEqual(late, 0)
	})

	it("treats a quick no as final rather than as still waiting", async () => {
		// A compiler without `v mcp` exits at once. Waiting for a late answer
		// that will never come would keep the folder looking merely slow.
		let late = 0
		assert.deepStrictEqual(
			await answerWithin(Promise.resolve(undefined), 10_000, () => late++),
			{ waiting: false },
		)
		assert.strictEqual(late, 0)
	})

	it("does not pin a probe's answer to a compiler replaced while it ran", () => {
		// A cold probe can compile for minutes; if V is replaced meanwhile, the
		// answer describes the old binary and must not be cached as the new one's.
		const started = { mtimeMs: 1_000, size: 42 }
		assert.strictEqual(probeIdentityHeld(started, { mtimeMs: 1_000, size: 42 }), true)
		assert.strictEqual(probeIdentityHeld(started, { mtimeMs: 2_000, size: 42 }), false)
		assert.strictEqual(probeIdentityHeld(started, { mtimeMs: 1_000, size: 43 }), false)
		// A compiler that vanished, or never statted, pins nothing.
		assert.strictEqual(probeIdentityHeld(started, undefined), false)
		assert.strictEqual(probeIdentityHeld(undefined, started), false)
	})

	it("tells a replaced compiler apart from the one that was probed", () => {
		// The catalog cache is keyed by path, so the identity is what notices
		// an in-place update: the same answer must come back while the file is
		// untouched, and must not once it changes.
		const directory = fs.mkdtempSync(path.join(os.tmpdir(), "vls-mcp-identity-"))
		try {
			const binary = path.join(directory, "v")
			fs.writeFileSync(binary, "compiler v1")
			const probed = executableIdentity(binary)
			assert.ok(probed)
			assert.deepStrictEqual(executableIdentity(binary), probed)
			// New bytes are a new binary even at the same path.
			fs.writeFileSync(binary, "compiler v2, somewhat longer")
			assert.notDeepStrictEqual(executableIdentity(binary), probed)
			// So is a new timestamp at the same size.
			const touched = executableIdentity(binary)
			assert.ok(touched)
			const later = new Date(touched.mtimeMs + 5_000)
			fs.utimesSync(binary, later, later)
			assert.notDeepStrictEqual(executableIdentity(binary), touched)
			// A directory is not an executable: nothing to pin an answer to.
			assert.strictEqual(executableIdentity(directory), undefined)
		} finally {
			fs.rmSync(directory, { recursive: true, force: true })
		}
		// A missing path likewise pins nothing.
		assert.strictEqual(executableIdentity(path.join(directory, "missing")), undefined)
	})
})

import * as assert from "assert"
import * as fs from "fs"
import Module, { createRequire } from "module"
import * as os from "os"
import * as path from "path"
import { it } from "node:test"
import * as vscode from "./fixtures/vscode"

const repositoryRoot = path.resolve(__dirname, "..", "..")
const requireFromRoot = createRequire(path.join(repositoryRoot, "package.json"))

/** A stand-in for every editor API that activation touches but this test does not. */
function inert(): unknown {
	return new Proxy(class {}, {
		get: (target, key) =>
			key === "prototype"
				? target.prototype
				: typeof key === "symbol" || key === "then"
					? undefined
					: inert(),
		apply: () => inert(),
		construct: () => inert() as object,
	})
}

/** The shared editor fixture, with whatever it lacks filled in. */
function completed(fixture: object): object {
	// A prototype, because the bundle copies the own properties of a module but
	// keeps its prototype.
	return Object.create(
		new Proxy(fixture, {
			get: (target, key) => (Reflect.has(target, key) ? Reflect.get(target, key) : inert()),
		}),
	)
}

// `activate` decides the order, so this runs the real one instead of repeating it.
it("shows the managed V from the start of a window", async () => {
	const directory = fs.mkdtempSync(path.join(os.tmpdir(), "vscode-vlang-activation-"))
	const originalPath = process.env.PATH
	const loader = Module as unknown as { _load(request: string, ...rest: unknown[]): unknown }
	const originalLoad = loader._load
	const subscriptions: { dispose?(): unknown }[] = []
	try {
		const bundle = path.join(directory, "extension.js")
		const esbuild = requireFromRoot("esbuild") as typeof import("esbuild")
		esbuild.buildSync({
			entryPoints: [path.join(repositoryRoot, "src", "extension.ts")],
			absWorkingDir: repositoryRoot,
			bundle: true,
			external: ["vscode"],
			platform: "node",
			target: "node24",
			format: "cjs",
			logLevel: "error",
			outfile: bundle,
		})
		const managed = path.join(directory, process.platform === "win32" ? "v.exe" : "v")
		fs.writeFileSync(managed, "")
		fs.chmodSync(managed, 0o755)
		// Without a managed build, this window has no V at all.
		process.env.PATH = path.join(directory, "empty")
		vscode.resetVscode()
		const stub = completed({
			...vscode,
			window: completed({ ...vscode.window, visibleTextEditors: [] }),
			commands: completed(vscode.commands),
			languages: completed(vscode.languages),
			workspace: completed({ ...vscode.workspace, textDocuments: [] }),
		})
		loader._load = function (request, ...rest) {
			return request === "vscode" ? stub : originalLoad.call(this, request, ...rest)
		}
		const extension = requireFromRoot(bundle) as {
			activate(context: unknown): Promise<void>
		}
		await extension.activate({
			subscriptions,
			extensionPath: repositoryRoot,
			globalStorageUri: vscode.Uri.file(path.join(directory, "storage")),
			globalState: {
				get: (key: string, fallback?: unknown) =>
					key === "tools.managed.v" ? managed : fallback,
				update: async () => undefined,
			},
		})
		const bar = vscode.state.statusBarItems.find((item) => item.name === "V compiler")
		assert.strictEqual(bar?.text, `$(check) V: ${path.basename(managed)} (managed)`)
		assert.ok(bar.tooltip?.includes(managed))
	} finally {
		loader._load = originalLoad
		process.env.PATH = originalPath
		for (const subscription of subscriptions) subscription.dispose?.()
		fs.rmSync(directory, { recursive: true, force: true })
	}
})

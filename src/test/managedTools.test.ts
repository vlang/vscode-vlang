import * as assert from "node:assert/strict"
import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import { describe, it } from "node:test"
import type { ExtensionContext } from "vscode"
import { announceManagedTools } from "../managedTools"
import { registerMcpServers } from "../mcp"
import { registerStatusBar } from "../statusBar"
import { ToolManager } from "../toolManager"
import { resetVscode, state, Uri, workspace } from "./fixtures/vscode"

describe("managed installations", () => {
	it("tells the status bar and the MCP definitions about a managed V", async (t) => {
		if (process.platform === "win32") return t.skip("the fake compiler is a shell script")
		resetVscode()
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "vscode-vlang-managed-"))
		const originalPath = process.env.PATH
		process.env.PATH = path.join(root, "empty")
		workspace.workspaceFolders = [{ uri: Uri.file(root), name: "app", index: 0 }] as never
		const values = new Map<string, unknown>()
		const ownerContext = {
			globalStorageUri: Uri.file(path.join(root, "storage")),
			globalState: {
				get: (key: string, fallback?: unknown) => values.get(key) ?? fallback,
				update: async (key: string, value: unknown) => void values.set(key, value),
			},
			subscriptions: [] as { dispose(): void }[],
		}
		const compiler = (name: string) => {
			const file = path.join(ownerContext.globalStorageUri.fsPath, "tools", name, "v")
			fs.mkdirSync(path.dirname(file), { recursive: true })
			fs.writeFileSync(file, '#!/bin/sh\nprintf "v_check\\ttrue\\tCheck a file.\\n"\n')
			fs.chmodSync(file, 0o755)
			return file
		}
		const owner = new ToolManager(ownerContext as unknown as ExtensionContext, async (update) =>
			update(),
		) as unknown as {
			inspect(tool: string): Promise<unknown>
			use(tool: string, executable: string, previous: unknown): Promise<void>
			cleanUp(): Promise<void>
			dispose(): void
		}
		registerStatusBar(ownerContext as unknown as ExtensionContext)
		registerMcpServers(ownerContext as unknown as ExtensionContext)
		const bar = state.statusBarItems[0]
		const provider = state.mcpProviders.get("vCompiler")
		assert.ok(bar && provider)
		let changes = 0
		provider.onDidChangeMcpServerDefinitions(() => changes++)
		const served = async () =>
			(await provider.provideMcpServerDefinitions()).map(({ command }) => command)
		const focus = () => {
			for (const listener of state.windowStateListeners) listener({ focused: true })
		}
		try {
			assert.equal(bar.text, "$(warning) V: not found")
			const first = compiler("v-aaaaaa")
			await owner.use("v", first, await owner.inspect("v"))
			// An automatic setting stays as it is, so no configuration event helps.
			assert.deepEqual(state.updates, [])
			assert.equal(bar.text, "$(check) V: v (managed)")
			assert.ok(bar.tooltip?.startsWith(first))
			assert.equal(changes, 1)
			assert.deepEqual(await served(), [first])

			const second = compiler("v-bbbbbb")
			await owner.use("v", second, await owner.inspect("v"))
			await owner.cleanUp()
			assert.ok(!fs.existsSync(first))
			assert.ok(bar.tooltip?.startsWith(second))
			assert.equal(changes, 2)
			assert.deepEqual(await served(), [second])

			// Another window's update reaches this one when it regains focus.
			const third = compiler("v-cccccc")
			values.set("tools.managed.v", third)
			focus()
			assert.ok(bar.tooltip?.startsWith(third))
			assert.equal(changes, 3)
			focus()
			assert.equal(changes, 3)

			// Nothing listens once the extension is gone.
			owner.dispose()
			for (const subscription of ownerContext.subscriptions) subscription.dispose()
			assert.equal(state.windowStateListeners.size, 0)
			values.set("tools.managed.v", first)
			announceManagedTools()
			assert.ok(bar.tooltip?.startsWith(third))
		} finally {
			owner.dispose()
			for (const subscription of ownerContext.subscriptions) subscription.dispose()
			await owner.cleanUp()
			process.env.PATH = originalPath
			fs.rmSync(root, { recursive: true, force: true })
		}
	})
})

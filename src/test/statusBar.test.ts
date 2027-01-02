import type { ExtensionContext } from "vscode"
import * as assert from "assert"
import * as fs from "fs"
import * as os from "os"
import * as path from "path"
import { describe, it } from "node:test"
import { registerStatusBar, statusBarText } from "../statusBar"
import { resetVscode, state } from "./fixtures/vscode"

/** The bar is the first place a user learns the toolchain does not resolve, which
 * is the failure behind "there is no intellisense". These pin the strings and the
 * click target for every state it can be in.
 */
describe("status bar text", () => {
	it("names the resolved V", () => {
		assert.deepStrictEqual(
			statusBarText({ status: "found", tool: "v", name: "C:\\V\\v.exe" }),
			{
				text: "$(check) V: C:\\V\\v.exe",
				tooltip: "Click for V options.",
				command: "v.tools.checkForUpdates",
			},
		)
	})

	it("keeps the full path of a shortened name in the tooltip", () => {
		const { text, tooltip } = statusBarText({
			status: "found",
			tool: "v",
			name: "v (managed)",
			path: "/storage/tools/v-abc/v",
		})
		assert.strictEqual(text, "$(check) V: v (managed)")
		assert.strictEqual(tooltip, "/storage/tools/v-abc/v\nClick for V options.")
	})

	it("says so when V is missing, and offers the fixing action", () => {
		assert.deepStrictEqual(statusBarText({ status: "missing", tool: "v", name: "" }), {
			text: "$(warning) V: not found",
			tooltip: "V was not found. Click to provide it.",
			command: "v.tools.checkForUpdates",
		})
	})

	it("reports VLS separately, because it can be down while V works", () => {
		assert.strictEqual(
			statusBarText({ status: "found", tool: "vls", name: "vls" }).text,
			"$(check) VLS: vls",
		)
		assert.strictEqual(
			statusBarText({ status: "missing", tool: "vls", name: "" }).text,
			"$(warning) VLS: not found",
		)
	})
})

describe("register status bar", () => {
	it("shows one item for V and disposes it with the extension", () => {
		resetVscode()
		const subscriptions: { dispose(): void }[] = []
		registerStatusBar({ subscriptions } as unknown as ExtensionContext)
		assert.strictEqual(state.statusBarItems.length, 1)
		// The item plus what refreshes it: the bar must follow `v.executablePath`,
		// the managed installation and a refocused window without a reload.
		assert.strictEqual(subscriptions.length, 4)
		assert.ok((state.statusBarItems[0]?.text ?? "").length > 0)
		// The server owns its own item, which reports starting, stopped and
		// not-installed; a second one for VLS would state the path twice.
		assert.strictEqual(state.statusBarItems[0]?.name, "V compiler")
		for (const subscription of subscriptions) subscription.dispose()
		assert.strictEqual(state.windowStateListeners.size, 0)
	})

	it("finds a V installed from a terminal when the window regains focus", () => {
		resetVscode()
		const directory = fs.mkdtempSync(path.join(os.tmpdir(), "vls-status-bar-"))
		const originalPath = process.env.PATH
		const subscriptions: { dispose(): void }[] = []
		try {
			process.env.PATH = directory
			registerStatusBar({ subscriptions } as unknown as ExtensionContext)
			assert.strictEqual(state.statusBarItems[0]?.text, "$(warning) V: not found")
			const executable = path.join(directory, process.platform === "win32" ? "v.exe" : "v")
			fs.writeFileSync(executable, "")
			fs.chmodSync(executable, 0o755)
			for (const listener of state.windowStateListeners) listener({ focused: true })
			assert.strictEqual(state.statusBarItems[0]?.text, `$(check) V: ${executable}`)
		} finally {
			process.env.PATH = originalPath
			for (const subscription of subscriptions) subscription.dispose()
			fs.rmSync(directory, { recursive: true, force: true })
		}
	})
})

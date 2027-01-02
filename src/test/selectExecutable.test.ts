import * as assert from "assert"
import { describe, it } from "node:test"
import * as path from "path"
import * as fs from "fs"
import * as os from "os"
import type { ExtensionContext } from "vscode"
import { initializeManagedTools } from "../managedTools"
import {
	browseEntryLabel,
	executableCandidates,
	registerSelectExecutable,
} from "../selectExecutable"
import { commands, resetVscode, setSetting, state } from "./fixtures/vscode"

/** The picker decides what to offer before a host is involved, so ordering,
 * de-duplication and the empty case are all testable as data.
 */
describe("executable candidates", () => {
	// Built from the filesystem root so `path.isAbsolute` holds on every
	// platform: a hardcoded `C:` drive is only absolute on Windows.
	const onPath = path.join(path.parse(process.cwd()).root, "V", "v.exe")
	const managed = path.join(path.parse(process.cwd()).root, "Users", "me", "v-1.2.3", "v.exe")

	it("puts the current setting first", () => {
		const candidates = executableCandidates({ configured: onPath, onPath, managed })
		assert.deepStrictEqual(
			candidates.map((candidate) => candidate.value),
			[onPath, managed],
		)
		assert.strictEqual(candidates[0]?.label, "Current setting")
		assert.strictEqual(candidates[0]?.description, "What the extension is using now")
	})

	it("offers what PATH has when nothing is configured", () => {
		const candidates = executableCandidates({ configured: "v", onPath, managed: undefined })
		assert.deepStrictEqual(
			candidates.map((candidate) => candidate.value),
			[onPath],
		)
		assert.strictEqual(candidates[0]?.description, "Found on PATH")
	})

	it("offers the managed build when it is the only one", () => {
		const candidates = executableCandidates({
			configured: "v",
			onPath: undefined,
			managed,
		})
		assert.deepStrictEqual(
			candidates.map((candidate) => candidate.value),
			[managed],
		)
		assert.strictEqual(candidates[0]?.description, "Managed by this extension")
	})

	it("says that the build in use is the managed one", () => {
		const candidates = executableCandidates({ configured: managed, onPath, managed })
		assert.deepStrictEqual(candidates, [
			{
				label: "Current setting",
				value: managed,
				description: "What the extension is using now, managed by this extension",
			},
			{ label: "v.exe", value: onPath, description: "Found on PATH" },
		])
	})

	it("does not list the same path twice", () => {
		// The configured value and the PATH hit are the same file here, which is
		// what `v` resolves to. One entry keeps the list honest about how many
		// compilers there actually are.
		const candidates = executableCandidates({ configured: "v", onPath, managed })
		assert.deepStrictEqual(
			candidates.map((candidate) => candidate.value),
			[onPath, managed],
		)
	})

	it("offers only browsing when there is nothing to choose", () => {
		const candidates = executableCandidates({
			configured: "v",
			onPath: undefined,
			managed: undefined,
		})
		assert.strictEqual(candidates.length, 1)
		assert.strictEqual(candidates[0]?.label, browseEntryLabel)
		// An empty value is the sentinel that opens the file dialog.
		assert.strictEqual(candidates[0]?.value, "")
	})
})

describe("select executable command", () => {
	it("stores the automatic value for the managed build and the path for any other", async () => {
		resetVscode()
		const directory = fs.mkdtempSync(path.join(os.tmpdir(), "vls-select-"))
		const executable = (name: string) => {
			const file = path.join(directory, name)
			fs.writeFileSync(file, "")
			fs.chmodSync(file, 0o755)
			return file
		}
		const managed = executable("managed.exe")
		const custom = executable("custom.exe")
		const choose = async (value: string) => {
			state.pick = (items) => items.find((item) => item.value === value)
			await commands.executeCommand("v.selectExecutable")
			return state.settings.get("v.executablePath")
		}
		try {
			initializeManagedTools({ get: <T>() => managed as T })
			registerSelectExecutable({ subscriptions: [] } as unknown as ExtensionContext)
			// The in-use entry of an automatic setting.
			assert.deepStrictEqual(await choose(managed), { value: "v", scope: "workspace" })
			state.pick = (items) => {
				assert.strictEqual(items[0]?.label, "Current setting")
				assert.strictEqual(items[0]?.value, managed)
				return undefined
			}
			await commands.executeCommand("v.selectExecutable")
			// An explicit path leaves the managed build as an alternative.
			setSetting("v.executablePath", custom)
			assert.deepStrictEqual(await choose(managed), { value: "v", scope: "workspace" })
			setSetting("v.executablePath", custom)
			assert.deepStrictEqual(await choose(custom), { value: custom, scope: "workspace" })
			assert.deepStrictEqual(state.errors, [])
		} finally {
			initializeManagedTools(undefined)
			fs.rmSync(directory, { recursive: true, force: true })
		}
	})
})

import * as assert from "assert"
import { promises as fs } from "fs"
import * as os from "os"
import * as path from "path"
import { describe, it } from "node:test"
import { Uri, WorkspaceFolder } from "vscode"
import { initializeManagedTools } from "../managedTools"
import { resolvedVCommandFor, vCommandFor, vSettingFor } from "../vExecutable"
import { resetVscode, setSetting } from "./fixtures/vscode"

/** Every consumer of the V compiler should read it through this one seam, so
 * these pin the precedence it applies: explicit setting, then the managed
 * installation for an automatic one, then the setting kept from the VLS
 * extension.
 */
describe("V executable resolution", () => {
	it("uses the managed installation for an automatic setting", async () => {
		resetVscode()
		const dir = await fs.mkdtemp(path.join(os.tmpdir(), "vls-vexec-"))
		const executable = path.join(dir, process.platform === "win32" ? "v.exe" : "v")
		try {
			await fs.writeFile(executable, "")
			if (process.platform !== "win32") await fs.chmod(executable, 0o755)
			setSetting("v.executablePath", "v")
			initializeManagedTools({ get: () => executable })
			assert.strictEqual(vSettingFor(), executable)
		} finally {
			initializeManagedTools(undefined)
			await fs.rm(dir, { recursive: true, force: true })
		}
	})

	it("keeps an explicit setting over the managed installation", () => {
		resetVscode()
		setSetting("v.executablePath", "C:/custom/v.exe")
		initializeManagedTools({ get: () => "C:/managed/v.exe" })
		try {
			assert.strictEqual(vSettingFor(), "C:/custom/v.exe")
		} finally {
			initializeManagedTools(undefined)
		}
	})

	it("reads the setting kept from the former VLS extension", () => {
		resetVscode()
		initializeManagedTools(undefined)
		setSetting("vls.vCommand", "C:/legacy/v.exe")
		assert.strictEqual(vSettingFor(), "C:/legacy/v.exe")
	})

	it("resolves a folder's command to the executable that exists", async () => {
		resetVscode()
		const dir = await fs.mkdtemp(path.join(os.tmpdir(), "vls-vexec-"))
		const executable = path.join(dir, process.platform === "win32" ? "v.exe" : "v")
		try {
			await fs.writeFile(executable, "")
			if (process.platform !== "win32") await fs.chmod(executable, 0o755)
			setSetting("v.executablePath", executable)
			initializeManagedTools(undefined)
			const folder = {
				uri: Uri.file(dir),
				name: path.basename(dir),
				index: 0,
			} as WorkspaceFolder
			assert.strictEqual(vCommandFor(folder), executable)
			assert.strictEqual(resolvedVCommandFor(folder), executable)
		} finally {
			await fs.rm(dir, { recursive: true, force: true })
		}
	})

	it("reports nothing resolved for a setting that does not exist", () => {
		resetVscode()
		initializeManagedTools(undefined)
		setSetting("v.executablePath", path.join(os.tmpdir(), "vls-missing-v", "v"))
		assert.strictEqual(resolvedVCommandFor(), undefined)
	})
})

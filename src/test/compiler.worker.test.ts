import * as assert from "node:assert/strict"
import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import { afterEach, beforeEach, describe, it } from "node:test"
import { CompilerWorker } from "../compiler/worker"
import type { VCompilerDiagnostic } from "../compiler/parse"
import type * as vscode from "vscode"
import { Uri } from "./fixtures/vscode"

function uri(file: string): vscode.Uri {
	return Uri.file(file) as unknown as vscode.Uri
}

/** A deterministic compiler: every `.v` file containing BAD gets one error. */
function checkContents(target: string): VCompilerDiagnostic[] {
	const files = fs.statSync(target).isDirectory()
		? fs
				.readdirSync(target)
				.filter((name) => name.endsWith(".v"))
				.map((name) => path.join(target, name))
		: [target]
	return files
		.filter((file) => fs.readFileSync(file, "utf8").includes("BAD"))
		.map((file) => ({
			file,
			line: 1,
			col: 1,
			end_line: 1,
			end_col: 2,
			severity: "error",
			message: "bad source",
		}))
}

describe("compiler worker mirror and cache", () => {
	let root = ""
	let workers: CompilerWorker[] = []

	beforeEach(() => {
		root = fs.mkdtempSync(path.join(os.tmpdir(), "vworker-"))
		fs.writeFileSync(path.join(root, "main.v"), "BAD")
		workers = []
	})

	afterEach(() => {
		for (const worker of workers) worker.dispose()
		fs.rmSync(root, { recursive: true, force: true })
	})

	function worker(): CompilerWorker {
		const w = new CompilerWorker({ runCheck: async (target) => checkContents(target) })
		workers.push(w)
		return w
	}

	it("refreshes a closed file from disk after invalidation", async () => {
		const w = worker()
		const fileUri = uri(path.join(root, "main.v"))
		assert.equal((await w.checkFileAsync(fileUri)).length, 1)
		fs.writeFileSync(path.join(root, "main.v"), "OK")
		w.invalidate(fileUri)
		assert.equal((await w.checkFileAsync(fileUri)).length, 0)
	})

	it("drops diagnostics for a deleted source file", async () => {
		const w = worker()
		const fileUri = uri(path.join(root, "main.v"))
		assert.equal((await w.checkFileAsync(fileUri)).length, 1)
		fs.rmSync(path.join(root, "main.v"))
		w.invalidate(fileUri)
		assert.deepEqual(await w.checkFileAsync(fileUri), [])
	})

	it("replaces project diagnostics instead of appending them", async () => {
		const w = worker()
		const rootUri = uri(root)
		assert.equal((await w.checkProjectAsync(rootUri)).length, 1)
		assert.equal((await w.checkProjectAsync(rootUri)).length, 1)
		assert.equal(w.checkProject(rootUri).length, 1)
		fs.writeFileSync(path.join(root, "main.v"), "OK")
		await w.checkProjectAsync(rootUri)
		assert.equal(w.checkProject(rootUri).length, 0)
	})
})

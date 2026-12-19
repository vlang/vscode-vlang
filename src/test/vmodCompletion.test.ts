import * as assert from "node:assert/strict"
import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import { describe, it } from "node:test"
import {
	inDependenciesBlock,
	listInstalledModuleNames,
	VModCompletionProvider,
} from "../vmodCompletion"

function fakeDoc(lines: string[]) {
	return {
		lineAt: (i: number) => ({ text: lines[i] ?? "" }),
	} as unknown as import("vscode").TextDocument & { __pos: unknown }
}

function pos(line: number, character: number) {
	return { line, character } as unknown as import("vscode").Position
}

describe("v.mod dependency completion", () => {
	it("detects cursor inside dependencies list", () => {
		const lines = ["Module {", "\tname: 'x',", "\tdependencies: [", "\t\t'm", "\t]", "}"]
		const doc = fakeDoc(lines)
		assert.equal(inDependenciesBlock(doc as never, pos(3, 4)), true)
	})
	it("rejects field context", () => {
		const lines = ["Module {", "\tna", "}"]
		const doc = fakeDoc(lines)
		assert.equal(inDependenciesBlock(doc as never, pos(1, 3)), false)
	})
	it("suggests the actual lowercase manifest fields", () => {
		const lines = ["Module {", "\tna", "}"]
		const items = new VModCompletionProvider().provideCompletionItems(
			fakeDoc(lines) as never,
			pos(1, 3),
		)
		assert.deepEqual(items.map((item) => String(item.label)).sort(), [
			"dependencies",
			"description",
			"license",
			"name",
			"version",
		])
		assert.ok(items.every((item) => String(item.insertText).endsWith(": ")))
	})
	it("lists installed modules incl. author namespaces", () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vmodules-"))
		try {
			fs.mkdirSync(path.join(dir, "markdown"))
			fs.writeFileSync(path.join(dir, "markdown", "markdown.v"), "module markdown")
			fs.mkdirSync(path.join(dir, "mahdirir", "termkit"), { recursive: true })
			fs.writeFileSync(path.join(dir, "mahdirir", "termkit", "termkit.v"), "module termkit")
			const names = listInstalledModuleNames(dir)
			assert.ok(names.includes("markdown"))
			assert.ok(names.includes("mahdirir.termkit"))
		} finally {
			fs.rmSync(dir, { recursive: true, force: true })
		}
	})
	it("suggests modules inside dependencies", () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vmodules-"))
		try {
			fs.mkdirSync(path.join(dir, "vab"))
			fs.writeFileSync(path.join(dir, "vab", "vab.v"), "module vab")
			const prev = process.env.VMODULES
			process.env.VMODULES = dir
			try {
				const lines = ["Module {", "\tdependencies: ['", "}"]
				const doc = fakeDoc(lines)
				const items = new VModCompletionProvider().provideCompletionItems(
					doc as never,
					pos(1, 18),
				)
				assert.ok(items.some((i) => String(i.label).includes("vab")))
			} finally {
				if (prev === undefined) delete process.env.VMODULES
				else process.env.VMODULES = prev
			}
		} finally {
			fs.rmSync(dir, { recursive: true, force: true })
		}
	})

	it("replaces the existing quoted dependency instead of adding quotes", () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vmodules-"))
		try {
			fs.mkdirSync(path.join(dir, "vab"))
			fs.writeFileSync(path.join(dir, "vab", "vab.v"), "module vab")
			const prev = process.env.VMODULES
			process.env.VMODULES = dir
			try {
				const lines = ["Module {", "\tdependencies: ['vab',", "}"]
				const items = new VModCompletionProvider().provideCompletionItems(
					fakeDoc(lines) as never,
					pos(1, 20),
				)
				const item = items.find((i) => String(i.label).includes("vab"))
				assert.ok(item)
				assert.strictEqual(item.insertText, "vab")
				const range = item.range as import("vscode").Range
				assert.strictEqual(range.start.character, 17)
				assert.strictEqual(range.end.character, 20)
			} finally {
				if (prev === undefined) delete process.env.VMODULES
				else process.env.VMODULES = prev
			}
		} finally {
			fs.rmSync(dir, { recursive: true, force: true })
		}
	})
})

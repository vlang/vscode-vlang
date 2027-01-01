import * as assert from "node:assert/strict"
import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import { afterEach, beforeEach, describe, it } from "node:test"
import { CompilerWorker, resolveCompilerCommand } from "../compiler/worker"
import type { VCompilerDiagnostic } from "../compiler/parse"
import type * as vscode from "vscode"
import { initializeManagedTools, managedToolKey } from "../managedTools"
import {
	Location,
	Position,
	Uri,
	WorkspaceEdit,
	resetVscode,
	setSetting,
	workspace,
} from "./fixtures/vscode"

function uri(file: string): vscode.Uri {
	return Uri.file(file) as unknown as vscode.Uri
}

interface OpenDocumentStub {
	uri: vscode.Uri
	languageId: string
	version: number
	getText(): string
	lineAt(line: number): { text: string }
}

/** An open editor buffer: getText() is the unsaved content, not the disk file. */
function openDocument(file: string, text: string, version = 1): OpenDocumentStub {
	const lines = text.split(/\r?\n/)
	return {
		uri: uri(file),
		languageId: "v",
		version,
		getText: () => text,
		lineAt: (line: number) => ({ text: lines[line] ?? "" }),
	}
}

function setOpenDocuments(...documents: OpenDocumentStub[]): void {
	workspace.textDocuments = documents
}

/** A stand-in V executable that records that it ran, and can print output. */
function fakeCompiler(dir: string, marker: string, output: string[] = []): string {
	const windows = process.platform === "win32"
	const file = path.join(dir, windows ? "fake-v.cmd" : "fake-v")
	const lines = windows
		? ["@echo off", `echo launched> "${marker}"`, ...output, "exit /b 0"]
		: ["#!/bin/sh", `echo launched > "${marker}"`, ...output]
	fs.writeFileSync(file, `${lines.join(windows ? "\r\n" : "\n")}\n`)
	if (!windows) fs.chmodSync(file, 0o755)
	return file
}

function editRanges(edit: vscode.WorkspaceEdit | null, file: string): number[][] {
	assert.ok(edit, "expected a rename edit")
	return (edit as unknown as InstanceType<typeof WorkspaceEdit>)
		.get(Uri.file(file))
		.map((e) => [e.range.start.line, e.range.start.character, e.range.end.character])
}

function referencePositions(refs: vscode.Location[]): number[][] {
	return refs.map((r) => [r.range.start.line, r.range.start.character, r.range.end.character])
}

function diagAt(file: string, message: string): VCompilerDiagnostic {
	return {
		file,
		line: 1,
		col: 1,
		end_line: 1,
		end_col: 2,
		severity: "error",
		message,
	}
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
		resetVscode()
		initializeManagedTools(undefined)
		root = fs.mkdtempSync(path.join(os.tmpdir(), "vworker-"))
		fs.writeFileSync(path.join(root, "main.v"), "BAD")
		workers = []
	})

	afterEach(() => {
		for (const worker of workers) worker.dispose()
		initializeManagedTools(undefined)
		fs.rmSync(root, { recursive: true, force: true })
	})

	function worker(): CompilerWorker {
		const w = new CompilerWorker({ runCheck: async (target) => checkContents(target) })
		workers.push(w)
		return w
	}

	function realWorker(): CompilerWorker {
		const w = new CompilerWorker()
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

	// Finding 4838255474: findWord reads the buffer, but references used to be
	// scanned from disk, so ranges shifted after an unsaved edit.
	it("computes rename ranges from the open buffer, not the saved file", () => {
		const file = path.join(root, "main.v")
		const saved = ["fn target() {}", "fn main() {", "    target()", "}"].join("\n")
		fs.writeFileSync(file, saved)
		setOpenDocuments(openDocument(file, ["// inserted unsaved comment", saved].join("\n")))
		const w = worker()
		const edit = w.rename(
			uri(file),
			new Position(1, 4) as unknown as vscode.Position,
			"renamed",
		)
		assert.deepEqual(editRanges(edit, file), [
			[1, 3, 9],
			[3, 4, 10],
		])
	})

	it("computes reference ranges from the open buffer, not the saved file", () => {
		const file = path.join(root, "main.v")
		const saved = ["fn target() {}", "fn main() {", "    target()", "}"].join("\n")
		fs.writeFileSync(file, saved)
		setOpenDocuments(openDocument(file, ["// inserted unsaved comment", saved].join("\n")))
		const w = worker()
		const refs = w.getReferences(uri(file), new Position(1, 4) as unknown as vscode.Position)
		assert.deepEqual(referencePositions(refs), [
			[1, 3, 9],
			[3, 4, 10],
		])
	})

	it("includes unsaved files that are not on disk in references", () => {
		const file = path.join(root, "fresh.v")
		setOpenDocuments(openDocument(file, "fn target() {}\n"))
		const w = worker()
		const refs = w.getReferences(uri(file), new Position(0, 3) as unknown as vscode.Position)
		assert.deepEqual(referencePositions(refs), [[0, 3, 9]])
	})

	it("merges open buffers with the rest of the project for references", () => {
		const open = path.join(root, "a.v")
		const closed = path.join(root, "b.v")
		fs.writeFileSync(open, "fn target() {}\n")
		fs.writeFileSync(closed, "fn target() {}\n")
		setOpenDocuments(openDocument(open, "fn target() {}\n"))
		const w = worker()
		const refs = w.getReferences(uri(open), new Position(0, 3) as unknown as vscode.Position)
		assert.deepEqual(
			refs.map((r) => path.basename(r.uri.fsPath)),
			["a.v", "b.v"],
		)
	})

	// Finding 4838255487: every textual word match became an edit.
	it("declines rename when two symbols share the word", () => {
		const file = path.join(root, "main.v")
		const text = [
			"fn alpha() {",
			"    value := 1",
			"    println(value)",
			"}",
			"",
			"fn beta() {",
			"    value := 2",
			"    println(value)",
			"}",
		].join("\n")
		fs.writeFileSync(file, text)
		setOpenDocuments(openDocument(file, text))
		const w = worker()
		assert.equal(
			w.rename(uri(file), new Position(1, 4) as unknown as vscode.Position, "renamed"),
			null,
		)
	})

	// Finding 4852807604: a tuple binding is a declaration too. Counting only
	// `value :=` missed `value, other := pair()`, so renaming alpha's value
	// rewrote beta to `other, other := pair()`.
	it("declines rename when a tuple declaration shares the word", () => {
		const file = path.join(root, "main.v")
		const text = [
			"fn pair() (int, int) { return 1, 2 }",
			"fn alpha() {",
			"    value := 3",
			"    println(value)",
			"}",
			"fn beta() {",
			"    value, other := pair()",
			"    println(value + other)",
			"}",
		].join("\n")
		fs.writeFileSync(file, text)
		setOpenDocuments(openDocument(file, text))
		const w = worker()
		assert.equal(
			w.rename(uri(file), new Position(2, 4) as unknown as vscode.Position, "renamed"),
			null,
		)
	})

	it("renames code references but never comments or string contents", () => {
		const file = path.join(root, "main.v")
		const text = [
			"fn main() {",
			"    value := 1",
			"    println(value)",
			"    // value",
			"    println('value')",
			"}",
		].join("\n")
		fs.writeFileSync(file, text)
		setOpenDocuments(openDocument(file, text))
		const w = worker()
		const edit = w.rename(
			uri(file),
			new Position(1, 4) as unknown as vscode.Position,
			"renamed",
		)
		assert.deepEqual(editRanges(edit, file), [
			[1, 4, 9],
			[2, 12, 17],
		])
	})

	// A method parameter was missed because the declaration pattern stopped at
	// the receiver's `)`, so renaming a local also rewrote an unrelated method.
	it("declines rename when a method parameter shares the word", () => {
		const file = path.join(root, "main.v")
		const text = [
			"struct Foo {}",
			"fn alpha() {",
			"    value := 1",
			"    println(value)",
			"}",
			"fn (f Foo) beta(value int) {",
			"    println(value)",
			"}",
		].join("\n")
		fs.writeFileSync(file, text)
		setOpenDocuments(openDocument(file, text))
		const w = worker()
		assert.equal(
			w.rename(uri(file), new Position(2, 4) as unknown as vscode.Position, "renamed"),
			null,
		)
	})

	// Navigation caps its file list at 500; rename needs every file, or a
	// second declaration past the cap is missed and unrelated code is edited.
	it("declines rename when a second declaration is past the navigation cap", () => {
		const main = path.join(root, "main.v")
		const text = "fn alpha() {\n    value := 1\n    println(value)\n}\n"
		fs.writeFileSync(main, text)
		for (let i = 0; i < 600; i++) {
			fs.writeFileSync(path.join(root, `filler${String(i).padStart(3, "0")}.v`), "//\n")
		}
		// Pick the last entry in the actual walk order, not an assumed name.
		const names = fs
			.readdirSync(root)
			.filter((name) => name.endsWith(".v") && name !== "main.v")
		const last = names[names.length - 1] as string
		fs.writeFileSync(
			path.join(root, last),
			"fn alpha() {\n    value := 2\n    println(value)\n}\n",
		)
		setOpenDocuments(openDocument(main, text))
		const w = worker()
		assert.equal(
			w.rename(uri(main), new Position(1, 4) as unknown as vscode.Position, "renamed"),
			null,
		)
	})

	it("renames V's $value shorthand interpolation", () => {
		const file = path.join(root, "main.v")
		const text = ["fn main() {", "    value := 1", "    println('hi $value')", "}"].join("\n")
		fs.writeFileSync(file, text)
		setOpenDocuments(openDocument(file, text))
		const w = worker()
		const edit = w.rename(
			uri(file),
			new Position(1, 4) as unknown as vscode.Position,
			"renamed",
		)
		assert.deepEqual(editRanges(edit, file), [
			[1, 4, 9],
			[2, 17, 22],
		])
	})

	it("declines rename started on a comment occurrence", () => {
		const file = path.join(root, "main.v")
		const text = [
			"fn main() {",
			"    value := 1",
			"    // value",
			"    println(value)",
			"}",
		].join("\n")
		fs.writeFileSync(file, text)
		setOpenDocuments(openDocument(file, text))
		const w = worker()
		assert.equal(
			w.rename(uri(file), new Position(2, 7) as unknown as vscode.Position, "renamed"),
			null,
		)
	})

	it("declines rename when the word is also a member access", () => {
		const file = path.join(root, "main.v")
		const text = [
			"struct Foo {",
			"    value int",
			"}",
			"fn main() {",
			"    value := 1",
			"    println(value)",
			"    f := Foo{}",
			"    println(f.value)",
			"}",
		].join("\n")
		fs.writeFileSync(file, text)
		setOpenDocuments(openDocument(file, text))
		const w = worker()
		assert.equal(
			w.rename(uri(file), new Position(4, 4) as unknown as vscode.Position, "renamed"),
			null,
		)
	})

	// Finding 4838255497: checking one file excluded its module siblings.
	it("checks the containing module so sibling declarations resolve", async () => {
		const main = path.join(root, "main.v")
		const helper = path.join(root, "helper.v")
		fs.writeFileSync(main, "fn main() {\n\thelper()\n}\n")
		fs.writeFileSync(helper, "fn helper() {}\n")
		const targets: string[] = []
		const w = new CompilerWorker({
			runCheck: async (target) => {
				targets.push(target)
				if (fs.statSync(target).isDirectory()) return []
				return [diagAt(target, "unknown function: helper")]
			},
		})
		workers.push(w)
		assert.deepEqual(await w.checkFileAsync(uri(main)), [])
		assert.ok(
			targets.some((t) => fs.statSync(t).isDirectory()),
			`expected a module directory check, got ${targets.join(", ")}`,
		)
	})

	it("keeps sibling diagnostics out of the requested document", async () => {
		const main = path.join(root, "main.v")
		const helper = path.join(root, "helper.v")
		fs.writeFileSync(main, "fn main() {}\n")
		fs.writeFileSync(helper, "BAD\n")
		const w = worker()
		assert.deepEqual(await w.checkFileAsync(uri(main)), [])
		assert.equal((await w.checkFileAsync(uri(helper))).length, 1)
	})

	it("checks unsaved sibling buffers in the module", async () => {
		const main = path.join(root, "main.v")
		const helper = path.join(root, "helper.v")
		fs.writeFileSync(main, "fn main() {\n\thelper()\n}\n")
		fs.writeFileSync(helper, "fn helper() {}\n")
		setOpenDocuments(openDocument(helper, "fn helper() {\n\tmissing()\n}\n"))
		const seen: string[] = []
		const w = new CompilerWorker({
			runCheck: async (target) => {
				const files = fs.statSync(target).isDirectory()
					? fs.readdirSync(target).map((name) => path.join(target, name))
					: [target]
				for (const file of files) seen.push(fs.readFileSync(file, "utf8"))
				return []
			},
		})
		workers.push(w)
		await w.checkFileAsync(uri(main))
		assert.ok(
			seen.some((text) => text.includes("missing")),
			"the unsaved sibling buffer never reached the compiler mirror",
		)
	})

	it("declines a rename whose document changed while ranges were computed", () => {
		const file = path.join(root, "main.v")
		const text = "fn main() {\n    value := 1\n    println(value)\n}\n"
		fs.writeFileSync(file, text)
		const doc = openDocument(file, text)
		const original = doc.getText.bind(doc)
		doc.getText = () => {
			doc.version = 2
			return original()
		}
		setOpenDocuments(doc)
		const w = worker()
		assert.equal(
			w.rename(uri(file), new Position(1, 4) as unknown as vscode.Position, "renamed"),
			null,
		)
	})

	it("renames interpolated references inside strings", () => {
		const file = path.join(root, "main.v")
		const text = ["fn main() {", "    value := 1", "    println('${value}')", "}"].join("\n")
		fs.writeFileSync(file, text)
		setOpenDocuments(openDocument(file, text))
		const w = worker()
		const edit = w.rename(
			uri(file),
			new Position(1, 4) as unknown as vscode.Position,
			"renamed",
		)
		assert.deepEqual(editRanges(edit, file), [
			[1, 4, 9],
			[2, 15, 20],
		])
	})

	// Finding 4838255506: raw v.executablePath bypassed the managed tool.
	it("resolves the managed compiler ahead of PATH for the default setting", () => {
		const marker = path.join(root, "resolver.txt")
		const script = fakeCompiler(root, marker)
		initializeManagedTools({
			get: (key: string) => (key === managedToolKey("v") ? script : undefined),
		})
		setSetting("v.executablePath", "v")
		assert.equal(resolveCompilerCommand(root), script)
	})

	it("keeps an explicit compiler setting over the managed tool", () => {
		const marker = path.join(root, "resolver.txt")
		const managed = fakeCompiler(root, marker)
		const explicit = path.join(
			root,
			process.platform === "win32" ? "explicit-v.exe" : "explicit-v",
		)
		fs.writeFileSync(explicit, "")
		if (process.platform !== "win32") fs.chmodSync(explicit, 0o755)
		initializeManagedTools({
			get: (key: string) => (key === managedToolKey("v") ? managed : undefined),
		})
		setSetting("v.executablePath", explicit)
		assert.equal(resolveCompilerCommand(root), explicit)
	})

	it("launches the managed compiler for fallback checks", async () => {
		const marker = path.join(root, "check-launched.txt")
		const script = fakeCompiler(root, marker)
		initializeManagedTools({
			get: (key: string) => (key === managedToolKey("v") ? script : undefined),
		})
		setSetting("v.executablePath", "v")
		const file = path.join(root, "main.v")
		fs.writeFileSync(file, "fn main() {}\n")
		await realWorker().checkFileAsync(uri(file))
		assert.equal(fs.existsSync(marker), true, "the managed compiler was not launched")
	})

	it("prunes deleted source files when reusing a mirror", async () => {
		const helper = path.join(root, "helper.v")
		fs.writeFileSync(helper, "BAD")
		const mirrored: string[][] = []
		const w = new CompilerWorker({
			runCheck: async (target) => {
				mirrored.push(fs.readdirSync(target))
				return checkContents(target)
			},
		})
		workers.push(w)
		await w.checkFileAsync(uri(path.join(root, "main.v")))
		fs.rmSync(helper)
		await w.checkFileAsync(uri(path.join(root, "main.v")))
		assert.equal(
			mirrored[1]?.includes("helper.v"),
			false,
			"a deleted sibling must not survive in the reused mirror",
		)
	})

	it("coalesces simultaneous first mirror creations without leaking mirrors", async () => {
		const mirrorParent = fs.mkdtempSync(path.join(os.tmpdir(), "vmirror-parent-"))
		try {
			fs.writeFileSync(path.join(root, "a.v"), "fn a() {}\n")
			fs.writeFileSync(path.join(root, "b.v"), "fn b() {}\n")
			const w = new CompilerWorker({
				runCheck: async () => [],
				mirrorParent,
			})
			workers.push(w)
			await Promise.all([
				w.checkFileAsync(uri(path.join(root, "a.v"))),
				w.checkFileAsync(uri(path.join(root, "b.v"))),
				w.checkProjectAsync(uri(root)),
			])
			assert.equal(
				fs.readdirSync(mirrorParent).length,
				1,
				"concurrent first checks must share one mirror and leave no orphans",
			)
		} finally {
			fs.rmSync(mirrorParent, { recursive: true, force: true })
		}
	})

	it("launches the managed compiler for v where", async () => {
		const marker = path.join(root, "where-launched.txt")
		const script = fakeCompiler(root, marker, ["echo main.v:1: fn target"])
		initializeManagedTools({
			get: (key: string) => (key === managedToolKey("v") ? script : undefined),
		})
		setSetting("v.executablePath", "v")
		const file = path.join(root, "main.v")
		fs.writeFileSync(file, "fn target() {}\n")
		setOpenDocuments(openDocument(file, "fn target() {}\n"))
		const location = await realWorker().getDefinitionAsync(
			uri(file),
			new Position(0, 3) as unknown as vscode.Position,
		)
		assert.ok(location instanceof Location)
		assert.equal(fs.existsSync(marker), true, "the managed compiler was not launched")
	})
})

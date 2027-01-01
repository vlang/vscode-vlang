import * as assert from "assert"
import * as fs from "fs"
import * as os from "os"
import * as path from "path"
import { describe, it } from "node:test"
import type * as vscode from "vscode"
import {
	cInteropDiagnostics,
	CIncludeDefinitionProvider,
	resolveIncludePath,
} from "../cInteropProvider"
import { Position, Uri } from "./fixtures/vscode"
import {
	c2vExecutable,
	c2vNotInstalledMessage,
	cOutputArgs,
	cOutputFileName,
	isCFileName,
	vOutputFileName,
} from "../cInterop"

describe("V and C interop", () => {
	it("derives the C output name from the V source name", () => {
		// The C lands beside the source, which is the spelling `v -o h.c hello.v` uses.
		assert.strictEqual(cOutputFileName("hello.v"), "hello.c")
		assert.strictEqual(cOutputFileName("/w/app/src/main.v"), "/w/app/src/main.c")
		assert.strictEqual(cOutputFileName("/w/app/deploy.vsh"), "/w/app/deploy.c")
		assert.strictEqual(cOutputFileName("no_extension"), "no_extension.c")
	})

	it("builds the C-output arguments with an explicit source file", () => {
		// V compiles files, not stdin: `v -o -` with no input file fails outright.
		assert.deepStrictEqual(cOutputArgs("hello.v"), ["-o", "-", "hello.v"])
		assert.deepStrictEqual(cOutputArgs("/w/app/src/main.v"), ["-o", "-", "/w/app/src/main.v"])
	})

	it("names the V file c2v writes for a C source", () => {
		assert.strictEqual(vOutputFileName("hello.c"), "hello.v")
		assert.strictEqual(vOutputFileName("/w/app/src/main.c"), "/w/app/src/main.v")
		assert.strictEqual(vOutputFileName("no_extension"), "no_extension.v")
	})

	it("gates the c2v command on a C source file", () => {
		assert.ok(isCFileName("hello.c"))
		assert.ok(isCFileName("/w/app/src/MAIN.C"))
		assert.ok(!isCFileName("hello.v"))
		assert.ok(!isCFileName("header.h"))
		assert.ok(!isCFileName("main.cc"))
	})

	it("names the exact install commands when c2v is missing", () => {
		// A message that does not name the commands leaves the user to go and find them.
		assert.ok(c2vNotInstalledMessage.includes("v install --git https://github.com/vlang/c2v"))
		assert.ok(c2vNotInstalledMessage.includes("v -g ~/.vmodules/c2v/"))
	})

	it("finds a built c2v through VMODULES or an explicit directory", () => {
		const temporaryRoot = fs.mkdtempSync(path.join(os.tmpdir(), "vscode-vlang-c2v-"))
		const executableName = process.platform === "win32" ? "c2v.exe" : "c2v"
		try {
			// `v install` leaves a cloned tree with no executable, which is not usable.
			fs.mkdirSync(path.join(temporaryRoot, "c2v"))
			assert.strictEqual(c2vExecutable(temporaryRoot), undefined)

			fs.writeFileSync(path.join(temporaryRoot, "c2v", executableName), "")
			// The executable bit is what `isExecutable` checks on POSIX:
			// without it the file is data, not a binary.
			fs.chmodSync(path.join(temporaryRoot, "c2v", executableName), 0o755)
			const expected = path.join(temporaryRoot, "c2v", executableName)
			assert.strictEqual(c2vExecutable(temporaryRoot), expected)

			const previous = process.env.VMODULES
			process.env.VMODULES = temporaryRoot
			try {
				assert.strictEqual(c2vExecutable(), expected)
			} finally {
				if (previous === undefined) {
					delete process.env.VMODULES
				} else {
					process.env.VMODULES = previous
				}
			}
		} finally {
			fs.rmSync(temporaryRoot, { recursive: true, force: true })
		}
	})
})

describe("C interop compiler expression paths", () => {
	it("resolves @VMODROOT against the module root for diagnostics and navigation", () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "vscode-vlang-vmodroot-"))
		try {
			fs.writeFileSync(path.join(root, "v.mod"), "name: 'demo'")
			fs.mkdirSync(path.join(root, "include"))
			fs.writeFileSync(path.join(root, "include", "sokol.h"), "// header")
			const file = path.join(root, "src", "main.v")
			const line = '#include "@VMODROOT/include/sokol.h"'
			const uri = Uri.file(file)
			const doc = {
				uri,
				languageId: "v",
				getText: () => line,
				lineAt: () => ({ text: line }),
			} as unknown as vscode.TextDocument
			assert.deepStrictEqual(
				resolveIncludePath(uri as unknown as vscode.Uri, "@VMODROOT/include/sokol.h"),
				path.join(root, "include", "sokol.h"),
			)
			assert.deepStrictEqual(cInteropDiagnostics(doc), [])
			const location = new CIncludeDefinitionProvider().provideDefinition(
				doc,
				new Position(0, line.indexOf("sokol.h")) as unknown as vscode.Position,
			)
			assert.strictEqual(location?.uri.fsPath, path.join(root, "include", "sokol.h"))
		} finally {
			fs.rmSync(root, { recursive: true, force: true })
		}
	})

	it("does not warn about unresolved compiler expressions", () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "vscode-vlang-expr-"))
		try {
			const file = path.join(root, "main.v")
			const line = '#include "@VROOT/some/generated.h"'
			const doc = {
				uri: Uri.file(file),
				languageId: "v",
				getText: () => line,
			} as unknown as vscode.TextDocument
			assert.deepStrictEqual(cInteropDiagnostics(doc), [])
		} finally {
			fs.rmSync(root, { recursive: true, force: true })
		}
	})

	it("resolves quoted includes through #flag -I paths from other module sources", () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "vscode-vlang-flags-"))
		try {
			fs.writeFileSync(path.join(root, "v.mod"), "name: 'demo'")
			fs.mkdirSync(path.join(root, "third_party"))
			fs.writeFileSync(path.join(root, "third_party", "lib.h"), "// header")
			fs.writeFileSync(path.join(root, "flags.v"), '#flag linux -I "@VMODROOT/third_party"\n')
			const dir = path.join(root, "src")
			fs.mkdirSync(dir)
			const file = path.join(dir, "main.v")
			const line = '#include "lib.h"'
			const doc = {
				uri: Uri.file(file),
				languageId: "v",
				getText: () => line,
				lineAt: () => ({ text: line }),
			} as unknown as vscode.TextDocument
			assert.deepStrictEqual(cInteropDiagnostics(doc), [])
			const location = new CIncludeDefinitionProvider().provideDefinition(
				doc,
				new Position(0, line.indexOf("lib.h")) as unknown as vscode.Position,
			)
			assert.strictEqual(location?.uri.fsPath, path.join(root, "third_party", "lib.h"))
		} finally {
			fs.rmSync(root, { recursive: true, force: true })
		}
	})

	it("resolves quoted includes through #flag -I<path> and compiler include dirs", () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "vscode-vlang-i-"))
		const extra = path.join(root, "extra")
		const compilerDir = path.join(root, "cinc")
		fs.mkdirSync(extra)
		fs.mkdirSync(compilerDir)
		fs.writeFileSync(path.join(extra, "attached.h"), "// attached")
		fs.writeFileSync(path.join(compilerDir, "system.h"), "// system")
		const previous = process.env.C_INCLUDE_PATH
		process.env.C_INCLUDE_PATH = compilerDir
		try {
			const file = path.join(root, "main.v")
			const text = `#flag linux -I${extra}\n#include "attached.h"\n#include "system.h"\n`
			const lines = text.split("\n")
			const doc = {
				uri: Uri.file(file),
				languageId: "v",
				getText: () => text,
				lineAt: (line: number) => ({ text: lines[line] ?? "" }),
			} as unknown as vscode.TextDocument
			assert.deepStrictEqual(cInteropDiagnostics(doc), [])
			const provider = new CIncludeDefinitionProvider()
			assert.strictEqual(
				provider.provideDefinition(
					doc,
					new Position(1, lines[1]!.indexOf("attached.h")) as unknown as vscode.Position,
				)?.uri.fsPath,
				path.join(extra, "attached.h"),
			)
			assert.strictEqual(
				provider.provideDefinition(
					doc,
					new Position(2, lines[2]!.indexOf("system.h")) as unknown as vscode.Position,
				)?.uri.fsPath,
				path.join(compilerDir, "system.h"),
			)
		} finally {
			if (previous === undefined) delete process.env.C_INCLUDE_PATH
			else process.env.C_INCLUDE_PATH = previous
			fs.rmSync(root, { recursive: true, force: true })
		}
	})
})

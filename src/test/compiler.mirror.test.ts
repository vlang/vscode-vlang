import * as assert from "node:assert/strict"
import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import { afterEach, beforeEach, describe, it } from "node:test"
import {
	createMirror,
	createMirrorAsync,
	isInsidePath,
	removeMirror,
	writeBufferToMirror,
	isIgnored,
} from "../compiler/mirror"

describe("compiler mirror", () => {
	let src = ""
	let mirror = ""
	beforeEach(() => {
		src = fs.mkdtempSync(path.join(os.tmpdir(), "vsrc-"))
		fs.writeFileSync(path.join(src, "main.v"), "module main")
		fs.mkdirSync(path.join(src, ".git"))
		fs.mkdirSync(path.join(src, "node_modules"))
	})
	afterEach(() => {
		removeMirror(src)
		if (mirror) removeMirror(mirror)
	})
	it("ignores .git and node_modules", () => {
		mirror = createMirror(src)
		assert.ok(fs.existsSync(path.join(mirror, "main.v")))
		assert.ok(!fs.existsSync(path.join(mirror, ".git")))
		assert.ok(!fs.existsSync(path.join(mirror, "node_modules")))
	})
	it("writes buffer to mirror", () => {
		mirror = createMirror(src)
		writeBufferToMirror(mirror, "main.v", "changed")
		assert.equal(fs.readFileSync(path.join(mirror, "main.v"), "utf8"), "changed")
	})
	it("isIgnored", () => {
		assert.equal(isIgnored(".git"), true)
		assert.equal(isIgnored("src"), false)
	})

	it("never copies the mirror into itself when it lives in the source tree", async () => {
		// A loose file under the temp root makes the mirror a child of the very
		// directory being copied. Both builders must exclude that destination.
		mirror = createMirror(src, src)
		const nested = fs.readdirSync(mirror).filter((n) => n.startsWith("vscode-vlang-mirror-"))
		assert.deepEqual(nested, [])
		assert.equal(fs.readFileSync(path.join(mirror, "main.v"), "utf8"), "module main")
		removeMirror(mirror)
		mirror = await createMirrorAsync(src, src)
		assert.deepEqual(
			fs.readdirSync(mirror).filter((n) => n.startsWith("vscode-vlang-mirror-")),
			[],
		)
	})

	it("skips unrelated files and copies compiler inputs asynchronously", async () => {
		fs.writeFileSync(path.join(src, "big.bin"), Buffer.alloc(4 * 1024 * 1024 + 1))
		fs.mkdirSync(path.join(src, "mod"))
		fs.writeFileSync(path.join(src, "mod", "lib.v"), "module lib")
		mirror = await createMirrorAsync(src)
		assert.ok(fs.existsSync(path.join(mirror, "main.v")))
		assert.ok(fs.existsSync(path.join(mirror, "mod", "lib.v")))
		assert.equal(fs.existsSync(path.join(mirror, "big.bin")), false)
	})

	it("recognizes nested paths", () => {
		assert.equal(isInsidePath(path.join(src, ".git", "x"), src), true)
		assert.equal(isInsidePath(`${src}-other`, src), false)
	})
})

import * as assert from "node:assert/strict"
import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import { afterEach, beforeEach, describe, it } from "node:test"
import { createMirror, removeMirror, writeBufferToMirror, isIgnored } from "../compiler/mirror"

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
})

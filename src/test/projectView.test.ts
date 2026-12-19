import * as assert from "node:assert/strict"
import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import { describe, it } from "node:test"
import { depVersion, parseVModInfo, resolveDepDir } from "../projectView"

describe("v.mod project info", () => {
	it("parses name, version, description and dependencies", () => {
		const info = parseVModInfo(`Module {
	name: 'myapp',
	version: '1.2.0',
	description: 'demo app',
	dependencies: ['markdown', 'mahdirir.termkit']
}`)
		assert.equal(info.name, "myapp")
		assert.equal(info.version, "1.2.0")
		assert.equal(info.description, "demo app")
		assert.deepEqual(info.dependencies, ["markdown", "mahdirir.termkit"])
	})
	it("resolves plain and namespaced deps", () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vmodules-"))
		try {
			fs.mkdirSync(path.join(dir, "markdown"))
			fs.mkdirSync(path.join(dir, "mahdirir", "termkit"), { recursive: true })
			assert.equal(resolveDepDir("markdown", dir), path.join(dir, "markdown"))
			assert.equal(
				resolveDepDir("mahdirir.termkit", dir),
				path.join(dir, "mahdirir", "termkit"),
			)
			assert.equal(resolveDepDir("missing", dir), undefined)
		} finally {
			fs.rmSync(dir, { recursive: true, force: true })
		}
	})
	it("reads dep version from its v.mod", () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vmod-"))
		try {
			fs.writeFileSync(
				path.join(dir, "v.mod"),
				"Module {\n\tname: 'x',\n\tversion: '0.3.0'\n}",
			)
			assert.equal(depVersion(dir), "0.3.0")
			assert.equal(depVersion(path.join(dir, "nope")), "")
		} finally {
			fs.rmSync(dir, { recursive: true, force: true })
		}
	})
})

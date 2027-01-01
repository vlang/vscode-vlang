import * as assert from "node:assert/strict"
import { describe, it } from "node:test"
import { validateVMod } from "../vmodValidation"

describe("v.mod validation", () => {
	it("flags unknown fields", () => {
		const r = validateVMod("name: foo\nBadField: x\n")
		assert.ok(r.some((d) => d.message.includes("Unknown")))
	})
	it("flags invalid version", () => {
		const r = validateVMod("name: foo\nversion: not-a-version\n")
		assert.ok(r.some((d) => d.message.includes("Invalid version")))
	})
	it("accepts valid", () => {
		const r = validateVMod("name: foo\nversion: 1.2.3\n")
		assert.equal(r.length, 0)
	})
	it("accepts the compiler's manifest fields", () => {
		const r = validateVMod(
			[
				"name: demo",
				"base_url: 'https://example.com'",
				"repo_url: 'https://github.com/x/demo'",
				"repo_branch: 'main'",
				"backend: c",
				"require_vprod: false",
				"value_semantics: true",
				"catalog: {}",
				"workspaces: []",
			].join("\n"),
		)
		assert.deepEqual(r, [])
	})
})

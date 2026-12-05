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
})

import * as assert from "node:assert/strict"
import { describe, it } from "node:test"
import { parseFailedAssert, parsePanicMessage } from "../testDiscovery"

describe("panic/assert parsing", () => {
	it("parses panic message", () => {
		const out = "V panic: boom\n   at: foo.v:4"
		assert.equal(parsePanicMessage(out), "V panic: boom")
	})
	it("parses failed assert left/right", () => {
		const msg =
			"   > assert a == b\n     Left value (len: 1): `5`\n    Right value (len: 1): `7`"
		const r = parseFailedAssert(msg)
		assert.deepEqual(r, { left: "5", right: "7" })
	})
	it("returns undefined when no left/right", () => {
		assert.equal(parseFailedAssert("boom"), undefined)
	})
})

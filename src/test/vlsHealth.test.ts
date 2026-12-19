import * as assert from "node:assert/strict"
import { describe, it } from "node:test"
import { VlsHealthMonitor } from "../vlsHealth"

describe("VLS health monitor", () => {
	it("overrides to compiler after repeated crashes", () => {
		let notified = ""
		const m = new VlsHealthMonitor((msg) => (notified = msg))
		m.recordCrash()
		assert.equal(m.isOverridden(), false)
		m.recordCrash()
		assert.equal(m.isOverridden(), true)
		assert.ok(notified.includes("fallback"))
	})
	it("clears override", () => {
		const m = new VlsHealthMonitor(() => {})
		m.recordCrash()
		m.recordCrash()
		m.clearOverride()
		assert.equal(m.isOverridden(), false)
	})
})

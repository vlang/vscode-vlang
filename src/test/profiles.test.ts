import * as assert from "node:assert/strict"
import { describe, it } from "node:test"
import { applyProfileFlags, resolveProfile } from "../profiles"
import { resetVscode, setSetting } from "./fixtures/vscode"

describe("profiles", () => {
	it("applies profile flags", () => {
		resetVscode()
		setSetting("v.profiles", { debug: { flags: ["-g"] }, release: { flags: ["-prod"] } })
		setSetting("v.buildProfile", "release")
		const out = applyProfileFlags(["run"])
		assert.deepEqual(out, ["run", "-prod"])
	})
	it("resolveProfile returns debug by default", () => {
		resetVscode()
		setSetting("v.profiles", { debug: { flags: ["-g"] } })
		const p = resolveProfile()
		assert.deepEqual(p.flags, ["-g"])
	})
})

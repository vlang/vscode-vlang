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
		assert.deepEqual(out, ["-prod", "run"])
	})
	it("puts profile flags before the subcommand and target", () => {
		resetVscode()
		setSetting("v.profiles", { debug: { flags: ["-g"] }, release: { flags: ["-prod"] } })
		setSetting("v.buildProfile", "debug")
		assert.deepEqual(applyProfileFlags(["-nocolor", "test", "."]), [
			"-g",
			"-nocolor",
			"test",
			".",
		])
		setSetting("v.buildProfile", "release")
		assert.deepEqual(applyProfileFlags(["-nocolor", "test", "."]), [
			"-prod",
			"-nocolor",
			"test",
			".",
		])
	})
	it("resolveProfile returns debug by default", () => {
		resetVscode()
		setSetting("v.profiles", { debug: { flags: ["-g"] } })
		const p = resolveProfile()
		assert.deepEqual(p.flags, ["-g"])
	})
})

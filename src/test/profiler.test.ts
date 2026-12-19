import * as assert from "node:assert/strict"
import { describe, it } from "node:test"
import { parseShowTimings } from "../profiler"

describe("V show-timings parser", () => {
	it("accepts whitespace-separated compiler stages", () => {
		const output = [
			"=== V compiler benchmark ===",
			"  parse .v        12.5 ms",
			"  check            3.25 ms",
			"  cgen             7 ms",
			"  total           22.75 ms",
		].join("\n")
		assert.deepEqual(parseShowTimings(output), [
			{ name: "total", selfMs: 22.75, totalMs: 22.75 },
			{ name: "parse .v", selfMs: 12.5, totalMs: 12.5 },
			{ name: "cgen", selfMs: 7, totalMs: 7 },
			{ name: "check", selfMs: 3.25, totalMs: 3.25 },
		])
	})

	it("still reads the older colon-separated form", () => {
		assert.deepEqual(parseShowTimings("check: 4.5 ms\n"), [
			{ name: "check", selfMs: 4.5, totalMs: 4.5 },
		])
	})

	it("ignores lines that are not timings", () => {
		assert.deepEqual(parseShowTimings("v : banner\nno number here ms\n  > expanded\n\n"), [])
	})
})

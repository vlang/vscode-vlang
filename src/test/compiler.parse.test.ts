import * as assert from "node:assert/strict"
import { beforeEach, describe, it } from "node:test"
import { parseJsonErrors, toVscodeDiagnostic, normalizeMessage } from "../compiler/parse"
import { DiagnosticSeverity, resetVscode } from "./fixtures/vscode"

describe("compiler parse", () => {
	beforeEach(() => resetVscode())
	it("parses NDJSON diagnostics", () => {
		const out =
			'{"file":"main.v","line":5,"col":13,"end_line":5,"end_col":20,"severity":"error","message":"bad"}\n'
		const r = parseJsonErrors(out, "C:/tmp")
		assert.equal(r.length, 1)
		assert.equal(r[0]?.file, "main.v")
		assert.equal(r[0]?.line, 5)
		assert.equal(r[0]?.severity, "error")
	})
	it("skips non-json lines", () => {
		const out = "some banner\n{not json}\n"
		const r = parseJsonErrors(out, "C:/tmp")
		assert.equal(r.length, 0)
	})
	it("treats V's notice severity as informational, not an error", () => {
		const { diagnostic } = toVscodeDiagnostic(
			{
				file: "main.v",
				line: 1,
				col: 1,
				end_line: 1,
				end_col: 2,
				severity: "notice",
				message: "all good",
			},
			"C:/tmp",
		)
		assert.equal(diagnostic.severity, DiagnosticSeverity.Information)
	})

	it("normalizes messages", () => {
		assert.equal(normalizeMessage("a  B\nc"), "a b c")
	})
	it("converts to vscode diagnostic", () => {
		const d = {
			file: "main.v",
			line: 5,
			col: 13,
			end_line: 5,
			end_col: 20,
			severity: "error",
			message: "bad",
		}
		const { diagnostic } = toVscodeDiagnostic(d, "C:/tmp")
		assert.equal(diagnostic.message, "bad")
		assert.equal(diagnostic.source, "v")
		assert.equal(diagnostic.range.start.line, 4)
	})
})

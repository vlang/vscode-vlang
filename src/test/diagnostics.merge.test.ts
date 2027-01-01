import * as assert from "node:assert/strict"
import { describe, it } from "node:test"
import * as vscode from "vscode"
import { dedupeDiagnostics } from "../diagnosticsMerge"
import { resetVscode } from "./fixtures/vscode"

describe("diagnostics merge", () => {
	it("dedupes identical range+message+severity preferring compiler", () => {
		resetVscode()
		const range = new vscode.Range(0, 0, 0, 5)
		const d1 = new vscode.Diagnostic(range, "bad thing", vscode.DiagnosticSeverity.Error)
		const d2 = new vscode.Diagnostic(range, "bad thing", vscode.DiagnosticSeverity.Error)
		const out = dedupeDiagnostics([
			{ diagnostic: d1, source: "vls" },
			{ diagnostic: d2, source: "v" },
		])
		assert.equal(out.length, 1)
		assert.equal(out[0]?.source, "v")
	})
	it("keeps distinct messages", () => {
		resetVscode()
		const range = new vscode.Range(0, 0, 0, 5)
		const d1 = new vscode.Diagnostic(range, "a", vscode.DiagnosticSeverity.Error)
		const d2 = new vscode.Diagnostic(range, "b", vscode.DiagnosticSeverity.Error)
		const out = dedupeDiagnostics([
			{ diagnostic: d1, source: "v" },
			{ diagnostic: d2, source: "vls" },
		])
		assert.equal(out.length, 2)
	})
})

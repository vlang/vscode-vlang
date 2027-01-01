import * as vscode from "vscode"
import { normalizeMessage } from "./compiler/parse"

export interface TaggedDiagnostic {
	diagnostic: vscode.Diagnostic
	source: "v" | "vls"
}

/** De-duplicate diagnostics by (range, normalized message, severity). Prefer compiler for syntax/type errors. */
export function dedupeDiagnostics(items: TaggedDiagnostic[]): vscode.Diagnostic[] {
	const seen = new Map<string, TaggedDiagnostic>()
	for (const item of items) {
		const key = `${item.diagnostic.range.start.line}:${item.diagnostic.range.start.character}-${item.diagnostic.range.end.line}:${item.diagnostic.range.end.character}|${normalizeMessage(item.diagnostic.message)}|${item.diagnostic.severity}`
		const existing = seen.get(key)
		if (!existing) {
			seen.set(key, item)
			continue
		}
		// Prefer compiler ("v") over vls for same key.
		if (item.source === "v" && existing.source === "vls") {
			seen.set(key, item)
		}
	}
	const out: vscode.Diagnostic[] = []
	for (const item of seen.values()) {
		const d = item.diagnostic
		d.source = item.source === "v" ? "v" : "vls"
		out.push(d)
	}
	return out
}

import * as vscode from "vscode"

export interface VCompilerDiagnostic {
	file: string
	line: number
	col: number
	end_line: number
	end_col: number
	severity: "error" | "warning" | "note" | string
	message: string
}

export interface ParsedDiagnostic {
	uri: vscode.Uri
	diagnostic: vscode.Diagnostic
	raw: VCompilerDiagnostic
}

/** Parse the NDJSON stream emitted by `v -check -json-errors`. */
export function parseJsonErrors(output: string, _baseDir: string): VCompilerDiagnostic[] {
	const results: VCompilerDiagnostic[] = []
	for (const line of output.split(/\r?\n/)) {
		const trimmed = line.trim()
		if (!trimmed) continue
		// Some V builds emit a leading "v : " prefix when invoked through wrappers.
		const jsonStart = trimmed.indexOf("{")
		if (jsonStart < 0) continue
		const candidate = trimmed.slice(jsonStart)
		try {
			const obj = JSON.parse(candidate) as Partial<VCompilerDiagnostic>
			if (typeof obj.file === "string" && typeof obj.line === "number") {
				results.push({
					file: obj.file,
					line: obj.line,
					col: obj.col ?? 1,
					end_line: obj.end_line ?? obj.line,
					end_col: obj.end_col ?? obj.col ?? 1,
					severity: obj.severity ?? "error",
					message: obj.message ?? "",
				})
			}
		} catch {
			// Skip non-JSON lines (progress output, banners).
		}
	}
	return results
}

export function severityToVscode(severity: string): vscode.DiagnosticSeverity {
	switch (severity) {
		case "warning":
			return vscode.DiagnosticSeverity.Warning
		case "note":
		case "notice":
		case "info":
			return vscode.DiagnosticSeverity.Information
		case "hint":
			return vscode.DiagnosticSeverity.Hint
		default:
			return vscode.DiagnosticSeverity.Error
	}
}

export function toVscodeDiagnostic(
	d: VCompilerDiagnostic,
	baseDir: string,
): { uri: vscode.Uri; diagnostic: vscode.Diagnostic } {
	const path = require("path") as typeof import("path")
	const filePath = path.isAbsolute(d.file) ? d.file : path.join(baseDir, d.file)
	const uri = vscode.Uri.file(filePath)
	const startLine = Math.max(0, (d.line ?? 1) - 1)
	const startCol = Math.max(0, (d.col ?? 1) - 1)
	const endLine = Math.max(startLine, (d.end_line ?? d.line ?? 1) - 1)
	const endCol = Math.max(startCol, (d.end_col ?? d.col ?? 1) - 1)
	const range = new vscode.Range(startLine, startCol, endLine, endCol)
	const diagnostic = new vscode.Diagnostic(range, d.message, severityToVscode(d.severity))
	diagnostic.source = "v"
	if (d.message) {
		// Preserve a stable code derived from the message head for de-dup.
		diagnostic.code = d.severity
	}
	return { uri, diagnostic }
}

export function normalizeMessage(message: string): string {
	return message.replace(/\s+/g, " ").trim().toLowerCase()
}

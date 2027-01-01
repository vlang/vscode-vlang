import * as vscode from "vscode"
import * as fs from "node:fs"
import * as path from "node:path"

export class EmbedHoverProvider implements vscode.HoverProvider {
	provideHover(
		document: vscode.TextDocument,
		position: vscode.Position,
	): vscode.Hover | undefined {
		const line = document.lineAt(position.line).text
		const re = /\$(embed_file|tmpl)\(\s*['"]([^'"]+)['"]\s*\)/
		const m = re.exec(line)
		if (!m) return undefined
		const kind = m[1] ?? ""
		const rel = m[2] ?? ""
		const dir = path.dirname(document.uri.fsPath)
		const full = path.isAbsolute(rel) ? rel : path.join(dir, rel)
		let info = `V ${kind}: ${rel}`
		try {
			const stat = fs.statSync(full as string)
			const content = fs.readFileSync(full as string, "utf8") as string
			const lines = content.split(/\r?\n/).length
			info += `\n- kind: ${kind === "embed_file" ? "embedded file" : "template"}\n- size: ${stat.size} bytes\n- lines: ${lines}`
		} catch {
			info += "\n- ⚠️ file not found"
		}
		return new vscode.Hover(info)
	}
}

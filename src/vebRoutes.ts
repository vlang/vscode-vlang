import * as vscode from "vscode"
import * as fs from "node:fs"
import * as path from "node:path"

export interface VebRoute {
	method: string
	path: string
	handler: string
	file: string
	line: number
}

export function scanVebRoutes(root: string): VebRoute[] {
	const out: VebRoute[] = []
	function walk(dir: string) {
		let entries: fs.Dirent[]
		try {
			entries = fs.readdirSync(dir, { withFileTypes: true })
		} catch {
			return
		}
		for (const e of entries) {
			if (e.name === ".git" || e.name === "node_modules") continue
			const full = path.join(dir, e.name)
			if (e.isDirectory()) walk(full)
			else if (e.name.endsWith(".v")) {
				const text = fs.readFileSync(full, "utf8")
				const lines = text.split(/\r?\n/)
				for (let i = 0; i < lines.length; i++) {
					const line = lines[i] ?? ""
					const m = line.match(/@\['(GET|POST|PUT|DELETE|PATCH)?\s*([^']*)'\]/)
					if (m) {
						const method = m[1] || "GET"
						const routePath = m[2] || "/"
						const nextLine = lines[i + 1] ?? ""
						const next = nextLine.match(/fn\s+\(.*?\)\s+(\w+)/)
						out.push({
							method,
							path: routePath,
							handler: next?.[1] ?? "?",
							file: full,
							line: i + 1,
						})
					}
				}
			}
		}
	}
	walk(root)
	return out
}

export class VebRoutesProvider implements vscode.TreeDataProvider<VebRoute> {
	private _onDidChangeTreeData = new vscode.EventEmitter<VebRoute | undefined>()
	readonly onDidChangeTreeData = this._onDidChangeTreeData.event
	refresh(): void {
		this._onDidChangeTreeData.fire(undefined)
	}
	getTreeItem(r: VebRoute): vscode.TreeItem {
		const item = new vscode.TreeItem(
			`${r.method} ${r.path}`,
			vscode.TreeItemCollapsibleState.None,
		)
		item.description = r.handler
		item.command = {
			command: "vscode.open",
			title: "Open",
			arguments: [
				vscode.Uri.file(r.file),
				{ selection: new vscode.Range(r.line - 1, 0, r.line - 1, 0) },
			],
		}
		return item
	}
	getChildren(): VebRoute[] {
		const root = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath
		if (!root) return []
		return scanVebRoutes(root)
	}
}

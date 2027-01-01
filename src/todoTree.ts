import * as vscode from "vscode"
import * as fs from "node:fs"
import * as path from "node:path"

interface TodoItem {
	text: string
	file: string
	line: number
	tag: string
}

export function scanTodos(root: string): TodoItem[] {
	const out: TodoItem[] = []
	const tags = ["TODO", "FIXME", "XXX"]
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
			else if (/\.(v|ts|js|md)$/.test(e.name)) {
				const lines = fs.readFileSync(full, "utf8").split(/\r?\n/)
				lines.forEach((line, i) => {
					for (const tag of tags) {
						if (line.includes(tag)) {
							out.push({ text: line.trim(), file: full, line: i + 1, tag })
						}
					}
				})
			}
		}
	}
	walk(root)
	return out
}

export class TodoTreeProvider implements vscode.TreeDataProvider<TodoItem> {
	private _onDidChangeTreeData = new vscode.EventEmitter<TodoItem | undefined>()
	readonly onDidChangeTreeData = this._onDidChangeTreeData.event
	refresh(): void {
		this._onDidChangeTreeData.fire(undefined)
	}
	getTreeItem(t: TodoItem): vscode.TreeItem {
		const item = new vscode.TreeItem(
			`${t.tag}: ${t.text.slice(0, 60)}`,
			vscode.TreeItemCollapsibleState.None,
		)
		item.command = {
			command: "vscode.open",
			title: "Open",
			arguments: [
				vscode.Uri.file(t.file),
				{ selection: new vscode.Range(t.line - 1, 0, t.line - 1, 0) },
			],
		}
		return item
	}
	getChildren(): TodoItem[] {
		const root = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath
		if (!root) return []
		return scanTodos(root)
	}
}

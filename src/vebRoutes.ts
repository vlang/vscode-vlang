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

/** HTTP methods VEB accepts as route attributes. */
const vebMethods = new Set(["GET", "POST", "PUT", "DELETE", "PATCH", "HEAD", "OPTIONS"])

/** Split a V attribute list (`'/create'; post`) into its items.
 *
 * V attributes are a `;`-separated list whose string items may themselves
 * contain `;`, so the split has to respect quotes. Quotes around a whole item
 * are stripped, matching the plain string VEB hands to its parser.
 */
export function splitVebAttributes(attributes: string): string[] {
	const items: string[] = []
	let current = ""
	let quote = ""
	for (const char of attributes) {
		if (quote) {
			if (char === quote) quote = ""
			current += char
			continue
		}
		if (char === "'" || char === '"') {
			quote = char
			current += char
			continue
		}
		if (char === ";") {
			items.push(current)
			current = ""
			continue
		}
		current += char
	}
	items.push(current)
	return items
		.map((item) => item.trim())
		.filter((item) => item.length > 0)
		.map((item) => {
			const quoted = /^(['"])(.*)\1$/.exec(item)
			return quoted ? (quoted[2] ?? "") : item
		})
}

/** What one `@[...]` attribute line declares, or undefined when it is no route.
 *
 * VEB reads the attribute list itself: a path (`'/x'`), one or more methods
 * (`get`, `post`, ...), and host/OpenAPI metadata can appear in any order. A
 * method without a path takes the handler name as its path, and a route
 * without a method is a GET.
 */
export function parseVebRouteAttributes(
	line: string,
): { methods: string[]; path: string } | undefined {
	const match = /@\[([^\]]*)\]/.exec(line)
	if (!match) return undefined
	const methods: string[] = []
	let routePath = ""
	let isRoute = false
	for (const attribute of splitVebAttributes(match[1] ?? "")) {
		const method = attribute.toUpperCase()
		if (vebMethods.has(method)) {
			methods.push(method)
			isRoute = true
			continue
		}
		if (attribute.startsWith("/")) {
			routePath = attribute
			isRoute = true
			continue
		}
		if (/^host\s*:/i.test(attribute)) isRoute = true
	}
	if (!isRoute) return undefined
	return { methods: methods.length > 0 ? methods : ["GET"], path: routePath }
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
					const route = parseVebRouteAttributes(line)
					if (route) {
						const nextLine = lines[i + 1] ?? ""
						const next = nextLine.match(/fn\s+\(.*?\)\s+(\w+)/)
						const handler = next?.[1] ?? "?"
						// VEB infers `/<handler>` when no path attribute is given.
						const routePath = route.path || (handler !== "?" ? `/${handler}` : "/")
						for (const method of route.methods) {
							out.push({
								method,
								path: routePath,
								handler,
								file: full,
								line: i + 1,
							})
						}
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

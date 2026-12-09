import * as vscode from "vscode"
import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"

export interface VModInfo {
	name: string
	version: string
	description: string
	dependencies: string[]
}

export function parseVModInfo(text: string): VModInfo {
	const field = (key: string): string => {
		const m = new RegExp(`^\\s*${key}\\s*:\\s*['"]?([^'"\\n\\],]+)['"]?`, "m").exec(text)
		return (m?.[1] ?? "").trim()
	}
	const dependencies: string[] = []
	const block = /dependencies\s*:\s*\[([\s\S]*?)\]/.exec(text)
	if (block?.[1]) {
		for (const m of block[1].matchAll(/['"]([^'"]+)['"]/g)) {
			if (m[1]) dependencies.push(m[1])
		}
	}
	return {
		name: field("name") || "(unnamed)",
		version: field("version"),
		description: field("description"),
		dependencies,
	}
}

function defaultVmodulesDir(): string {
	return process.env.VMODULES || path.join(os.homedir(), ".vmodules")
}

/** Installed location of a declared dependency, if present. */
export function resolveDepDir(dep: string, vmodulesDir = defaultVmodulesDir()): string | undefined {
	const candidates = dep.includes(".")
		? [path.join(vmodulesDir, ...dep.split("."))]
		: [path.join(vmodulesDir, dep)]
	for (const dir of candidates) {
		try {
			if (fs.statSync(dir).isDirectory()) return dir
		} catch {
			/* ignore */
		}
	}
	return undefined
}

/** Version reported by an installed dependency's own v.mod, if any. */
export function depVersion(dir: string): string {
	try {
		const text = fs.readFileSync(path.join(dir, "v.mod"), "utf8")
		return parseVModInfo(text).version
	} catch {
		return ""
	}
}

type ProjectNode =
	| { kind: "module"; info: VModInfo }
	| { kind: "deps"; count: number }
	| { kind: "dep"; name: string; dir?: string; version: string }

export class VProjectProvider implements vscode.TreeDataProvider<ProjectNode> {
	private readonly change = new vscode.EventEmitter<ProjectNode | undefined>()
	readonly onDidChangeTreeData = this.change.event
	refresh(): void {
		this.change.fire(undefined)
	}

	private readVMod(): { info: VModInfo; file: string } | undefined {
		const root = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath
		if (!root) return undefined
		const file = path.join(root, "v.mod")
		let text: string
		try {
			text = fs.readFileSync(file, "utf8")
		} catch {
			return undefined
		}
		return { info: parseVModInfo(text), file }
	}

	getTreeItem(node: ProjectNode): vscode.TreeItem {
		if (node.kind === "module") {
			const item = new vscode.TreeItem(
				`Module ${node.info.name}${node.info.version ? ` ${node.info.version}` : ""}`,
				vscode.TreeItemCollapsibleState.None,
			)
			item.description = node.info.description
			item.contextValue = "vModule"
			return item
		}
		if (node.kind === "deps") {
			return new vscode.TreeItem(
				`Dependencies (${node.count})`,
				node.count > 0
					? vscode.TreeItemCollapsibleState.Expanded
					: vscode.TreeItemCollapsibleState.None,
			)
		}
		const item = new vscode.TreeItem(
			node.dir
				? `${node.name}${node.version ? ` ${node.version}` : ""}`
				: `${node.name} (not installed)`,
			vscode.TreeItemCollapsibleState.None,
		)
		if (node.dir) {
			item.description = node.dir
			item.command = {
				command: "vscode.open",
				title: "Open",
				arguments: [vscode.Uri.file(path.join(node.dir, "v.mod"))],
			}
		} else {
			item.command = {
				command: "v.vpm.install",
				title: "Install Module",
				arguments: [node.name],
			}
		}
		return item
	}

	getChildren(node?: ProjectNode): ProjectNode[] {
		const mod = this.readVMod()
		if (!mod) return []
		if (!node) {
			return [
				{ kind: "module", info: mod.info },
				{ kind: "deps", count: mod.info.dependencies.length },
			]
		}
		if (node.kind === "deps") {
			const again = this.readVMod()
			if (!again) return []
			return again.info.dependencies.map((name) => {
				const dir = resolveDepDir(name)
				return {
					kind: "dep",
					name,
					dir,
					version: dir ? depVersion(dir) : "",
				} as ProjectNode
			})
		}
		return []
	}
}

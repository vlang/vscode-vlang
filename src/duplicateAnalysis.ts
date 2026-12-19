import * as vscode from "vscode"
import * as fs from "node:fs"
import * as path from "node:path"
import * as crypto from "node:crypto"

export interface DuplicateGroup {
	hash: string
	locations: { file: string; line: number; name: string }[]
}

function normalizeBody(body: string): string {
	return body
		.replace(/\/\/.*$/gm, "")
		.replace(/\/\*[\s\S]*?\*\//g, "")
		.replace(/\s+/g, " ")
		.trim()
}

export function findDuplicateFunctions(root: string): DuplicateGroup[] {
	const byHash = new Map<string, { file: string; line: number; name: string }[]>()
	function walk(dir: string) {
		let entries: fs.Dirent[]
		try {
			entries = fs.readdirSync(dir, { withFileTypes: true })
		} catch {
			return
		}
		for (const e of entries) {
			if (e.name === ".git" || e.name === "node_modules" || e.name === "vc") continue
			const full = path.join(dir, e.name)
			if (e.isDirectory()) walk(full)
			else if (full.endsWith(".v")) {
				let text: string
				try {
					text = fs.readFileSync(full, "utf8")
				} catch {
					continue
				}
				const re = /^fn\s+(?:\([^)]*\)\s+)?([A-Za-z0-9_]+)\s*\([^)]*\)[^{]*\{/gm
				let m: RegExpExecArray | null
				while ((m = re.exec(text)) !== null) {
					const name = m[1] ?? "?"
					const start = m.index
					// crude body slice: next 40 lines
					const body = text.slice(start, start + 2000)
					const hash = crypto
						.createHash("sha1")
						.update(normalizeBody(body))
						.digest("hex")
						.slice(0, 12)
					const line = text.slice(0, start).split("\n").length
					const arr = byHash.get(hash) ?? []
					arr.push({ file: full, line, name })
					byHash.set(hash, arr)
				}
			}
		}
	}
	walk(root)
	const out: DuplicateGroup[] = []
	for (const [hash, locs] of byHash) {
		if (locs.length > 1) out.push({ hash, locations: locs })
	}
	return out
}

export async function showDuplicateFunctions(): Promise<void> {
	const root = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath
	if (!root) {
		void vscode.window.showInformationMessage("No workspace folder.")
		return
	}
	const groups = findDuplicateFunctions(root)
	if (groups.length === 0) {
		void vscode.window.showInformationMessage("No duplicate functions found.")
		return
	}
	const items = groups.flatMap((g) =>
		g.locations.map((l) => ({
			label: `${l.name} (${path.basename(l.file)}:${l.line})`,
			description: `hash ${g.hash}`,
			location: l,
		})),
	)
	const pick = await vscode.window.showQuickPick(items, {
		placeHolder: `${groups.length} duplicate group(s)`,
	})
	if (pick) {
		const doc = await vscode.workspace.openTextDocument(pick.location.file)
		await vscode.window.showTextDocument(doc, {
			selection: new vscode.Range(pick.location.line - 1, 0, pick.location.line - 1, 0),
		})
	}
}

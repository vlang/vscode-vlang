import * as vscode from "vscode"
import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"

const FIELDS = ["name", "description", "version", "license", "dependencies"]

function defaultVmodulesDir(): string {
	return process.env.VMODULES || path.join(os.homedir(), ".vmodules")
}

/** Names under which installed VPM modules can be depended on.
 *
 * Layout: `~/.vmodules/<mod>` (e.g. `markdown`) or `~/.vmodules/<author>/<mod>`
 * (e.g. `mahdirir/termkit`, depended on as `mahdirir.termkit`). Only entries
 * that look like modules (contain `.v` sources) are suggested.
 */
export function listInstalledModuleNames(vmodulesDir = defaultVmodulesDir()): string[] {
	const out: string[] = []
	let top: fs.Dirent[]
	try {
		top = fs.readdirSync(vmodulesDir, { withFileTypes: true })
	} catch {
		return out
	}
	for (const e of top) {
		if (!e.isDirectory() || e.name.startsWith(".")) continue
		const full = path.join(vmodulesDir, e.name)
		if (looksLikeModule(full)) {
			out.push(e.name)
			continue
		}
		// Author namespace: each child module is `author.mod`.
		let kids: fs.Dirent[]
		try {
			kids = fs.readdirSync(full, { withFileTypes: true })
		} catch {
			continue
		}
		for (const k of kids) {
			if (!k.isDirectory() || k.name.startsWith(".")) continue
			if (looksLikeModule(path.join(full, k.name))) out.push(`${e.name}.${k.name}`)
		}
	}
	return [...new Set(out)].sort()
}

function looksLikeModule(dir: string): boolean {
	let entries: string[]
	try {
		entries = fs.readdirSync(dir)
	} catch {
		return false
	}
	return entries.some((f) => f.endsWith(".v") || f === "v.mod" || f === "src")
}

/** The content range of the quoted token under the cursor, if any.
 *
 * A completion inside `['ma|']` must replace the string contents, not just
 * the word under the cursor: inserting a new quoted name would produce
 * `['markdown']` with doubled quotes and break the manifest.
 */
function quotedContentRange(
	document: vscode.TextDocument,
	position: vscode.Position,
): vscode.Range | undefined {
	const line = document.lineAt(position.line).text
	const before = line.slice(0, position.character)
	const single = before.lastIndexOf("'")
	const double = before.lastIndexOf('"')
	const quote = single >= double ? "'" : '"'
	const open = before.lastIndexOf(quote)
	if (open < 0 || (open > 0 && line[open - 1] === "\\")) return undefined
	const afterOpen = line.slice(open + 1)
	const close = afterOpen.indexOf(quote)
	const start = open + 1
	const end = close >= 0 ? start + close : line.length
	if (position.character < start || position.character > end) return undefined
	return new vscode.Range(position.line, start, position.line, end)
}

/** Whether the cursor sits inside the `dependencies: [...]` list. */
export function inDependenciesBlock(
	document: vscode.TextDocument,
	position: vscode.Position,
): boolean {
	let depth = 0
	let seenDeps = false
	for (let i = 0; i <= position.line; i++) {
		const text =
			i === position.line
				? document.lineAt(i).text.slice(0, position.character)
				: document.lineAt(i).text
		const noComment = text.split("//")[0] ?? ""
		if (/\bdependencies\s*:/.test(noComment)) seenDeps = true
		for (const ch of noComment) {
			if (ch === "[") depth++
			if (ch === "]") {
				depth = Math.max(0, depth - 1)
				if (depth === 0) seenDeps = false
			}
		}
		if (i === position.line) break
	}
	return seenDeps && depth > 0
}

export class VModCompletionProvider implements vscode.CompletionItemProvider {
	provideCompletionItems(
		document: vscode.TextDocument,
		position: vscode.Position,
	): vscode.CompletionItem[] {
		if (inDependenciesBlock(document, position)) {
			const quoted = quotedContentRange(document, position)
			return listInstalledModuleNames().map((name) => {
				const item = new vscode.CompletionItem(
					`'${name}'`,
					vscode.CompletionItemKind.Module,
				)
				item.insertText = quoted ? name : `'${name}'`
				if (quoted) item.range = quoted
				item.detail = "installed VPM module"
				return item
			})
		}
		const line = document.lineAt(position.line).text
		if (/^\s*[A-Za-z]*$/.test(line.slice(0, position.character))) {
			return FIELDS.map((f) => {
				const item = new vscode.CompletionItem(f, vscode.CompletionItemKind.Field)
				item.insertText = f + ": "
				return item
			})
		}
		return []
	}
}

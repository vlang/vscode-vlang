import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"

const IGNORED = new Set([".git", "node_modules", "vc", "build", "out", ".cache", "dist"])

/** Mirror a workspace folder into a temp directory, respecting a small ignore list. */
export function createMirror(sourceDir: string): string {
	const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "vscode-vlang-mirror-"))
	copyDir(sourceDir, tmp)
	return tmp
}

function copyDir(src: string, dst: string): void {
	let entries: fs.Dirent[]
	try {
		entries = fs.readdirSync(src, { withFileTypes: true })
	} catch {
		return
	}
	for (const entry of entries) {
		if (IGNORED.has(entry.name)) continue
		const s = path.join(src, entry.name)
		const d = path.join(dst, entry.name)
		if (entry.isDirectory()) {
			fs.mkdirSync(d, { recursive: true })
			copyDir(s, d)
		} else if (entry.isFile()) {
			try {
				fs.copyFileSync(s, d)
			} catch {
				// Skip unreadable files.
			}
		}
	}
}

export function removeMirror(mirrorDir: string): void {
	try {
		fs.rmSync(mirrorDir, { recursive: true, force: true })
	} catch {
		// Best effort.
	}
}

/** Write an unsaved buffer into the mirror so compiler checks see latest edits. */
export function writeBufferToMirror(
	mirrorDir: string,
	relativePath: string,
	content: string,
): void {
	const target = path.join(mirrorDir, relativePath)
	fs.mkdirSync(path.dirname(target), { recursive: true })
	fs.writeFileSync(target, content, "utf8")
}

export function isIgnored(name: string): boolean {
	return IGNORED.has(name)
}

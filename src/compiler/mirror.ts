import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"

const IGNORED = new Set([".git", "node_modules", "vc", "build", "out", ".cache", "dist"])

/** Inputs a `-check` run actually needs. Copying binaries and assets eagerly
 * is what used to freeze the extension host on large workspaces. */
const MIRROR_INPUT = /\.(?:v|vsh|vh|vv|h|hpp|hh|c|cc|cpp)$/i
const MIRROR_FILE_NAMES = new Set(["v.mod", "v.mod.json"])
const MAX_MIRROR_FILE_BYTES = 4 * 1024 * 1024
const COPY_CONCURRENCY = 8

/** Whether `child` is `parent` or lives inside it. */
export function isInsidePath(child: string, parent: string): boolean {
	const rel = path.relative(parent, child)
	return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel))
}

/** Mirror a workspace folder into a temp directory, respecting a small ignore list.
 *
 * `mirrorParent` is overridable so a source directory that *is* the temp root
 * (a loose file under /tmp) can be tested; the mirror destination is always
 * excluded from the traversal, so the copy can never recurse into itself.
 */
export function createMirror(sourceDir: string, mirrorParent = os.tmpdir()): string {
	const tmp = fs.mkdtempSync(path.join(mirrorParent, "vscode-vlang-mirror-"))
	copyDir(sourceDir, tmp, tmp)
	return tmp
}

function copyDir(src: string, dst: string, mirrorDir: string): void {
	if (isInsidePath(src, mirrorDir)) return
	let entries: fs.Dirent[]
	try {
		entries = fs.readdirSync(src, { withFileTypes: true })
	} catch {
		return
	}
	for (const entry of entries) {
		if (IGNORED.has(entry.name)) continue
		const s = path.join(src, entry.name)
		if (isInsidePath(s, mirrorDir)) continue
		const d = path.join(dst, entry.name)
		if (entry.isDirectory()) {
			fs.mkdirSync(d, { recursive: true })
			copyDir(s, d, mirrorDir)
		} else if (entry.isFile() && isMirrorInput(entry.name)) {
			try {
				fs.copyFileSync(s, d)
			} catch {
				// Skip unreadable files.
			}
		}
	}
}

export function isMirrorInput(name: string): boolean {
	return MIRROR_INPUT.test(name) || MIRROR_FILE_NAMES.has(name)
}

/** Normalize a mirror-relative path for comparison across platforms. */
export function mirrorFileKey(relativePath: string): string {
	const normalized = path.normalize(relativePath)
	return process.platform === "win32" ? normalized.toLowerCase() : normalized
}

/** Delete mirror inputs whose source files were deleted, and empty directories.
 *
 * Reusing a mirror without this leaves deleted siblings behind; the compiler
 * then checks stale sources and can mask errors or report phantom ones.
 */
export async function pruneMirrorAsync(
	mirrorDir: string,
	keepRelativeKeys: Set<string>,
): Promise<void> {
	const walk = async (directory: string): Promise<boolean> => {
		let entries: fs.Dirent[]
		try {
			entries = await fs.promises.readdir(directory, { withFileTypes: true })
		} catch {
			return false
		}
		let empty = true
		for (const entry of entries) {
			const full = path.join(directory, entry.name)
			const rel = path.relative(mirrorDir, full)
			if (entry.isDirectory()) {
				const childEmpty = await walk(full)
				if (childEmpty) {
					try {
						await fs.promises.rmdir(full)
					} catch {
						// A concurrent write kept the directory alive.
					}
				} else {
					empty = false
				}
				continue
			}
			if (
				entry.isFile() &&
				isMirrorInput(entry.name) &&
				!keepRelativeKeys.has(mirrorFileKey(rel))
			) {
				try {
					await fs.promises.unlink(full)
				} catch {
					// Already deleted.
				}
			} else {
				empty = false
			}
		}
		return empty
	}
	await walk(mirrorDir)
}

/** Async, bounded mirror build for the extension host.
 *
 * Directories are walked with `fs.promises` and file copies run with a small
 * fixed concurrency, so even a large workspace cannot block the editor. Only
 * compiler inputs are copied, never unrelated binaries or assets.
 */
export async function createMirrorAsync(
	sourceDir: string,
	mirrorParent = os.tmpdir(),
): Promise<string> {
	const tmp = await fs.promises.mkdtemp(path.join(mirrorParent, "vscode-vlang-mirror-"))
	const files: { src: string; dst: string }[] = []
	const walk = async (src: string, dst: string): Promise<void> => {
		if (isInsidePath(src, tmp)) return
		let entries: fs.Dirent[]
		try {
			entries = await fs.promises.readdir(src, { withFileTypes: true })
		} catch {
			return
		}
		for (const entry of entries) {
			if (IGNORED.has(entry.name)) continue
			const s = path.join(src, entry.name)
			if (isInsidePath(s, tmp)) continue
			const d = path.join(dst, entry.name)
			if (entry.isDirectory()) {
				await walk(s, d)
			} else if (entry.isFile() && isMirrorInput(entry.name)) {
				files.push({ src: s, dst: d })
			}
		}
	}
	await walk(sourceDir, tmp)
	let next = 0
	const copyOne = async (): Promise<void> => {
		while (next < files.length) {
			const { src, dst } = files[next++] as { src: string; dst: string }
			try {
				const stat = await fs.promises.stat(src)
				if (stat.size > MAX_MIRROR_FILE_BYTES) continue
				await fs.promises.mkdir(path.dirname(dst), { recursive: true })
				await fs.promises.copyFile(src, dst)
			} catch {
				// Skip unreadable files.
			}
		}
	}
	await Promise.all(
		Array.from({ length: Math.min(COPY_CONCURRENCY, Math.max(1, files.length)) }, copyOne),
	)
	return tmp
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

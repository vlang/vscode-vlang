import * as cp from "child_process"
import { promisify } from "util"
import * as fs from "node:fs"
import * as path from "node:path"
import * as vscode from "vscode"
import { processLaunchCommand } from "./processExecution"
import { resolvedVCommand, vSetting } from "./vExecutable"
import { getVls } from "./vlsExecutable"

const execFileAsync = promisify(cp.execFile)

function firstFolder(): vscode.WorkspaceFolder | undefined {
	return vscode.workspace.workspaceFolders?.[0]
}

/** The V compiler the rest of the extension would use, managed build included. */
function doctorVCommand(): string {
	const folder = firstFolder()
	return resolvedVCommand(folder?.uri, folder?.uri.fsPath) ?? vSetting(folder?.uri)
}

/** A .bat/.cmd launcher needs the Windows command interpreter, just like the
 * tool manager and the debugger use it through processLaunchCommand. */
function run(cmd: string, args: string[]): string {
	try {
		const launch = processLaunchCommand(cmd, args)
		const r = cp.spawnSync(launch.command, launch.args, {
			encoding: "utf8",
			timeout: 15000,
			windowsHide: true,
			windowsVerbatimArguments: launch.windowsVerbatimArguments,
		})
		return (r.stdout ?? "") + (r.stderr ?? "")
	} catch {
		return ""
	}
}

function exists(cmd: string): boolean {
	try {
		const launch = processLaunchCommand(cmd, ["--version"])
		const r = cp.spawnSync(launch.command, launch.args, {
			encoding: "utf8",
			timeout: 10000,
			windowsHide: true,
			windowsVerbatimArguments: launch.windowsVerbatimArguments,
		})
		return r.status === 0 || (r.stdout ?? "").length > 0 || (r.stderr ?? "").length > 0
	} catch {
		return false
	}
}

async function runAsync(cmd: string, args: string[]): Promise<string> {
	try {
		const launch = processLaunchCommand(cmd, args)
		const { stdout, stderr } = (await execFileAsync(launch.command, launch.args, {
			timeout: 15000,
			windowsHide: true,
			windowsVerbatimArguments: launch.windowsVerbatimArguments,
		} as never)) as unknown as { stdout: string; stderr: string }
		return `${stdout ?? ""}${stderr ?? ""}`
	} catch (e: unknown) {
		const out = (e as { stdout?: string; stderr?: string }) ?? {}
		return `${out.stdout ?? ""}${out.stderr ?? ""}`
	}
}

async function existsAsync(cmd: string): Promise<boolean> {
	return (await runAsync(cmd, ["--version"])).length > 0
}

export interface DoctorResult {
	markdown: string
	status: "green" | "yellow" | "red"
}

async function checkTool(
	cmd: string,
	args: string[],
): Promise<{ found: boolean; firstLine: string }> {
	const out = await runAsync(cmd, args)
	const firstLine = out.trim().split(/\r?\n/)[0] ?? ""
	return { found: out.length > 0, firstLine }
}

/** Resolve VLS through the same managed/legacy-aware path a server start uses. */
function doctorVls(): string | undefined {
	try {
		return getVls(firstFolder())
	} catch {
		return undefined
	}
}

/** Async Doctor: same report as runDoctor without blocking the extension host. */
export async function runDoctorAsync(): Promise<DoctorResult> {
	const lines: string[] = ["# V Doctor Report", ""]
	let status: "green" | "yellow" | "red" = "green"

	const vCmd = doctorVCommand()
	lines.push("## V compiler")
	const vRes = await checkTool(vCmd, ["version"])
	if (vRes.found) {
		lines.push(`- ✅ \`${vCmd}\``)
		lines.push(`- ${vRes.firstLine}`)
	} else {
		lines.push(`- ❌ V compiler not found (\`${vCmd}\`)`)
		status = "red"
	}

	lines.push("")
	lines.push("## C compiler")
	let ccFound = false
	for (const cc of ["tcc", "gcc", "clang", "cl"]) {
		if (await existsAsync(cc)) {
			lines.push(`- ✅ ${cc}`)
			ccFound = true
		}
	}
	if (!ccFound) {
		lines.push("- ⚠️ No C compiler found (tcc/gcc/clang/cl)")
		if (status !== "red") status = "yellow"
	}

	lines.push("")
	lines.push("## Debugger")
	const gdbRes = await checkTool("gdb", ["--version"])
	if (gdbRes.found) {
		lines.push(`- ✅ gdb: ${gdbRes.firstLine}`)
	} else {
		lines.push("- ⚠️ gdb not found")
		if (status !== "red") status = "yellow"
	}
	if (await existsAsync("lldb-dap")) {
		lines.push("- ✅ lldb-dap found")
	} else {
		lines.push("- ℹ️ lldb-dap not found")
	}

	lines.push("")
	lines.push("## VLS")
	const vls = doctorVls()
	if (vls && (await existsAsync(vls))) {
		lines.push(`- ✅ ${vls}`)
		lines.push(`- ${(await runAsync(vls, ["--version"])).trim().split(/\r?\n/)[0]}`)
	} else {
		lines.push("- ⚠️ VLS not found")
		if (status !== "red") status = "yellow"
	}

	lines.push("")
	lines.push("## Environment")
	for (const v of ["VROOT", "VMODULES", "VTMP"]) {
		const val = process.env[v]
		lines.push(`- ${v} = ${val ? val : "(unset)"}`)
	}

	lines.push("")
	lines.push("## v.mod")
	const folder = firstFolder()?.uri.fsPath
	if (folder) {
		const vmod = path.join(folder, "v.mod")
		if (fs.existsSync(vmod)) {
			lines.push(`- Found ${vmod}`)
		} else {
			lines.push("- No v.mod in workspace root")
		}
	} else {
		lines.push("- No workspace folder")
	}

	lines.push("")
	lines.push(`## Overall: ${status}`)
	return { markdown: lines.join("\n"), status }
}

export function runDoctor(): DoctorResult {
	const lines: string[] = ["# V Doctor Report", ""]
	let status: "green" | "yellow" | "red" = "green"

	const vCmd = doctorVCommand()
	lines.push("## V compiler")
	if (exists(vCmd)) {
		const out = run(vCmd, ["version"])
		lines.push(`- ✅ \`${vCmd}\``)
		lines.push(`- ${out.trim().split(/\r?\n/)[0]}`)
	} else {
		lines.push(`- ❌ V compiler not found (\`${vCmd}\`)`)
		status = "red"
	}

	// C compilers
	lines.push("")
	lines.push("## C compiler")
	let ccFound = false
	for (const cc of ["tcc", "gcc", "clang", "cl"]) {
		if (exists(cc)) {
			lines.push(`- ✅ ${cc}`)
			ccFound = true
		}
	}
	if (!ccFound) {
		lines.push("- ⚠️ No C compiler found (tcc/gcc/clang/cl)")
		if (status !== "red") status = "yellow"
	}

	// gdb / lldb-dap
	lines.push("")
	lines.push("## Debugger")
	if (exists("gdb")) {
		lines.push(`- ✅ gdb: ${run("gdb", ["--version"]).trim().split(/\r?\n/)[0]}`)
	} else {
		lines.push("- ⚠️ gdb not found")
		if (status !== "red") status = "yellow"
	}
	if (exists("lldb-dap")) {
		lines.push("- ✅ lldb-dap found")
	} else {
		lines.push("- ℹ️ lldb-dap not found")
	}

	// VLS
	lines.push("")
	lines.push("## VLS")
	const vls = doctorVls()
	if (vls && exists(vls)) {
		lines.push(`- ✅ ${vls}`)
		lines.push(`- ${run(vls, ["--version"]).trim().split(/\r?\n/)[0]}`)
	} else {
		lines.push("- ⚠️ VLS not found")
		if (status !== "red") status = "yellow"
	}

	// env vars
	lines.push("")
	lines.push("## Environment")
	for (const v of ["VROOT", "VMODULES", "VTMP"]) {
		const val = process.env[v]
		lines.push(`- ${v} = ${val ? val : "(unset)"}`)
	}

	// v.mod deps
	lines.push("")
	lines.push("## v.mod")
	const folder = firstFolder()?.uri.fsPath
	if (folder) {
		const vmod = path.join(folder, "v.mod")
		if (fs.existsSync(vmod)) {
			lines.push(`- Found ${vmod}`)
		} else {
			lines.push("- No v.mod in workspace root")
		}
	} else {
		lines.push("- No workspace folder")
	}

	lines.push("")
	lines.push(`## Overall: ${status}`)
	return { markdown: lines.join("\n"), status }
}

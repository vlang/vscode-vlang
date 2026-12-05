import * as vscode from "vscode"
import * as cp from "child_process"
import { promisify } from "util"
import { resolvedCommand } from "./vCommand"
import { processLaunchCommand } from "./processExecution"

const execFileAsync = promisify(cp.execFile)

export interface ProfileEntry {
	name: string
	selfMs: number
	totalMs: number
}

export function parseShowTimings(output: string): ProfileEntry[] {
	const out: ProfileEntry[] = []
	for (const line of output.split(/\r?\n/)) {
		const m = /(.+?):\s+([\d.]+)\s*ms/.exec(line)
		if (m?.[1] && m?.[2]) {
			out.push({ name: m[1].trim(), selfMs: Number(m[2]), totalMs: Number(m[2]) })
		}
	}
	return out.sort((a, b) => b.selfMs - a.selfMs).slice(0, 50)
}

function flameGraphHtml(entries: ProfileEntry[]): string {
	const max = Math.max(1, ...entries.map((e) => e.selfMs))
	const rows = entries
		.map((e) => {
			const pct = Math.round((e.selfMs / max) * 100)
			const esc = e.name.replace(/</g, "&lt;")
			return `<div style="margin:2px 0"><span style="display:inline-block;width:280px;overflow:hidden;text-overflow:ellipsis">${esc}</span><span style="display:inline-block;background:#e08a3c;height:12px;width:${pct * 3}px"></span> <span>${e.selfMs} ms</span></div>`
		})
		.join("\n")
	return `<html><body><h1>V profile flame graph</h1>${rows || "<p>No timing entries.</p>"}</body></html>`
}

export async function showProfileReport(): Promise<void> {
	const file = vscode.window.activeTextEditor?.document.uri.fsPath
	if (!file) {
		void vscode.window.showInformationMessage("Open a V file first.")
		return
	}
	const folder = vscode.workspace.getWorkspaceFolder(vscode.Uri.file(file))?.uri.fsPath
	const setting = vscode.workspace.getConfiguration("v").get<string>("executablePath", "v")
	const cmd = resolvedCommand(setting, folder) ?? "v"
	const launch = processLaunchCommand(cmd, ["-show-timings", file])
	try {
		const { stdout, stderr } = (await execFileAsync(launch.command, launch.args, {
			cwd: folder,
			timeout: 120000,
		})) as unknown as { stdout: string; stderr: string }
		const entries = parseShowTimings(`${stdout}\n${stderr}`)
		const panel = vscode.window.createWebviewPanel(
			"vFlame",
			"V Flame Graph",
			vscode.ViewColumn.One,
			{},
		)
		panel.webview.html = flameGraphHtml(entries)
	} catch (e) {
		void vscode.window.showErrorMessage(
			`Profiling failed: ${e instanceof Error ? e.message : String(e)}`,
		)
	}
}

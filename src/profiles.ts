import * as fs from "node:fs"
import * as path from "node:path"
import * as vscode from "vscode"

export interface BuildProfile {
	flags: string[]
}

export type ProfileMap = Record<string, BuildProfile>

export function getProfiles(): ProfileMap {
	return vscode.workspace.getConfiguration("v").get<ProfileMap>("profiles", {
		debug: { flags: ["-g"] },
		release: { flags: ["-prod"] },
	})
}

export function getSelectedProfileName(): string {
	return vscode.workspace.getConfiguration("v").get<string>("buildProfile", "debug")
}

export async function setSelectedProfileName(name: string): Promise<void> {
	await vscode.workspace
		.getConfiguration("v")
		.update("buildProfile", name, vscode.ConfigurationTarget.Workspace)
}

export function resolveProfile(name?: string): BuildProfile {
	const profiles = getProfiles()
	const n = name ?? getSelectedProfileName()
	return profiles[n] ?? { flags: [] }
}

export function applyProfileFlags(baseArgs: string[], profileName?: string): string[] {
	const profile = resolveProfile(profileName)
	return [...baseArgs, ...profile.flags]
}

export async function writeCompileFlagsFile(): Promise<void> {
	const folder = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath
	if (!folder) return
	const profile = resolveProfile()
	const flags = profile.flags
	const dir = path.join(folder, ".vscode")
	fs.mkdirSync(dir, { recursive: true })
	fs.writeFileSync(
		path.join(dir, "v-compile-flags.json"),
		JSON.stringify({ flags }, null, 2),
		"utf8",
	)
}

export function profileNames(): string[] {
	return Object.keys(getProfiles())
}

import * as fs from "node:fs"
import * as path from "node:path"
import * as vscode from "vscode"

export interface BuildProfile {
	flags: string[]
}

export type ProfileMap = Record<string, BuildProfile>

export function getProfiles(resource?: vscode.Uri): ProfileMap {
	return vscode.workspace.getConfiguration("v", resource).get<ProfileMap>("profiles", {
		debug: { flags: ["-g"] },
		release: { flags: ["-prod"] },
	})
}

export function getSelectedProfileName(resource?: vscode.Uri): string {
	return vscode.workspace.getConfiguration("v", resource).get<string>("buildProfile", "debug")
}

export async function setSelectedProfileName(name: string, resource?: vscode.Uri): Promise<void> {
	const folder = resource ? vscode.workspace.getWorkspaceFolder(resource) : undefined
	const target = folder
		? vscode.ConfigurationTarget.WorkspaceFolder
		: vscode.workspace.workspaceFolders?.length === 1
			? vscode.ConfigurationTarget.Workspace
			: vscode.ConfigurationTarget.Global
	await vscode.workspace.getConfiguration("v", resource).update("buildProfile", name, target)
	try {
		await writeCompileFlagsFile(folder?.uri)
	} catch {
		/* ignore */
	}
}

export function resolveProfile(name?: string, resource?: vscode.Uri): BuildProfile {
	const profiles = getProfiles(resource)
	const n = name ?? getSelectedProfileName(resource)
	return profiles[n] ?? { flags: [] }
}

/** Per-folder variant used by multi-root tasks and debug sessions. */
export function resolveProfileForFolder(folder?: vscode.WorkspaceFolder): BuildProfile {
	return resolveProfile(undefined, folder?.uri)
}

export function applyProfileFlags(
	baseArgs: string[],
	profileName?: string,
	resource?: vscode.Uri,
): string[] {
	const profile = resolveProfile(profileName, resource)
	// V compiler flags have to come before the subcommand or target. Appending
	// them makes `v -nocolor test . -g` read `-g` as a test file and fail.
	return [...profile.flags, ...baseArgs]
}

export async function writeCompileFlagsFile(folderUri?: vscode.Uri): Promise<void> {
	const folder = folderUri?.fsPath ?? vscode.workspace.workspaceFolders?.[0]?.uri.fsPath
	if (!folder) return
	const profile = resolveProfile(undefined, folderUri)
	const flags = profile.flags
	const dir = path.join(folder, ".vscode")
	fs.mkdirSync(dir, { recursive: true })
	fs.writeFileSync(
		path.join(dir, "v-compile-flags.json"),
		JSON.stringify({ flags }, null, 2),
		"utf8",
	)
}

/** Read back the project truth file written by writeCompileFlagsFile. */
export function readCompileFlagsFile(folderFsPath: string): string[] | undefined {
	try {
		const raw = fs.readFileSync(
			path.join(folderFsPath, ".vscode", "v-compile-flags.json"),
			"utf8",
		)
		const parsed = JSON.parse(raw) as { flags?: unknown }
		if (Array.isArray(parsed.flags) && parsed.flags.every((f) => typeof f === "string")) {
			return parsed.flags as string[]
		}
	} catch {
		/* ignore */
	}
	return undefined
}

export function profileNames(resource?: vscode.Uri): string[] {
	return Object.keys(getProfiles(resource))
}

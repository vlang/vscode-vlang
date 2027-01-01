import * as assert from "assert"
import * as fs from "node:fs"
import * as path from "node:path"
import { describe, it } from "node:test"
import { mergeVlsSettings, newVlsSettingsOverrides } from "../vlsSettings"
import { resetVscode, setSetting } from "./fixtures/vscode"
import * as vscode from "vscode"

const windowScopedSettings = [
	"v.vls.coverageDirectory",
	"v.vls.ownership",
	"v.vls.semanticTokens",
	"v.vls.callHierarchy",
	"v.vls.codeLens",
	"v.vls.presentation",
	"v.vls.inspections",
	"v.vls.codeActions",
] as const

type PackageSettings = {
	contributes: {
		configuration: {
			properties: Record<string, { scope?: string }>
		}
	}
}

function config(): vscode.WorkspaceConfiguration {
	return vscode.workspace.getConfiguration("v.vls")
}

describe("VLS feature settings", () => {
	it("sends nothing when nothing is explicitly configured", () => {
		resetVscode()
		assert.deepStrictEqual(newVlsSettingsOverrides(config()), {})
	})

	it("declares VLS settings as window-scoped", () => {
		const manifest = JSON.parse(
			fs.readFileSync(path.resolve(__dirname, "../../package.json"), "utf8"),
		) as PackageSettings
		const properties = manifest.contributes.configuration.properties
		for (const setting of windowScopedSettings) {
			assert.equal(properties[setting]?.scope, "window", setting)
		}
	})

	it("forwards the new scalar switches", () => {
		resetVscode()
		setSetting("v.vls.ownership", true)
		setSetting("v.vls.semanticTokens", "syntax")

		assert.deepStrictEqual(newVlsSettingsOverrides(config()), {
			ownership: true,
			semanticTokens: "syntax",
		})
	})

	it("forwards only known fields of a configured group", () => {
		resetVscode()
		setSetting("v.vls.presentation", {
			referenceLenses: false,
			structFieldLensThreshold: 3,
			unknownSetting: true,
		})
		setSetting("v.vls.callHierarchy", { incoming: false })

		assert.deepStrictEqual(newVlsSettingsOverrides(config()), {
			presentation: { referenceLenses: false, structFieldLensThreshold: 3 },
			callHierarchy: { incoming: false },
		})
	})

	it("lets the workspace value win", () => {
		resetVscode()
		setSetting("v.vls.ownership", false)
		setSetting("v.vls.ownership", true, "workspace")

		assert.deepStrictEqual(newVlsSettingsOverrides(config()), { ownership: true })
	})

	it("ignores workspace-folder values", () => {
		const inspector = {
			inspect<T>(key: string) {
				if (key !== "ownership") return undefined
				return {
					globalValue: false as T,
					workspaceFolderValue: true as T,
				}
			},
		}

		assert.deepStrictEqual(newVlsSettingsOverrides(inspector), { ownership: false })
	})

	it("keeps explicitly configured fields from lower scopes of a group", () => {
		// A workspace value must not drop the fields the user set globally.
		const inspector = {
			inspect<T>(key: string) {
				if (key !== "codeLens") return undefined
				return {
					globalValue: { run: false } as T,
					workspaceValue: { tests: false } as T,
				}
			},
		}

		assert.deepStrictEqual(newVlsSettingsOverrides(inspector), {
			codeLens: { run: false, tests: false },
		})
	})

	it("merges the native vls section and v.vls group by group", () => {
		assert.deepStrictEqual(
			mergeVlsSettings(
				{ presentation: { referenceLenses: false }, ownership: false },
				{ presentation: { structFieldLensThreshold: 3 } },
			),
			{
				presentation: { referenceLenses: false, structFieldLensThreshold: 3 },
				ownership: false,
			},
		)
	})
})

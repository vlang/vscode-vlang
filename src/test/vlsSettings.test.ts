import * as assert from "assert"
import { describe, it } from "node:test"
import { newVlsSettingsOverrides } from "../vlsSettings"
import { resetVscode, setSetting } from "./fixtures/vscode"
import * as vscode from "vscode"

function config(): vscode.WorkspaceConfiguration {
	return vscode.workspace.getConfiguration("v.vls")
}

describe("VLS feature settings", () => {
	it("sends nothing when nothing is explicitly configured", () => {
		resetVscode()
		assert.deepStrictEqual(newVlsSettingsOverrides(config()), {})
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

	it("lets the workspace folder value win", () => {
		resetVscode()
		setSetting("v.vls.ownership", false)
		setSetting("v.vls.ownership", true, "workspaceFolder")

		assert.deepStrictEqual(newVlsSettingsOverrides(config()), { ownership: true })
	})
})

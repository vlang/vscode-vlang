// VLS #565/#560 added feature switches that live in the `vls` configuration
// object. The extension's settings payload is a complete snapshot, so a key
// that is not sent clears any value VLS read from vls.json. Forward only keys
// the user explicitly configured, leaving project settings intact otherwise.

export interface ConfigInspector {
	inspect<T>(
		key: string,
	): { globalValue?: T; workspaceValue?: T; workspaceFolderValue?: T } | undefined
}

const groupKeys: Record<string, readonly string[]> = {
	callHierarchy: ["incoming", "outgoing"],
	codeLens: ["enabled", "run", "tests"],
	presentation: [
		"constantTypes",
		"enumValues",
		"rangeBounds",
		"implicitErrors",
		"anonymousReturns",
		"structFieldNames",
		"structFieldOrder",
		"referenceLenses",
		"implementationLenses",
		"inheritorLenses",
		"superinterfaceLenses",
		"structFieldLenses",
		"structFieldLensThreshold",
	],
	inspections: ["unusedParameter", "unusedVariable", "unusedImport", "mutReceiver"],
	codeActions: [
		"makePublic",
		"implementInterface",
		"generateConstructor",
		"extractInterface",
		"generateStr",
		"convertIfToMatch",
		"addMissingMatchArms",
		"makeMutable",
		"addAttributes",
		"removeUnusedImports",
	],
}

function configured<T>(config: ConfigInspector, key: string): T | undefined {
	const info = config.inspect<T>(key)
	if (!info) return undefined
	return info.workspaceFolderValue ?? info.workspaceValue ?? info.globalValue
}

/** Explicitly configured VLS feature settings, ready for the `settings.vls` payload. */
export function newVlsSettingsOverrides(config: ConfigInspector): Record<string, unknown> {
	const out: Record<string, unknown> = {}
	const semanticTokens = configured<string>(config, "semanticTokens")
	if (semanticTokens !== undefined) out.semanticTokens = semanticTokens
	const ownership = configured<boolean>(config, "ownership")
	if (ownership !== undefined) out.ownership = ownership
	for (const [group, allowed] of Object.entries(groupKeys)) {
		const value = configured<Record<string, unknown>>(config, group)
		if (!value || typeof value !== "object" || Array.isArray(value)) continue
		const patch: Record<string, unknown> = {}
		for (const [key, entry] of Object.entries(value)) {
			if (allowed.includes(key) && entry !== undefined) patch[key] = entry
		}
		if (Object.keys(patch).length > 0) out[group] = patch
	}
	return out
}

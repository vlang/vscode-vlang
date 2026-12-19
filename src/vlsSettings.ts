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

function isPlainObject(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value)
}

/** An object setting merged across scopes, most specific field wins.
 *
 * Unlike `configured`, this keeps explicitly set fields from lower scopes:
 * a global `codeLens: { run: false }` survives a workspace
 * `codeLens: { tests: false }`. Defaults are never injected.
 */
function configuredObject(
	config: ConfigInspector,
	key: string,
): Record<string, unknown> | undefined {
	const info = config.inspect<Record<string, unknown>>(key)
	if (!info) return undefined
	const merged: Record<string, unknown> = {}
	let found = false
	for (const scope of [info.globalValue, info.workspaceValue, info.workspaceFolderValue]) {
		if (!isPlainObject(scope)) continue
		found = true
		Object.assign(merged, scope)
	}
	return found ? merged : undefined
}

/** Merge two override snapshots group by group, the later one winning per field.
 *
 * Spreading the snapshots whole would drop unrelated members of a group when
 * both the native `vls` section and the extension's `v.vls` section configure
 * it - e.g. `vls.presentation.referenceLenses` would vanish as soon as
 * `v.vls.presentation.structFieldLensThreshold` is set.
 */
export function mergeVlsSettings(
	base: Record<string, unknown>,
	override: Record<string, unknown>,
): Record<string, unknown> {
	const out: Record<string, unknown> = { ...base }
	for (const [key, value] of Object.entries(override)) {
		const existing = out[key]
		out[key] =
			isPlainObject(existing) && isPlainObject(value) ? { ...existing, ...value } : value
	}
	return out
}

/** Explicitly configured VLS feature settings, ready for the `settings.vls` payload. */
export function newVlsSettingsOverrides(config: ConfigInspector): Record<string, unknown> {
	const out: Record<string, unknown> = {}
	const semanticTokens = configured<string>(config, "semanticTokens")
	if (semanticTokens !== undefined) out.semanticTokens = semanticTokens
	const ownership = configured<boolean>(config, "ownership")
	if (ownership !== undefined) out.ownership = ownership
	for (const [group, allowed] of Object.entries(groupKeys)) {
		const value = configuredObject(config, group)
		if (!value) continue
		const patch: Record<string, unknown> = {}
		for (const [key, entry] of Object.entries(value)) {
			if (allowed.includes(key) && entry !== undefined) patch[key] = entry
		}
		if (Object.keys(patch).length > 0) out[group] = patch
	}
	return out
}

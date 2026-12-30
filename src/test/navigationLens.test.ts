import * as assert from "node:assert/strict"
import { describe, it } from "node:test"
import * as vscode from "vscode"
import { isReferenceCommand, showReferences } from "../navigationLens"
import { resetVscode, state } from "./fixtures/vscode"

describe("VLS reference lens commands", () => {
	it("recognises the reference commands", () => {
		assert.equal(isReferenceCommand("vls.showReferences"), true)
		assert.equal(isReferenceCommand("vls.pickReferences"), true)
		assert.equal(isReferenceCommand("vls.showImplementations"), false)
	})

	it("asks VLS for references and opens the References peek", async () => {
		resetVscode()
		const executed: unknown[][] = []
		vscode.commands.registerCommand("editor.action.showReferences", (...args: unknown[]) => {
			executed.push(args)
			return undefined
		})
		const requests: { method: string; params: unknown }[] = []
		const client = {
			async sendRequest(method: string, params: unknown) {
				requests.push({ method, params })
				return [
					{
						uri: "file:///tmp/b.v",
						range: { start: { line: 1, character: 2 }, end: { line: 1, character: 3 } },
					},
				]
			},
			protocol2CodeConverter: {
				asUri(uri: string) {
					return { uri }
				},
				asLocation(location: unknown) {
					return { location }
				},
			},
		}

		const handled = await showReferences(client as never, ["file:///tmp/a.v", "3", "5"])

		assert.equal(handled, true)
		assert.deepEqual(requests, [
			{
				method: "workspace/executeCommand",
				params: {
					command: "vls.showReferences",
					arguments: ["file:///tmp/a.v", "3", "5"],
				},
			},
		])
		assert.equal(executed.length, 1)
		assert.deepEqual(executed[0]?.[0], { uri: "file:///tmp/a.v" })
		const position = executed[0]?.[1] as { line: number; character: number }
		assert.equal(position.line, 3)
		assert.equal(position.character, 5)
		assert.deepEqual(executed[0]?.[2], [
			{
				location: {
					uri: "file:///tmp/b.v",
					range: { start: { line: 1, character: 2 }, end: { line: 1, character: 3 } },
				},
			},
		])
	})

	it("reports an empty reference result", async () => {
		resetVscode()
		const client = {
			async sendRequest() {
				return []
			},
			protocol2CodeConverter: {
				asUri(uri: string) {
					return { uri }
				},
				asLocation(location: unknown) {
					return location
				},
			},
		}

		assert.equal(await showReferences(client as never, ["file:///tmp/a.v", "0", "0"]), true)
		assert.deepEqual(state.information, ["No references found."])
	})

	it("rejects malformed lens arguments", async () => {
		assert.equal(await showReferences({} as never, ["file:///tmp/a.v"]), false)
		assert.equal(await showReferences({} as never, [42, "0", "0"]), false)
	})
})

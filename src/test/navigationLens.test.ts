import * as assert from "node:assert/strict"
import { beforeEach, describe, it } from "node:test"
import * as vscode from "vscode"
import { executeVlsCommand } from "../navigationLens"
import { resetVscode } from "./fixtures/vscode"

const client = {
	protocol2CodeConverter: {
		asUri: (uri: string) => ({ converted: uri }),
		asLocation: (location: unknown) => ({ converted: location }),
	},
} as never

const lensArgs = ["file:///tmp/a.v", "3", "5"]

function location(line: number) {
	return {
		uri: "file:///tmp/b.v",
		range: { start: { line, character: 2 }, end: { line, character: 3 } },
	}
}

describe("VLS navigation lens commands", () => {
	let shown: unknown[][]
	let sent: unknown[][]

	beforeEach(() => {
		resetVscode()
		shown = []
		sent = []
		vscode.commands.registerCommand("editor.action.goToLocations", (...args: unknown[]) => {
			shown.push(args)
		})
	})

	function run(name: string, args: unknown[], response: unknown) {
		return executeVlsCommand(client, name, args, (...request) => {
			sent.push(request)
			return response
		})
	}

	for (const [name, request, message] of [
		["vls.pickReferences", "vls.showReferences", "No references found."],
		["vls.showReferences", "vls.showReferences", "No references found."],
		["vls.showImplementations", "vls.showImplementations", "No implementations found."],
		["vls.showInheritors", "vls.showInheritors", "No inheritors found."],
		["vls.showSuperinterfaces", "vls.showSuperinterfaces", "No superinterfaces found."],
		["vls.showFields", "vls.showFields", "No fields found."],
	] as const) {
		it(`shows the locations of ${name}`, async () => {
			await run(name, lensArgs, [location(1)])

			assert.deepEqual(sent, [[request, lensArgs]])
			assert.deepEqual(shown, [
				[
					{ converted: "file:///tmp/a.v" },
					new vscode.Position(3, 5),
					[{ converted: location(1) }],
					// VS Code peeks only when there are several locations.
					"peek",
					message,
				],
			])
		})
	}

	for (const [label, response, expected] of [
		["several locations", [location(1), location(4)], [location(1), location(4)]],
		["no locations", [], []],
		["a null result", null, []],
	] as const) {
		it(`passes on ${label}`, async () => {
			await run("vls.showReferences", lensArgs, response)

			assert.equal(shown.length, 1)
			assert.deepEqual(
				shown[0]?.[2],
				expected.map((converted) => ({ converted })),
			)
		})
	}

	it("forwards unrelated commands and malformed lens arguments unchanged", async () => {
		const requests: [string, unknown[]][] = [
			["vls.somethingElse", lensArgs],
			["vls.showReferences", []],
			["vls.showReferences", ["file:///tmp/a.v", "3"]],
			["vls.showReferences", [42, "3", "5"]],
			["vls.pickReferences", ["file:///tmp/a.v", "x", "5"]],
			["vls.showFields", ["file:///tmp/a.v", "3", "-1"]],
		]
		for (const [name, args] of requests) {
			assert.equal(await run(name, args, "server result"), "server result")
		}
		assert.deepEqual(sent, requests)
		assert.deepEqual(shown, [])
	})
})

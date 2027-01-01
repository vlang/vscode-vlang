import type { Location } from "vscode"
import * as assert from "assert"
import { describe, it } from "node:test"
import {
	handleVlsNavigationCommand,
	isVlsNavigationCommand,
	type LspLocation,
	type LocationConverter,
	vlsNavigationCommands,
} from "../vlsNavigation"
import { Position, resetVscode, state, Uri } from "./fixtures/vscode"

const location: LspLocation = {
	uri: "file:///project/main.v",
	range: {
		start: { line: 4, character: 2 },
		end: { line: 4, character: 8 },
	},
}

const converter: LocationConverter = {
	asLocation(value: LspLocation): Location {
		return { uri: Uri.parse(value.uri), range: undefined } as unknown as Location
	},
}

describe("VLS navigation lenses", () => {
	it("recognises every location-returning navigation command handled here", () => {
		for (const command of vlsNavigationCommands) {
			assert.ok(isVlsNavigationCommand(command), command)
		}
		assert.ok(!isVlsNavigationCommand("vls.runFile"))
		assert.ok(!isVlsNavigationCommand("vls.generateTest"))
	})

	it("opens the references picker with the locations VLS returns", async () => {
		resetVscode()
		const shown: unknown[][] = []
		state.commands.set("editor.action.showReferences", (...args: unknown[]) => {
			shown.push(args)
			return undefined
		})
		const forwarded: unknown[][] = []
		const next = async (_name: string, args: unknown[]): Promise<unknown> => {
			forwarded.push(args)
			return [location]
		}

		const result = await handleVlsNavigationCommand(
			"vls.showReferences",
			["file:///project/main.v", "12", "3"],
			next,
			converter,
		)

		assert.equal(result, undefined)
		assert.deepStrictEqual(forwarded, [["file:///project/main.v", "12", "3"]])
		assert.equal(shown.length, 1)
		const first = shown[0]!
		assert.deepStrictEqual(first[1], new Position(12, 3))
		assert.equal((first[2] as unknown[]).length, 1)
		assert.equal(state.errors.length, 0)
	})

	it("handles every navigation command through the same path", async () => {
		resetVscode()
		const shown: unknown[][] = []
		state.commands.set("editor.action.showReferences", (...args: unknown[]) => {
			shown.push(args)
			return undefined
		})
		const next = async (): Promise<unknown> => [location]

		for (const command of vlsNavigationCommands) {
			await handleVlsNavigationCommand(
				command,
				["file:///project/main.v", "0", "1"],
				next,
				converter,
			)
		}

		assert.equal(shown.length, vlsNavigationCommands.length)
	})

	it("forwards non-navigation commands without a picker", async () => {
		resetVscode()
		const forwarded: string[] = []
		const next = async (name: string): Promise<unknown> => {
			forwarded.push(name)
			return null
		}

		const result = await handleVlsNavigationCommand(
			"vls.generateTest",
			["file:///project/main.v"],
			next,
			converter,
		)

		assert.deepStrictEqual(forwarded, ["vls.generateTest"])
		assert.equal(result, null)
		assert.equal(state.information.length, 0)
	})

	it("explains a lens invoked without position arguments", async () => {
		resetVscode()
		let called = false
		const next = async (): Promise<unknown> => {
			called = true
			return [location]
		}

		await handleVlsNavigationCommand("vls.showFields", [], next, converter)

		assert.ok(!called)
		assert.deepStrictEqual(state.information, ["Invoke this command from a VLS code lens."])
	})

	it("reports a failed VLS request without throwing", async () => {
		resetVscode()
		const next = async (): Promise<unknown> => {
			throw new Error("server down")
		}

		await handleVlsNavigationCommand(
			"vls.showReferences",
			["file:///project/main.v", "0", "1"],
			next,
			converter,
		)

		assert.deepStrictEqual(state.errors, ["VLS: server down"])
	})
})

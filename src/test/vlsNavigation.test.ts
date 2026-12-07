import type { ExtensionContext, Location } from "vscode"
import * as assert from "assert"
import { describe, it } from "node:test"
import {
	registerVlsNavigationCommands,
	showVlsNavigation,
	vlsNavigationCommands,
	type LspLocation,
	type VlsNavigationClient,
} from "../vlsNavigation"
import { Position, resetVscode, state, Uri } from "./fixtures/vscode"

const location: LspLocation = {
	uri: "file:///project/main.v",
	range: {
		start: { line: 4, character: 2 },
		end: { line: 4, character: 8 },
	},
}

function fakeClient(requests: unknown[]): VlsNavigationClient {
	return {
		async sendRequest<T>(method: string, params: unknown): Promise<T> {
			requests.push({ method, params })
			return [location] as T
		},
		protocol2CodeConverter: {
			asLocation(value: LspLocation): Location {
				return { uri: Uri.parse(value.uri), range: undefined } as unknown as Location
			},
		},
	}
}

function registerClient(getClient: () => VlsNavigationClient | undefined): void {
	const context = { subscriptions: [] } as unknown as ExtensionContext
	registerVlsNavigationCommands(context, getClient)
	assert.equal(state.commands.size, vlsNavigationCommands.length)
}

describe("VLS navigation lenses", () => {
	it("registers every command VLS documents", () => {
		resetVscode()
		registerClient(() => undefined)
		for (const command of vlsNavigationCommands) {
			assert.ok(state.commands.has(command), command)
		}
	})

	it("sends the lens request and opens the references picker", async () => {
		resetVscode()
		const shown: unknown[][] = []
		state.commands.set("editor.action.showReferences", (...args: unknown[]) => {
			shown.push(args)
			return undefined
		})
		const requests: unknown[] = []
		registerClient(() => fakeClient(requests))

		await state.commands.get("vls.showReferences")!("file:///project/main.v", "12", "3")

		assert.deepStrictEqual(requests, [
			{
				method: "workspace/executeCommand",
				params: {
					command: "vls.showReferences",
					arguments: ["file:///project/main.v", "12", "3"],
				},
			},
		])
		assert.equal(shown.length, 1)
		const first = shown[0]!
		assert.deepStrictEqual(first[1], new Position(12, 3))
		assert.equal((first[2] as unknown[]).length, 1)
		assert.equal(state.errors.length, 0)
	})

	it("handles implementations and hierarchy lenses through the same path", async () => {
		resetVscode()
		const shown: unknown[][] = []
		state.commands.set("editor.action.showReferences", (...args: unknown[]) => {
			shown.push(args)
			return undefined
		})
		const requests: unknown[] = []
		registerClient(() => fakeClient(requests))

		for (const command of vlsNavigationCommands.slice(1)) {
			await state.commands.get(command)!("file:///project/main.v", "0", "1")
		}

		assert.equal(shown.length, vlsNavigationCommands.length - 1)
		assert.deepStrictEqual(
			requests.map((request) => (request as { params: { command: string } }).params.command),
			vlsNavigationCommands.slice(1),
		)
	})

	it("says the server is down instead of sending a request", async () => {
		resetVscode()
		const requests: unknown[] = []
		registerClient(() => undefined)

		await state.commands.get("vls.showFields")!("file:///project/main.v", "0", "1")

		assert.equal(requests.length, 0)
		assert.deepStrictEqual(state.information, ["VLS is not running."])
	})

	it("reports malformed lens arguments", async () => {
		resetVscode()
		const requests: unknown[] = []
		registerClient(() => fakeClient(requests))

		await state.commands.get("vls.showReferences")!("file:///project/main.v", 12, 3)

		assert.equal(requests.length, 0)
		assert.equal(state.errors.length, 1)
		assert.match(state.errors[0]!, /Invalid VLS navigation lens arguments/)
	})

	it("rejects non-array location results without throwing", async () => {
		resetVscode()
		const shown: unknown[][] = []
		state.commands.set("editor.action.showReferences", (...args: unknown[]) => {
			shown.push(args)
			return undefined
		})
		const client: VlsNavigationClient = {
			async sendRequest<T>(): Promise<T> {
				return null as T
			},
			protocol2CodeConverter: {
				asLocation(): Location {
					throw new Error("should not convert")
				},
			},
		}

		await showVlsNavigation("vls.showReferences", ["file:///project/main.v", "0", "1"], client)

		assert.equal(shown.length, 1)
		assert.deepStrictEqual(shown[0]![2], [])
	})
})

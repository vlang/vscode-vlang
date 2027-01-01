import * as assert from "node:assert/strict"
import { describe, it } from "node:test"
import { GgColorProvider } from "../ggColors"
import { Color } from "./fixtures/vscode"

const document = {
	getText: () => "gg.rgba(10, 20, 30, 128)",
	positionAt: (offset: number) => ({ line: 0, character: offset }),
} as unknown as import("vscode").TextDocument

describe("gg color provider", () => {
	it("reads alpha from gg.rgba", () => {
		const colors = new GgColorProvider().provideDocumentColors(document)
		assert.equal(colors.length, 1)
		assert.ok(Math.abs(colors[0]!.color.alpha - 128 / 255) < 1e-9)
	})
	it("emits gg.rgba when alpha is not opaque", () => {
		const presentation = new GgColorProvider().provideColorPresentations(
			new Color(10 / 255, 20 / 255, 30 / 255, 128 / 255),
		)
		assert.equal(presentation[0]?.label, "gg.rgba(10, 20, 30, 128)")
	})
	it("keeps gg.rgb for opaque colors", () => {
		const presentation = new GgColorProvider().provideColorPresentations(new Color(1, 0, 0, 1))
		assert.equal(presentation[0]?.label, "gg.rgb(255, 0, 0)")
	})
})

import * as assert from "node:assert/strict"
import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import { afterEach, beforeEach, describe, it } from "node:test"
import { scanVebRoutes } from "../vebRoutes"

describe("VEB route scanning", () => {
	let root = ""

	beforeEach(() => {
		root = fs.mkdtempSync(path.join(os.tmpdir(), "veb-routes-"))
	})

	afterEach(() => {
		fs.rmSync(root, { recursive: true, force: true })
	})

	function scan(source: string): { method: string; path: string; handler: string }[] {
		fs.writeFileSync(path.join(root, "routes.v"), source)
		return scanVebRoutes(root).map(({ method, path: routePath, handler }) => ({
			method,
			path: routePath,
			handler,
		}))
	}

	it("reads the method from a separate attribute", () => {
		assert.deepEqual(scan("@['/create'; post]\nfn (mut app App) create() veb.Result {\n"), [
			{ method: "POST", path: "/create", handler: "create" },
		])
	})

	it("keeps an explicit GET route", () => {
		assert.deepEqual(scan("@['/index'; get]\nfn (mut app App) index() veb.Result {\n"), [
			{ method: "GET", path: "/index", handler: "index" },
		])
	})

	it("infers the path from the handler for a method-only attribute", () => {
		assert.deepEqual(scan("@[post]\nfn (mut app App) create() veb.Result {\n"), [
			{ method: "POST", path: "/create", handler: "create" },
		])
	})

	it("emits every declared method", () => {
		assert.deepEqual(scan("@['/item'; get; delete]\nfn (mut app App) item() veb.Result {\n"), [
			{ method: "GET", path: "/item", handler: "item" },
			{ method: "DELETE", path: "/item", handler: "item" },
		])
	})

	it("defaults to GET for a path-only attribute", () => {
		assert.deepEqual(scan("@['/about']\nfn (mut app App) about() veb.Result {\n"), [
			{ method: "GET", path: "/about", handler: "about" },
		])
	})

	it("ignores attributes that declare no route", () => {
		assert.deepEqual(scan("@[deprecated]\nfn (mut app App) old() veb.Result {\n"), [])
	})
})

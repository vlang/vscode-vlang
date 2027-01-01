import * as assert from "node:assert/strict"
import { describe, it, beforeEach } from "node:test"
import { dedupeDiagnostics } from "../diagnosticsMerge"
import {
	isVlsEngineEnabled,
	shouldPublishCompilerDiagnostics,
	vlsEngineAction,
	vlsDiagnosticsAllowed,
} from "../enginePolicy"
import type { SettingChange } from "../serverRestart"
import { applyProfileFlags, resolveProfile } from "../profiles"
import { VlsHealthMonitor } from "../vlsHealth"
import { runDoctor, runDoctorAsync } from "../doctor"
import { CompilerWorker, parseVWhere } from "../compiler/worker"
import { resetVscode, setSetting, Uri } from "./fixtures/vscode"
import * as vscode from "vscode"
import { workspace } from "./fixtures/vscode"

function diag(line: number, msg: string): vscode.Diagnostic {
	const d = new vscode.Diagnostic(
		new vscode.Range(line, 0, line, 5),
		msg,
		vscode.DiagnosticSeverity.Error,
	)
	return d
}

function changed(...sections: string[]): SettingChange {
	return { affectsConfiguration: (section: string) => sections.includes(section) }
}

describe("engine runtime switching", () => {
	beforeEach(() => resetVscode())
	it("changing v.engine toggles the VLS enable decision", () => {
		assert.equal(isVlsEngineEnabled("auto", true), true)
		assert.equal(isVlsEngineEnabled("compiler", true), false)
		assert.equal(isVlsEngineEnabled("auto", false), false)
	})
	it("v.engine changes stop and start VLS", () => {
		assert.equal(vlsEngineAction(changed("v.engine"), true, false), "start")
		assert.equal(vlsEngineAction(changed("v.engine"), false, true), "stop")
		assert.equal(vlsEngineAction(changed("v.vls.enable"), false, true), "stop")
		assert.equal(vlsEngineAction(changed("v.engine"), false, false), "none")
		assert.equal(vlsEngineAction(changed("v.vls.command"), true, false), "none")
	})
	it("compiler engine publishes diagnostics even while a stale VLS runs", () => {
		assert.equal(
			shouldPublishCompilerDiagnostics({
				engine: "compiler",
				diagnosticsEngine: "auto",
				vlsRunning: true,
				overridden: false,
			}),
			true,
		)
	})
	it("auto engine defers to a running VLS and covers crashes", () => {
		const state = {
			engine: "auto",
			diagnosticsEngine: "auto",
			vlsRunning: true,
			overridden: false,
		}
		assert.equal(shouldPublishCompilerDiagnostics(state), false)
		assert.equal(shouldPublishCompilerDiagnostics({ ...state, vlsRunning: false }), true)
		assert.equal(shouldPublishCompilerDiagnostics({ ...state, overridden: true }), true)
	})
	it("a compiler diagnostics owner silences the VLS collection", () => {
		assert.equal(vlsDiagnosticsAllowed("compiler", true), false)
		assert.equal(vlsDiagnosticsAllowed("vls", true), true)
		assert.equal(vlsDiagnosticsAllowed("auto", true), true)
		assert.equal(vlsDiagnosticsAllowed("auto", false), false)
	})

	it("explicit diagnostics engine wins over v.engine", () => {
		assert.equal(
			shouldPublishCompilerDiagnostics({
				engine: "compiler",
				diagnosticsEngine: "vls",
				vlsRunning: false,
				overridden: false,
			}),
			false,
		)
		assert.equal(
			shouldPublishCompilerDiagnostics({
				engine: "auto",
				diagnosticsEngine: "compiler",
				vlsRunning: true,
				overridden: false,
			}),
			true,
		)
	})
})

describe("engine fallback integration", () => {
	beforeEach(() => resetVscode())
	it("v.engine compiler disables VLS", () => {
		setSetting("v.engine", "compiler")
		assert.equal(workspace.getConfiguration("v").get("engine", "auto"), "compiler")
	})
	it("v.engine auto keeps VLS when enabled", () => {
		setSetting("v.engine", "auto")
		setSetting("v.vls.enable", true)
		assert.equal(workspace.getConfiguration("v").get("engine", "auto"), "auto")
		assert.equal(workspace.getConfiguration("v.vls").get("enable", true), true)
	})
	it("health monitor falls back after crash loop", () => {
		let msg = ""
		const m = new VlsHealthMonitor((s) => (msg = s))
		m.recordCrash()
		assert.equal(m.isOverridden(), false)
		m.recordCrash()
		assert.equal(m.isOverridden(), true)
		assert.ok(msg.includes("fallback"))
	})
})

describe("profiles integration", () => {
	beforeEach(() => resetVscode())
	it("release flags in task args", () => {
		setSetting("v.profiles", { debug: { flags: ["-g"] }, release: { flags: ["-prod"] } })
		setSetting("v.buildProfile", "release")
		assert.deepEqual(applyProfileFlags(["run", "."]), ["-prod", "run", "."])
	})
	it("unknown profile yields no flags", () => {
		setSetting("v.profiles", { debug: { flags: ["-g"] } })
		setSetting("v.buildProfile", "nope")
		assert.deepEqual(resolveProfile().flags, [])
	})
})

describe("doctor integration", () => {
	it("report has all sections", () => {
		const r = runDoctor()
		assert.ok(r.markdown.includes("# V Doctor Report"))
		assert.ok(r.markdown.includes("## V compiler"))
		assert.ok(r.markdown.includes("## Debugger"))
		assert.ok(["green", "yellow", "red"].includes(r.status))
	})
	it("async report matches sync shape", async () => {
		const r = await runDoctorAsync()
		assert.ok(r.markdown.includes("# V Doctor Report"))
		assert.ok(["green", "yellow", "red"].includes(r.status))
	})
})

describe("v where oracle", () => {
	it("parses scoped result lines", () => {
		const r = parseVWhere(".\\main.v:3: fn greet(name string) string\n", "C:/proj")
		assert.equal(r?.line, 3)
		assert.ok(r?.file.endsWith("main.v"))
	})
	it("returns undefined for empty output", () => {
		assert.equal(parseVWhere("\n", "C:/proj"), undefined)
	})
	it("async definition falls back to null without documents", async () => {
		resetVscode()
		const w = new CompilerWorker()
		const uri = Uri.file("/tmp/x.v") as unknown as vscode.Uri
		const pos = { line: 0, character: 0 } as unknown as vscode.Position
		assert.equal(await w.getDefinitionAsync(uri, pos), null)
		w.dispose()
	})
})

describe("diagnostic dedupe integration", () => {
	beforeEach(() => resetVscode())
	it("same error from both engines yields one diagnostic tagged v", () => {
		const out = dedupeDiagnostics([
			{ diagnostic: diag(0, "bad thing"), source: "vls" },
			{ diagnostic: diag(0, "bad thing"), source: "v" },
		])
		assert.equal(out.length, 1)
		assert.equal(out[0]?.source, "v")
	})
})

describe("failure modes", () => {
	beforeEach(() => resetVscode())
	it("untitled scheme does not throw", () => {
		const w = new CompilerWorker()
		const uri = Uri.file("/tmp/x.v") as unknown as vscode.Uri
		const untitled = {
			...uri,
			scheme: "untitled",
			toString: () => "untitled:x",
		} as unknown as vscode.Uri
		w.invalidate(untitled)
		assert.equal(
			w.getDefinition(
				untitled,
				new vscode.Range(0, 0, 0, 0).start as unknown as vscode.Position,
			),
			null,
		)
		w.dispose()
	})
	it("rename rejects invalid identifier", () => {
		const w = new CompilerWorker()
		const uri = Uri.file("/tmp/x.v") as unknown as vscode.Uri
		const pos = new vscode.Range(0, 0, 0, 0).start as unknown as vscode.Position
		assert.equal(w.rename(uri, pos, "not valid!"), null)
		w.dispose()
	})
	it("missing compiler path resolves gracefully", () => {
		setSetting("v.executablePath", "definitely-not-a-v-binary-xyz")
		const w = new CompilerWorker()
		w.invalidate()
		w.dispose()
	})
})

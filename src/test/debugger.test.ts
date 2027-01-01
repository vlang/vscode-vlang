import * as assert from "assert"
import * as fs from "fs"
import * as os from "os"
import * as path from "path"
import { beforeEach, describe, it } from "node:test"
import type * as vscode from "vscode"
import { selectAdapter, VDebugConfigurationProvider } from "../debugger"
import { resetVscode, setSetting, state } from "./fixtures/vscode"

// The pipe only exists to skip the local gdb probe in these tests; node is
// always resolvable while the tests run, the remote gdb is never executed.
const pipeTransport = {
	pipeProgram: process.execPath,
	pipeArgs: ["remote"],
	debuggerPath: "/usr/bin/gdb",
}

function attachConfig(
	processId: string | undefined,
	extra: Record<string, unknown> = {},
): vscode.DebugConfiguration {
	return {
		type: "v",
		request: "attach",
		name: "attach",
		program: "/tmp/app",
		...(processId !== undefined ? { processId } : {}),
		pipeTransport,
		...extra,
	}
}

describe("V debug configuration provider", () => {
	beforeEach(() => resetVscode())

	it("keeps the picker reference for the substituted hook", async () => {
		// At the first hook VS Code has not run ${command:...} yet. The
		// provider must not validate it as a PID (it used to cancel with
		// "attach needs a processId, a coreFile, or a remote target").
		const provider = new VDebugConfigurationProvider()
		const resolved = await provider.resolveDebugConfiguration(
			undefined,
			attachConfig("${command:v.pickProcess}"),
		)
		assert.ok(resolved)
		assert.strictEqual(resolved.processId, "${command:v.pickProcess}")
		assert.strictEqual(resolved.pid, undefined)
		assert.deepStrictEqual(state.errors, [])
		assert.strictEqual(state.quickPicks, 0)
	})

	it("keeps a custom command reference for the substituted hook", async () => {
		const provider = new VDebugConfigurationProvider()
		const resolved = await provider.resolveDebugConfiguration(
			undefined,
			attachConfig("${command:myExtension.getPid}"),
		)
		assert.ok(resolved)
		assert.strictEqual(resolved.processId, "${command:myExtension.getPid}")
		assert.deepStrictEqual(state.errors, [])
	})

	it("converts a numeric processId in the first hook", async () => {
		const provider = new VDebugConfigurationProvider()
		const resolved = await provider.resolveDebugConfiguration(undefined, attachConfig("1234"))
		assert.ok(resolved)
		assert.strictEqual(resolved.pid, 1234)
		assert.strictEqual(resolved.processId, undefined)
	})

	it("converts a substituted command result to a pid in the second hook", async () => {
		const provider = new VDebugConfigurationProvider()
		const first = await provider.resolveDebugConfiguration(
			undefined,
			attachConfig("${command:myExtension.getPid}"),
		)
		assert.ok(first)
		const second = await provider.resolveDebugConfigurationWithSubstitutedVariables(undefined, {
			...first,
			processId: "4321",
		})
		assert.ok(second)
		assert.strictEqual(second.pid, 4321)
		assert.strictEqual(second.processId, undefined)
	})

	it("rejects a substituted value that is not a PID in the second hook", async () => {
		const provider = new VDebugConfigurationProvider()
		const first = await provider.resolveDebugConfiguration(
			undefined,
			attachConfig("${command:myExtension.getPid}"),
		)
		assert.ok(first)
		const second = await provider.resolveDebugConfigurationWithSubstitutedVariables(undefined, {
			...first,
			processId: "not-a-pid",
		})
		assert.strictEqual(second, undefined)
		assert.match(state.errors[0] ?? "", /is not a process ID/)
	})

	it("does not set a pid next to a core file in the second hook", async () => {
		// GDB DAP tries pid first, so a pid added after substitution would
		// silently ignore the core dump the user asked for.
		const provider = new VDebugConfigurationProvider()
		const resolved = await provider.resolveDebugConfigurationWithSubstitutedVariables(
			undefined,
			{
				type: "v",
				request: "attach",
				name: "attach",
				program: "/tmp/app",
				processId: "4321",
				coreFile: "/tmp/core.test",
			},
		)
		assert.ok(resolved)
		assert.strictEqual(resolved.pid, undefined)
		assert.strictEqual(resolved.processId, undefined)
		assert.strictEqual(resolved.coreFile, "/tmp/core.test")
	})

	it("reports an attach with nothing to attach to in the second hook", async () => {
		const provider = new VDebugConfigurationProvider()
		const resolved = await provider.resolveDebugConfigurationWithSubstitutedVariables(
			undefined,
			{ type: "v", request: "attach", name: "attach", program: "/tmp/app" },
		)
		assert.strictEqual(resolved, undefined)
		assert.match(state.errors[0] ?? "", /attach needs a processId/)
	})

	it("passes a command reference through to cppdbg", async () => {
		// cpptools substitutes ${command:...} itself, so the cppdbg fallback
		// keeps the reference instead of converting it.
		setSetting("v.debug.adapter", "cppdbg")
		state.extensions.set("ms-vscode.cpptools", {})
		const provider = new VDebugConfigurationProvider()
		const resolved = await provider.resolveDebugConfiguration(undefined, {
			...attachConfig("${command:myExtension.getPid}"),
			miDebuggerPath: process.execPath,
		})
		assert.ok(resolved)
		assert.strictEqual(resolved.type, "cppdbg")
		assert.strictEqual(resolved.processId, "${command:myExtension.getPid}")
		assert.deepStrictEqual(state.errors, [])
	})

	it("defers input and env variable PIDs until substitution", async () => {
		for (const variable of ["${input:pid}", "${env:V_DEBUG_PID}"]) {
			resetVscode()
			const provider = new VDebugConfigurationProvider()
			const resolved = await provider.resolveDebugConfiguration(
				undefined,
				attachConfig(variable),
			)
			assert.ok(resolved, variable)
			assert.strictEqual(resolved.processId, variable)
			assert.strictEqual(resolved.pid, undefined)
			assert.deepStrictEqual(state.errors, [])
		}
	})

	it("converts a substituted input variable to a pid in the second hook", async () => {
		const provider = new VDebugConfigurationProvider()
		const first = await provider.resolveDebugConfiguration(
			undefined,
			attachConfig("${input:pid}"),
		)
		assert.ok(first)
		const second = await provider.resolveDebugConfigurationWithSubstitutedVariables(undefined, {
			...first,
			processId: "4321",
		})
		assert.ok(second)
		assert.strictEqual(second.pid, 4321)
		assert.strictEqual(second.processId, undefined)
	})

	it("rejects a core file on cppdbg even with a numeric PID", async () => {
		// cppdbg drops coreFile, so a live PID next to a dump would silently
		// attach to the process instead of opening the requested dump.
		setSetting("v.debug.adapter", "cppdbg")
		state.extensions.set("ms-vscode.cpptools", {})
		const provider = new VDebugConfigurationProvider()
		const resolved = await provider.resolveDebugConfiguration(undefined, {
			...attachConfig("1234"),
			coreFile: "/tmp/core.test",
			miDebuggerPath: process.execPath,
		})
		assert.strictEqual(resolved, undefined)
		assert.match(state.errors[0] ?? "", /core-file attach needs the built-in adapter/)
	})

	it("falls back to cppdbg for a remote LLDB launch over a pipe", async () => {
		// The pipe branch used to return lldb-dap before the remote guard ran,
		// leaving an untranslated miDebuggerServerAddress in the payload.
		setSetting("v.debug.adapter", "auto")
		state.extensions.set("ms-vscode.cpptools", {})
		const selection = await selectAdapter("lldb", "/remote/lldb-dap", undefined, {
			pipeTransport: true,
			remote: true,
		})
		assert.deepStrictEqual(selection, { adapter: "cppdbg", coreFileDap: false })
		assert.deepStrictEqual(state.errors, [])
	})

	it("rejects a remote launch over a pipe on a built-in adapter", async () => {
		for (const configured of ["gdb-dap", "lldb-dap"]) {
			resetVscode()
			setSetting("v.debug.adapter", configured)
			state.extensions.set("ms-vscode.cpptools", {})
			const selection = await selectAdapter("gdb", "/remote/gdb", undefined, {
				pipeTransport: true,
				remote: true,
			})
			assert.strictEqual(selection, undefined, configured)
			assert.match(state.errors[0] ?? "", /miDebuggerServerAddress/, configured)
		}
	})

	it("rejects a remote pipe launch without remoteProgram before compiling", async () => {
		// The debugger runs on the remote host of the pipe, so the freshly
		// compiled local temp binary does not exist there. Fail early with
		// an actionable message instead of handing over a local path.
		const provider = new VDebugConfigurationProvider()
		const resolved = await provider.resolveDebugConfiguration(undefined, {
			type: "v",
			request: "launch",
			name: "Remote launch",
			program: "/workspace/main.v",
			pipeTransport,
		})
		assert.strictEqual(resolved, undefined)
		assert.match(state.errors[0] ?? "", /remoteProgram/)
	})

	it("uses remoteProgram as the executable for a remote pipe launch", async () => {
		// With an explicit path to an existing remote executable, no local
		// compilation is needed and the remote path reaches the adapter.
		const provider = new VDebugConfigurationProvider()
		const resolved = await provider.resolveDebugConfiguration(undefined, {
			type: "v",
			request: "launch",
			name: "Remote launch",
			program: "/workspace/main.v",
			remoteProgram: "/remote/bin/app",
			pipeTransport,
		})
		assert.ok(resolved)
		assert.strictEqual(resolved.program, "/remote/bin/app")
		assert.strictEqual(resolved.cwd, "/remote/bin")
		assert.deepStrictEqual(state.errors, [])
	})

	it("uses remoteProgram for a cppdbg remote pipe launch too", async () => {
		setSetting("v.debug.adapter", "cppdbg")
		state.extensions.set("ms-vscode.cpptools", {})
		const provider = new VDebugConfigurationProvider()
		const resolved = await provider.resolveDebugConfiguration(undefined, {
			type: "v",
			request: "launch",
			name: "Remote launch",
			program: "/workspace/main.v",
			remoteProgram: "/remote/bin/app",
			miDebuggerPath: process.execPath,
			pipeTransport,
		})
		assert.ok(resolved)
		assert.strictEqual(resolved.type, "cppdbg")
		assert.strictEqual(resolved.program, "/remote/bin/app")
		assert.deepStrictEqual(state.errors, [])
	})

	it("still compiles locally for a launch without pipeTransport", async () => {
		// A remoteProgram setting must not change the local path: local
		// launches keep compiling to a fresh temporary binary.
		const fakeV = createFakeVCompiler()
		setSetting("v.executablePath", fakeV.path)
		setSetting("v.debug.adapter", "cppdbg")
		state.extensions.set("ms-vscode.cpptools", {})
		const provider = new VDebugConfigurationProvider()
		let binary: string | undefined
		try {
			const resolved = await provider.resolveDebugConfiguration(undefined, {
				type: "v",
				request: "launch",
				name: "Local launch",
				program: "/workspace/main.v",
				cwd: process.cwd(),
				remoteProgram: "/remote/bin/app",
				miDebuggerPath: process.execPath,
			})
			assert.ok(resolved)
			assert.notStrictEqual(resolved.program, "/remote/bin/app")
			assert.strictEqual(path.dirname(resolved.program), os.tmpdir())
			assert.match(path.basename(resolved.program), /^v-debug-.*-main/)
			assert.ok(fs.existsSync(resolved.program))
			binary = resolved.program
			assert.deepStrictEqual(state.errors, [])
		} finally {
			if (binary) {
				fs.rmSync(binary, { force: true })
			}
			fs.rmSync(fakeV.dir, { recursive: true, force: true })
		}
	})
})

/** A tiny stand-in for `v` that only creates the `-o` output file. */
function createFakeVCompiler(): { dir: string; path: string } {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "v-debug-test-"))
	if (process.platform === "win32") {
		const script = path.join(dir, "fake-v.cmd")
		fs.writeFileSync(
			script,
			[
				"@echo off",
				":loop",
				'if "%~1"=="" exit /b 0',
				'if /i not "%~1"=="-o" goto next',
				'echo fake > "%~2"',
				"exit /b 0",
				":next",
				"shift",
				"goto loop",
				"",
			].join("\r\n"),
		)
		return { dir, path: script }
	}
	const script = path.join(dir, "fake-v")
	fs.writeFileSync(
		script,
		[
			"#!/bin/sh",
			'while [ "$#" -gt 0 ]; do',
			'  if [ "$1" = "-o" ]; then',
			'    printf fake > "$2"',
			"    exit 0",
			"  fi",
			"  shift",
			"done",
			"exit 0",
			"",
		].join("\n"),
		{ mode: 0o755 },
	)
	return { dir, path: script }
}

import "./toolInstallation.test"
import "./toolVersions.test"
import "./toolProvisioning.test"
import "./vlsSupport.test"
import "./lifecycle.test"
import * as assert from "assert"
import * as fs from "fs"
import * as os from "os"
import * as path from "path"
import { describe, it } from "node:test"
import type { ExtensionContext } from "vscode"
import { commandCategory, registerCommandPicker } from "../commandPicker"
import { commands, resetVscode } from "./fixtures/vscode"
import {
	activeBuildTaskSpec,
	activeRunTaskSpec,
	codeLensTaskSpec,
	shouldSaveTaskDocument,
	standaloneTaskScope,
	taskCoverageRoot,
	taskWorkingDirectory,
	workspaceTaskSpec,
} from "../taskSpec"
import { configuredCommand, expandConfiguredPath, serverCommand } from "../vCommand"
import { vDocumentSelector } from "../documentSelector"
import { VSemanticTokensProvider, legend } from "../semanticTokens"
import {
	canonicalFilePath,
	coverageArgsForRun,
	fileModificationStateMatches,
	instrumentCoverageArgs,
	parseLcovProfile,
	parseLcovProfileFile,
	parseCoverageJsonReport,
	uncoveredFunctionsFor,
	pruneStaleCoverageFiles,
	readFileModificationState,
	recordFileChange,
	seedDirtyFileInvalidations,
	visibleCoverageLines,
} from "../coverageProfile"
import {
	detectTerminalShell,
	isTerminalInterrupt,
	processLaunchCommand,
	processTreeKillCommand,
	shellQuoteArgument,
	terminalCommand,
} from "../processExecution"

const repositoryRoot = path.resolve(__dirname, "..", "..")

function readManifest(): Record<string, any> {
	return JSON.parse(fs.readFileSync(path.join(repositoryRoot, "package.json"), "utf8"))
}

describe("VLS VS Code extension", () => {
	it("exports an API other extensions can resolve the compiler through", () => {
		// `golang.go` exports a small surface so other extensions can resolve the
		// toolchain path. V has the same need, and the API is a thin wrapper over
		// the resolution the tasks already do, so the export is what matters.
		const source = fs.readFileSync(path.join(repositoryRoot, "src", "extension.ts"), "utf8")
		assert.ok(
			source.includes("export const api = createExtensionAPI()"),
			"extension.ts does not export the API",
		)
		const api = fs.readFileSync(path.join(repositoryRoot, "src", "extensionAPI.ts"), "utf8")
		assert.ok(api.includes("resolveV"), "the API does not expose resolveV")
		assert.ok(api.includes("version: 1"), "the API does not declare its version")
	})

	it("contributes build, run, and test commands and tasks", () => {
		const packagePath = path.resolve(__dirname, "..", "..", "package.json")
		const manifest = JSON.parse(fs.readFileSync(packagePath, "utf8"))
		const commands = manifest.contributes.commands.map((entry: { command: string }) => {
			return entry.command
		})
		for (const command of ["vls.build", "vls.run", "vls.test", "vls.coverage.clear"]) {
			assert.ok(commands.includes(command))
		}
		for (const command of [
			"v.run",
			"v.fmt",
			"v.prod",
			"v.generateTestFile",
			"v.toggleTestFile",
			"v.fillStruct",
			"v.sharePlayground",
			"v.debugMain",
			"v.generateJsonDecoder",
			"v.generateXmlDecoder",
			"v.generateCsvDecoder",
			"v.convertEncoding",
			"v.organizeImports",
			"v.vpmSearch",
			"v.vpmList",
			"v.ver",
		]) {
			assert.ok(commands.includes(command), `missing manifest command ${command}`)
		}

		const taskDefinition = manifest.contributes.taskDefinitions[0]
		assert.strictEqual(taskDefinition.type, "v")
		assert.deepStrictEqual(taskDefinition.properties.action.enum, [
			"build",
			"run",
			"test",
			"prod",
			"check",
			"vet",
			"fmt",
		])
		// Every enum entry needs a description, or a user picking one from a task
		// picker sees a bare word with no idea what it runs.
		assert.strictEqual(
			taskDefinition.properties.action.enumDescriptions.length,
			taskDefinition.properties.action.enum.length,
		)
		assert.ok(manifest.contributes.configuration.properties["v.executablePath"])
		assert.strictEqual(
			manifest.contributes.configuration.properties["v.vls.coverage.enabled"].default,
			true,
		)
	})

	it("gates the interop commands to the file they can translate", () => {
		const packagePath = path.resolve(__dirname, "..", "..", "package.json")
		const manifest = JSON.parse(fs.readFileSync(packagePath, "utf8"))
		const commands = manifest.contributes.commands.map((entry: { command: string }) => {
			return entry.command
		})
		assert.ok(commands.includes("v.generateCOutput"))
		assert.ok(commands.includes("v.translateWithC2v"))

		const paletteGate = (command: string): string | undefined => {
			return manifest.contributes.menus.commandPalette.find(
				(entry: { command: string }) => entry.command === command,
			)?.when
		}
		assert.strictEqual(paletteGate("v.generateCOutput"), "editorLangId == v")
		// The extension does not contribute the `c` language, so the extension is
		// what gates this command rather than a language ID that may not exist.
		assert.strictEqual(paletteGate("v.translateWithC2v"), "resourceExtname == .c")
	})

	it("opens the Command Palette filtered to the Vlang commands", async (t) => {
		resetVscode()
		t.after(resetVscode)
		registerCommandPicker({ subscriptions: [] } as unknown as ExtensionContext)
		const quickOpen = t.mock.fn()
		commands.registerCommand("workbench.action.quickOpen", quickOpen)

		await commands.executeCommand("v.showCommands")

		assert.deepStrictEqual(quickOpen.mock.calls[0]?.arguments, [">Vlang: "])
	})

	it("puts every contributed command in the Vlang category", () => {
		// One shared category lets a user list them all by typing `vlang` in the
		// Command Palette; a single-letter category is buried by fuzzy matches.
		const contributed = readManifest().contributes.commands as {
			command: string
			category?: string
		}[]
		assert.deepStrictEqual(
			contributed.filter(({ category }) => category !== commandCategory),
			[],
		)
	})

	it("covers unsaved, diff and v.mod documents with V features", () => {
		assert.deepStrictEqual(vDocumentSelector, [
			{ language: "v", scheme: "file" },
			{ language: "v", scheme: "untitled" },
			{ language: "v", scheme: "git" },
			{ language: "v.mod", scheme: "file" },
			{ language: "v.mod", scheme: "untitled" },
			{ language: "v.mod", scheme: "git" },
		])
	})

	it("ships a walkthrough whose steps point at files that exist", () => {
		const manifest = readManifest()
		const walkthroughs = manifest.contributes.walkthroughs
		assert.ok(walkthroughs.length > 0, "no walkthrough is contributed")
		const declared = new Set<string>(
			manifest.contributes.commands.map((entry: { command: string }) => entry.command),
		)

		for (const walkthrough of walkthroughs) {
			assert.ok(walkthrough.title, `${walkthrough.id} has no title`)
			assert.ok(walkthrough.steps.length > 0, `${walkthrough.id} has no steps`)
			for (const step of walkthrough.steps) {
				assert.ok(step.title, `${walkthrough.id}.${step.id} has no title`)
				assert.ok(step.description, `${walkthrough.id}.${step.id} has no description`)
				// A step whose media file is missing renders as a broken card, so the
				// path is checked against the repository rather than trusted.
				const media = step.media?.markdown
				assert.ok(media, `${walkthrough.id}.${step.id} has no media`)
				assert.ok(
					fs.existsSync(path.join(repositoryRoot, media)),
					`${walkthrough.id}.${step.id} points at a missing file: ${media}`,
				)
				// A completion event naming an undeclared command never fires, which
				// leaves the step permanently incomplete.
				for (const event of step.completionEvents ?? []) {
					const command = event.startsWith("onCommand:")
						? event.slice("onCommand:".length)
						: ""
					if (command) {
						assert.ok(
							declared.has(command),
							`${walkthrough.id}.${step.id} completes on undeclared command ${command}`,
						)
					}
				}
			}
		}
	})

	it("shows the notices of V in task output as information", () => {
		const packagePath = path.resolve(__dirname, "..", "..", "package.json")
		const manifest = JSON.parse(fs.readFileSync(packagePath, "utf8"))
		const matcher = manifest.contributes.problemMatchers.find((entry: { name: string }) => {
			return entry.name === "vls"
		})
		const pattern = new RegExp(matcher.pattern.regexp)
		// VS Code reads `error`, `warning` and `info` from the captured severity and
		// gives any other value, as the `notice` of V, the severity of the matcher, or
		// an error when the matcher sets none.
		const severityOf = (line: string): string => {
			const captured = pattern.exec(line)?.[matcher.pattern.severity]
			if (captured !== undefined && ["error", "warning", "info"].includes(captured)) {
				return captured
			}
			return matcher.severity ?? "error"
		}
		assert.strictEqual(severityOf("main.v:3:5: error: undefined ident: `x`"), "error")
		assert.strictEqual(severityOf("main.v:4:2: warning: unused variable: `y`"), "warning")
		assert.strictEqual(severityOf("lib/lib.v:7:7: notice: unused constant: `z`"), "info")
	})

	it("instruments V test arguments with an isolated coverage directory", () => {
		assert.deepStrictEqual(
			instrumentCoverageArgs(["-nocolor", "test", "."], "/tmp/vls-coverage/run"),
			["-no-skip-unused", "-coverage", "/tmp/vls-coverage/run", "-nocolor", "test", "."],
		)
	})

	it("re-evaluates coverage arguments for every task run", () => {
		const args = ["-nocolor", "test", "."]
		const coverageDirectory = "/tmp/vls-coverage/run"

		assert.deepStrictEqual(coverageArgsForRun(args), args)
		assert.deepStrictEqual(coverageArgsForRun(args, coverageDirectory), [
			"-no-skip-unused",
			"-coverage",
			coverageDirectory,
			...args,
		])
	})

	it("reads the untested functions from a v cover JSON report", () => {
		const report = JSON.stringify({
			files: [
				{
					file: "/w/app/parser.v",
					points: 71,
					covered: 42,
					percent: 59.15,
					function_points: 12,
					function_covered: 8,
					functions: [
						{ name: "parse_text", line: 3, covered: true, hits: 12 },
						{ name: "parse_heading", line: 14, covered: false, hits: 0 },
						{ name: "parse_list", line: 31, covered: false, hits: 0 },
					],
				},
			],
			totals: {},
		})

		const parsed = parseCoverageJsonReport(report)
		// The line numbers become what an editor addresses.
		assert.deepStrictEqual(uncoveredFunctionsFor(parsed, "/w/app/parser.v"), [
			{ name: "parse_heading", line: 13 },
			{ name: "parse_list", line: 30 },
		])
		// A file the report does not hold has nothing untested.
		assert.deepStrictEqual(uncoveredFunctionsFor(parsed, "/w/app/other.v"), [])
	})

	it("drops a malformed file entry from a v cover JSON report", () => {
		// The report is written by another process, so one bad entry must not
		// reach the editor as a phantom file.
		const report = JSON.stringify({
			files: [
				{ file: "/w/app/parser.v", functions: [] },
				{ functions: [] },
				{ file: "/w/app/broken.v" },
			],
		})
		const parsed = parseCoverageJsonReport(report)
		assert.deepStrictEqual(
			parsed.files.map((file) => file.file),
			["/w/app/parser.v"],
		)
	})

	it("keeps only the files a caller asked for out of a v cover JSON report", () => {
		const report = JSON.stringify({
			files: [
				{ file: "/w/app/parser.v", functions: [] },
				{ file: "/elsewhere/other.v", functions: [] },
			],
		})
		const parsed = parseCoverageJsonReport(report, (filePath) => filePath.startsWith("/w/app"))
		assert.deepStrictEqual(
			parsed.files.map((file) => file.file),
			["/w/app/parser.v"],
		)
	})

	it("survives a v cover JSON report that is not JSON", () => {
		const parsed = parseCoverageJsonReport("not json at all")
		assert.deepStrictEqual(parsed.files, [])
		assert.deepStrictEqual(uncoveredFunctionsFor(parsed, "/w/app/parser.v"), [])
	})

	it("quotes spaced executable paths safely for each terminal shell", () => {
		assert.strictEqual(shellQuoteArgument("v", "posix"), "v")
		assert.strictEqual(
			shellQuoteArgument("C:\\V Compiler\\v.exe", "cmd"),
			'"C:\\V Compiler\\v.exe"',
		)
		assert.strictEqual(shellQuoteArgument('/opt/my "v"', "cmd"), '"/opt/my ""v"""')
		assert.strictEqual(
			shellQuoteArgument("C:\\V Compiler\\v.exe", "powershell"),
			"'C:\\V Compiler\\v.exe'",
		)
		assert.strictEqual(shellQuoteArgument("C:\\V 'v'.exe", "powershell"), "'C:\\V ''v''.exe'")
		assert.strictEqual(
			shellQuoteArgument("C:\\V Compiler\\v.exe", "posix"),
			"'C:\\V Compiler\\v.exe'",
		)
		assert.strictEqual(shellQuoteArgument('/opt/my "v"', "posix"), "'/opt/my \"v\"'")
	})

	it("prevents shell expansion in terminal arguments", async () => {
		// A workspace-controlled v.executablePath reaches term.sendText. Double
		// quotes still expand $() / backticks in sh and %VAR% / !VAR! in cmd.
		const posixCases = [
			"$(touch /tmp/pwned)",
			"`id`",
			"$HOME",
			"/opt/v; rm -rf /",
			"/opt/v's $(id)",
			"~/$(id)",
		]
		for (const value of posixCases) {
			const quoted = shellQuoteArgument(value, "posix")
			assert.strictEqual(quoted, `'${value.replace(/'/g, "'\\''")}'`)
		}
		if (process.platform !== "win32") {
			const { execFileSync } = await import("node:child_process")
			for (const value of posixCases) {
				const quoted = shellQuoteArgument(value, "posix")
				const out = execFileSync("/bin/sh", ["-c", `printf '%s' ${quoted}`], {
					encoding: "utf8",
				})
				assert.strictEqual(out, value, "the shell must receive the value literally")
			}
		}
		assert.strictEqual(shellQuoteArgument("/opt/v's $(id)", "posix"), "'/opt/v'\\''s $(id)'")

		const cmdCases = [
			"C:\\V %COMSPEC%\\v.exe",
			"C:\\V !COMSPEC!\\v.exe",
			"C:\\V & echo pwned",
			'C:\\V "v"\\v.exe',
		]
		for (const value of cmdCases) {
			const quoted = shellQuoteArgument(value, "cmd")
			assert.ok(!/%[A-Za-z_][A-Za-z0-9_]*%/.test(quoted.replace(/\^%/g, "")), quoted)
			assert.ok(!/![A-Za-z_][A-Za-z0-9_]*!/.test(quoted.replace(/\^!/g, "")), quoted)
		}
		assert.strictEqual(
			shellQuoteArgument("C:\\V %COMSPEC%\\v.exe", "cmd"),
			'"C:\\V "^%"COMSPEC"^%"\\v.exe"',
		)
		assert.strictEqual(shellQuoteArgument("C:\\V & echo pwned", "cmd"), '"C:\\V & echo pwned"')

		assert.strictEqual(
			shellQuoteArgument("$(Write-Output pwned)", "powershell"),
			"'$(Write-Output pwned)'",
		)
		assert.strictEqual(
			shellQuoteArgument("$env:COMSPEC `id`", "powershell"),
			"'$env:COMSPEC `id`'",
		)
		assert.strictEqual(shellQuoteArgument("/opt/v' $(id)", "powershell"), "'/opt/v'' $(id)'")
	})

	it("refuses terminal arguments containing command-separating control characters", () => {
		for (const shell of ["posix", "cmd", "powershell"] as const) {
			assert.throws(() => shellQuoteArgument("v\ncalc", shell))
			assert.throws(() => shellQuoteArgument("v\rdir", shell))
		}
	})

	it("builds terminal commands with the same shell-aware quoting", () => {
		assert.strictEqual(
			terminalCommand("C:\\V Compiler\\v.exe", ["where", "fn with spaces"], "cmd"),
			'"C:\\V Compiler\\v.exe" where "fn with spaces"',
		)
		assert.strictEqual(terminalCommand("$(id)", ["repl"], "posix"), "'$(id)' repl")
	})

	it("emits semantic tokens in source order", () => {
		const source = "C.foo $if linux {\n\t$if debug { C.bar }\n}"
		const doc = {
			getText: () => source,
		} as any
		const built = new VSemanticTokensProvider().provideDocumentSemanticTokens(doc)
		// Each 5-number tuple is (deltaLine, deltaStart, length, type, modifiers).
		const positions: [number, number][] = []
		let line = 0
		let char = 0
		for (let i = 0; i < built.data.length; i += 5) {
			line += built.data[i]!
			char = built.data[i] === 0 ? char + built.data[i + 1]! : built.data[i + 1]!
			positions.push([line, char])
		}
		assert.deepEqual(positions, [
			[0, 0], // C.foo
			[0, 6], // $if
			[1, 1], // $if
			[1, 13], // C.bar
		])
		assert.ok(legend.tokenTypes.includes("type"))
	})

	it("detects the shell that will interpret terminal commands", () => {
		assert.strictEqual(detectTerminalShell("/bin/bash", "linux"), "posix")
		assert.strictEqual(detectTerminalShell("/usr/bin/zsh", "darwin"), "posix")
		assert.strictEqual(detectTerminalShell("C:\\Windows\\System32\\cmd.exe", "win32"), "cmd")
		assert.strictEqual(
			detectTerminalShell(
				"C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe",
				"win32",
			),
			"powershell",
		)
		assert.strictEqual(detectTerminalShell("pwsh", "win32"), "powershell")
	})

	it("quotes Windows command wrapper arguments through the command interpreter", () => {
		const commandInterpreter = "C:\\Windows\\System32\\cmd.exe"
		const launch = processLaunchCommand(
			"C:\\V Compiler\\v.cmd",
			["test", "C:\\My Project\\some&file.v", "100%"],
			"win32",
			commandInterpreter,
		)

		assert.deepStrictEqual(launch, {
			command: commandInterpreter,
			args: [
				"/d",
				"/s",
				"/c",
				'"C:\\V^ Compiler\\v.cmd ^"test^" ^"C:\\My^ Project\\some^&file.v^" ^"100^%^""',
			],
			windowsVerbatimArguments: true,
		})
		assert.deepStrictEqual(processLaunchCommand("C:\\V Compiler\\v.exe", ["test"], "win32"), {
			command: "C:\\V Compiler\\v.exe",
			args: ["test"],
		})
		assert.deepStrictEqual(processLaunchCommand("/usr/local/bin/v.cmd", ["test"], "linux"), {
			command: "/usr/local/bin/v.cmd",
			args: ["test"],
		})
	})

	it("terminates Windows test process trees with taskkill", () => {
		assert.deepStrictEqual(processTreeKillCommand(1234, "win32"), {
			command: "taskkill.exe",
			args: ["/pid", "1234", "/t", "/f"],
		})
		assert.strictEqual(processTreeKillCommand(1234, "darwin"), undefined)
	})

	it("recognizes Ctrl+C terminal input as an interrupt", () => {
		assert.strictEqual(isTerminalInterrupt("\x03"), true)
		assert.strictEqual(isTerminalInterrupt("input\x03"), true)
		assert.strictEqual(isTerminalInterrupt("^C"), false)
	})

	it("parses and merges covered and uncovered LCOV lines", () => {
		const profile = parseLcovProfile(
			[
				"TN:",
				"SF:src/example.v",
				"DA:8,0",
				"DA:3,2",
				"end_of_record",
				"SF:src/example.v",
				"DA:8,1",
				"DA:12,0",
				"end_of_record",
			].join("\n"),
			"/workspace",
		)

		assert.deepStrictEqual(profile.get(canonicalFilePath("/workspace/src/example.v")), {
			covered: [3, 8],
			uncovered: [12],
		})
	})

	it("streams LCOV while filtering files before retaining line data", async () => {
		const temporaryRoot = fs.mkdtempSync(path.join(os.tmpdir(), "vls-coverage-stream-"))
		const workspace = path.join(temporaryRoot, "workspace")
		const reportPath = path.join(temporaryRoot, "coverage.lcov")
		const includedFile = path.join(workspace, "included.v")
		const excludedFile = path.join(temporaryRoot, "excluded.v")
		try {
			fs.mkdirSync(workspace)
			fs.writeFileSync(includedFile, "module example\n")
			fs.writeFileSync(excludedFile, "module example\n")
			fs.writeFileSync(
				reportPath,
				[
					`SF:${includedFile}`,
					"DA:1,1",
					"end_of_record",
					`SF:${excludedFile}`,
					"DA:1,0",
					"end_of_record",
				].join("\n"),
			)

			const profile = await parseLcovProfileFile(reportPath, workspace, (filePath) => {
				return filePath === canonicalFilePath(includedFile)
			})

			assert.deepStrictEqual(
				[...profile],
				[[canonicalFilePath(includedFile), { covered: [1], uncovered: [] }]],
			)
		} finally {
			fs.rmSync(temporaryRoot, { recursive: true, force: true })
		}
	})

	it("bounds coverage decorations to visible lines", () => {
		const lines = Array.from({ length: 10_000 }, (_value, index) => index + 1)

		assert.deepStrictEqual(
			visibleCoverageLines(lines, [{ start: 99, end: 109 }], lines.length, 5),
			[100, 101, 102, 103, 104],
		)
		assert.deepStrictEqual(
			visibleCoverageLines([1, 5, 10], [{ start: 4, end: 9 }], 7, 1000),
			[5],
		)
	})

	it("canonicalizes relative LCOV paths through workspace symlinks", () => {
		const temporaryRoot = fs.mkdtempSync(path.join(os.tmpdir(), "vls-coverage-profile-"))
		const realWorkspace = path.join(temporaryRoot, "real-workspace")
		const linkedWorkspace = path.join(temporaryRoot, "linked-workspace")
		const sourceDirectory = path.join(realWorkspace, "src")
		const sourceFile = path.join(sourceDirectory, "example.v")
		try {
			fs.mkdirSync(sourceDirectory, { recursive: true })
			fs.writeFileSync(sourceFile, "module example\n")
			fs.symlinkSync(
				realWorkspace,
				linkedWorkspace,
				process.platform === "win32" ? "junction" : "dir",
			)

			const profile = parseLcovProfile(
				"SF:src/example.v\nDA:1,1\nend_of_record",
				linkedWorkspace,
			)

			assert.ok(profile.has(canonicalFilePath(sourceFile)))
			assert.ok(!profile.has(path.join(linkedWorkspace, "src", "example.v")))
		} finally {
			fs.rmSync(temporaryRoot, { recursive: true, force: true })
		}
	})

	it("carries dirty document invalidations into a new test generation", () => {
		const changedFiles = new Map<string, number>([
			[canonicalFilePath("/workspace/previous.v"), 2],
		])

		seedDirtyFileInvalidations(
			changedFiles,
			[
				{ filePath: "/workspace/dirty.v", isDirty: true },
				{ filePath: "/workspace/clean.v", isDirty: false },
			],
			3,
		)

		assert.deepStrictEqual([...changedFiles], [[canonicalFilePath("/workspace/dirty.v"), 3]])
	})

	it("detects external filesystem modifications to covered files", () => {
		const temporaryRoot = fs.mkdtempSync(path.join(os.tmpdir(), "vls-coverage-state-"))
		const sourceFile = path.join(temporaryRoot, "example.v")
		try {
			fs.writeFileSync(sourceFile, "module example\n")
			const state = readFileModificationState(sourceFile)
			assert.ok(state)
			assert.ok(fileModificationStateMatches(sourceFile, state))

			fs.writeFileSync(sourceFile, "module example\n\nfn changed() {}\n")
			assert.ok(!fileModificationStateMatches(sourceFile, state))
		} finally {
			fs.rmSync(temporaryRoot, { recursive: true, force: true })
		}
	})

	it("prunes externally changed closed files from coverage totals", () => {
		const temporaryRoot = fs.mkdtempSync(path.join(os.tmpdir(), "vls-coverage-prune-"))
		const changedFile = path.join(temporaryRoot, "changed.v")
		const deletedFile = path.join(temporaryRoot, "deleted.v")
		const unchangedFile = path.join(temporaryRoot, "unchanged.v")
		try {
			fs.writeFileSync(changedFile, "module example\n")
			fs.writeFileSync(deletedFile, "module example\n")
			fs.writeFileSync(unchangedFile, "module example\n")
			const changedState = readFileModificationState(changedFile)
			const deletedState = readFileModificationState(deletedFile)
			const unchangedState = readFileModificationState(unchangedFile)
			assert.ok(changedState)
			assert.ok(deletedState)
			assert.ok(unchangedState)
			const profile = new Map([
				[changedFile, { covered: [1], uncovered: [2] }],
				[deletedFile, { covered: [1], uncovered: [] }],
				[unchangedFile, { covered: [1], uncovered: [] }],
			])
			const fileStates = new Map([
				[changedFile, changedState],
				[deletedFile, deletedState],
				[unchangedFile, unchangedState],
			])
			fs.writeFileSync(changedFile, "module example\n\nfn changed() {}\n")
			fs.rmSync(deletedFile)

			assert.strictEqual(pruneStaleCoverageFiles(profile, fileStates), true)
			assert.deepStrictEqual([...profile.keys()], [unchangedFile])
			assert.deepStrictEqual([...fileStates.keys()], [unchangedFile])
			assert.strictEqual(pruneStaleCoverageFiles(profile, fileStates), false)
		} finally {
			fs.rmSync(temporaryRoot, { recursive: true, force: true })
		}
	})

	it("canonicalizes deleted paths reported by a coverage watcher", () => {
		const temporaryRoot = fs.mkdtempSync(path.join(os.tmpdir(), "vls-coverage-watch-"))
		const realWorkspace = path.join(temporaryRoot, "real-workspace")
		const linkedWorkspace = path.join(temporaryRoot, "linked-workspace")
		const sourceFile = path.join(realWorkspace, "example.v")
		const linkedSourceFile = path.join(linkedWorkspace, "example.v")
		try {
			fs.mkdirSync(realWorkspace)
			fs.writeFileSync(sourceFile, "module example\n")
			fs.symlinkSync(
				realWorkspace,
				linkedWorkspace,
				process.platform === "win32" ? "junction" : "dir",
			)
			const canonicalSourceFile = canonicalFilePath(sourceFile)
			fs.rmSync(sourceFile)

			const changedFiles = new Set<string>()
			recordFileChange(changedFiles, linkedSourceFile)

			assert.deepStrictEqual([...changedFiles], [canonicalSourceFile])
		} finally {
			fs.rmSync(temporaryRoot, { recursive: true, force: true })
		}
	})

	it("defines the preconfigured workspace task arguments", () => {
		assert.deepStrictEqual(workspaceTaskSpec("build"), {
			action: "build",
			args: ["-nocolor", "."],
			name: "Build",
		})
		assert.deepStrictEqual(workspaceTaskSpec("run"), {
			action: "run",
			args: ["-nocolor", "run", "."],
			name: "Run",
		})
		assert.deepStrictEqual(workspaceTaskSpec("test"), {
			action: "test",
			args: ["-nocolor", "test", "."],
			name: "Test",
		})
		// The three gates the rest of a change hangs on. `v -check` type-checks
		// without producing a binary, `v vet -W` treats warnings as errors, and
		// `v fmt -verify` reports whether the formatter would change anything.
		assert.deepStrictEqual(workspaceTaskSpec("check"), {
			action: "check",
			args: ["-nocolor", "-check", "."],
			name: "Check",
		})
		assert.deepStrictEqual(workspaceTaskSpec("vet"), {
			action: "vet",
			args: ["-nocolor", "vet", "-W", "."],
			name: "Vet",
		})
		assert.deepStrictEqual(workspaceTaskSpec("fmt"), {
			action: "fmt",
			args: ["-nocolor", "fmt", "-verify", "."],
			name: "Format Check",
		})
	})

	it("builds optimized modules with literal shell characters and protects option-like paths", () => {
		assert.deepStrictEqual(
			activeBuildTaskSpec("/workspace/app $(echo nope)/main.v", "/workspace").args,
			["-nocolor", "-prod", "app $(echo nope)"],
		)
		assert.deepStrictEqual(activeBuildTaskSpec("/workspace/-app/main.v", "/workspace").args, [
			"-nocolor",
			"-prod",
			`.${path.sep}-app`,
		])
	})

	it("maps CodeLens actions to V task arguments", () => {
		assert.deepStrictEqual(codeLensTaskSpec("vls.runFile", "/tmp/main.v", ""), {
			action: "run",
			args: ["-nocolor", "run", "."],
			name: "Run Main",
		})
		assert.deepStrictEqual(codeLensTaskSpec("vls.runTests", "/tmp/main_test.v", ""), {
			action: "test",
			args: ["-nocolor", "test", "/tmp/main_test.v"],
			name: "Run Test File",
		})
		assert.deepStrictEqual(codeLensTaskSpec("vls.runTests", "/tmp/main_test.v", "test_one"), {
			action: "test",
			args: ["-nocolor", "test", "/tmp/main_test.v", "-run-only", "test_one"],
			name: "Run Test: test_one",
		})
	})

	it("saves dirty V buffers in the CodeLens workspace before running", () => {
		const target = "/workspace/app/main.v"
		const workspace = "/workspace"
		const document = (filePath: string, languageId = "v", isDirty = true) => ({
			filePath,
			languageId,
			isDirty,
		})

		assert.ok(shouldSaveTaskDocument(target, workspace, document(target)))
		assert.ok(shouldSaveTaskDocument(target, workspace, document("/workspace/app/sibling.v")))
		assert.ok(shouldSaveTaskDocument(target, workspace, document("/workspace/lib/imported.v")))
		assert.ok(
			shouldSaveTaskDocument(
				target,
				workspace,
				document("/workspace/tool.vsh", "shellscript"),
			),
		)
		assert.ok(
			!shouldSaveTaskDocument(
				target,
				workspace,
				document("/workspace/app/clean.v", "v", false),
			),
		)
		assert.ok(
			!shouldSaveTaskDocument(
				target,
				workspace,
				document("/workspace/notes.txt", "plaintext"),
			),
		)
		assert.ok(!shouldSaveTaskDocument(target, workspace, document("/other/workspace/dirty.v")))
	})

	it("limits standalone CodeLens saves to the target module tree", () => {
		const target = "/project/module/main.v"
		const dirtyVDocument = (filePath: string) => ({ filePath, languageId: "v", isDirty: true })

		assert.ok(
			shouldSaveTaskDocument(target, undefined, dirtyVDocument("/project/module/sibling.v")),
		)
		assert.ok(
			shouldSaveTaskDocument(
				target,
				undefined,
				dirtyVDocument("/project/module/lib/imported.v"),
			),
		)
		assert.ok(
			!shouldSaveTaskDocument(target, undefined, dirtyVDocument("/project/other/dirty.v")),
		)
	})

	it("uses the nearest V project root for standalone saves and coverage", () => {
		const project = path.resolve("/project")
		const target = path.join(project, "cmd", "app", "main.v")
		const vmodExists = (filePath: string) => {
			return filePath === path.join(project, "v.mod")
		}
		const projectRoot = standaloneTaskScope(target, vmodExists)
		const dirtyImport = {
			filePath: path.join(project, "lib", "foo", "foo.v"),
			languageId: "v",
			isDirty: true,
		}

		assert.strictEqual(projectRoot, project)
		assert.strictEqual(taskCoverageRoot(target, undefined, vmodExists), projectRoot)
		assert.strictEqual(taskWorkingDirectory(target), path.dirname(target))
		assert.ok(shouldSaveTaskDocument(target, projectRoot, dirtyImport))
		assert.strictEqual(
			standaloneTaskScope(target, () => false),
			path.dirname(target),
		)
	})

	it("runs active V scripts directly", () => {
		assert.deepStrictEqual(activeRunTaskSpec("/workspace/tools/deploy.vsh", "/workspace"), {
			action: "run",
			args: ["-nocolor", "run", path.join("tools", "deploy.vsh")],
			name: "Run Active Script",
		})
		assert.deepStrictEqual(activeRunTaskSpec("/workspace/app/main.v", "/workspace"), {
			action: "run",
			args: ["-nocolor", "run", "app"],
			name: "Run Active Module",
		})
	})

	it("runs nested modules from the problem matcher base", () => {
		const filePath = path.join("/workspace", "cmd", "app", "main.v")
		const workingDirectory = taskWorkingDirectory(filePath, "/workspace")
		assert.strictEqual(workingDirectory, "/workspace")
		assert.deepStrictEqual(codeLensTaskSpec("vls.runFile", filePath, "", workingDirectory), {
			action: "run",
			args: ["-nocolor", "run", path.join("cmd", "app")],
			name: "Run Main",
		})
	})

	it("scopes and preserves the configured server compiler", () => {
		const configured = path.join("${workspaceFolder}", "bin", "v")
		assert.strictEqual(
			serverCommand(configured, "/workspace"),
			path.join("/workspace", "bin", "v"),
		)
		const missing = path.join("/missing", "custom-v")
		assert.strictEqual(serverCommand(missing, "/workspace"), missing)
	})

	it("expands ~ in the configured VLS server command", () => {
		// vlang/vls#484: `v.vls.command` set to `~/bin/vls` must resolve
		// against the home directory. `langserver.ts` resolves the setting
		// through `resolvedCommand` -> `configuredCommand`, so pinning the
		// expansion here pins the server path too.
		const home = os.homedir()
		assert.strictEqual(
			expandConfiguredPath(path.join("~", "bin", "vls")),
			path.join(home, "bin", "vls"),
		)
		assert.strictEqual(
			configuredCommand(path.join("~", "bin", "vls"), "/workspace"),
			path.join(home, "bin", "vls"),
		)
	})

	it("declares deprecated vls.* aliases for migrated settings", () => {
		const packagePath = path.resolve(__dirname, "..", "..", "package.json")
		const manifest = JSON.parse(fs.readFileSync(packagePath, "utf8"))
		const properties = manifest.contributes.configuration.properties
		const aliases: Array<[string, string]> = [
			["vls.command", "v.vls.command"],
			["vls.args", "v.vls.args"],
			["vls.vCommand", "v.executablePath"],
			["vls.inlayHints.enabled", "v.vls.inlayHints.enabled"],
			["vls.inlayHints.variableTypes", "v.vls.inlayHints.variableTypes"],
			["vls.inlayHints.parameterNames", "v.vls.inlayHints.parameterNames"],
			["vls.diagnostics.enabled", "v.vls.diagnostics"],
			["vls.defines", "v.vls.defines"],
			["vls.coverageDirectory", "v.vls.coverageDirectory"],
			["vls.coverage.enabled", "v.vls.coverage.enabled"],
		]
		for (const [alias, replacement] of aliases) {
			assert.ok(properties[alias], `missing declaration for ${alias}`)
			assert.ok(
				properties[alias].markdownDeprecationMessage?.includes(replacement),
				`${alias} must name ${replacement}`,
			)
		}
	})
})

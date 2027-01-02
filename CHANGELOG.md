# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## Unreleased

### Added

- **Vlang: Show Commands**, which opens the Command Palette filtered to this
  extension's commands.
- **V: Toggle Test File**, which walks the `foo.v` / `foo_test.v` pairing in both
  directions: from a source file it opens its test file, and from a `_test.v` file
  it opens the source beside it. Generating a test file only ever created the far
  end, so navigating back from a test file to the source it tests had no command.
- A code action that generates a test skeleton. On a `.v` file with public
  functions, **V: Generate Test File** creates the `_test.v` file beside it with
  one `test_` function per public function, each with a placeholder assertion. V
  has no test framework, so the file layout is the whole contract and this
  creates it without the user having to remember the convention.
- **V: Toggle Test File**, jumping between a source file and its test file
  in both directions, generating the test file first when missing.
- **V: Generate JSON Decoder**, inferring V structs for the active JSON
  document with a `json2` decode example. TOML and YAML share the core
  and follow once their parsers land as declared dependencies.
- XML and CSV decoders on the same core: strict XML and typed-column
  CSV inference with `encoding.xml` / `encoding.csv` examples, plus
  **V: Convert Selection Encoding** (base64/hex/base32/base58 both
  ways), **V: Organize Imports** (`v fmt` does not sort), VPM search
  and inspect commands, decimal hovers over non-decimal literals, and
  a dozen veb snippets.
- **V: Fill Struct Fields**, filling an empty `Name{}` literal with the
  fields of the same-file `struct Name` declaration.
- **V: Share on Playground**, posting the active file and opening its
  share link (copied to the clipboard too).
- A debugger. V programs can now be launched under `gdb` from the Run and Debug
  view, with breakpoints in V source resolving through the DWARF debug info the
  compile step produces. The extension contributes a `type: "v"` debugger with a
  default launch configuration, so no `launch.json` has to be written by hand.
  The session itself runs on the C/C++ extension's `cppdbg` adapter (which must
  be installed): raw `gdb --interpreter=mi2` never answers the debug protocol,
  so no session could run that way.
- Deprecated `vls.*` settings declared in the manifest. Settings carried over
  from the former VLS extension (`vls.command`, `vls.args`, `vls.vCommand`,
  `vls.inlayHints.enabled`, `vls.diagnostics.enabled`, `vls.coverage.enabled`)
  now show a deprecation message naming the `v.*` replacement instead of an
  "Unknown Configuration Setting" warning. Migration behavior is unchanged.
- GDB pretty printers for V values. Debug sessions load them automatically:
  strings decode to text, `Option`/`Result` show their payload or `none` /
  the error, and arrays and maps summarize their lengths. Element types are
  erased from the debug info, so containers never guess at them.
- Debuggable MI debugger choice. `miDebuggerPath` names the debugger (with
  `~`, `${env:NAME}` and `${workspaceFolder}` expanded) and `MIMode`
  selects `gdb` or `lldb`, unblocking macOS. The pretty printers are GDB
  scripts, so lldb sessions carry no printer setup commands.
- Debug launch passthrough. `setupCommands` appends user MI commands after
  the printer setup (e.g. GDB `skip` rules for generated frames),
  `environment` and `envFile` set the program environment, and
  `externalConsole` runs it outside the integrated terminal. A
  `docs/TROUBLESHOOTING-DEBUGGING.md` guide covers the failure modes.
- Debug attach and remote targets. `"request": "attach"` joins a running
  process by PID (or `${command:pickProcess}`) with no compile step, and
  `sourceFileMap`, `miDebuggerServerAddress` and `pipeTransport` reach
  remote debuggers.
- Debug CodeLens and panic traps. A `Debug Main` lens over `fn main`
  starts a session without a launch configuration, and debug builds trap
  on panic while a debugger is attached instead of exiting: every panic
  funnels through `v_panic`, so no compiler change was needed.
- **V: Select V executable**. The picker offers the configured value, the
  compiler on PATH, and any build this extension manages, in that order, and
  writes the choice to `v.executablePath` — the setting tasks, runs and the
  language server already resolve through. A browsed path is written only once
  it is shown to exist, because a configured command that does not resolve
  turns every later task into the error the picker was opened to fix. The
  status bar item is the one for V: the language server already has its own
  that reports starting, stopped and not-installed.
- A `Run Test` lens over each `fn test_`, running that one test through the
  same task path as the existing run lens, so the command list gains nothing
  that has to be kept in sync. The lens registers its own handler, because a
  CodeLens command runs on the client and never reaches the server
  middleware.
- Code folding. A folding range provider folds declaration blocks, runs of
  top-level `import` statements, and `//#region` / `//#endregion` markers.
  There is no command for it: a provider replaces the editor's own
  indentation folding for V files, so this answers for every brace pair
  rather than for a few. `#region` is deliberately not folded — a line
  starting with `#` is one directive token to the V parser, so folding it
  would invent syntax.
- The V compiler is offered to agents as an MCP server, one per workspace
  folder. `v mcp serve` calls the parser, checker and formatter in process, so an
  agent can ask what a file declares, what does not compile, where a symbol is
  used, and what a standard library call takes, with answers that hold for code
  that does not compile yet. It carries the standard library documentation too,
  so an agent can look a signature up instead of guessing one.
- `v.mcp.enable`, `v.mcp.readOnly` and `v.mcp.root` control the server. It starts
  read-only by default, which registers no tool that writes a file.
- Commands for the agent skills the compiler ships: `V: Install V Agent Skills`,
  `V: Show V Agent Skill Status` and `V: Update V Agent Skills`. The skills
  describe the rules that make V code which looks right fail to compile, the
  build and test loop, testing, concurrency, the memory model, and how to drive
  `v mcp`.
- Skills are installed into `.agents/skills`, which VS Code, Claude Code, opencode
  and Copilot all read, so one install improves every agent. A project install is
  shared with the team; a user install applies to every project on the machine.
- The status view reports which skills are installed where and which copies have
  fallen behind the compiler's, so a project can tell whether a teammate's V is
  older than its own.
- Test Explorer integration. The extension now registers a `TestController`, so
  `_test.v` files appear in the Test Explorer panel with one item per `test_`
  function. Running a test executes `v test` on its file with `-run-only` set
  to the selected function, and the output is parsed to mark each test passed,
  failed or errored. Discovery is best-effort: a workspace with no `_test.v`
  files shows an empty tree rather than failing activation.
- A public API for other extensions. `vscode.extensions.getExtension('vlanguage.vscode-vlang').exports.resolveV(resource)`
  returns the absolute path to the `v` binary the extension would use for that
  resource, so CI tooling and formatters can stop re-implementing the resolution.
  `golang.go` exports the same kind of surface.
- `V: Show Environment Status`, which reports which `v` and which VLS the
  extension resolved, what versions they report, and whether the server is
  running. Two V extensions exist and either can provide language support, so
  the answer to "which one am I using" was otherwise hard to find.
- A welcome walkthrough with three steps: install V, build and run a project, and
  run the check, vet and format gates. Each step completes when the command it
  describes has been run, so a new user is walked through the extension's own
  commands rather than left to read the README.
- `V: Check`, `V: Vet` and `V: Format Check` tasks, running `v -check`,
  `v vet -W` and `v fmt -verify`. These are the three gates the rest of a change
  hangs on, and none of them was reachable from the extension before. Each works
  on the active file when one is open, and on the workspace otherwise, and all
  three surface through the `vls` problem matcher.

### Changed

- Commands are now in the `Vlang` category instead of `V`. Typing `vlang` in the
  Command Palette lists them all, and a short abbreviation such as `vlfo` or `vlr`
  brings one to the top. A one-letter category could not be filtered on, so the
  commands were scattered among fuzzy matches from other extensions.

### Fixed

- Every feature uses the V compiler this extension manages. Tasks and commands
  preferred it over PATH for an automatic `v.executablePath`, while the MCP
  server, skill commands, Test Explorer, debugger, environment report and the
  `resolveV` API read the setting alone and ran the V on PATH or none. They all
  resolve it in one place now. The status bar names the compiler that runs,
  with a managed build's full path in the tooltip, and follows an installation
  or update without a reload, as does the definition of the V MCP server.
  **Vlang: Select V executable** marks a managed build that is in use, and
  stores `v` for it instead of a path that the next update deletes. `resolveV`
  returns `undefined` for a compiler that does not resolve, as documented.
- Turning diagnostics or inlay hints off no longer restarts the language
  server. The manager restarted it for the feature toggles while `activate`
  pushes the same two values to the running server as a
  `didChangeConfiguration` notification, so toggling one stopped and started
  the server to reach the state the notification had already reached: the
  workspace index was rebuilt, the crash-recovery budget reset and the status
  bar flapped. Only the settings that name the process still restart it —
  `v.vls.command`, `v.vls.args`, `v.executablePath` and their `vls.*` aliases.
- The language server now serves `v.mod` files and unsaved buffers. A
  `v.mod` file had highlighting, folding and hover but nothing from the
  server, and the JSON, XML and CSV decoder commands open what they generate
  as an untitled document, which had no completion or diagnostics either.
  `onLanguage:v.mod` joins the activation events, because
  `workspaceContains:**/*.v` cannot match a file named `v.mod` and a window
  that holds only one never activated at all.
- A `v.vls.command` pointing at a language server that is not this extension's
  own VLS was refused before the client was ever constructed: only version
  output beginning with `VLS` was recognised, so a server that names itself
  (`velvet version 0.8.5+abc1234`) was unidentifiable, and the error offered to
  install VLS over the command the user had chosen. The identity check now
  accepts a version line that names its server, and a rejection names the
  command it ran and the shapes it expected. V: Install or Update VLS is still
  offered, but only for a server that identified itself as an out-of-date VLS.
- The references, implementations, inheritors, superinterfaces and fields lenses
  did nothing when clicked. VLS only returns the locations, so the extension now
  shows them: a single result opens directly and several open in a peek view.
- The `Run Test` lens emitted a command nothing handled, so clicking it did
  nothing, and the branch that listed it in the language server middleware was
  unreachable: a CodeLens command runs on the client and never reaches the
  server. The handler is registered beside the lens.
- The language server is now owned by the module that was written for it. Two
  client owners existed, and only the inline one in `activate` was reachable,
  so a crashed server was never restarted, its status never showed the state,
  and a restart of the window did not recover it. Crash recovery now goes
  through the same queue that serializes starts and settings changes.
- Debugger `stopAtEntry` on Windows. The entry breakpoint targeted a `main`
  symbol that does not exist (V inlines `fn main` into `wmain`), and the
  `--eval-command` was placed after `-- <binary>` where gdb ignores it, so
  the option silently did nothing. It now breaks on `wmain` on Windows
  (`main` elsewhere) with the eval-command before the binary.
- Debugger fails fast with an actionable per-OS install hint when `gdb` is
  not on PATH, instead of a raw spawn error after the compile step.

### Fixed

- Cover unsaved buffers, diff views and `v.mod` files with V language
  features. The selector was file-scheme `v` only, so none of them got any.
- Test Explorer reads what `v test` actually prints. The parser expected Go
  `--- PASS/FAIL` lines, which V 0.5.2 never prints, so passing runs reported
  "This test did not run" and failing runs (which exit non-zero) were all
  marked errored. Runs now pass `-stats` for per-test `OK/FAIL` lines with
  `path:line: fn test_name` failure details, and the failure output carried
  by the non-zero exit is parsed instead of discarded.
- A failed VLS start no longer consumes the first-open retry. The restart
  queue swallowed startup errors and resolved, so a failed start looked like
  success and installing VLS afterwards left it stopped; the restart now
  reports whether the server is running, and a missing executable counts as
  a failed start.
- Changing the VLS command or arguments restarts exactly once. The manager
  restarted on its own while the extension still asked whether to restart, so
  "No" could not prevent the already queued restart and "Yes" queued a second
  one. The hollow prompt is gone; the automatic restart is the only one.
- Settings pushes no longer race restarts. The send waited for the queue and
  then used the mutable client, which a concurrent restart could have
  replaced, logging an unhandled rejection during recovery. The notification
  runs on the same queue, targets the client it finds there only while it is
  running, and never rejects.
- Standalone debugging and test runs honor the configured `v.executablePath`.
  A file outside any workspace folder fell back to a literal `v`, breaking
  single-file users who pointed the setting elsewhere.
- Cancelling a Test Explorer run stops the running `v test` process. The
  cancellation was only checked between files, so a long run kept going and
  the run stayed open until it exited or timed out.
- Debug compilation and the MCP probes handle Windows `.bat`/`.cmd` compiler
  launchers. The configured executable was spawned directly, which Node
  cannot do for batch files, so debugging a project whose `v.executablePath`
  names a launcher failed and the compiler MCP probe silently offered no
  server. All three paths go through the `cmd.exe` quoting the tasks already
  used.
- The VLS MCP server inherits the configured `v.vls.args`. The probe and the
  server definition passed only `--mcp`, so a custom VLS that depends on its
  arguments was rejected by the probe or started wrongly configured.
- The compiler MCP catalog notices an in-place update. Successful catalogs
  were cached by path until the executable-path setting changed, so agents
  kept receiving the old tool list after a same-path compiler upgrade. The
  cache now checks the binary's timestamp and size first.
- VLS retries when its executable settings change after a failed start. The
  retry listened only for future V documents, so correcting `v.vls.command`,
  `v.vls.args` or `v.executablePath` with a V document already open left
  IntelliSense stopped. A change to those settings with no manager running
  now retries the start at once.
- Compiler detection reruns when V arrives later. The missing-V prompt and
  update check ran only for windows holding V sources at activation; a V file
  opened afterwards retried VLS but never compiler detection. The first V
  document now triggers one update check too.
- Debug compilation, skill commands, environment reporting and the VLS client
  handle Windows `.bat`/`.cmd` launchers through the shared `cmd.exe`
  quoting instead of spawning them directly, which Node cannot do.
- Cancelling a Test Explorer run kills the whole test process tree. The abort
  reached only the `v` process while each compiled test binary kept running
  as its child; Windows gets `taskkill /t /f` and other platforms a process
  group kill, through a runner that also captures failing output without
  exceptions.
- Coverage test generation works from a caret and tells the truth about
  scope. The offer needed a selection containing the whole declaration line,
  so a caret never saw it; and the per-function action ignored its names
  because `v cover --filter` scopes source paths, not functions, generating
  the whole file anyway. The file-wide action is now offered when the caret
  or selection touches an uncovered declaration line, and the unscoped
  per-function actions are gone.
- Untested-function data covers every file in the coverage report, not just
  the first eligible entry. Actions in other files saw nothing, and a first
  entry without uncovered functions hid the rest.
- Standalone coverage generation uses the configured `v.executablePath`
  instead of a literal `v`, so it runs the same compiler test generation
  would invoke.
- c2v translation stops when the C file is not saved instead of translating
  stale on-disk contents.
- Fill-struct matches code under the cursor. The first `Name{}` on the line
  won regardless of position, including inside strings and comments. Literals
  in strings and comments are masked out, and with several on a line the one
  under the cursor wins.
- Decoder generation emits valid, unique identifiers. Colliding sanitized
  keys (`a-b`, `a_b`) declared the same field twice, and a nested `a-b`
  became the type name `A-b`; fields are numbered and type hints sanitized,
  with rename attributes preserving the decoding.
- Out-of-range JSON integers infer as `f64`, not `i64`. `1e100` is
  integer-valued but fits no integer type; only `f64` represents it.
- A colliding XML attribute and child element is rejected instead of merged.
  `<item id="attribute"><id>child</id></item>` silently kept only the child.
- Test Explorer items follow moved tests: the range updates on every refresh
  instead of only at creation.

## 0.2.1

_23 September 2026_

### Features

- Bring over VLS build, run, and test tasks and runnable CodeLens actions.
- Show test coverage in the editor and status bar.
- Keep settings from the former VLS extension effective during migration.
- Recognize `.vh` and `.vv` files and pair backticks in V editors.

### Changed

- Distribute the combined extension under GPL-2.0-only while retaining the MIT
  license on existing MIT-covered files.

## 0.2.0

_13 October 2025_

### Features

- ⏫ Update extension to prompt to install v and vls if not found
- ⏫ Use the new vls (https://github.com/vlang/vls)
- ⏫ Add syntax support for v.mod files

## 0.1.14

_1 September 2022_

### Features

- ℹ️ VLS installation and server launch is now handled by `v ls` (thanks @nedpals #450)

### Fixes

- Fix `defer` sniffet (thanks @StunxFS #467)
- Fix syntax highlighting `unsafe` and `callconv` attributes (thanks @StunxFS #468)

## 0.1.13

_17 May 2022_

### Fixes

- 🐛 Fix compiling VLS using `v run build.vsh` (thanks @nedpals)

## 0.1.12

_12 May 2022_

### Fixes

- 🐛 Fix syntax highlighting. (thanks @danieldaeschle #331, #304 #373)

## 0.1.11

_12 November 2021_

### Fixes

- 🐛 Fix critical bug when launching / stopping VLS process. (thanks @nedpals #337)
- 🐛 Fix launching VLS process on TCP after "Remote Server" was disabled.

## 0.1.10

_3 October 2021_

### Features

- ℹ️ VLS has now support for connecting via TCP! (thanks @nedpals #283)
- 🔄 Added dialog when updating settings related to VLS (thanks @nedpals #283)
- ℹ️ Added custom CLI arguments setting that can be passed to the VLS executable (thanks @nedpals #302)

### Fixes

- 🐛Fix syntax highlighting for numeric methods (e.g. `.int()`) (thanks @pouyakary #281)
- 🐛Fix comma not identified by the grammar (thanks @pouyakary #282)
- ⏫ Improved VLS connection flow (thanks @nedpals #283)
- ⏫ Fix / update VLS compilation command (thanks @nedpals #303)
- ⏫ Fix VLS restart command (thanks @nedpals #303 #310)

## 0.1.9

_11 August 2021_

### Features

- 🔄 You can now update or restart the language server without restarting VSCode! (Press `Ctrl+Shift+P` and select `V: Update VLS` or `V: Restart VLS`) (thanks @carterisonline #239)
- ⏫ Add more settings for VLS including support for custom VROOT path and debug mode setting (thanks @nedpals #271)
- ⏫ v.mod files are now syntax highlighted! (thanks @serkonda7).
- ⏫ Accessors, `size_t` and option symbol (`?`) are now properly syntax highlighted! (thanks @pouyakary #245 #248 #249)
- ℹ️ Added more helpful information when encountering VLS installation errors.
- 🚮 Removed deprecated commands including for testing and showing help information.

### Fixes

- 🐛Fixed "Open current code on DevBits V playground" command showing on non-V files.
- 🐛Fixed syntax highlighting underline-separated numbers (e.g `1_000`).
- Simplification of the URL opening mechanism when opening DevBits Playground.
- 🐛Fixed syntax highlighting for string literals and hash directives (e.g `#include`) (#244)
- 🐛Fixed syntax highlighting for float exponents.

### Internal / Infrastructure Changes

- Build system was migrated from Webpack to ESBuild resulting ~5x faster builds.
- Added ESLint integration.
- Added unit tests for syntax highlighting.
- Added CI for running grammar tests.

## 0.1.8

_25 March 2021_

### Features

- ⏫ You can update vls by a vscode command! Just press Ctrl+Shift+P and type `update vls`. That's it!
- Support for enabling feature using flags (thanks @nedpals)
- Highlight for #define and #pkgconfig (thanks @crackedmind #213)
- Update snippets to the current syntax (thanks @StunxFS #218)
- Improved syntax support (thanks @AliChraghi #221 #223)

### Fixes

- 🐛Fixes installing vls automatically (#224)

## 0.1.7

_9 January 2021_

### Features

- ⏫ Updated language client package.
- 📩 Newest Version on vscode marketplace!

### Fixes

- 🐛 Fixes syntax highlight for struct.

## 0.1.6

_26 December 2020_

### Features

- ⏫ Updated typescript version to 4.1.
- 🔄 Progress notification when installing vls.

### Fixes

- 🐛 Fixes bug on windows where executable path was without `.exe` suffix.

## 0.1.5

_24 December 2020_

### Features

- ⬇️ Automatically install vls (keep in mind that vls is still alpha)!
- 🔄 Disable and enable vls on the fly

### Fixes

- 🚮 Removed unused and old lint & fmt functionality which is now done by the vls!
- 🐛 Fixes `#include` keyword highlighting

## 0.1.4

_12 December 2020_

### Features

- 🔴 Breakpoints are now part of the party!

### Fixes

- 👨🏼 Updated publisher name.
- 🌐 Updated URLs in package.json.
- Union is now recognized as a keyword.

## 0.1.2

_17 April 2020_

### Added

- Added region folding support [13084c1](https://github.com/vlang/vscode-vlang/commit/13084c158e981ec9983e86f7637c403e653d140f)
- Added highlighting for `flag` attribute [ec2bffa](https://github.com/vlang/vscode-vlang/commit/ec2bffa670d7761267026f4cb5c1bf620e12e81e)
- Added binary, octal, exponental highlighting [6b58431](https://github.com/vlang/vscode-vlang/commit/6b58431cd51cb4449924aece54998d5b0751c4a1)
- Added highlighting for `is`, `var` keywords [172ecae](https://github.com/vlang/vscode-vlang/commit/172ecae2849a551c8b0c04d7d3eb04dcb94b135c)

### Changed

- Fixed invalid pattern for standart numeric types [8fd5e7e](https://github.com/vlang/vscode-vlang/commit/8fd5e7ec6867d99c04b1662503f65e512f02aa67)
- Fixed #include VALUE bug [b290d2d](https://github.com/vlang/vscode-vlang/commit/b290d2d074d2150079a4dbb78367412d5a38bdba)
- Fixed saving error [6a85e45](https://github.com/vlang/vscode-vlang/commit/6a85e45e6509ac2217f68190a4693ff2134c0dd3)
- Fixed column of error [dd4c11d](https://github.com/vlang/vscode-vlang/commit/dd4c11daa03ce268681be64eefcfd615e0814ced)
- Fixed error message filepath [fc526f9](https://github.com/vlang/vscode-vlang/commit/fc526f96f4743d0bb9ff16b79d32e50b24c1f79c)
- Fixed incorrect struct highlighting with variable name [3b682a9](https://github.com/vlang/vscode-vlang/commit/3b682a9e31ec72257e351510be77126474921834)

## 0.1.1

_16 January 2020_

### Added

- Linter [35d9805](https://github.com/vlang/vscode-vlang/commit/35d9805cdadb49335de70484b5bf1815f356857f)
- Implemented "Show Version Info" [28420de](https://github.com/vlang/vscode-vlang/commit/28420dee18c6c52050a29a7a8bde648bafed85f0)
- Implemented "Build an optimized executable from current file" [37e5049](https://github.com/vlang/vscode-vlang/commit/37e50499e38552b1d025ab4c3ada3ad6a30c6113)
- Snippet for `charptr` [503f796](https://github.com/vlang/vscode-vlang/commit/503f796e2f5ac372c023c119525b1fa8cd580a97)
- Added `unsafe` keyword, `typedef` attribute [f873252](https://github.com/vlang/vscode-vlang/commit/f873252d43422d9d1317ce735f31c158a523afe2)

### Changed

- Fixed inconsistent `struct` highlighting [3170227](https://github.com/vlang/vscode-vlang/commit/31702271d55313ac97b17433111465ee74d3902d)
- Replaced VSCode deprecated API with new API [6f829d9](https://github.com/vlang/vscode-vlang/commit/6f829d9469be9202aa331abb46479e362c9d43bd)

### Removed

- Removed icon theme [827171b](https://github.com/vlang/vscode-vlang/commit/827171bb0c4eca127a6e90a8b92f9de8ebdf68a9)

## 0.0.9

_30 December 2019_

### Added

- Highlighting for `as` keyword [e7c72b2](https://github.com/vlang/vscode-vlang/commit/e7c72b2cb23444d5c1fa5e5aa2f61e64eaa8264f)
- Highlighting for `charptr` keyword [b9f16bc](https://github.com/vlang/vscode-vlang/commit/b9f16bce1e8089d0b2b2dd50bf09ff8aec621122)
- Support for `.vsh` [e79a22e](https://github.com/vlang/vscode-vlang/commit/e79a22e72dabeca2cc26e08829e6da6f1a957e3c)
- Some more snippets [b06ae81](https://github.com/vlang/vscode-vlang/commit/b06ae81b47ec6354ef1ed887ce6357ef03cd712c)

### Changed

- Fixed invalid icon theme [be3fcb3](https://github.com/vlang/vscode-vlang/commit/be3fcb399a309d52e8869f6ac9067aa454dd3b8a)
- Fixed `vfmt` [3522196](https://github.com/vlang/vscode-vlang/commit/3522196890c4f89da2f173684fe326e79fbb4c52)
- Cleaned up resource usage [4f587ed](https://github.com/vlang/vscode-vlang/commit/4f587ed1cbcd6e884da250528ba7f2e0728127cb)
- Removed unused entries from `.travis.yml` [96e1a0b](https://github.com/vlang/vscode-vlang/commit/96e1a0b06946d2659d5e92242aeabbfc56faf909)

## 0.0.8

_20 October 2019_

### Added

- Highlighting for attributes. [f85aec5](https://github.com/vlang/vscode-vlang/commit/f85aec57a46116204c9f3fbe370277907ff00a9c)
- Highlighting for `${...}` syntax [f11581d](https://github.com/vlang/vscode-vlang/commit/f11581dcaaadb88da2130a4d9b444d4281f1c0d4)
- Highlighting for `none` keyword. [d682dbe](https://github.com/vlang/vscode-vlang/commit/d682dbefb6330b9383d849334da7677d6f6cf2d6)

### Changed

- Fixed nested comments. [f19d486](https://github.com/vlang/vscode-vlang/commit/f19d4868dd34a729bee01441eb62c6a59a16a1e6)
- Insert tabs instead of spaces. [f4525ca](https://github.com/vlang/vscode-vlang/commit/f4525ca1eb3d514eeb2bb2956724dc18a2645235)
- Corrupted icon. [beeb022](https://github.com/vlang/vscode-vlang/commit/beeb0223c03a1a40b976ef350d546282b3cfa8ff)
- Infinity recursion in certain grammar patterns [a40e951](https://github.com/vlang/vscode-vlang/commit/1638585f838e30c2587eaf9ee8a08c28785b6f42)

## 0.0.7

_12 August 2019_

### Added

- New demos [636c358](https://github.com/vlang/vscode-vlang/commit/636c358eb53104f0b3f42f214305f9ef10fb9599)
- New badges [ab94ea7](https://github.com/vlang/vscode-vlang/commit/ab94ea75950a59a5832cb6a6f32e6e8d5197e63a)

### Changed

- Fixed function declaration from new line [cede5204](https://github.com/vlang/vscode-vlang/commit/cede52044e7acd56f880b0729dc3280c16d4c3e9)
- Fixed invalid function space pattern [88477c2](https://github.com/vlang/vscode-vlang/commit/88477c24709836dd8e7d5fdd01d0f729870c278b)
- Fixed import, module (s) bag [ef56b2c](https://github.com/vlang/vscode-vlang/commit/ef56b2c8020d7b6d4d5408635339fa29265ad216)

### Removed

- Old demos [636c358](https://github.com/vlang/vscode-vlang/commit/636c358eb53104f0b3f42f214305f9ef10fb9599)
- testv.tmLanguage.json [4e3a353](https://github.com/vlang/vscode-vlang/commit/4e3a35358d7927efbd47b25911b50e9ad3ee1cd2)
- Themes for prefering used defined themes [ef56b2c](https://github.com/vlang/vscode-vlang/commit/ef56b2c8020d7b6d4d5408635339fa29265ad216)

## 0.0.6

_15 July 2019_

### Added

- Metadata properties [37dd64b](https://github.com/vlang/vscode-vlang/commit/37dd64bcaf1a7799260d29773f55bf23f5f28247)
- Ignore for specify files [45fbdd9](https://github.com/vlang/vscode-vlang/commit/45fbdd952a7c8dc6e971f52388b9629c9fd6ba4e)
- Pattern for reference [b495745](https://github.com/vlang/vscode-vlang/commit/b495745e4354aee7d609adef164fc48be3a75d7e)

### Fixed

- Invalid pattern for `ustring` [f7f32d1](https://github.com/vlang/vscode-vlang/commit/f7f32d108f2aa031b8335073ef77ab774a77f284)
- Travis support [d1931ed](https://github.com/vlang/vscode-vlang/commit/d1931ed55b42161f6bd1df023685c1d060471165)
- Invalid pattern for `variable-assignment` [c2ad846](https://github.com/vlang/vscode-vlang/commit/c2ad846e79aed3e5c4add8ee2e48aa3d20f18607)
- `#include` pattern [ecf50c0](https://github.com/vlang/vscode-vlang/commit/ecf50c0a830923090b6f13700e8baca9bc3c3c86)

### Changed

- types/vscode version to 1.20.0 [37dd64b](https://github.com/vlang/vscode-vlang/commit/37dd64bcaf1a7799260d29773f55bf23f5f28247)

### Removed

- Autoclosed multilines comments (block) [012e640](https://github.com/vlang/vscode-vlang/commit/012e640a84772162a7d822c3b87890c20244fa78)

## 0.0.5

_30 June 2019_

### Added

- Pattern for static type `intptr`
- Pattern for control keyword `$else`
- Pattern for builtin casting/control function ([f877c3b](https://github.com/vlang/vscode-vlang/commit/f877c3b844564125431f9bd4accda0b4924f5f6c)).
- String placeholder, escaped characters.
- Auto closed multiline comments ([b173e1e](https://github.com/vlang/vscode-vlang/pull/8))
- Launch script for debuggin ([24b183a](https://github.com/vlang/vscode-vlang/commit/24b183aa79964962a1e6083ac5847a207935629b))
- Added two commands `v.ver, v.prod` ([d1d99a9](https://github.com/vlang/vscode-vlang/commit/d1d99a9806f9ffbbe235974f153fa837f2eb6b3b))
- Added TypeScript based project ([9fa4992](https://github.com/vlang/vscode-vlang/commit/9fa4992a7f549351c97d17b1ff95c94970e74bb3))
- Created `package-lock.json` ([16114d6](https://github.com/vlang/vscode-vlang/commit/16114d69ece533c217a0153655a2796c717fd02c))

### Fixed

- Invalid pattern for new-exist-extend-limited-overloaded functions ([8952a71](https://github.com/vlang/vscode-vlang/commit/8952a717ecd2683cfc69caca52f232a5540cd2b5))
- Invalid pattern for `module, import, #include`
- Invalid pattern for `enum, type, struct, interface` ([83e27e0](https://github.com/vlang/vscode-vlang/commit/83e27e0e64a4a51414ec8ed80dbc6f03fb8bb517))
- Invalid typo `ligth` to `light` ([09b5257](https://github.com/vlang/vscode-vlang/commit/09b5257c7e0d4e10735d3c23d9cfa2eb27735dab))
- Invalid pattern for variable assignment.

## 0.0.4

_22 June 2019_

### Added

- Pattern for static types `byteptr, voidptr, ustring`
- Pattern for extend (extra) function syntax `fn (a mut Vector) Set() {}`
- Pattern for limited operator overloading `fn (a Operand) + (b Operand)Operand {}`
- String placeholder.
- String escaped characters.
- Highlighting for V compiler headers without open source code **`.vh`**

### Fixed

- Invalid pattern for floating point numbers.
- Invalid pattern for single, double strings.
- Invalid pattern for new function declaration.
- Invalid pattern for exist function.
- Invalid patterns for `module, import, #include, #flag`
- Invalid pattern for generic `<T>`
- Invalid pattern for variable assignment.
- Invalid pattern for label (conflict with default keyword) **`default:`**

- Included pattern for variable increment, decrement.

## 0.0.3

_16 June 2019_

### Added

- Pattern for generics.
- Generic highlighting.
- Assignment operators `&=, |=, ^=, &&=, ||=, >>=, <<=`.

### Fixed

- Invalid pattern for float numeric.
- Invalid pattern for new/exist function.

## 0.0.2

_12 June 2019_

### Added

- Pattern for new-function variables, punctuation characters.
- Pattern for exist-function punctuation characters.
- Pattern for arithmethic, relation, logical, bitwise, assignment operators.

### Fixed

- Invalid patterns for assignment operator.
- Invalid patterns for integer, float, hex numerics.
- Invalid patterns for new/exist function arguments.

### Changed

- Highligting for `module, import, struct, enum, interface` from `default` to `bold underline`.

## 0.0.1 - 2019-06-10

_10 June 2019_

### Added

- Code snippets for standart keywords and expressions.
- Developer dark theme for **V**.
- TextMate Language Support for **V**.
- Icons in `/icons` folder.
- Images in `/images` folder.
- Icon theme in `/theme/icon-theme.json`.
- Icon for `.v` based files in `theme/images/v.svg`.

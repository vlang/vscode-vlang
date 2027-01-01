type Scope = "global" | "workspace" | "workspaceFolder"
type Entry = { value: unknown; scope: Scope }
type FoldingProvider = {
	provideFoldingRanges(document: {
		uri: { toString(): string }
		version: number
		getText(): string
	}): unknown
}

type CodeLensProvider = {
	provideCodeLenses(document: {
		uri: ReturnType<typeof Uri.file>
		version: number
		getText(): string
	}): unknown
}
type FormattingProvider = {
	provideDocumentFormattingEdits(document: {
		getText(): string
		positionAt(offset: number): unknown
	}): unknown
}
type StatusBarItem = {
	text: string
	tooltip: string | undefined
	command: string | undefined
	name: string | undefined
	show(): void
	hide(): void
	dispose(): void
}
type Disposable = { dispose(): void }
type TextDocumentLike = {
	uri: { fsPath: string; scheme: string; toString(): string }
	languageId: string
	fileName?: string
	getText?(): string
}
type DebugSessionLike = {
	id: string
	name: string
	configuration: Record<string, unknown>
}
type Listener<T> = (event: T) => unknown

/** A test-side event: tests fire it, the extension registers listeners on it. */
function event<T>() {
	const listeners: Listener<T>[] = []
	return {
		listeners,
		event(listener: Listener<T>): Disposable {
			listeners.push(listener)
			return {
				dispose() {
					const index = listeners.indexOf(listener)
					if (index >= 0) listeners.splice(index, 1)
				},
			}
		},
		fire(value: T): void {
			for (const listener of [...listeners]) listener(value)
		},
	}
}

type RangeShape = {
	start: { line: number; character: number }
	end: { line: number; character: number }
}

// The shape a test hands to a register* function: the subscriptions array it
// pushes disposables into is all any of them read from a real context here.

export const state = {
	settings: new Map<string, Entry>(),
	commands: new Map<string, (...args: unknown[]) => unknown>(),
	information: [] as string[],
	errors: [] as string[],
	warnings: [] as string[],
	logs: [] as string[],
	foldingRanges: [] as FoldingProvider[],
	codeLenses: [] as CodeLensProvider[],
	formattingProviders: [] as FormattingProvider[],
	statusBarItems: [] as StatusBarItem[],
	diagnosticCollections: [] as Map<string, unknown>[],
	promptResponse: "Later" as string | undefined,
	prompts: 0,
	quickPicks: 0,
	updates: [] as string[],
	/** Sessions passed to stopDebugging(); null means an unscoped stop. */
	stoppedSessions: [] as unknown[],
	extensions: new Map<string, unknown>(),
}

/** Workspace events the extension subscribes to; tests fire them. */
export const workspaceEvents = {
	open: event<TextDocumentLike>(),
	change: event<{ document: TextDocumentLike }>(),
	save: event<TextDocumentLike>(),
	close: event<TextDocumentLike>(),
}

/** Debug session events; tests fire them to drive a launched session. */
export const debugEvents = {
	start: event<DebugSessionLike>(),
	terminate: event<DebugSessionLike>(),
}

export function resetVscode(): void {
	state.settings.clear()
	state.commands.clear()
	state.information.length = 0
	state.errors.length = 0
	state.warnings.length = 0
	state.logs.length = 0
	state.foldingRanges.length = 0
	state.codeLenses.length = 0
	state.formattingProviders.length = 0
	state.statusBarItems.length = 0
	state.diagnosticCollections.length = 0
	state.promptResponse = "Later"
	state.prompts = 0
	state.quickPicks = 0
	state.updates.length = 0
	state.stoppedSessions.length = 0
	for (const events of Object.values(workspaceEvents)) events.listeners.length = 0
	for (const events of Object.values(debugEvents)) events.listeners.length = 0
	workspace.textDocuments.length = 0
	state.extensions.clear()
	workspace.isTrusted = true
	window.activeTextEditor = undefined
	workspace.workspaceFolders = undefined
	workspace.textDocuments = []
}

export function setSetting(key: string, value: unknown, scope: Scope = "global"): void {
	state.settings.set(key, { value, scope })
}

export const ConfigurationTarget = {
	Global: 1,
	Workspace: 2,
	WorkspaceFolder: 3,
}

export const ProgressLocation = { Notification: 15 }

export const Uri = {
	file(fsPath: string) {
		return { fsPath, scheme: "file", toString: () => `file://${fsPath}` }
	},
	parse(value: string) {
		return Uri.file(value.replace(/^file:\/\//, ""))
	},
}

export const Position = class {
	constructor(
		readonly line: number,
		readonly character: number,
	) {}
}

export const Location = class {
	constructor(
		readonly uri: ReturnType<typeof Uri.file>,
		readonly range: RangeShape,
	) {}
}

/** Records replace() calls so tests can assert exactly which ranges an edit
 * would rewrite, keyed by the URI the edit targets.
 */
export const WorkspaceEdit = class {
	private edits = new Map<string, { range: RangeShape; newText: string }[]>()

	replace(uri: ReturnType<typeof Uri.file>, range: RangeShape, newText: string): void {
		const key = uri.toString()
		const list = this.edits.get(key) ?? []
		list.push({ range, newText })
		this.edits.set(key, list)
	}

	get(uri: ReturnType<typeof Uri.file>): { range: RangeShape; newText: string }[] {
		return this.edits.get(uri.toString()) ?? []
	}

	entries(): [string, { range: RangeShape; newText: string }[]][] {
		return [...this.edits.entries()]
	}
}

export const commands = {
	registerCommand(name: string, callback: (...args: unknown[]) => unknown) {
		state.commands.set(name, callback)
		return { dispose: () => state.commands.delete(name) }
	},
	async executeCommand(name: string, ...args: unknown[]) {
		return state.commands.get(name)?.(...args)
	},
}

export const extensions = {
	getExtension(id: string) {
		return state.extensions.get(id)
	},
}

export const workspace = {
	isTrusted: true,
	workspaceFolders: undefined as { uri: ReturnType<typeof Uri.file> }[] | undefined,
	textDocuments: [] as TextDocumentLike[],
	getWorkspaceFolder(_uri: unknown) {
		return undefined
	},
	onDidGrantWorkspaceTrust(_callback: () => void) {
		return { dispose() {} }
	},
	onDidOpenTextDocument(callback: Listener<TextDocumentLike>) {
		return workspaceEvents.open.event(callback)
	},
	onDidChangeTextDocument(callback: Listener<{ document: TextDocumentLike }>) {
		return workspaceEvents.change.event(callback)
	},
	onDidSaveTextDocument(callback: Listener<TextDocumentLike>) {
		return workspaceEvents.save.event(callback)
	},
	onDidCloseTextDocument(callback: Listener<TextDocumentLike>) {
		return workspaceEvents.close.event(callback)
	},
	onDidChangeWorkspaceFolders(_callback: () => void) {
		return { dispose() {} }
	},
	onDidCreateFiles(_callback: () => void) {
		return { dispose() {} }
	},
	onDidDeleteFiles(_callback: () => void) {
		return { dispose() {} }
	},
	onDidChangeConfiguration(
		_callback: (event: { affectsConfiguration(section: string): boolean }) => void,
	) {
		return { dispose() {} }
	},
	getConfiguration(section: string, _resource?: unknown) {
		return {
			get<T>(key: string, fallback?: T): T {
				return (
					(state.settings.get(`${section}.${key}`)?.value as T | undefined) ??
					(fallback as T)
				)
			},
			inspect<T>(key: string) {
				const entry = state.settings.get(`${section}.${key}`)
				if (!entry) return undefined
				return {
					globalValue: entry.scope === "global" ? (entry.value as T) : undefined,
					workspaceValue: entry.scope === "workspace" ? (entry.value as T) : undefined,
					workspaceFolderValue:
						entry.scope === "workspaceFolder" ? (entry.value as T) : undefined,
				}
			},
			async update(key: string, value: unknown, target: number) {
				state.updates.push(`${section}.${key}`)
				setSetting(
					`${section}.${key}`,
					value,
					target === ConfigurationTarget.WorkspaceFolder
						? "workspaceFolder"
						: target === ConfigurationTarget.Workspace
							? "workspace"
							: "global",
				)
			},
		}
	},
}

export const FoldingRange = class {
	start: number
	end: number
	kind: number | undefined

	constructor(start: number, end: number, kind?: number) {
		this.start = start
		this.end = end
		this.kind = kind
	}
}

export const FoldingRangeKind = { Comment: 1, Imports: 2 }

export const languages = {
	createDiagnosticCollection(_name?: string) {
		const entries = new Map<string, unknown>()
		state.diagnosticCollections.push(entries)
		return {
			set(uri: { toString(): string }, diagnostics: unknown) {
				entries.set(uri.toString(), diagnostics)
			},
			delete(uri: { toString(): string }) {
				entries.delete(uri.toString())
			},
			clear() {
				entries.clear()
			},
			dispose() {},
		}
	},
	registerFoldingRangeProvider(_selector: unknown, provider: FoldingProvider) {
		state.foldingRanges.push(provider)
		return { dispose: () => undefined }
	},
	registerCodeLensProvider(_selector: unknown, provider: CodeLensProvider) {
		state.codeLenses.push(provider)
		return { dispose: () => undefined }
	},
	registerDocumentFormattingEditProvider(_selector: unknown, provider: FormattingProvider) {
		state.formattingProviders.push(provider)
		return { dispose: () => undefined }
	},
}

export const CodeLens = class {
	constructor(
		readonly range: unknown,
		readonly command: { title: string; command: string; arguments: unknown[] } | undefined,
	) {}
}

export const Range = class {
	start: { line: number; character: number }
	end: { line: number; character: number }
	constructor(a: any, b?: any, c?: number, d?: number) {
		if (typeof a === "number") {
			this.start = { line: a, character: b ?? 0 }
			this.end = { line: c ?? a, character: d ?? b ?? 0 }
		} else {
			this.start = { line: a?.line ?? 0, character: a?.character ?? 0 }
			this.end = {
				line: b?.line ?? this.start.line,
				character: b?.character ?? this.start.character,
			}
		}
	}
}

export const StatusBarAlignment = { Left: 1, Right: 2 }

export const TestRunProfileKind = { Run: 1, Debug: 2, Coverage: 3 }

export const debug = {
	onDidStartDebugSession(callback: Listener<DebugSessionLike>) {
		return debugEvents.start.event(callback)
	},
	onDidTerminateDebugSession(callback: Listener<DebugSessionLike>) {
		return debugEvents.terminate.event(callback)
	},
	async startDebugging() {
		return true
	},
	async stopDebugging(session?: DebugSessionLike): Promise<void> {
		state.stoppedSessions.push(session ?? null)
	},
}

export const tests = {
	createTestController(_id: string, _label: string) {
		const items: unknown[] = []
		return {
			items,
			createRunProfile() {},
			createTestItem() {
				return {}
			},
			createTestRun() {
				return {}
			},
			dispose() {},
		}
	},
}

export const window = {
	activeTextEditor: undefined as
		| {
				document: {
					uri: ReturnType<typeof Uri.file>
					languageId: string
					getText(): string
				}
				selection: { active: { line: number } }
		  }
		| undefined,
	createStatusBarItem(_alignment?: number, _priority?: number) {
		const item: StatusBarItem = {
			text: "",
			tooltip: undefined,
			command: undefined,
			name: undefined,
			show() {},
			hide() {},
			dispose() {},
		}
		state.statusBarItems.push(item)
		return item
	},
	createOutputChannel(_name: string) {
		return {
			info(message: string) {
				state.logs.push(message)
			},
			warn(message: string) {
				state.logs.push(message)
			},
			error(message: string) {
				state.logs.push(message)
			},
			append(message: string) {
				state.logs.push(message)
			},
			show() {},
			dispose() {},
		}
	},
	async showInformationMessage(message: string, ..._actions: string[]) {
		state.information.push(message)
		state.prompts++
		return state.promptResponse
	},
	async showErrorMessage(message: string, ..._actions: string[]) {
		state.errors.push(message)
		return undefined
	},
	async showWarningMessage(message: string, ..._actions: string[]) {
		state.warnings.push(message)
		return undefined
	},
	async showQuickPick<T>(items: readonly T[] | Thenable<readonly T[]>, _options?: unknown) {
		state.quickPicks++
		void items
		return undefined as T | undefined
	},
	async withProgress<T>(
		_options: unknown,
		task: (
			progress: { report(value: unknown): void },
			token: {
				isCancellationRequested: boolean
				onCancellationRequested(listener: () => void): { dispose(): void }
			},
		) => Promise<T>,
	): Promise<T> {
		return task(
			{ report() {} },
			{
				isCancellationRequested: false,
				onCancellationRequested(_listener) {
					return { dispose() {} }
				},
			},
		)
	},
}
export const DiagnosticSeverity = { Error: 0, Warning: 1, Information: 2, Hint: 3 }

export const CompletionItemKind = {
	Text: 0,
	Field: 4,
	Module: 8,
	Keyword: 13,
}

export const CompletionItem = class {
	label: unknown
	kind: number | undefined
	insertText: unknown
	detail: string | undefined
	constructor(label: unknown, kind?: number) {
		this.label = label
		this.kind = kind
		this.insertText = undefined
		this.detail = undefined
	}
}

export const Diagnostic = class {
	severity: number
	message: string
	range: any
	code: unknown
	source: string | undefined
	constructor(range: any, message: string, severity?: number) {
		this.range = range
		this.message = message
		this.severity = severity ?? 0
		this.code = undefined
		this.source = undefined
	}
}

export const Color = class {
	constructor(
		readonly red: number,
		readonly green: number,
		readonly blue: number,
		readonly alpha: number,
	) {}
}

export const ColorInformation = class {
	constructor(
		readonly range: unknown,
		readonly color: InstanceType<typeof Color>,
	) {}
}

export const ColorPresentation = class {
	constructor(readonly label: string) {}
}

export const SemanticTokensLegend = class {
	constructor(
		public readonly tokenTypes: readonly string[],
		public readonly tokenModifiers: readonly string[],
	) {}
}

/** Delta-encoded semantic tokens, like VS Code's builder: pushes must be in
 * source order, otherwise the resulting deltas are invalid. */
export const SemanticTokensBuilder = class {
	private readonly tokens: {
		line: number
		char: number
		length: number
		type: number
		mod: number
	}[] = []
	constructor(_legend: unknown) {}
	push(line: number, char: number, length: number, type: number, mod: number): void {
		this.tokens.push({ line, char, length, type, mod })
	}
	build(): { data: number[] } {
		const data: number[] = []
		let prevLine = 0
		let prevChar = 0
		for (const token of this.tokens) {
			const deltaLine = token.line - prevLine
			const deltaStart = deltaLine === 0 ? token.char - prevChar : token.char
			if (deltaLine < 0 || (deltaLine === 0 && deltaStart < 0)) {
				throw new Error(
					`semantic tokens pushed out of source order: (${token.line},${token.char}) after (${prevLine},${prevChar})`,
				)
			}
			data.push(deltaLine, deltaStart, token.length, token.type, token.mod)
			prevLine = token.line
			prevChar = token.char
		}
		return { data }
	}
}

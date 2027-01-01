import * as vscode from "vscode"
import { CompilerWorker, getCompilerWorker } from "./compiler/worker"
import { dedupeDiagnostics } from "./diagnosticsMerge"

/** Whether the compiler can check a document.
 *
 * The compiler and its mirror work on filesystem paths, so only V source in a
 * real file is checkable. A non-file document (untitled buffer, `git` diff)
 * has no root to mirror: handing it to the worker would make the worker copy
 * an arbitrary parent directory. Those documents stay with VLS, and any
 * compiler diagnostics left for them are cleared instead.
 */
function isCheckableDocument(document: vscode.TextDocument): boolean {
	return document.languageId === "v" && document.uri.scheme === "file"
}

export class CompilerDiagnosticsController {
	private collection: vscode.DiagnosticCollection
	private worker: CompilerWorker
	private debounceTimers = new Map<string, NodeJS.Timeout>()
	private shouldRun: () => boolean
	/** Per-document check generation: a completion only publishes when it is
	 * still the newest check for its document. Older checks for the same
	 * document can finish after newer ones and would otherwise overwrite the
	 * current result with a stale one. */
	private generations = new Map<string, number>()
	/** Bumped on every document change so a module-wide check started before an
	 * edit cannot publish stale diagnostics for sibling documents afterwards. */
	private editGeneration = 0

	constructor(worker?: CompilerWorker, shouldRun?: () => boolean) {
		this.worker = worker ?? getCompilerWorker()
		this.collection = vscode.languages.createDiagnosticCollection("v-compiler")
		this.shouldRun = shouldRun ?? (() => true)
	}

	activate(context: vscode.ExtensionContext): void {
		context.subscriptions.push(this.collection)
		context.subscriptions.push(
			vscode.workspace.onDidOpenTextDocument((doc) => {
				this.editGeneration++
				this.schedule(doc)
			}),
		)
		context.subscriptions.push(
			vscode.workspace.onDidChangeTextDocument((e) => {
				this.editGeneration++
				this.schedule(e.document)
			}),
		)
		context.subscriptions.push(
			vscode.workspace.onDidSaveTextDocument((doc) => {
				if (isCheckableDocument(doc)) void this.checkNowAsync(doc.uri)
			}),
		)
		context.subscriptions.push(
			vscode.workspace.onDidCloseTextDocument((doc) => {
				this.editGeneration++
				this.cancelTimer(doc.uri)
				this.invalidate(doc.uri)
				this.collection.delete(doc.uri)
			}),
		)
		context.subscriptions.push(
			vscode.workspace.onDidChangeConfiguration((e) => {
				if (
					e.affectsConfiguration("v.engine") ||
					e.affectsConfiguration("v.diagnostics.engine") ||
					e.affectsConfiguration("v.executablePath") ||
					e.affectsConfiguration("v.buildProfile") ||
					e.affectsConfiguration("v.profiles")
				) {
					this.worker.invalidate()
					for (const doc of vscode.workspace.textDocuments) {
						if (isCheckableDocument(doc)) this.schedule(doc)
					}
					if (!this.shouldRun()) this.collection.clear()
				}
			}),
		)
		// Initial pass
		for (const doc of vscode.workspace.textDocuments) {
			if (isCheckableDocument(doc)) this.schedule(doc)
		}
	}

	dispose(): void {
		for (const t of this.debounceTimers.values()) clearTimeout(t)
		this.debounceTimers.clear()
		this.generations.clear()
		this.collection.dispose()
		this.worker.dispose()
	}

	/** Drop a scheduled debounce check so a closed document cannot be
	 * checked (and republished) by a timer that outlives the close. */
	private cancelTimer(uri: vscode.Uri): void {
		const key = uri.toString()
		const timer = this.debounceTimers.get(key)
		if (timer) clearTimeout(timer)
		this.debounceTimers.delete(key)
	}

	/** Re-evaluate ownership after a VLS/health transition: start fallback
	 * checks for open documents when the compiler takes over, or clear the
	 * collection when VLS becomes the owner again. */
	onEngineStateChanged(): void {
		if (!this.shouldRun()) {
			this.collection.clear()
			return
		}
		for (const doc of vscode.workspace.textDocuments) {
			if (isCheckableDocument(doc)) void this.checkNowAsync(doc.uri)
		}
	}

	/** Start a new check generation for a document, making older ones stale. */
	private invalidate(uri: vscode.Uri): number {
		const key = uri.toString()
		const generation = (this.generations.get(key) ?? 0) + 1
		this.generations.set(key, generation)
		return generation
	}

	private schedule(document: vscode.TextDocument): void {
		if (!isCheckableDocument(document)) {
			if (document.languageId === "v") this.collection.delete(document.uri)
			return
		}
		const uri = document.uri
		const key = uri.toString()
		this.cancelTimer(uri)
		const timer = setTimeout(() => {
			this.debounceTimers.delete(key)
			void this.checkNowAsync(uri)
		}, 300)
		this.debounceTimers.set(key, timer)
	}

	checkNow(uri: vscode.Uri): void {
		// Non-blocking: delegate to the async path so no compiler invocation
		// ever runs on the extension host thread.
		void this.checkNowAsync(uri)
	}

	async checkNowAsync(uri: vscode.Uri): Promise<void> {
		if (!this.shouldRun()) return
		const generation = this.invalidate(uri)
		const editGeneration = this.editGeneration
		try {
			const results = await this.worker.checkFileGroupAsync(uri)
			// A newer check for the same document, a later edit, or a switch
			// away from the compiler engine makes this result obsolete:
			// publishing it would replace current results with stale ones or
			// put diagnostics back after the engine switch cleared them.
			if (
				this.generations.get(uri.toString()) !== generation ||
				editGeneration !== this.editGeneration ||
				!this.shouldRun()
			) {
				return
			}
			for (const [key, diags] of results) {
				this.collection.set(
					vscode.Uri.parse(key),
					dedupeDiagnostics(diags.map((d) => ({ diagnostic: d, source: "v" as const }))),
				)
			}
		} catch {
			// ignore
		}
	}

	async checkProjectAsync(rootUri?: vscode.Uri): Promise<void> {
		if (!this.shouldRun()) return
		await this.worker.checkProjectAsync(rootUri)
		for (const doc of vscode.workspace.textDocuments) {
			if (isCheckableDocument(doc)) await this.checkNowAsync(doc.uri)
		}
	}

	checkProject(rootUri?: vscode.Uri): void {
		void this.checkProjectAsync(rootUri)
	}

	clear(): void {
		this.collection.clear()
	}
}

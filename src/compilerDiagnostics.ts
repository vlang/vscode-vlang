import * as vscode from "vscode"
import { CompilerWorker, getCompilerWorker } from "./compiler/worker"
import { dedupeDiagnostics } from "./diagnosticsMerge"

export class CompilerDiagnosticsController {
	private collection: vscode.DiagnosticCollection
	private worker: CompilerWorker
	private debounceTimers = new Map<string, NodeJS.Timeout>()
	private disposables: vscode.Disposable[] = []
	private shouldRun: () => boolean

	constructor(worker?: CompilerWorker, shouldRun?: () => boolean) {
		this.worker = worker ?? getCompilerWorker()
		this.collection = vscode.languages.createDiagnosticCollection("v-compiler")
		this.shouldRun = shouldRun ?? (() => true)
	}

	activate(context: vscode.ExtensionContext): void {
		context.subscriptions.push(this.collection)
		context.subscriptions.push(
			vscode.workspace.onDidOpenTextDocument((doc) => this.schedule(doc.uri)),
		)
		context.subscriptions.push(
			vscode.workspace.onDidChangeTextDocument((e) => this.schedule(e.document.uri)),
		)
		context.subscriptions.push(
			vscode.workspace.onDidSaveTextDocument((doc) => void this.checkNowAsync(doc.uri)),
		)
		context.subscriptions.push(
			vscode.workspace.onDidCloseTextDocument((doc) => this.collection.delete(doc.uri)),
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
						if (doc.languageId === "v") this.schedule(doc.uri)
					}
					if (!this.shouldRun()) this.collection.clear()
				}
			}),
		)
		// Initial pass
		for (const doc of vscode.workspace.textDocuments) {
			if (doc.languageId === "v") this.schedule(doc.uri)
		}
	}

	dispose(): void {
		for (const t of this.debounceTimers.values()) clearTimeout(t)
		this.debounceTimers.clear()
		this.collection.dispose()
		for (const d of this.disposables) d.dispose()
	}

	private schedule(uri: vscode.Uri): void {
		const key = uri.toString()
		const existing = this.debounceTimers.get(key)
		if (existing) clearTimeout(existing)
		const timer = setTimeout(() => {
			this.debounceTimers.delete(key)
			void this.checkNowAsync(uri)
		}, 300)
		this.debounceTimers.set(key, timer)
	}

	checkNow(uri: vscode.Uri): void {
		if (!this.shouldRun()) return
		try {
			const diags = this.worker.checkFile(uri)
			this.collection.set(
				uri,
				dedupeDiagnostics(diags.map((d) => ({ diagnostic: d, source: "v" as const }))),
			)
		} catch {
			// ignore
		}
	}

	async checkNowAsync(uri: vscode.Uri): Promise<void> {
		if (!this.shouldRun()) return
		try {
			const diags = await this.worker.checkFileAsync(uri)
			this.collection.set(
				uri,
				dedupeDiagnostics(diags.map((d) => ({ diagnostic: d, source: "v" as const }))),
			)
		} catch {
			// ignore
		}
	}

	async checkProjectAsync(rootUri?: vscode.Uri): Promise<void> {
		if (!this.shouldRun()) return
		await this.worker.checkProjectAsync(rootUri)
		for (const doc of vscode.workspace.textDocuments) {
			if (doc.languageId === "v") await this.checkNowAsync(doc.uri)
		}
	}

	checkProject(rootUri?: vscode.Uri): void {
		this.worker.checkProject(rootUri)
		for (const doc of vscode.workspace.textDocuments) {
			if (doc.languageId === "v") this.checkNow(doc.uri)
		}
	}

	clear(): void {
		this.collection.clear()
	}
}

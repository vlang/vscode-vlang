import * as vscode from "vscode"
import { CompilerWorker, getCompilerWorker } from "./compiler/worker"
// dedup available via ./diagnosticsMerge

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
			vscode.workspace.onDidSaveTextDocument((doc) => this.checkNow(doc.uri)),
		)
		context.subscriptions.push(
			vscode.workspace.onDidCloseTextDocument((doc) => this.collection.delete(doc.uri)),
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
			this.checkNow(uri)
		}, 300)
		this.debounceTimers.set(key, timer)
	}

	checkNow(uri: vscode.Uri): void {
		if (!this.shouldRun()) return
		try {
			const diags = this.worker.checkFile(uri)
			this.collection.set(uri, diags)
		} catch {
			// ignore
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

import * as vscode from "vscode"

const PATTERNS: RegExp[] = [
	/gg\.rgb\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)\s*\)/g,
	/gg\.rgba\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)\s*\)/g,
]

export class GgColorProvider implements vscode.DocumentColorProvider {
	provideDocumentColors(document: vscode.TextDocument): vscode.ColorInformation[] {
		const text = document.getText()
		const out: vscode.ColorInformation[] = []
		for (const re of PATTERNS) {
			re.lastIndex = 0
			let m: RegExpExecArray | null
			while ((m = re.exec(text)) !== null) {
				const r = parseInt(m[1] ?? "0", 10) / 255
				const g = parseInt(m[2] ?? "0", 10) / 255
				const b = parseInt(m[3] ?? "0", 10) / 255
				const a = m[4] ? parseInt(m[4], 10) / 255 : 1
				const start = document.positionAt(m.index)
				const end = document.positionAt(m.index + m[0].length)
				out.push(
					new vscode.ColorInformation(
						new vscode.Range(start, end),
						new vscode.Color(r, g, b, a),
					),
				)
			}
		}
		// gg.hex("#rrggbb")
		const hexRe = /gg\.hex\(\s*"#?([0-9a-fA-F]{6})"\s*\)/g
		let hm: RegExpExecArray | null
		while ((hm = hexRe.exec(text)) !== null) {
			const hex = hm[1]
			const r = parseInt((hex ?? "").slice(0, 2), 16) / 255
			const g = parseInt((hex ?? "").slice(2, 4), 16) / 255
			const b = parseInt((hex ?? "").slice(4, 6), 16) / 255
			const start = document.positionAt(hm.index)
			const end = document.positionAt(hm.index + hm[0].length)
			out.push(
				new vscode.ColorInformation(
					new vscode.Range(start, end),
					new vscode.Color(r, g, b, 1),
				),
			)
		}
		return out
	}
	provideColorPresentations(color: vscode.Color): vscode.ColorPresentation[] {
		const r = Math.round(color.red * 255)
		const g = Math.round(color.green * 255)
		const b = Math.round(color.blue * 255)
		const a = Math.round(color.alpha * 255)
		if (a < 255) {
			return [new vscode.ColorPresentation(`gg.rgba(${r}, ${g}, ${b}, ${a})`)]
		}
		return [new vscode.ColorPresentation(`gg.rgb(${r}, ${g}, ${b})`)]
	}
}

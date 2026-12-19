/**
 * Lexical and declaration analysis for the compiler fallback's rename.
 *
 * The fallback has no type information: it only sees source text. Rename is
 * therefore allowed only when the text proves there is exactly one symbol
 * with that name, and every occurrence can be classified as code (plain or
 * inside a string interpolation), never a comment, plain string, member
 * access or named-field key. Anything less certain is declined by the caller.
 */

export type OccurrenceContext = "code" | "interpolation" | "comment" | "string"

export interface WordOccurrence {
	line: number
	character: number
	context: OccurrenceContext
	/** `.word` - the word names a member of something else. */
	memberAccess: boolean
	/** `word:` - a named field, argument, label or map key. */
	named: boolean
}

interface Frame {
	kind: "code" | "string" | "lineComment" | "blockComment"
	quote?: string
	raw?: boolean
	/** Set on the code frame of a `${...}` interpolation. */
	braceDepth?: number
}

function isIdentifierChar(ch: string | undefined): boolean {
	return !!ch && /[A-Za-z0-9_]/.test(ch)
}

/**
 * Every whole-word occurrence in `text`, classified by the V lexical context
 * it sits in. Block comments, raw strings and `${...}` interpolation are
 * tracked across lines.
 */
export function findWordOccurrences(text: string, word: string): WordOccurrence[] {
	const out: WordOccurrence[] = []
	if (!word) return out
	const stack: Frame[] = [{ kind: "code" }]
	let line = 0
	let character = 0
	let i = 0
	const advance = (count = 1): void => {
		for (let n = 0; n < count && i < text.length; n++, i++) {
			if (text[i] === "\n") {
				line++
				character = 0
			} else {
				character++
			}
		}
	}
	while (i < text.length) {
		const frame = stack[stack.length - 1] as Frame
		const ch = text[i] as string
		const next = text[i + 1]
		if (frame.kind === "lineComment") {
			if (ch === "\n") stack.pop()
			advance()
			continue
		}
		if (frame.kind === "blockComment") {
			if (ch === "*" && next === "/") {
				advance(2)
				stack.pop()
			} else {
				advance()
			}
			continue
		}
		if (frame.kind === "string") {
			// V's `$value` shorthand interpolates an identifier directly,
			// without braces. It is code, not string content: renaming the
			// declaration must rename it too, or the string stops compiling.
			if (ch === "$" && !frame.raw && text.startsWith(word, i + 1)) {
				const after = text[i + 1 + word.length]
				if (isIdentifierChar(text[i + 1]) && !isIdentifierChar(after)) {
					out.push({
						line,
						character: character + 1,
						context: "interpolation",
						memberAccess: false,
						named: false,
					})
				}
			}
			if (ch === "\\" && !frame.raw) {
				advance(2)
				continue
			}
			if (ch === "$" && next === "{" && !frame.raw) {
				advance(2)
				stack.push({ kind: "code", braceDepth: 1 })
				continue
			}
			if (ch === frame.quote) {
				advance()
				stack.pop()
				continue
			}
			advance()
			continue
		}
		if (ch === "/" && next === "/") {
			advance(2)
			stack.push({ kind: "lineComment" })
			continue
		}
		if (ch === "/" && next === "*") {
			advance(2)
			stack.push({ kind: "blockComment" })
			continue
		}
		if (ch === "'" || ch === '"' || ch === "`") {
			// A raw string is `r'...'`: the r is a separate token, not an ident.
			const beforeR = text[i - 2]
			const raw =
				ch === "`" ||
				((text[i - 1] === "r" || text[i - 1] === "R") && !isIdentifierChar(beforeR))
			advance()
			stack.push({ kind: "string", quote: ch, raw })
			continue
		}
		if (frame.braceDepth !== undefined) {
			if (ch === "{") {
				frame.braceDepth++
				advance()
				continue
			}
			if (ch === "}") {
				frame.braceDepth--
				advance()
				if (frame.braceDepth === 0) stack.pop()
				continue
			}
		}
		if (
			text.startsWith(word, i) &&
			!isIdentifierChar(text[i - 1]) &&
			!isIdentifierChar(text[i + word.length])
		) {
			let before = i - 1
			while (before >= 0 && (text[before] === " " || text[before] === "\t")) before--
			let after = i + word.length
			while (after < text.length && (text[after] === " " || text[after] === "\t")) after++
			out.push({
				line,
				character,
				context: frame.braceDepth === undefined ? "code" : "interpolation",
				memberAccess: text[before] === ".",
				named: text[after] === ":" && text[after + 1] !== "=",
			})
			advance(word.length)
			continue
		}
		advance()
	}
	return out
}

const declarationKeyword =
	/(?:^|[^\w.])(?:fn|struct|enum|union|interface|const|type)\s+(?:\([^)]*\)\s+)?$/

/**
 * Whether an occurrence declares the word rather than referring to it.
 *
 * This deliberately over-approximates: a binding-shaped line counts as a
 * declaration even when it might be a field or a parameter, because a false
 * "second declaration" only makes rename decline, while a missed one could
 * rename an unrelated symbol.
 */
export function isDeclarationOccurrence(
	lineText: string,
	occurrence: WordOccurrence,
	word: string,
): boolean {
	if (occurrence.context === "comment" || occurrence.context === "string") return false
	const prefix = lineText.slice(0, occurrence.character)
	const suffix = lineText.slice(occurrence.character + word.length)
	if (declarationKeyword.test(prefix)) return true
	if (/^\s*:=/.test(suffix)) return true
	// A word in the left-hand side of a tuple binding is a declaration too:
	// `value, other := pair()` and `for value, other in pairs`. Its suffix
	// starts with a comma, which the single-name checks above miss.
	if (/^\s*,(?:\s*[A-Za-z_]\w*\s*,?)*\s*(?::=|\bin\b)/.test(suffix)) return true
	if (/\bfor\s+(?:[A-Za-z_]\w*\s*,\s*)?$/.test(prefix) && /^\s+in\b/.test(suffix)) return true
	// A parameter in a single-line function or method signature. A method has
	// two parenthesized groups (receiver, then parameters); stopping at the
	// receiver's `)` used to miss `fn (f Foo) beta(value int)`, letting a
	// rename treat its parameter as a reference to a local with that name.
	const inParameters =
		/\bfn\b[^(]*\([^)]*$/.test(prefix) ||
		/\bfn\b[^(]*\([^)]*\)\s*[A-Za-z_]\w*\s*\([^)]*$/.test(prefix)
	if (inParameters && /^\s*(?:[A-Za-z_][\w.\[\]&?!]*|[,)])/.test(suffix)) {
		return true
	}
	// A binding-shaped line at the start of a line: `word Type`, `mut word Type`.
	if (/^\s*(?:mut\s+)?$/.test(prefix) && /^\s+(?:[A-Za-z_][\w.]*|\[\]|&|\?)/.test(suffix)) {
		return true
	}
	return false
}

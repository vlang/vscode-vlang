/** Pure VML logic: parse a ui2 `.vml` document and resolve applied styles.
 *
 * Kept vscode-free so it is testable without an editor. The editor wiring
 * (hover provider) lives in `commands.ts` next to the other providers.
 *
 * The model mirrors what ui2 itself does: nested blocks with parent-local
 * frames. A `Style` block holds rules for its owning node's subtree;
 * `Kind` / `Kind.class` selectors match descendants, pseudo-classes such as
 * `:hover` only apply while that state holds (so static resolution reports
 * them separately instead of merging them in), and inline props win over
 * sheet rules.
 */

export interface VmlNode {
	kind: string
	props: Record<string, string>
	children: VmlNode[]
	/** Zero-based document lines covering the block header through `}`. */
	startLine: number
	endLine: number
	/** Zero-based UTF-16 columns of the header start and the closing `}`. */
	startCol: number
	endCol: number
}

export interface VmlPseudo {
	/** Pseudo-class name without the colon (`hover`, `nth-child`). */
	name: string
	/** Functional argument (`2` for `:nth-child(2)`), or "" for plain pseudos. */
	arg: string
}

export interface VmlSelectorPart {
	kind: string
	/** Without the leading `#` (`login` for `Button#login`). */
	id: string
	/** Dot-joined when the compound lists several classes (`primary.big`). */
	className: string
	/**
	 * Pseudo-classes on this compound, in source order. UI2 stores and
	 * evaluates them per selector part, so `view:first-child button` and
	 * `button:first-child:last-child` are both representable.
	 */
	pseudos?: VmlPseudo[]
}

export interface VmlStyleRule {
	kind: string
	/** Dot-joined when the selector lists several classes (`primary.big`). */
	className: string
	/** Without the leading `#` (`login` for `Button#login`), or "" when absent. */
	id: string
	/** Last pseudo-class of the target compound without the colon, or "". */
	pseudo: string
	/**
	 * Functional pseudo-class argument (`2` for `:nth-child(2)`), or ""
	 * for plain pseudo-classes and unconditional rules.
	 */
	pseudoArg: string
	/**
	 * Every pseudo-class of the target compound, in source order. `pseudo` /
	 * `pseudoArg` keep the last one so older stored rules still read.
	 */
	pseudos?: VmlPseudo[]
	/** Full selector header as written (`Screen Button#login.primary`), for hover. */
	selector: string
	/** Ancestor compounds for descendant selectors, outermost first. */
	ancestors: VmlSelectorPart[]
	/**
	 * Combinator joining each ancestor to what follows it toward the
	 * target (`">"` for a child step, `" "` for a descendant step).
	 * Length always matches `ancestors`: entry `i` connects
	 * `ancestors[i]` to the next selector part (`combinators[last]`
	 * connects the innermost ancestor to the target itself).
	 */
	combinators: string[]
	/**
	 * Wrapping `@media`/`@container` header (`@media (max-width: 600px)`),
	 * or "" for unconditional rules. Conditional rules never match
	 * statically; the hover lists them separately.
	 */
	condition: string
	declarations: Record<string, string>
	/** Zero-based line of the rule header, for hover ranges. */
	line: number
	/**
	 * Absolute document offset of the rule header. Merged rule lists are
	 * sorted by it so equal-specificity declarations keep source order.
	 */
	offset?: number
	/**
	 * Index of the declaring node in the target's ancestor chain, set by
	 * `collectRules(nodes, target)`. A sheet styles only its own subtree, so
	 * a rule is in scope for an ancestor at this depth or deeper. Absent when
	 * rules were collected without a target.
	 */
	scopeDepth?: number
}

/**
 * Variables scoped to one color mode by `light { … }` / `dark { … }` VSS
 * theme blocks. UI2 keeps them in separate maps and selects one at runtime.
 */
export interface VmlThemeVariables {
	light: Record<string, string>
	dark: Record<string, string>
}

/** The variables one node's stylesheets contribute, in UI2's three maps. */
export interface VmlVariableScope extends VmlThemeVariables {
	/** Mode-agnostic `@var`/`--var` values. */
	values: Record<string, string>
}

/** All variable scopes in effect for a block, mirroring UI2's Stylesheet maps. */
export interface VmlVariables extends VmlVariableScope {
	/**
	 * The scope chain, outermost first, set by `collectVariables`. The flat
	 * maps above cannot express which scope won, which an ancestor's own
	 * hover needs; consumers that ignore this field keep the merged view.
	 */
	scopes?: VmlVariableScope[]
}

/**
 * Strip line, VSS block and HTML comments, leaving anything inside
 * quotes (e.g. URLs) alone. Removed characters are blanked with spaces —
 * newlines included — so offsets, lines and columns in the cleaned text
 * still match the original document.
 */
function stripComments(text: string): string {
	let out = ""
	let quote = ""
	let escaped = false
	let parenDepth = 0
	for (let index = 0; index < text.length; index++) {
		const char = text[index] ?? ""
		if (quote) {
			out += char
			if (escaped) {
				escaped = false
			} else if (char === "\\") {
				escaped = true
			} else if (char === quote) {
				quote = ""
			}
			continue
		}
		if (char === '"' || char === "'") {
			quote = char
			out += char
			continue
		}
		if (char === "(") {
			parenDepth++
			out += char
			continue
		}
		if (char === ")" && parenDepth > 0) {
			parenDepth--
			out += char
			continue
		}
		// A `//` inside `url(...)` (e.g. `http://…`) is part of the value,
		// not a VML line comment.
		if (parenDepth === 0 && char === "/" && text[index + 1] === "/") {
			while (index < text.length && text[index] !== "\n") {
				out += " "
				index++
			}
			// Keep the newline so later line numbers still line up.
			if (index < text.length) {
				out += "\n"
			}
			continue
		}
		if (char === "/" && text[index + 1] === "*") {
			const end = text.indexOf("*/", index + 2)
			const stop = end === -1 ? text.length : end + 2
			for (; index < stop; index++) {
				out += text[index] === "\n" ? "\n" : " "
			}
			// The loop's increment lands on `stop`.
			index--
			continue
		}
		if (text.startsWith("<!--", index)) {
			const end = text.indexOf("-->", index + 4)
			const stop = end === -1 ? text.length : end + 3
			for (; index < stop; index++) {
				out += text[index] === "\n" ? "\n" : " "
			}
			// The loop's increment lands on `stop`.
			index--
			continue
		}
		out += char
	}
	return out
}

/** Zero-based line and UTF-16 column of an index into the document. */
let cachedLineStartsText: string | null = null
let cachedLineStarts: number[] = [0]

function ensureLineStarts(text: string): number[] {
	if (cachedLineStartsText !== text) {
		cachedLineStartsText = text
		const starts = [0]
		for (let i = 0; i < text.length; i++) {
			if (text[i] === "\n") {
				starts.push(i + 1)
			}
		}
		cachedLineStarts = starts
	}
	return cachedLineStarts
}

function positionOf(text: string, index: number): { line: number; col: number } {
	const starts = ensureLineStarts(text)
	const clamped = Math.max(0, Math.min(index, text.length))
	let lo = 0
	let hi = starts.length - 1
	while (lo < hi) {
		const mid = (lo + hi + 1) >> 1
		if ((starts[mid] as number) <= clamped) {
			lo = mid
		} else {
			hi = mid - 1
		}
	}
	return { line: lo, col: clamped - (starts[lo] as number) }
}

function lineOf(text: string, index: number): number {
	return positionOf(text, index).line
}

/** Find the `}` closing the brace at `openIndex`, ignoring braces in strings. */
function findMatchingBrace(text: string, openIndex: number): number {
	let depth = 0
	let parenDepth = 0
	let quote = ""
	let escaped = false
	for (let index = openIndex; index < text.length; index++) {
		const char = text[index] ?? ""
		if (quote) {
			if (escaped) {
				escaped = false
			} else if (char === "\\") {
				escaped = true
			} else if (char === quote) {
				quote = ""
			}
			continue
		}
		if (char === '"' || char === "'") {
			quote = char
			continue
		}
		if (char === "(") {
			parenDepth++
			continue
		}
		if (char === ")" && parenDepth > 0) {
			parenDepth--
			continue
		}
		// A `//` inside `url(...)` (e.g. `http://…`) is part of the value,
		// not a comment, so it must not swallow the rest of the line here
		// either — otherwise a brace later on the line would be missed.
		if (parenDepth === 0 && char === "/" && text[index + 1] === "/") {
			while (index < text.length && text[index] !== "\n") {
				index++
			}
			continue
		}
		if (char === "/" && text[index + 1] === "*") {
			const end = text.indexOf("*/", index + 2)
			index = end === -1 ? text.length : end + 1
			continue
		}
		if (text.startsWith("<!--", index)) {
			const end = text.indexOf("-->", index + 4)
			index = end === -1 ? text.length : end + 2
			continue
		}
		if (char === "{") {
			depth++
		} else if (char === "}") {
			depth--
			if (depth === 0) {
				return index
			}
		}
	}
	return -1
}

const propKeyPattern =
	/^(@[A-Za-z_][A-Za-z0-9_.-]*|--[A-Za-z_][A-Za-z0-9_.-]*|[A-Za-z_][A-Za-z0-9_.-]*)\s*:/

/**
 * Split one line into generic `key: value` segments. Any key matches (no
 * whitelist), so compact rows like `id: heading x: 48 width: 100` all parse.
 * A `key:` only starts a segment outside quotes and right after the line
 * start, whitespace or `;`, so `https://…` values and `a: b` prose inside
 * quotes stay intact. Trailing `;` separators are stripped.
 */
function parsePropSegments(line: string): Array<[string, string]> {
	const starts: Array<{ key: string; keyStart: number; valueStart: number }> = []
	let quote = ""
	let escaped = false
	for (let index = 0; index < line.length; index++) {
		const char = line[index] ?? ""
		if (quote) {
			if (escaped) {
				escaped = false
			} else if (char === "\\") {
				escaped = true
			} else if (char === quote) {
				quote = ""
			}
			continue
		}
		if (char === '"' || char === "'") {
			quote = char
			continue
		}
		if (index > 0) {
			const prev = line[index - 1] ?? ""
			if (prev !== ";" && !/\s/.test(prev)) {
				continue
			}
		}
		const match = line.slice(index).match(propKeyPattern)
		if (match?.[1]) {
			starts.push({ key: match[1], keyStart: index, valueStart: index + match[0].length })
		}
	}
	return starts.map(
		(start, position) =>
			[
				start.key,
				line
					.slice(start.valueStart, starts[position + 1]?.keyStart ?? line.length)
					.trim()
					.replace(/;+$/, "")
					.trim(),
			] as [string, string],
	)
}

/** Split on a separator, ignoring separators inside quoted strings. */
function splitOutsideQuotes(text: string, separator: string): string[] {
	const parts: string[] = []
	let current = ""
	let quote = ""
	let escaped = false
	for (const char of text) {
		if (quote) {
			current += char
			if (escaped) {
				escaped = false
			} else if (char === "\\") {
				escaped = true
			} else if (char === quote) {
				quote = ""
			}
			continue
		}
		if (char === '"' || char === "'") {
			quote = char
			current += char
			continue
		}
		if (char === separator) {
			parts.push(current)
			current = ""
			continue
		}
		current += char
	}
	parts.push(current)
	return parts
}

/** Parse one compound such as `Button#login.primary`, `.card`, `#login` or `*`. */
function parseCompound(part: string): VmlSelectorPart | undefined {
	if (part === "*") {
		return { kind: "*", id: "", className: "", pseudos: [] }
	}
	const kindMatch = part.match(/^([A-Za-z_][A-Za-z0-9_]*)/)
	let kind = kindMatch?.[1] ?? ""
	let rest = kind ? part.slice(kind.length) : part
	// The universal selector is a kind like any other, so `*:first-child`
	// keeps its pseudo suffixes instead of being rejected as `*` alone was.
	if (!kind && rest.startsWith("*")) {
		kind = "*"
		rest = rest.slice(1)
	}
	let id = ""
	const classes: string[] = []
	const pseudos: VmlPseudo[] = []
	while (rest.length > 0) {
		if (rest.startsWith("#")) {
			if (id) {
				return undefined
			}
			const idMatch = rest.match(/^#([A-Za-z_][A-Za-z0-9_-]*)/)
			if (!idMatch?.[1]) {
				return undefined
			}
			id = idMatch[1]
			rest = rest.slice(idMatch[0].length)
		} else if (rest.startsWith(".")) {
			const classMatch = rest.match(/^\.([A-Za-z_][A-Za-z0-9_-]*)/)
			if (!classMatch?.[1]) {
				return undefined
			}
			classes.push(classMatch[1])
			rest = rest.slice(classMatch[0].length)
		} else if (rest.startsWith(":")) {
			// A compound keeps every pseudo-class (`:first-child:last-child`),
			// not just a trailing one. `::before`-style double colons are
			// accepted like UI2's parser treats them.
			const pseudoMatch = rest.match(/^::?([A-Za-z_-][A-Za-z0-9_-]*)/)
			if (!pseudoMatch?.[1]) {
				return undefined
			}
			const name = pseudoMatch[1]
			rest = rest.slice(pseudoMatch[0].length)
			let arg = ""
			if (rest.startsWith("(")) {
				const close = rest.indexOf(")")
				if (close === -1) {
					return undefined
				}
				arg = rest.slice(1, close).trim()
				rest = rest.slice(close + 1)
			}
			pseudos.push({ name, arg })
		} else {
			return undefined
		}
	}
	if (!kind && !id && classes.length === 0 && pseudos.length === 0) {
		return undefined
	}
	return { kind, id, className: classes.join("."), pseudos }
}

/** Split a `A, B` selector group on commas outside quotes and parens. */
function splitSelectorGroups(header: string): string[] {
	const groups: string[] = []
	let current = ""
	let quote = ""
	let escaped = false
	let parenDepth = 0
	for (const char of header) {
		if (quote) {
			current += char
			if (escaped) {
				escaped = false
			} else if (char === "\\") {
				escaped = true
			} else if (char === quote) {
				quote = ""
			}
			continue
		}
		if (char === '"' || char === "'") {
			quote = char
			current += char
			continue
		}
		if (char === "(") {
			parenDepth++
			current += char
			continue
		}
		if (char === ")" && parenDepth > 0) {
			parenDepth--
			current += char
			continue
		}
		if (char === "," && parenDepth === 0) {
			groups.push(current)
			current = ""
			continue
		}
		current += char
	}
	groups.push(current)
	return groups.map((group) => group.trim()).filter((group) => group.length > 0)
}

/** Split a selector on whitespace, keeping spaces inside `(…)` pseudo arguments. */
function splitSelectorTokens(text: string): string[] {
	const tokens: string[] = []
	let current = ""
	let depth = 0
	for (const char of text) {
		if (char === "(") {
			depth++
		} else if (char === ")" && depth > 0) {
			depth--
		}
		if (/\s/.test(char) && depth === 0) {
			if (current) {
				tokens.push(current)
				current = ""
			}
			continue
		}
		current += char
	}
	if (current) {
		tokens.push(current)
	}
	return tokens
}

function parseSelectorHeader(header: string):
	| {
			kind: string
			id: string
			className: string
			pseudo: string
			pseudoArg: string
			pseudos: VmlPseudo[]
			ancestors: VmlSelectorPart[]
			combinators: string[]
			selector: string
	  }
	| undefined {
	const trimmed = header
		.trim()
		.replace(/\s+/g, " ")
		.replace(/\s*>\s*/g, " > ")
	if (!trimmed || /["'${}]/.test(trimmed)) {
		return undefined
	}
	// A `key: value` prop has a space after the colon; a pseudo never does.
	if (/\s:\s/.test(trimmed)) {
		return undefined
	}
	const tokens = splitSelectorTokens(trimmed)
	if (tokens.length === 0) {
		return undefined
	}
	// `>` joins compounds; each compound remembers the combinator before
	// it so matching can require immediate adjacency for child steps.
	const parts: VmlSelectorPart[] = []
	const before: string[] = []
	let pending = " "
	for (const token of tokens) {
		if (token === ">") {
			if (pending === ">") {
				return undefined
			}
			pending = ">"
			continue
		}
		const parsed = parseCompound(token)
		if (!parsed) {
			return undefined
		}
		parts.push(parsed)
		before.push(pending)
		pending = " "
	}
	// A trailing `>` has nothing to join, and a leading `>` has no parent.
	if (pending === ">" || before[0] !== " ") {
		return undefined
	}
	if (parts.length === 0) {
		return undefined
	}
	const last = parts[parts.length - 1]
	if (!last) {
		return undefined
	}
	const lastPseudo = last.pseudos?.[last.pseudos.length - 1]
	return {
		kind: last.kind,
		id: last.id,
		className: last.className,
		pseudo: lastPseudo?.name ?? "",
		pseudoArg: lastPseudo?.arg ?? "",
		pseudos: last.pseudos ?? [],
		ancestors: parts.slice(0, -1),
		combinators: before.slice(1),
		selector: trimmed,
	}
}

function parseSelector(header: string): [string, string, string] {
	const parsed = parseSelectorHeader(header)
	if (!parsed) {
		const colon = header.indexOf(":")
		const pseudo = colon === -1 ? "" : ((header.slice(colon + 1) ?? "").trim() ?? "")
		const base = (colon === -1 ? header : header.slice(0, colon)).trim()
		const dot = base.indexOf(".")
		if (dot === -1) {
			return [base, "", pseudo]
		}
		return [base.slice(0, dot).trim(), base.slice(dot + 1).trim(), pseudo]
	}
	return [parsed.kind, parsed.className, parsed.pseudo]
}

/** A header names a style selector when it carries a class, id, pseudo or ancestor. */
function isSelectorHeader(header: string): boolean {
	const groups = splitSelectorGroups(header)
	if (groups.length > 1) {
		// A `Button, Label` group header is a rule when every group parses.
		return groups.every((group) => parseSelectorHeader(group) !== undefined)
	}
	const parsed = parseSelectorHeader(header)
	if (!parsed) {
		return header.includes(".") || header.includes(":")
	}
	if (parsed.ancestors.length > 0) {
		return true
	}
	if (parsed.id || parsed.className || parsed.pseudo) {
		return true
	}
	return parsed.kind === "*"
}

/**
 * True when a `{ … }` body holds a nested block rather than flat
 * declarations. Scanned quote-aware so `{` inside strings (including
 * `${…}` interpolation) does not count.
 */
function containsNestedBlock(body: string): boolean {
	let quote = ""
	let escaped = false
	for (let index = 0; index < body.length; index++) {
		const char = body[index] ?? ""
		if (quote) {
			if (escaped) {
				escaped = false
			} else if (char === "\\") {
				escaped = true
			} else if (char === quote) {
				quote = ""
			}
			continue
		}
		if (char === '"' || char === "'") {
			quote = char
			continue
		}
		if (char !== "{") {
			continue
		}
		if (/(?:^|[\s;}:])\s*[A-Za-z_][A-Za-z0-9_.:#]*\s*$/.test(body.slice(0, index))) {
			return true
		}
	}
	return false
}

/**
 * Decide child node versus style rule outside `Style` mode. A body holding
 * a nested block is always a component (this covers `Column`, imported
 * widgets, and lowercase custom tags); otherwise only a selector-shaped
 * header (`Kind.class`, `Kind#id`, `.class`, `Kind:pseudo`, descendants)
 * over flat declarations is a rule — any other header, upper- or lowercase,
 * names a component node.
 */
function isComponentBlock(header: string, inner: string): boolean {
	if (containsNestedBlock(inner)) {
		return true
	}
	return !isSelectorHeader(header)
}

/** Parse flat `key: value` declarations (no nested blocks) into a map. */
function parseDeclarations(text: string): Record<string, string> {
	const declarations: Record<string, string> = {}
	for (const chunk of splitOutsideQuotes(text, ";")) {
		for (const line of chunk.split("\n")) {
			const trimmed = line.trim()
			if (!trimmed) {
				continue
			}
			for (const [key, value] of parsePropSegments(trimmed)) {
				if (value !== "") {
					declarations[key] = value
				}
			}
		}
	}
	return declarations
}

interface NestedRuleBlock {
	header: string
	body: string
	/** Absolute document offset of the nested header start. */
	offset: number
	/** Absolute document offset of the first character inside the nested `{ … }`. */
	bodyOffset: number
}

interface SplitRuleBody {
	declarations: string
	nested: NestedRuleBlock[]
}

/**
 * Split a style-rule body into flat declaration text and nested rule
 * blocks. Quote-aware so `{` inside strings (including `${…}`
 * interpolation) never starts a block. `innerOffset` is the absolute
 * document offset of `inner[0]`, used for nested rule line numbers.
 */
function splitRuleBody(inner: string, innerOffset: number): SplitRuleBody {
	let declarations = ""
	const nested: NestedRuleBlock[] = []
	let quote = ""
	let escaped = false
	let parenDepth = 0
	let segStart = 0
	let headerStart = 0
	let index = 0
	while (index < inner.length) {
		const char = inner[index] ?? ""
		if (quote) {
			if (escaped) {
				escaped = false
			} else if (char === "\\") {
				escaped = true
			} else if (char === quote) {
				quote = ""
			}
			index++
			continue
		}
		if (char === '"' || char === "'") {
			quote = char
			index++
			continue
		}
		if (char === "(") {
			parenDepth++
			index++
			continue
		}
		if (char === ")" && parenDepth > 0) {
			parenDepth--
			index++
			continue
		}
		// A `;` outside values ends the declarations before a nested header,
		// so `color: red; Label { … }` yields header `Label`, not the
		// declaration text with it.
		if (char === ";" && parenDepth === 0) {
			headerStart = index + 1
			index++
			continue
		}
		if (char !== "{") {
			index++
			continue
		}
		const braceClose = findMatchingBrace(inner, index)
		if (braceClose === -1) {
			break
		}
		let headerOffset = headerStart
		while (headerOffset < index && /\s/.test(inner[headerOffset] ?? "")) {
			headerOffset++
		}
		nested.push({
			header: inner.slice(headerStart, index).trim(),
			body: inner.slice(index + 1, braceClose),
			offset: innerOffset + headerOffset,
			bodyOffset: innerOffset + index + 1,
		})
		declarations += inner.slice(segStart, headerStart)
		index = braceClose + 1
		segStart = index
		headerStart = index
	}
	declarations += inner.slice(segStart)
	return { declarations, nested }
}

/** An `@media`/`@container` wrapper header, normalized, or undefined. */
function atRuleCondition(header: string): string | undefined {
	const match = header.trim().match(/^@(media|container)\b([\s\S]*)$/i)
	if (!match) {
		return undefined
	}
	return `@${match[1]?.toLowerCase()}${match[2] ?? ""}`.trim().replace(/\s+/g, " ")
}

/**
 * Parse one `Kind[#id][.class][:pseudo]` (or descendant/group) rule body.
 * Nested blocks flatten into descendant selectors (`View.card` holding
 * `Label.title { … }` yields `View.card Label.title`), recursively, while
 * the parent keeps its own flat declarations. One rule per comma group;
 * rules without declarations are dropped.
 */
function parseRule(
	full: string,
	header: string,
	inner: string,
	offset: number,
	innerOffset: number,
): VmlStyleRule[] {
	const groups = splitSelectorGroups(header)
		.map((group) => ({ text: group, parsed: parseSelectorHeader(group) }))
		.filter((group) => group.parsed !== undefined)
	if (groups.length === 0) {
		return []
	}
	const split = splitRuleBody(inner, innerOffset)
	let declarationText = split.declarations
	const nested = split.nested.filter((block) => {
		if (atRuleCondition(block.header) !== undefined) {
			return true
		}
		// A nested `> Button` header only parses joined to its parent, so
		// validate the joined form; the recursion below drops combos that
		// still fail for a particular parent group. A leading `&` refers to
		// the parent selector itself (CSS nesting), so it always joins.
		const joins = splitSelectorGroups(block.header).some(
			(childGroup) =>
				childGroup.length > 0 &&
				(childGroup.startsWith("&") ||
					groups.some(
						(group) =>
							group.parsed !== undefined &&
							parseSelectorHeader(`${group.parsed.selector} ${childGroup}`) !==
								undefined,
					)),
		)
		if (joins) {
			return true
		}
		// Not a nested rule (e.g. an unquoted `${…}` value holding braces):
		// keep it verbatim so its text still parses as declarations.
		declarationText += ` ${block.header} {${block.body}} `
		return false
	})
	const declarations = parseDeclarations(declarationText)
	const rules: VmlStyleRule[] = []
	for (const group of groups) {
		const parsed = group.parsed
		if (!parsed) {
			continue
		}
		if (Object.keys(declarations).length > 0) {
			rules.push({
				kind: parsed.kind,
				className: parsed.className,
				id: parsed.id,
				pseudo: parsed.pseudo,
				pseudoArg: parsed.pseudoArg,
				pseudos: parsed.pseudos,
				selector: parsed.selector,
				ancestors: parsed.ancestors,
				combinators: parsed.combinators,
				condition: "",
				declarations: { ...declarations },
				line: lineOf(full, offset),
				offset,
			})
		}
		for (const block of nested) {
			const condition = atRuleCondition(block.header)
			if (condition !== undefined) {
				for (const innerRule of parseAtInner(full, block.body, block.offset, condition)) {
					rules.push(prefixRule(innerRule, parsed))
				}
				continue
			}
			for (const childGroup of splitSelectorGroups(block.header)) {
				// `&` refers to the parent selector (CSS nesting): fold it
				// into the parent instead of treating it as a child compound.
				const joinedHeader = childGroup.startsWith("&")
					? `${parsed.selector}${childGroup.slice(1)}`
					: `${parsed.selector} ${childGroup}`
				rules.push(
					...parseRule(full, joinedHeader, block.body, block.offset, block.bodyOffset),
				)
			}
		}
	}
	return rules
}

/**
 * Parse an `@media`/`@container` body as style rules and tag each with
 * the wrapper condition (combined with any inner condition).
 */
function parseAtInner(
	full: string,
	body: string,
	bodyOffset: number,
	condition: string,
): VmlStyleRule[] {
	const parsed = parseBody(full, body, bodyOffset, true)
	return parsed.rules.map((rule) => ({
		...rule,
		condition: rule.condition ? `${condition} and ${rule.condition}` : condition,
	}))
}

/**
 * Prefix an already-parsed rule with a parent selector (for nested
 * `@media` bodies): `View.card` + `Label` becomes `View.card Label`,
 * keeping the inner rule's own combinators after a descendant step.
 */
function prefixRule(
	rule: VmlStyleRule,
	parent: NonNullable<ReturnType<typeof parseSelectorHeader>>,
): VmlStyleRule {
	const parentTarget: VmlSelectorPart = {
		kind: parent.kind,
		id: parent.id,
		className: parent.className,
		pseudos: parent.pseudos,
	}
	return {
		...rule,
		ancestors: [
			...parent.ancestors.map((ancestor) => ({ ...ancestor })),
			parentTarget,
			...rule.ancestors.map((ancestor) => ({ ...ancestor })),
		],
		combinators: [...parent.combinators, " ", ...rule.combinators],
		selector: `${parent.selector} ${rule.selector}`,
	}
}

/** Parse one block body into props, style rules, child blocks and theme variables. */
function parseBody(
	full: string,
	body: string,
	bodyOffset: number,
	styleMode = false,
): {
	props: Record<string, string>
	rules: VmlStyleRule[]
	children: VmlNode[]
	themeVars: VmlThemeVariables
} {
	const props: Record<string, string> = {}
	const rules: VmlStyleRule[] = []
	const children: VmlNode[] = []
	const themeVars: VmlThemeVariables = { light: {}, dark: {} }
	let index = 0
	while (index < body.length) {
		while (index < body.length && /\s/.test(body[index] ?? "")) {
			index++
		}
		if (index >= body.length) {
			break
		}
		const rest = body.slice(index)
		// `property name type` is a declaration without a colon, and the header
		// regex below accepts newlines: without consuming it first,
		// `property title string\nLabel {` would parse as one header and the
		// Label would become a style rule instead of a child.
		const propertyMatch = rest.match(
			/^property\s+[A-Za-z_][A-Za-z0-9_]*\s+[A-Za-z_][A-Za-z0-9_.]*/,
		)
		if (propertyMatch) {
			index += propertyMatch[0].length
			continue
		}
		const blockMatch = rest.match(/^([@A-Za-z_.*#,][A-Za-z0-9_.#:*\s>,@()\-]*?)\s*\{/)
		const header = (blockMatch?.[1] ?? "").trim()
		// `@media`/`@container` headers hold `: ` (e.g. `max-width: 600px`)
		// but are at-rules, never props.
		if (blockMatch && (atRuleCondition(header) !== undefined || !/:\s/.test(header))) {
			const braceOpen = index + (blockMatch[0].length - 1)
			const braceClose = findMatchingBrace(body, braceOpen)
			if (braceClose === -1) {
				break
			}
			const inner = body.slice(braceOpen + 1, braceClose)
			if (header === "light" || header === "dark") {
				// VSS theme blocks hold only `@var`/`--var` definitions
				// (anything else is rejected by the runtime parser). Keep each
				// mode in its own scope, like UI2's light_vars/dark_vars: the
				// hover can then show both values instead of the last block
				// winning in every mode.
				for (const [key, value] of Object.entries(parseDeclarations(inner))) {
					if ((key.startsWith("@") || key.startsWith("--")) && value !== "") {
						themeVars[header][key] = unquote(value)
					}
				}
				index = braceClose + 1
				continue
			}
			const condition = atRuleCondition(header)
			if (condition !== undefined) {
				rules.push(...parseAtInner(full, inner, bodyOffset + braceOpen + 1, condition))
			} else if (!styleMode && isComponentBlock(header, inner)) {
				const child = parseBlock(full, header, inner, bodyOffset + index)
				if (child) {
					children.push(child)
				}
			} else {
				// A `Kind.class` / `Kind:pseudo` style rule (or anything inside `Style`).
				rules.push(
					...parseRule(
						full,
						header,
						inner,
						bodyOffset + index,
						bodyOffset + braceOpen + 1,
					),
				)
			}
			index = braceClose + 1
			continue
		}
		// Consume one line of props. Line-based so the index always advances:
		// a trailing block-header fragment (e.g. `Style` before its `{`)
		// is skipped here and parsed as a block on the next iteration.
		const newline = body.indexOf("\n", index)
		const lineEnd = newline === -1 ? body.length : newline
		const rawLine = body.slice(index, lineEnd)
		// Find the first `{` that is not inside a quoted property value:
		// a brace inside `"..."`/`'...'` (e.g. an interpolation in a
		// label's text) is not a child-block boundary.
		let braceInLine = -1
		let inSingle = false
		let inDouble = false
		for (let i = 0; i < rawLine.length; i++) {
			const ch = rawLine[i]
			if (inDouble) {
				if (ch === "\\") {
					i++
				} else if (ch === '"') {
					inDouble = false
				}
			} else if (inSingle) {
				if (ch === "\\") {
					i++
				} else if (ch === "'") {
					inSingle = false
				}
			} else if (ch === '"') {
				inDouble = true
			} else if (ch === "'") {
				inSingle = true
			} else if (ch === "{") {
				braceInLine = i
				break
			}
		}
		// Compact syntax may place a child block after props on one line,
		// e.g. `x: 30 y: 40 Label { id: child }`. Consume only the props
		// before the brace here and leave the block for the next iteration.
		// The block header is the trailing token before the brace when it
		// does not contain `:` (i.e. it is not itself a `key: value` prop)
		// and a prop precedes it; everything before that token is props.
		let propsSlice = braceInLine === -1 ? rawLine : rawLine.slice(0, braceInLine)
		let headerStart = braceInLine
		if (braceInLine !== -1) {
			const trimmed = propsSlice.trimEnd()
			const lastSpace = trimmed.lastIndexOf(" ")
			const lastToken = lastSpace === -1 ? trimmed : trimmed.slice(lastSpace + 1)
			const beforeToken = lastSpace === -1 ? "" : trimmed.slice(0, lastSpace)
			if (
				lastToken.length > 0 &&
				/[A-Za-z.#*]/.test(lastToken[0] ?? "") &&
				!lastToken.includes(":") &&
				beforeToken.includes(":")
			) {
				propsSlice = beforeToken
				headerStart = lastSpace + 1
			}
		}
		const line = propsSlice.trim()
		if (line) {
			for (const [key, value] of parsePropSegments(line)) {
				if (value !== "") {
					props[key] = value
				}
			}
		}
		if (braceInLine !== -1) {
			// Leave any detected block header + brace for the next iteration;
			// always advance by at least one character to avoid an infinite loop.
			const next = headerStart < braceInLine ? index + headerStart : index + braceInLine
			index = Math.max(next, index + 1)
		} else {
			index = newline === -1 ? body.length : newline + 1
		}
	}
	return { props, rules, children, themeVars }
}

function appendEmbeddedRules(node: VmlNode, rules: VmlStyleRule[]): void {
	if (rules.length === 0) {
		return
	}
	let existing: VmlStyleRule[] = []
	if (node.props.__rules) {
		try {
			existing = normalizeRules(JSON.parse(node.props.__rules) as VmlStyleRule[])
		} catch {
			existing = []
		}
	}
	// Globals can appear anywhere in the document, so append them by offset
	// instead of after the node's own rules: source order decides ties.
	node.props.__rules = JSON.stringify(
		[...existing, ...rules].sort((a, b) => (a.offset ?? 0) - (b.offset ?? 0)),
	)
}

/** `@var` and `--var` (custom property) definitions held in a props map. */
function varsFromProps(props: Record<string, string>): Record<string, string> {
	const vars: Record<string, string> = {}
	for (const [key, value] of Object.entries(props)) {
		if ((key.startsWith("@") || key.startsWith("--")) && key.length > 1) {
			vars[key] = unquote(value)
		}
	}
	return vars
}

function appendEmbeddedVars(node: VmlNode, vars: Record<string, string>): void {
	const keys = Object.keys(vars)
	if (keys.length === 0) {
		return
	}
	let existing: Record<string, string> = {}
	if (node.props.__vars) {
		try {
			existing = JSON.parse(node.props.__vars) as Record<string, string>
		} catch {
			existing = {}
		}
	}
	// `vars` come from the document-level outer scope, so the node's own
	// values win on a name collision (nearest scope wins).
	node.props.__vars = JSON.stringify({ ...vars, ...existing })
}

/** Merge mode-scoped variables into a node's `__themeVars` JSON prop. */
function appendEmbeddedThemeVars(node: VmlNode, themeVars: VmlThemeVariables): void {
	if (Object.keys(themeVars.light).length === 0 && Object.keys(themeVars.dark).length === 0) {
		return
	}
	let existing: VmlThemeVariables = { light: {}, dark: {} }
	if (node.props.__themeVars) {
		try {
			const parsed = JSON.parse(node.props.__themeVars) as Partial<VmlThemeVariables>
			existing = {
				light: parsed.light ?? {},
				dark: parsed.dark ?? {},
			}
		} catch {
			existing = { light: {}, dark: {} }
		}
	}
	// `themeVars` come from the document-level outer scope, so the node's own
	// mode-specific values win on a name collision.
	node.props.__themeVars = JSON.stringify({
		light: { ...themeVars.light, ...existing.light },
		dark: { ...themeVars.dark, ...existing.dark },
	})
}

/** Coerce stored pseudo data (older `__rules` JSON may lack it) to VmlPseudo[]. */
function normalizePseudoList(value: unknown): VmlPseudo[] {
	if (!Array.isArray(value)) {
		return []
	}
	return value
		.filter(
			(entry): entry is VmlPseudo =>
				typeof entry === "object" &&
				entry !== null &&
				typeof (entry as VmlPseudo).name === "string",
		)
		.map((entry) => ({
			name: entry.name,
			arg: typeof entry.arg === "string" ? entry.arg : "",
		}))
}

/** Backfill rules read from `__rules` JSON that predate newer fields. */
function normalizeRules(rules: VmlStyleRule[]): VmlStyleRule[] {
	return rules.map((rule) => {
		const ancestors: VmlSelectorPart[] = Array.isArray(rule.ancestors)
			? rule.ancestors.map((part) => ({
					...part,
					pseudos: normalizePseudoList(part.pseudos),
				}))
			: []
		const combinators =
			Array.isArray(rule.combinators) && rule.combinators.length === ancestors.length
				? rule.combinators.map((entry) => (entry === ">" ? ">" : " "))
				: ancestors.map(() => " ")
		const pseudo = rule.pseudo ?? ""
		const pseudoArg = typeof rule.pseudoArg === "string" ? rule.pseudoArg : ""
		const pseudos =
			Array.isArray(rule.pseudos) && rule.pseudos.length > 0
				? normalizePseudoList(rule.pseudos)
				: pseudo
					? [{ name: pseudo, arg: pseudoArg }]
					: []
		if (
			typeof rule.id === "string" &&
			typeof rule.selector === "string" &&
			typeof rule.pseudoArg === "string" &&
			typeof rule.condition === "string" &&
			Array.isArray(rule.ancestors) &&
			Array.isArray(rule.combinators) &&
			rule.combinators.length === ancestors.length
		) {
			return {
				...rule,
				ancestors,
				pseudos,
				combinators,
			}
		}
		const header =
			`${rule.kind ?? ""}${typeof rule.id === "string" && rule.id ? `#${rule.id}` : ""}${rule.className ? `.${rule.className}` : ""}${pseudo ? `:${pseudo}` : ""}` ||
			"*"
		const parsed = parseSelectorHeader(header)
		// Prefer stored ancestors (they already encode descendant steps);
		// fall back to the rebuilt header only when none were stored.
		const finalAncestors = ancestors.length > 0 ? ancestors : (parsed?.ancestors ?? [])
		const finalCombinators =
			ancestors.length > 0 ? combinators : parsed ? parsed.combinators : combinators
		return {
			kind: rule.kind ?? "",
			className: rule.className ?? "",
			id: typeof rule.id === "string" ? rule.id : "",
			pseudo,
			pseudoArg,
			pseudos: pseudos.length > 0 ? pseudos : (parsed?.pseudos ?? []),
			selector: typeof rule.selector === "string" ? rule.selector : header,
			ancestors: finalAncestors,
			combinators: finalCombinators,
			condition: typeof rule.condition === "string" ? rule.condition : "",
			declarations: rule.declarations ?? {},
			line: rule.line ?? 0,
			offset: typeof rule.offset === "number" ? rule.offset : undefined,
			scopeDepth: rule.scopeDepth,
		}
	})
}

function parseBlock(
	full: string,
	header: string,
	body: string,
	offset: number,
): VmlNode | undefined {
	const lastToken =
		header
			.trim()
			.split(/\s*>\s*|\s+/)
			.pop() ?? ""
	const kind = lastToken.split(/[.:#]/)[0]?.trim() ?? ""
	if (!kind || kind === "*") {
		return undefined
	}
	const braceOpen = full.indexOf("{", offset)
	const braceClose = findMatchingBrace(full, braceOpen)
	const parsed = parseBody(full, body, braceOpen + 1, kind === "Style")
	const props = { ...parsed.props }
	if (!props["class"]) {
		const [, className] = parseSelector(header)
		if (className) {
			// Header classes are dot-separated (`View.primary.big`); node props
			// use the space-separated form that `nodeClasses` reads.
			props["class"] = className.split(".").join(" ")
		}
	}
	const start = positionOf(full, offset)
	const end =
		braceClose === -1 ? { line: start.line, col: start.col } : positionOf(full, braceClose)
	const node: VmlNode = {
		kind,
		props,
		children: parsed.children.filter((child) => child.kind !== "Style"),
		startLine: start.line,
		startCol: start.col,
		endLine: end.line,
		endCol: end.col,
	}
	const embedded: VmlStyleRule[] = [...parsed.rules]
	const embeddedVars: Record<string, string> = varsFromProps(parsed.props)
	const embeddedThemeVars: VmlThemeVariables = {
		light: { ...parsed.themeVars.light },
		dark: { ...parsed.themeVars.dark },
	}
	for (const child of parsed.children) {
		if (child.kind === "Style") {
			if (child.props.__rules) {
				try {
					embedded.push(
						...normalizeRules(JSON.parse(child.props.__rules) as VmlStyleRule[]),
					)
				} catch {
					// Malformed embedded rules never break the hover.
				}
			}
			if (child.props.__vars) {
				try {
					Object.assign(
						embeddedVars,
						JSON.parse(child.props.__vars) as Record<string, string>,
					)
				} catch {
					// Malformed embedded variables never break the hover.
				}
			}
			if (child.props.__themeVars) {
				try {
					const theme = JSON.parse(child.props.__themeVars) as Partial<VmlThemeVariables>
					Object.assign(embeddedThemeVars.light, theme.light ?? {})
					Object.assign(embeddedThemeVars.dark, theme.dark ?? {})
				} catch {
					// Malformed embedded theme variables never break the hover.
				}
			}
			// A `Style` child's own `@var` props (kept alongside `__vars`).
			Object.assign(embeddedVars, varsFromProps(child.props))
		}
	}
	if (embedded.length > 0) {
		// Source order decides which equal-specificity rule wins, so merge this
		// block's own rules with its Style children's by document offset.
		embedded.sort((a, b) => (a.offset ?? 0) - (b.offset ?? 0))
		node.props.__rules = JSON.stringify(embedded)
	}
	if (Object.keys(embeddedVars).length > 0) {
		node.props.__vars = JSON.stringify(embeddedVars)
	}
	appendEmbeddedThemeVars(node, embeddedThemeVars)
	return node
}

/** Parse a whole `.vml` document into top-level blocks. */
export function parseVml(text: string): VmlNode[] {
	const clean = stripComments(text)
	const nodes: VmlNode[] = []
	const globals: VmlStyleRule[] = []
	const globalVars: Record<string, string> = {}
	const globalThemeVars: VmlThemeVariables = { light: {}, dark: {} }
	let index = 0
	while (index < clean.length) {
		while (index < clean.length && /\s/.test(clean[index] ?? "")) {
			index++
		}
		if (index >= clean.length) {
			break
		}
		const rest = clean.slice(index)
		// `module main` and `import widgets` are directives, not headers: the
		// header regex accepts newlines and would swallow the next block as a
		// descendant selector. Consume the whole directive line.
		const directiveMatch = rest.match(/^(?:module|import)\b[^\n]*/)
		if (directiveMatch) {
			index += directiveMatch[0].length
			continue
		}
		const blockMatch = rest.match(/^([@A-Za-z_.*#,][A-Za-z0-9_.#:*\s>,@()\-]*?)\s*\{/)
		const header = (blockMatch?.[1] ?? "").trim()
		const topCondition = blockMatch ? atRuleCondition(header) : undefined
		if (!blockMatch || (topCondition === undefined && /:\s/.test(header))) {
			// A top-level `@var: value;` or `--var: value;` definition (no owning block).
			const varMatch = rest.match(/^((?:@|--)[A-Za-z_][A-Za-z0-9_.-]*)\s*:\s*([^\n;{}]+);?/)
			if (varMatch?.[1] && varMatch?.[2] !== undefined) {
				globalVars[varMatch[1]] = unquote(varMatch[2] ?? "")
				index += varMatch[0].length
				continue
			}
			index++
			continue
		}
		const braceOpen = index + (blockMatch[0].length - 1)
		const braceClose = findMatchingBrace(clean, braceOpen)
		if (braceClose === -1) {
			break
		}
		const inner = clean.slice(braceOpen + 1, braceClose)
		if (header === "light" || header === "dark") {
			// Top-level VSS theme variables feed every block, kept per mode
			// so dark values no longer overwrite light ones.
			for (const [key, value] of Object.entries(parseDeclarations(inner))) {
				if ((key.startsWith("@") || key.startsWith("--")) && value !== "") {
					globalThemeVars[header][key] = unquote(value)
				}
			}
			index = braceClose + 1
			continue
		}
		const condition = atRuleCondition(header)
		if (condition !== undefined) {
			globals.push(...parseAtInner(clean, inner, braceOpen + 1, condition))
		} else if (isSelectorHeader(header)) {
			// A stray top-level rule with no owning node: keep it global.
			// Nested blocks flatten into descendant selectors here too.
			globals.push(...parseRule(clean, header, inner, index, braceOpen + 1))
		} else {
			const node = parseBlock(clean, header, inner, index)
			if (node) {
				nodes.push(node)
			}
		}
		index = braceClose + 1
	}
	if (globals.length > 0) {
		for (const node of nodes) {
			appendEmbeddedRules(node, globals)
		}
	}
	if (Object.keys(globalVars).length > 0) {
		for (const node of nodes) {
			appendEmbeddedVars(node, globalVars)
		}
	}
	if (
		Object.keys(globalThemeVars.light).length > 0 ||
		Object.keys(globalThemeVars.dark).length > 0
	) {
		for (const node of nodes) {
			appendEmbeddedThemeVars(node, globalThemeVars)
		}
	}
	return nodes
}

/**
 * Style rules in scope for a tree. Without `target` this collects every rule
 * (kept for back-compat); hover callers must pass the hovered block so rules
 * from unrelated subtrees never leak in — only the target's ancestor chain
 * plus its own rules are returned.
 */
export function collectRules(nodes: VmlNode[], target?: VmlNode): VmlStyleRule[] {
	const ownRules = (node: VmlNode): VmlStyleRule[] => {
		if (!node.props.__rules) return []
		try {
			return normalizeRules(JSON.parse(node.props.__rules) as VmlStyleRule[])
		} catch {
			return []
		}
	}
	if (target) {
		const findPath = (
			node: VmlNode,
			inherited: VmlStyleRule[],
			depth: number,
		): VmlStyleRule[] | undefined => {
			// Tag each rule with its declaring node's depth: a sheet is in
			// scope only for that node's subtree, so an ancestor evaluated
			// during hover must ignore sheets declared below it.
			const scoped = [
				...inherited,
				...ownRules(node).map((rule) => ({ ...rule, scopeDepth: depth })),
			]
			if (node === target) return scoped
			for (const child of node.children) {
				const found = findPath(child, scoped, depth + 1)
				if (found) return found
			}
			return undefined
		}
		for (const node of nodes) {
			const found = findPath(node, [], 0)
			if (found) return found
		}
		return []
	}
	const rules: VmlStyleRule[] = []
	const visit = (node: VmlNode): void => {
		rules.push(...ownRules(node))
		for (const child of node.children) {
			visit(child)
		}
	}
	for (const node of nodes) {
		visit(node)
	}
	return rules
}

/** Ancestor chain for a block, outermost first (empty when absent). */
export function ancestorsOf(nodes: VmlNode[], target: VmlNode): VmlNode[] {
	const findPath = (node: VmlNode, trail: VmlNode[]): VmlNode[] | undefined => {
		if (node === target) return trail
		for (const child of node.children) {
			const found = findPath(child, [...trail, node])
			if (found) return found
		}
		return undefined
	}
	for (const node of nodes) {
		const found = findPath(node, [])
		if (found) return found
	}
	return []
}

/** `@var`/`--var` values authored on a node itself (props plus embedded). */
function authoredVariables(node: VmlNode): Record<string, string> {
	const merged = varsFromProps(node.props)
	if (node.props.__vars) {
		try {
			Object.assign(merged, JSON.parse(node.props.__vars) as Record<string, string>)
		} catch {
			// Malformed variables never break the hover.
		}
	}
	return merged
}

/** Mode-scoped variables authored on a node (`light`/`dark` theme blocks). */
function authoredThemeVariables(node: VmlNode): VmlThemeVariables {
	const theme: VmlThemeVariables = { light: {}, dark: {} }
	if (!node.props.__themeVars) {
		return theme
	}
	try {
		const parsed = JSON.parse(node.props.__themeVars) as Partial<VmlThemeVariables>
		Object.assign(theme.light, parsed.light ?? {})
		Object.assign(theme.dark, parsed.dark ?? {})
	} catch {
		// Malformed theme variables never break the hover.
	}
	return theme
}

/** All variable scopes in effect for a tree (ancestor chain plus own, inner wins). */
export function collectVariables(nodes: VmlNode[], target?: VmlNode): VmlVariables {
	const ownVars = (node: VmlNode): VmlVariableScope => ({
		values: authoredVariables(node),
		...authoredThemeVariables(node),
	})
	// UI2 searches scopes innermost-first, so the nearest scope defining a name
	// decides it: a plain value there shadows an outer theme value in both
	// modes, while a theme-only value leaves the other mode to outer scopes.
	const merge = (into: VmlVariableScope, from: VmlVariableScope): void => {
		for (const [key, value] of Object.entries(from.values)) {
			into.values[key] = value
			delete into.light[key]
			delete into.dark[key]
		}
		Object.assign(into.light, from.light)
		Object.assign(into.dark, from.dark)
	}
	if (target) {
		const path = [...ancestorsOf(nodes, target), target]
		const scopes = path.map(ownVars)
		const merged: VmlVariables = { values: {}, light: {}, dark: {}, scopes }
		for (const scope of scopes) {
			merge(merged, scope)
		}
		return merged
	}
	const scopes: VmlVariableScope[] = []
	const visit = (node: VmlNode): void => {
		scopes.push(ownVars(node))
		for (const child of node.children) {
			visit(child)
		}
	}
	for (const node of nodes) {
		visit(node)
	}
	// Without a target there is no ancestor chain, so no scope order to keep.
	const merged: VmlVariables = { values: {}, light: {}, dark: {} }
	for (const scope of scopes) {
		merge(merged, scope)
	}
	return merged
}

/** Space-separated class list of a node, without surrounding quotes. */
function nodeClasses(node: VmlNode): string[] {
	return unquote(node.props["class"] ?? "")
		.split(/\s+/)
		.map((entry) => entry.trim())
		.filter((entry) => entry.length > 0)
}

/** Unquoted `id` prop of a node, or "" when absent. */
function nodeId(node: VmlNode): string {
	return unquote(node.props["id"] ?? "").trim()
}

/**
 * VML tag to UI2 element kind. Stylesheet type selectors match the runtime
 * element kind (`el.kind.str()`), not the VML tag: `view { … }` applies to
 * a `Rectangle`, while a `Rectangle { … }` rule never matches anything.
 * Layouts and composite widgets resolve to `view`, mirroring `vml.v`,
 * whose `else` branch builds unknown tags as views and whose layout and
 * dialog arms return views or view-based composites.
 */
const vmlTagKinds: Record<string, string> = {
	screen: "screen",
	column: "view",
	row: "view",
	boxlayout: "view",
	floatlayout: "view",
	relativelayout: "view",
	grid: "view",
	anchorlayout: "view",
	stacklayout: "view",
	pagelayout: "view",
	tabbedpanel: "view",
	accordion: "view",
	treeview: "view",
	screenmanager: "view",
	carousel: "view",
	modalview: "view",
	popup: "view",
	scroll: "scroll",
	safearea: "view",
	// SafeViewport builds a scroll (safe_viewport wraps scroll_with_mode).
	safeviewport: "scroll",
	view: "view",
	rectangle: "view",
	label: "label",
	icon: "label",
	image: "image",
	card: "view",
	divider: "view",
	chip: "button",
	badge: "view",
	floatingactionbutton: "button",
	appbar: "view",
	snackbar: "view",
	iconbutton: "button",
	radio: "button",
	spacer: "view",
	alertdialog: "view",
	bottomsheet: "view",
	bottomnavigationbar: "view",
	drawer: "view",
	listtile: "view",
	scaffold: "view",
	progressbar: "view",
	slider: "slider",
	switch: "switch_control",
	togglebutton: "toggle_button",
	button: "button",
	messagebox: "view",
	checkbox: "checkbox",
	spinner: "dropdown",
	dropdown: "dropdown",
	textarea: "text_area",
	textfield: "text_field",
}

/** UI2 element kind for a VML node (unknown/custom tags build as views). */
function elementKindForTag(node: VmlNode): string {
	const tag = node.kind.toLowerCase()
	// TextInput is the one tag whose kind follows a prop: UI2 builds a
	// text_area when multiline (the default) and a text_field otherwise.
	if (tag === "textinput") {
		return node.props["multiline"] === "false" ? "text_field" : "text_area"
	}
	return vmlTagKinds[tag] ?? "view"
}

function partMatches(part: VmlSelectorPart, kind: string, classes: string[], id: string): boolean {
	// Type selectors match case-insensitively (`button` matches `Button`);
	// ids and classes stay case-sensitive.
	if (part.kind && part.kind !== "*" && part.kind.toLowerCase() !== kind.toLowerCase()) {
		return false
	}
	if (part.id && part.id !== id) {
		return false
	}
	if (part.className) {
		const wanted = part.className
			.split(".")
			.map((entry) => entry.trim())
			.filter((entry) => entry.length > 0)
		if (!wanted.every((entry) => classes.includes(entry))) {
			return false
		}
	}
	return true
}

/** Pseudo-classes of a rule's target compound (older stored rules carry one). */
function targetPseudos(rule: VmlStyleRule): VmlPseudo[] {
	if (Array.isArray(rule.pseudos) && rule.pseudos.length > 0) {
		return rule.pseudos
	}
	if (rule.pseudo) {
		return [{ name: rule.pseudo, arg: rule.pseudoArg }]
	}
	return []
}

/**
 * Kind, id and classes match. With `includePseudos`, every pseudo-class on
 * every selector part must also hold statically, evaluated against the
 * element that part matched (ancestor pseudos use that ancestor's own
 * sibling position, like UI2's StyleAncestor snapshots).
 */
function selectorMatches(
	rule: VmlStyleRule,
	node: VmlNode,
	ancestors: VmlNode[] = [],
	includePseudos = false,
): boolean {
	const partOk = (
		part: VmlSelectorPart,
		matched: VmlNode,
		matchedAncestors: VmlNode[],
	): boolean => {
		if (!partMatches(part, elementKindForTag(matched), nodeClasses(matched), nodeId(matched))) {
			return false
		}
		return !includePseudos || partPseudosMatch(part, matched, matchedAncestors)
	}
	const targetPart: VmlSelectorPart = {
		kind: rule.kind,
		id: rule.id,
		className: rule.className,
		pseudos: targetPseudos(rule),
	}
	if (!partOk(targetPart, node, ancestors)) {
		return false
	}
	if (rule.ancestors.length === 0) {
		return true
	}
	const combinators =
		rule.combinators.length === rule.ancestors.length
			? rule.combinators
			: rule.ancestors.map(() => " ")
	// Match the ancestor chain backwards from the target: a child `>`
	// combinator requires the immediately preceding element, while a space
	// matches any earlier ancestor in order. Descendant steps backtrack: a
	// nearer ancestor that matches may still leave an earlier step unmatchable,
	// while a farther one satisfies the whole chain.
	const matchStep = (step: number, pos: number): boolean => {
		if (step < 0) {
			return true
		}
		const wanted = rule.ancestors[step]
		if (!wanted) {
			return false
		}
		if (combinators[step] === ">") {
			const matched = ancestors[pos]
			if (!matched || !partOk(wanted, matched, ancestors.slice(0, pos))) {
				return false
			}
			return matchStep(step - 1, pos - 1)
		}
		for (let cursor = pos; cursor >= 0; cursor--) {
			const matched = ancestors[cursor]
			if (matched && partOk(wanted, matched, ancestors.slice(0, cursor))) {
				if (matchStep(step - 1, cursor - 1)) {
					return true
				}
			}
		}
		return false
	}
	return matchStep(rule.ancestors.length - 1, ancestors.length - 1)
}

/**
 * Structural pseudo-classes decidable from the parsed tree. This mirrors the
 * pseudo-classes UI2's own stylesheet parser accepts (`style_pseudo_no_arg`
 * plus `nth-child` in `stylesheet_parse.v`): anything else — `:root`,
 * `-of-type` variants, `:nth-last-child` — is rejected by the runtime, so
 * the hover must not report such rules as statically matched.
 */
const structuralPseudos = new Set(["first-child", "last-child", "only-child", "nth-child", "empty"])

/** True for pseudo-classes decidable from the parsed tree. */
function isStructuralPseudo(pseudo: string): boolean {
	return structuralPseudos.has(pseudo.toLowerCase())
}

/** Match a 1-based position against `:nth-*()` (`odd`, `even`, `2n+1`, `3`). */
function matchesNth(argument: string, position: number): boolean {
	const compact = argument.replace(/\s+/g, "").toLowerCase()
	if (compact === "odd") {
		return position % 2 === 1
	}
	if (compact === "even") {
		return position % 2 === 0
	}
	if (/^[+-]?\d+$/.test(compact)) {
		return position === Number.parseInt(compact, 10)
	}
	const steps = compact.match(/^([+-]?\d*)n([+-]\d+)?$/)
	if (!steps) {
		return false
	}
	const first = steps[1]
	const coefficient =
		first === "" || first === "+" ? 1 : first === "-" ? -1 : Number.parseInt(first ?? "1", 10)
	const offset = steps[2] === undefined ? 0 : Number.parseInt(steps[2] ?? "0", 10)
	if (coefficient === 0) {
		return position === offset
	}
	const distance = position - offset
	if (coefficient > 0) {
		return distance >= 0 && distance % coefficient === 0
	}
	return distance <= 0 && distance % coefficient === 0
}

/**
 * Check one structural pseudo-class against the tree. Siblings come from the
 * parent's children (identity, `Style` blocks excluded since they never
 * render); a top-level node defaults to index 0 of 1.
 */
function structuralPseudoMatches(
	pseudoName: string,
	pseudoArg: string,
	node: VmlNode,
	ancestors: VmlNode[],
): boolean {
	const pseudo = pseudoName.toLowerCase()
	if (pseudo === "empty") {
		// UI2 requires both no children and no text.
		const rendered = node.children.filter((child) => child.kind !== "Style")
		return rendered.length === 0 && unquote(node.props["text"] ?? "").length === 0
	}
	const parent = ancestors.length > 0 ? ancestors[ancestors.length - 1] : undefined
	const siblings = parent ? parent.children.filter((child) => child.kind !== "Style") : [node]
	const index = siblings.indexOf(node)
	if (index === -1) {
		return false
	}
	const position = index + 1
	const fromEnd = siblings.length - position + 1
	switch (pseudo) {
		case "first-child":
			return position === 1
		case "last-child":
			return fromEnd === 1
		case "only-child":
			return siblings.length === 1
		case "nth-child":
			return matchesNth(pseudoArg, position)
		default:
			return false
	}
}

/**
 * Every pseudo-class of one compound holds statically. Dynamic states
 * (`:hover`, …) never do, so a rule carrying one is reported as
 * state-dependent instead of applied.
 */
function partPseudosMatch(part: VmlSelectorPart, node: VmlNode, ancestors: VmlNode[]): boolean {
	for (const pseudo of part.pseudos ?? []) {
		if (
			!isStructuralPseudo(pseudo.name) ||
			!structuralPseudoMatches(pseudo.name, pseudo.arg, node, ancestors)
		) {
			return false
		}
	}
	return true
}

/** True when any selector part carries a pseudo the hover cannot decide statically. */
function hasDynamicPseudo(rule: VmlStyleRule): boolean {
	const pseudos = [
		...rule.ancestors.flatMap((part) => part.pseudos ?? []),
		...targetPseudos(rule),
	]
	return pseudos.some((pseudo) => !isStructuralPseudo(pseudo.name))
}

/**
 * UI2 specificity buckets (`stylesheet_parse.v`): ids outrank any number of
 * class-likes, which outrank any number of kinds. Class-likes count classes
 * and pseudo-classes on every part of the selector chain.
 */
function specificity(rule: VmlStyleRule): number {
	const countClasses = (dotted: string): number =>
		dotted
			.split(".")
			.map((entry) => entry.trim())
			.filter((entry) => entry.length > 0).length
	let ids = 0
	let classish = 0
	let types = 0
	const parts: VmlSelectorPart[] = [
		...rule.ancestors,
		{
			kind: rule.kind,
			id: rule.id,
			className: rule.className,
			pseudos: targetPseudos(rule),
		},
	]
	for (const part of parts) {
		if (part.id) {
			ids++
		}
		// Classes and pseudo-classes count on every part, like UI2.
		classish += countClasses(part.className) + (part.pseudos?.length ?? 0)
		if (part.kind && part.kind !== "*") {
			types++
		}
	}
	return ids * 1000000 + classish * 1000 + types
}

/**
 * Rules matching a block, in cascade order: more specific selectors first,
 * source order kept within the same specificity. Conditional
 * (`@media`/`@container`) rules and dynamic pseudo-class rules never match
 * statically; structural pseudo-classes (`:first-child`, …) match when they
 * hold in the parsed tree.
 */
export function matchingRules(
	node: VmlNode,
	rules: VmlStyleRule[],
	ancestors: VmlNode[] = [],
): VmlStyleRule[] {
	return normalizeRules(rules)
		.filter((rule) => !rule.condition && selectorMatches(rule, node, ancestors, true))
		.sort((a, b) => specificity(a) - specificity(b))
}

/**
 * Stylesheet properties the hover may report as applied. Mirrors
 * `stylesheet_known_props` in `stylesheet_cascade.v` minus the layout-owned
 * `padding`/`margin`/`gap` (parsed but not applied in v1), plus the
 * animation-driver-owned `transition-*`/`animation-*` declarations
 * (`is_style_animation_prop`). Anything else only warns as unknown at
 * runtime, so listing it as applied would mislead.
 */
const appliedStylesheetProperties: Set<string> = new Set([
	"background",
	"background-color",
	"background-gradient",
	"color",
	"font-size",
	"font-family",
	"font-weight",
	"font-style",
	"text-align",
	"text-decoration",
	"border",
	"border-radius",
	"border-color",
	"border-width",
	"opacity",
	"box-shadow",
	"transition",
	"transition-property",
	"transition-duration",
	"transition-timing-function",
	"transition-delay",
	"animation",
	"animation-name",
	"animation-duration",
	"animation-timing-function",
	"animation-delay",
	"animation-iteration-count",
	"animation-direction",
	"animation-fill-mode",
	"animation-play-state",
])

const inlinePropertyAliases: Record<string, string> = {
	background: "background",
	color: "color",
	"border-radius": "border-radius",
	"border-color": "border-color",
	"border-width": "border-width",
	"font-size": "font-size",
	font_size: "font-size",
	"font-weight": "font-weight",
	font_weight: "font-weight",
	bold: "font-weight",
	font_family: "font-family",
	"font-style": "font-style",
	font_style: "font-style",
	italic: "font-style",
	corner_radius: "border-radius",
	border_color: "border-color",
	border_width: "border-width",
	opacity: "opacity",
	"text-align": "text-align",
	align: "text-align",
	text_align: "text-align",
	width: "width",
	height: "height",
	padding: "padding",
	margin: "margin",
	x: "x",
	y: "y",
}

/** Map a VML prop to its CSS name, folding `snake_case` to `kebab-case`. */
function inlineCssProperty(prop: string): string | undefined {
	const direct = inlinePropertyAliases[prop]
	if (direct !== undefined) {
		return direct
	}
	const kebab = prop.toLowerCase().replaceAll("_", "-")
	const mapped = inlinePropertyAliases[kebab]
	if (mapped !== undefined) {
		return mapped
	}
	return undefined
}

/**
 * Parse a `style: "…"` attribute: `;`-separated `key: value` declarations.
 * Known props map to their CSS names; anything else passes through
 * `snake_case`-folded so explicitly authored style is never silently dropped.
 */
function parseStyleAttribute(value: string): Record<string, string> {
	const declarations: Record<string, string> = {}
	for (const part of splitOutsideQuotes(unquote(value), ";")) {
		for (const [key, entryValue] of parsePropSegments(part.trim())) {
			if (entryValue === "") {
				continue
			}
			declarations[inlineCssProperty(key) ?? key.toLowerCase().replaceAll("_", "-")] =
				unquote(entryValue)
		}
	}
	return declarations
}

/**
 * Substitute `var(--name)` / `var(--name, fallback)` references, mirroring
 * `style_var_function` in `stylesheet_cascade.v`: the fallback is everything
 * after the first top-level comma, and an unresolvable name without a
 * fallback is left alone so a typo stays visible instead of vanishing.
 */
function substituteVarFunctions(value: string, vars: Record<string, string>): string {
	let out = ""
	let cursor = 0
	while (cursor < value.length) {
		let varIndex = -1
		let innerStart = -1
		let search = cursor
		while (true) {
			const found = value.indexOf("var", search)
			if (found === -1) {
				break
			}
			// Not a function reference when glued to a name (`covariant`)
			// or inside `${…}` interpolation.
			const prev = found > 0 ? (value[found - 1] ?? "") : ""
			const open = /^\s*\(/.exec(value.slice(found + 3))
			if (/[A-Za-z0-9_$-]/.test(prev) || !open) {
				search = found + 3
				continue
			}
			varIndex = found
			innerStart = found + 3 + open[0].length
			break
		}
		if (varIndex === -1) {
			out += value.slice(cursor)
			break
		}
		let depth = 1
		let close = -1
		for (let i = innerStart; i < value.length; i++) {
			if (value[i] === "(") {
				depth++
			} else if (value[i] === ")") {
				depth--
				if (depth === 0) {
					close = i
					break
				}
			}
		}
		if (close === -1) {
			out += value.slice(cursor)
			break
		}
		const inner = value.slice(innerStart, close)
		let split = -1
		let nested = 0
		let quote = ""
		for (let i = 0; i < inner.length; i++) {
			const char = inner[i] ?? ""
			if (quote) {
				if (char === quote) {
					quote = ""
				}
				continue
			}
			if (char === '"' || char === "'") {
				quote = char
				continue
			}
			if (char === "(") {
				nested++
			} else if (char === ")") {
				nested--
			} else if (char === "," && nested === 0) {
				split = i
				break
			}
		}
		const name = (split === -1 ? inner : inner.slice(0, split)).trim()
		const fallback = split === -1 ? undefined : inner.slice(split + 1).trim()
		out += value.slice(cursor, varIndex)
		if (name.startsWith("--") && name.length > 2 && Object.hasOwn(vars, name)) {
			out += vars[name] ?? ""
		} else if (fallback !== undefined) {
			out += fallback
		} else {
			out += value.slice(varIndex, close + 1)
		}
		cursor = close + 1
	}
	return out
}

/**
 * Substitute `@var` and `--var` references plus `var(--name)` functions with
 * scoped VSS variable values. Unknown names are left alone so a typo stays
 * visible instead of vanishing. Chains (`@a` holding another `@b`) resolve
 * iteratively with a small cap so a cyclic definition terminates.
 */
function resolveValue(value: string, vars: Record<string, string>): string {
	if (!value.includes("@") && !value.includes("--") && !value.includes("var")) {
		return value
	}
	let result = value
	for (let pass = 0; pass < 5; pass++) {
		const expanded = substituteVarFunctions(result, vars)
		const next = expanded
			.replace(/(?<![A-Za-z0-9_@$-])--[A-Za-z_][A-Za-z0-9_-]*/g, (token) =>
				Object.hasOwn(vars, token) ? (vars[token] ?? token) : token,
			)
			.replace(/@[A-Za-z_][A-Za-z0-9_-]*/g, (token) => {
				if (Object.hasOwn(vars, token)) {
					return vars[token] ?? token
				}
				const withoutAt = token.slice(1)
				if (Object.hasOwn(vars, withoutAt)) {
					return vars[withoutAt] ?? token
				}
				return token
			})
		if (next === result) {
			break
		}
		result = next
	}
	return result
}

/** Map `bold`/`italic` booleans to their CSS keywords before merging. */
function inlineCssValue(prop: string, raw: string, vars: Record<string, string>): string {
	const resolved = resolveValue(unquote(raw), vars)
	const lower = resolved.toLowerCase().trim()
	if (prop === "bold") {
		if (lower === "true") {
			return "bold"
		}
		if (lower === "false") {
			return "normal"
		}
		return resolved
	}
	if (prop === "italic") {
		if (lower === "true") {
			return "italic"
		}
		if (lower === "false") {
			return "normal"
		}
		return resolved
	}
	return resolved
}

/**
 * Merged declarations for a block: sheet rules in cascade order, then the
 * `style` attribute, then individual inline props (most specific wins).
 * `@var` definitions never appear as applied style; references to them
 * resolve to the scoped value UI2 applies. Theme-scoped variables resolve
 * per mode; when no application mode is known a value that differs between
 * light and dark is reported with both.
 */
export function resolvedDeclarations(
	node: VmlNode,
	rules: VmlStyleRule[],
	ancestors: VmlNode[] = [],
	variables: VmlVariables = { values: {}, light: {}, dark: {} },
): Record<string, string> {
	const normalized = normalizeRules(rules)
	const matched = matchingRules(node, normalized, ancestors)
	// Enter one variable scope at `depth` (0 = outermost) for one color mode.
	// With the scope chain this follows UI2: nearest scope wins, and inside it
	// the mode-specific value beats the plain one. Only the newly entered scope
	// is merged, so a property set by an ancestor rule is not overwritten when
	// a deeper scope is entered.
	const enterScope = (depth: number, into: Record<string, string>, dark: boolean): void => {
		const scope = variables.scopes?.[depth]
		if (!scope) {
			return
		}
		Object.assign(into, scope.values)
		Object.assign(into, dark ? scope.dark : scope.light)
	}
	const resolveWith = (dark: boolean): Record<string, string> => {
		const merged: Record<string, string> = {}
		const vars: Record<string, string> = {}
		// Callers that pass variables by hand have no scope chain: their flat
		// maps enter once, at the outermost level.
		if (!variables.scopes) {
			Object.assign(vars, variables.values)
			Object.assign(vars, dark ? variables.dark : variables.light)
		}
		// Custom properties inherit down the tree: a rule matching an ancestor
		// contributes its `--var` declarations to the hovered node even though it
		// does not match the node itself. Walk outermost first so nearer
		// ancestors win, then restore the node's own authored values: a value on
		// the element always beats an inherited one.
		for (let index = 0; index < ancestors.length; index++) {
			enterScope(index, vars, dark)
			const ancestor = ancestors[index]
			if (!ancestor) {
				continue
			}
			// A sheet styles only its own subtree: rules declared below this
			// ancestor must not style it.
			const inScope = normalized.filter(
				(rule) => rule.scopeDepth === undefined || rule.scopeDepth <= index,
			)
			for (const rule of matchingRules(ancestor, inScope, ancestors.slice(0, index))) {
				for (const [key, value] of Object.entries(rule.declarations)) {
					if (key.startsWith("--")) {
						vars[key] = resolveValue(unquote(value), vars)
					}
				}
			}
		}
		enterScope(ancestors.length, vars, dark)
		// Only custom properties are restored: a `--var` on the element beats an
		// inherited one, while theme-scoped `@var`s outrank plain authored values.
		const authoredTheme = authoredThemeVariables(node)
		for (const [key, value] of Object.entries(authoredVariables(node))) {
			if (key.startsWith("--")) {
				vars[key] = (dark ? authoredTheme.dark[key] : authoredTheme.light[key]) ?? value
			}
		}
		for (const rule of matched) {
			for (const [key, value] of Object.entries(rule.declarations)) {
				if (key.startsWith("@") || key.startsWith("--")) {
					vars[key] = resolveValue(unquote(value), vars)
					if (key.startsWith("@") && !key.startsWith("@@")) {
						vars[key.slice(1)] = vars[key] ?? ""
					}
				}
			}
		}
		for (const rule of matched) {
			for (const [key, value] of Object.entries(rule.declarations)) {
				if (key.startsWith("@") || key.startsWith("--")) {
					continue
				}
				// Layout-owned and unknown properties never apply at runtime.
				if (!appliedStylesheetProperties.has(key.toLowerCase())) {
					continue
				}
				merged[key] = resolveValue(value, vars)
			}
		}
		if (node.props["style"] !== undefined) {
			const style = parseStyleAttribute(node.props["style"] ?? "")
			const entries = Object.entries(style)
			// Custom properties in a `style` attribute are order-independent:
			// seed all of them before resolving any references to them.
			for (const [key, value] of entries) {
				if (key.startsWith("@") || key.startsWith("--")) {
					vars[key] = value
				}
			}
			for (const [key, value] of entries) {
				if (key.startsWith("@") || key.startsWith("--")) {
					vars[key] = resolveValue(value, vars)
				}
			}
			for (const [key, value] of entries) {
				if (key.startsWith("@") || key.startsWith("--")) {
					continue
				}
				merged[key] = resolveValue(value, vars)
			}
		}
		for (const [prop, raw] of Object.entries(node.props)) {
			if (
				prop === "__rules" ||
				prop === "__vars" ||
				prop === "__themeVars" ||
				prop === "style" ||
				prop.startsWith("@") ||
				prop.startsWith("--")
			) {
				continue
			}
			const css = inlineCssProperty(prop)
			if (css !== undefined) {
				merged[css] = inlineCssValue(prop, raw, vars)
			}
		}
		return merged
	}
	const hasThemes =
		Object.keys(variables.light).length > 0 || Object.keys(variables.dark).length > 0
	if (!hasThemes) {
		return resolveWith(false)
	}
	// UI2 picks one mode at runtime (`StyleMatchEnv.dark`); a hover has no
	// application mode, so resolve both and show each conditional value.
	return mergeThemedValues(resolveWith(false), resolveWith(true))
}

/**
 * Combine per-mode resolutions for display: a value equal in both modes is
 * shown once, a differing one keeps both with its condition.
 */
function mergeThemedValues(
	light: Record<string, string>,
	dark: Record<string, string>,
): Record<string, string> {
	const merged: Record<string, string> = {}
	for (const key of new Set([...Object.keys(light), ...Object.keys(dark)])) {
		const lightValue = light[key]
		const darkValue = dark[key]
		merged[key] =
			lightValue === darkValue
				? (lightValue ?? "")
				: `${lightValue ?? ""} (light) / ${darkValue ?? ""} (dark)`
	}
	return merged
}

function unquote(value: string): string {
	const trimmed = value.trim()
	if (
		(trimmed.startsWith('"') && trimmed.endsWith('"')) ||
		(trimmed.startsWith("'") && trimmed.endsWith("'"))
	) {
		return trimmed.slice(1, -1)
	}
	return trimmed
}

function pseudoSuffix(rule: VmlStyleRule): string {
	if (!rule.pseudo) {
		return ""
	}
	return rule.pseudoArg ? `:${rule.pseudo}(${rule.pseudoArg})` : `:${rule.pseudo}`
}

function selectorText(rule: VmlStyleRule): string {
	const suffix = pseudoSuffix(rule)
	if (rule.selector) {
		if (!suffix || rule.selector.endsWith(suffix)) {
			return rule.selector
		}
		// A stored selector may predate functional-pseudo args.
		if (rule.pseudo && rule.selector.endsWith(`:${rule.pseudo}`)) {
			return `${rule.selector}(${rule.pseudoArg})`
		}
		return `${rule.selector}${suffix}`
	}
	const kindPart = rule.kind || "*"
	const idPart = rule.id ? `#${rule.id}` : ""
	const classPart = rule.className
		? `.${rule.className
				.split(".")
				.filter((entry) => entry.length > 0)
				.join(".")}`
		: ""
	const base = `${kindPart}${idPart}${classPart}` || "*"
	return `${base}${suffix}`
}

/** Innermost block covering a zero-based document line, if any. */
export function blockAtLine(nodes: VmlNode[], line: number): VmlNode | undefined {
	let found: VmlNode | undefined
	const visit = (node: VmlNode): void => {
		if (node.kind === "Style") {
			return
		}
		if (line >= node.startLine && line <= node.endLine) {
			found = node
			for (const child of node.children) {
				visit(child)
			}
		}
	}
	for (const node of nodes) {
		visit(node)
	}
	return found
}

/**
 * Innermost block covering a zero-based (line, character) cursor position,
 * if any. Unlike `blockAtLine` this tells same-line siblings apart: only a
 * block whose column span holds the cursor matches, so hovering the first of
 * `Button { … } Label { … }` on one line returns the `Button`, not the last
 * sibling.
 */
export function blockAtPosition(
	nodes: VmlNode[],
	line: number,
	character: number,
): VmlNode | undefined {
	let found: VmlNode | undefined
	const contains = (node: VmlNode): boolean => {
		const afterStart =
			line > node.startLine || (line === node.startLine && character >= node.startCol)
		const beforeEnd = line < node.endLine || (line === node.endLine && character <= node.endCol)
		return afterStart && beforeEnd
	}
	const visit = (node: VmlNode): void => {
		if (node.kind === "Style") {
			return
		}
		if (!contains(node)) {
			return
		}
		found = node
		for (const child of node.children) {
			visit(child)
		}
	}
	for (const node of nodes) {
		visit(node)
	}
	return found
}

/** Markdown hover text for a block: identity, matched rules, resolved style. */
export function hoverTextFor(
	node: VmlNode,
	rules: VmlStyleRule[],
	ancestors: VmlNode[] = [],
	variables: VmlVariables = { values: {}, light: {}, dark: {} },
): string {
	const lines: string[] = []
	const id = node.props["id"] ? ` id \`${unquote(node.props["id"] ?? "")}\`` : ""
	const className = node.props["class"] ? ` class \`${unquote(node.props["class"] ?? "")}\`` : ""
	lines.push(`**${node.kind}**${id}${className}`)
	const matched = matchingRules(node, rules, ancestors)
	const normalized = normalizeRules(rules)
	// Dynamic pseudo-classes (`:hover`, …) apply only while that state holds.
	const stateDependent = normalized.filter(
		(rule) => hasDynamicPseudo(rule) && selectorMatches(rule, node, ancestors),
	)
	// Conditional (`@media`/`@container`) rules whose base selector matches
	// but whose query is not evaluated statically.
	const conditional = normalized.filter(
		(rule) => rule.condition && selectorMatches(rule, node, ancestors),
	)
	if (matched.length === 0 && stateDependent.length === 0 && conditional.length === 0) {
		lines.push("")
		lines.push("_No stylesheet rule matches; only inline props apply._")
	} else {
		if (matched.length > 0) {
			lines.push("")
			lines.push("Matched rules:")
			for (const rule of matched) {
				lines.push(`- \`${selectorText(rule)}\``)
			}
		}
		if (stateDependent.length > 0) {
			lines.push("")
			lines.push("State-dependent rules (not applied here):")
			for (const rule of stateDependent) {
				lines.push(`- \`${selectorText(rule)}\``)
			}
		}
		if (conditional.length > 0) {
			lines.push("")
			lines.push("Conditional rules (not applied here):")
			for (const rule of conditional) {
				lines.push(`- \`${selectorText(rule)}\` (${rule.condition})`)
			}
		}
	}
	const resolved = resolvedDeclarations(node, rules, ancestors, variables)
	const keys = Object.keys(resolved)
	if (keys.length > 0) {
		lines.push("")
		lines.push("Applied style:")
		for (const key of keys) {
			lines.push(`- ${key}: \`${resolved[key]}\``)
		}
	}
	return lines.join("\n")
}

export interface ProcessCommand {
	args: string[]
	command: string
	windowsVerbatimArguments?: boolean
}

export type TerminalShell = "posix" | "cmd" | "powershell"

const windowsCommandMetaCharacters = /([()\][%!^"`<>&|;, *?])/g
const plainArgument = /^[A-Za-z0-9_./:=@,+~-]+$/
const controlCharacters = /[\r\n\0]/

function escapeWindowsCommand(value: string): string {
	return value.replace(windowsCommandMetaCharacters, "^$1")
}

function escapeWindowsArgument(value: string): string {
	let quoted = '"'
	let backslashes = 0
	for (const character of value) {
		if (character === "\\") {
			backslashes++
			continue
		}
		if (character === '"') {
			quoted += `${"\\".repeat(backslashes * 2 + 1)}"`
		} else {
			quoted += "\\".repeat(backslashes) + character
		}
		backslashes = 0
	}
	quoted += `${"\\".repeat(backslashes * 2)}"`
	return quoted.replace(windowsCommandMetaCharacters, "^$1")
}

/** Which shell will interpret `terminal.sendText` for this window.
 *
 * VS Code reports the integrated terminal's default shell in `env.shell`;
 * without it, cmd.exe is the Windows fallback (ComSpec) and /bin/sh elsewhere.
 * PowerShell and cmd.exe need incompatible quoting, so guessing "double quotes
 * work everywhere" is what let settings-controlled values expand.
 */
export function detectTerminalShell(
	shellPath?: string,
	platform = process.platform,
): TerminalShell {
	const raw = shellPath || (platform === "win32" ? process.env.ComSpec || "cmd.exe" : "/bin/sh")
	const name =
		raw
			.replace(/^["']|["']$/g, "")
			.split(/[\\/]/)
			.pop()
			?.toLowerCase() ?? ""
	if (/(?:powershell|pwsh)(?:\.exe)?$/.test(name)) return "powershell"
	if (/(?:cmd|command)(?:\.exe)?$/.test(name)) return "cmd"
	return "posix"
}

/** Quote one argument for a terminal command line.
 *
 * POSIX shells get single quotes (`$`, backticks and `!` stay literal there).
 * PowerShell gets single quotes with doubled embedded quotes. cmd.exe gets
 * double quotes for spaces and metacharacters, but `%` and `!` are escaped
 * with `^` outside the quotes: cmd expands `%VAR%` and delayed `!VAR!` even
 * inside double quotes. Control characters that would start a second command
 * line are refused outright, since no shell quoting can contain them.
 */
export function shellQuoteArgument(
	value: string,
	shell: TerminalShell = detectTerminalShell(),
): string {
	if (controlCharacters.test(value)) {
		throw new Error("Terminal arguments cannot contain control characters")
	}
	if (plainArgument.test(value) && !(shell === "posix" && value.startsWith("~"))) return value
	if (shell === "posix") {
		return `'${value.replace(/'/g, "'\\''")}'`
	}
	if (shell === "powershell") {
		return `'${value.replace(/'/g, "''")}'`
	}
	let quoted = '"'
	for (const character of value) {
		if (character === '"') {
			quoted += '""'
		} else if (character === "%" || character === "!") {
			// Closing the quote lets ^ protect the character from cmd's
			// percent and delayed-expansion passes; reopening keeps spaces
			// in one argument.
			quoted += `"^${character}"`
		} else {
			quoted += character
		}
	}
	return `${quoted}"`
}

/** Build one terminal command line from an argv array. */
export function terminalCommand(
	command: string,
	args: string[],
	shell: TerminalShell = detectTerminalShell(),
): string {
	return [command, ...args].map((arg) => shellQuoteArgument(arg, shell)).join(" ")
}

export function processLaunchCommand(
	command: string,
	args: string[],
	platform = process.platform,
	commandInterpreter = process.env.ComSpec || process.env.COMSPEC,
): ProcessCommand {
	if (platform !== "win32" || !/\.(?:cmd|bat)$/i.test(command)) {
		return { command, args: [...args] }
	}
	const commandLine = [escapeWindowsCommand(command), ...args.map(escapeWindowsArgument)].join(
		" ",
	)
	return {
		command: commandInterpreter || "cmd.exe",
		args: ["/d", "/s", "/c", `"${commandLine}"`],
		windowsVerbatimArguments: true,
	}
}

export function processTreeKillCommand(
	processId: number,
	platform = process.platform,
): ProcessCommand | undefined {
	if (platform !== "win32") {
		return undefined
	}
	return {
		command: "taskkill.exe",
		args: ["/pid", String(processId), "/t", "/f"],
	}
}

export function isTerminalInterrupt(data: string): boolean {
	return data.includes("\x03")
}

import { isBashCmdcheckSyntaxArgv } from "./bash-cmdcheck-dispatch";
import { type ApprovalShellSegment, extractApprovalShellSegments, lexShellCommand } from "./shell-tokenize";

export interface BashCmdcheckSource {
	command: string;
	segments: readonly ApprovalShellSegment[];
	denyCommands: readonly string[];
}

/** First-cut controlled runs must not discard persistent cwd or option updates. */
export function changesPersistentBashState(command: string): boolean {
	return extractApprovalShellSegments(command)?.some(segment => (segment.cwdScope ?? 0) === 0 &&
		["cd", "pushd", "popd", "set"].includes(segment.argv?.[0] ?? "")) ?? false;
}

/** The sole final word is the literal command string; preceding words are a bounded flag grammar. */
function nativeShellProgram(argv: readonly string[]): string | undefined {
	if (argv.length < 3) return undefined;
	let command = false;
	for (let index = 1; index < argv.length - 1; index++) {
		const flags = argv[index]!;
		if (!/^-[ceuo]+$/u.test(flags)) return undefined;
		for (let letter = 1; letter < flags.length; letter++) {
			if (flags[letter] === "c") {
				if (command) return undefined;
				command = true;
			} else if (flags[letter] === "o") {
				if (letter !== flags.length - 1 || index + 1 >= argv.length - 1 ||
					!["pipefail", "errexit", "nounset"].includes(argv[++index]!)) return undefined;
			}
		}
	}
	const program = argv.at(-1)!;
	return command && !program.startsWith("-") ? program : undefined;
}

/** Classification-only SelfShell unwrapping. Execution retains the original shell invocation. */
export function unwrapBashCmdcheckSource(
	command: string, env: Readonly<Record<string, string>>, toolCommands?: ReadonlySet<string>,
): BashCmdcheckSource | undefined {
	function visit(source: string, depth: number): BashCmdcheckSource | undefined {
		// The legacy tokenizer can project constant loops. First-cut control flow is deliberately not admitted.
		let commandPosition = true;
		for (const token of lexShellCommand(source)) {
			if (token.kind === "separator") {
				if (/[;\n|&(){}]/u.test(token.raw)) commandPosition = true;
			} else {
				if (commandPosition && /^(?:for|if|while|until|case|select|function)$/u.test(token.raw)) return undefined;
				commandPosition = false;
			}
		}
		const segments = extractApprovalShellSegments(source);
		if (!segments?.length) return undefined;
		const replacements: Array<{ start: number; end: number; source: string }> = [];
		const leaves: ApprovalShellSegment[] = [];
		const denyCommands: string[] = [];
		let cursor = 0;
		for (const segment of segments) {
			const start = source.indexOf(segment.text, cursor);
			if (start < 0) return undefined;
			cursor = start + segment.text.length;
			const argv = segment.argv;
			if (!argv?.length || segment.unknownArgv?.length) return undefined;
			if (isBashCmdcheckSyntaxArgv(argv) || (argv[0] !== "bash" && argv[0] !== "sh")) {
				leaves.push(segment);
				denyCommands.push(segment.text);
				continue;
			}
			if (depth >= 2 || segment.resolvedExpansion ||
				toolCommands?.has(argv[0]) ||
				["BASH_ENV", "ENV", "CDPATH", "SHELLOPTS", "BASHOPTS"].some(key => Object.hasOwn(env, key)) ||
				Object.keys(env).some(key => key.startsWith("BASH_FUNC_"))) return undefined;
			const words = lexShellCommand(segment.text);
			if (words.some(token => token.kind === "separator" && !/^\s*$/u.test(token.raw)) ||
				words.filter(token => token.kind === "word").length !== argv.length) return undefined;
			const program = nativeShellProgram(argv);
			if (program === undefined) return undefined;
			const inner = visit(program, depth + 1);
			if (!inner) return undefined;
			replacements.push({ start, end: cursor, source: `( ${inner.command} )` });
			leaves.push(...inner.segments);
			denyCommands.push(program, ...inner.denyCommands);
		}
		if (!replacements.length) return { command: source, segments: leaves, denyCommands };
		const pieces: string[] = [];
		cursor = 0;
		for (const replacement of replacements) {
			pieces.push(source.slice(cursor, replacement.start), replacement.source);
			cursor = replacement.end;
		}
		pieces.push(source.slice(cursor));
		return { command: pieces.join(""), segments: leaves, denyCommands };
	}
	return visit(command, 0);
}

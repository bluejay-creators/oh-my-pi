/**
 * Typed guard for `kill`, `pkill` and `killall` at the bash approval seam.
 *
 * `bash.patterns` globs cannot say "one literal positive PID", so a substitution such as
 * `kill $(ps …)` can signal every process of the user. This guard denies, in every approval mode,
 * a signal command whose targets the command line does not state. It guards against accidents and is
 * not a sandbox: a script file, `python -c 'os.kill(…)'`, a renamed binary, or a command name built
 * at run time still gets through.
 */
import * as os from "node:os";
import { analyzeBashApproval, type BashApprovalAnalysis, repairHeredocContinuations } from "@oh-my-pi/pi-natives";
import { commandBasename, executionTargetIndex, POSIX_SHELLS } from "./bash-approval-policy";
import { isShellEnvironmentAssignment, tokenizeShellSegments } from "./shell-tokenize";

const RULES = {
	"literal-target": "targets must be literal PIDs, not substitutions, variables, globs or names",
	"process-group": "PID 0, negative PIDs and process groups reach more than one process",
	"piped-target": "xargs and parallel take the targets from input the command line does not show",
	"broad-name": "a name match can reach processes you did not mean; only an exact plain name is accepted",
	unparsed: "the command could not be parsed, so its targets are unknown",
} as const;
export type SignalGuardRule = keyof typeof RULES;

const SIGNAL_COMMANDS = new Set(["kill", "pkill", "killall"]);
const SIGNAL_WORD_RE = /(?<![\w.])(?:p?kill|killall)(?![\w-])/iu;
/** A signal command right after an opening substitution, inside text the tokenizer kept as one word. Bounded, so it stays linear. */
const SUBSTITUTED_SIGNAL_RE = /(?:\$\(|`|[<>]\()\s{0,8}(?:[\w.~/-]{0,128}\/)?(?:p?kill|killall)(?![\w-])/iu;
const FIND_EXEC_RE = /^-(?:exec|execdir|ok|okdir)$/u;
const SHELL_KEYWORDS = new Set(["{", "!", "if", "then", "elif", "else", "while", "until", "do", "time", "coproc", "$"]);
const XARGS_VALUE_OPTIONS = new Set([
	..."adEIJLnPRSs".split("").map(letter => `-${letter}`),
	"--arg-file",
	"--delimiter",
	"--max-args",
	"--max-chars",
	"--max-lines",
	"--max-procs",
	"--process-slot-var",
	"--jobs",
	"-j",
]);
const MAX_PID = 0x7fff_ffff;
const MAX_SIGNAL = 64;
const MAX_DEPTH = 8;

/** One simple command. */
interface CommandView {
	words: readonly string[];
	/**
	 * Set when the analyzer joined the words, which loses quoted word boundaries: the joined text and where
	 * each word starts in it. A nested script is read from the text, so its newlines still separate commands.
	 */
	joined?: { text: string; starts: readonly number[] };
}

/** Splits a joined analyzer segment on whitespace, keeping each `$(…)`, `${…}` and backquoted span whole. */
function joinedView(segment: string): CommandView {
	const words: string[] = [];
	const starts: number[] = [];
	const closers: string[] = [];
	let word = "";
	for (let i = 0; i < segment.length; i++) {
		const ch = segment[i]!;
		if (closers.length === 0 && /\s/u.test(ch)) {
			if (word) words.push(word);
			word = "";
			continue;
		}
		if (!word) starts.push(i);
		word += ch;
		if (ch === "\\" && i + 1 < segment.length) word += segment[++i]!;
		else if (ch === closers.at(-1)) closers.pop();
		else if (ch === "`") closers.push("`");
		else if (ch === "(" && (closers.length > 0 || (i > 0 && "$<>".includes(segment[i - 1]!)))) closers.push(")");
		else if (ch === "{" && segment[i - 1] === "$") closers.push("}");
	}
	if (word) words.push(word);
	return { words, joined: { text: segment, starts } };
}

/** The words of `view` from `from` up to `to`, as a command of their own. */
function subView({ words, joined }: CommandView, from: number, to = words.length): CommandView {
	return {
		words: words.slice(from, to),
		joined: joined && { text: joined.text.slice(0, joined.starts[to]), starts: joined.starts.slice(from, to) },
	};
}

/** Every simple command the parser found, with exact words wherever it reports them. */
function commandViews(analysis: BashApprovalAnalysis, dialect: "bash" | "zsh"): CommandView[] {
	const exact = (words: readonly string[]): CommandView => ({ words });
	const joined = (segments: readonly string[]): CommandView[] =>
		segments.filter((segment, i) => !isRedirectedSource(segment, segments[i + 1], dialect)).map(joinedView);
	if (analysis.single?.expansionFree) return [exact(analysis.single.argv)];
	if (!analysis.andChain) return joined(analysis.restrictionSegments);
	return analysis.andChain.flatMap(clause => {
		if (clause.simple?.expansionFree) return [exact(clause.simple.argv)];
		// Stage words are reported only when every stage is literal, so no nested command is lost.
		if (clause.stageCommands.length > 0) return clause.stageCommands.map(exact);
		return joined(clause.restrictionSegments);
	});
}

/**
 * Whether `segment` is the source of a command with redirections. The analyzer lists it right before the
 * same command's words without them, which is the one to judge.
 */
function isRedirectedSource(segment: string, next: string | undefined, dialect: "bash" | "zsh"): boolean {
	if (next === undefined || !/[<>]/u.test(segment) || !mentionsKill(segment)) return false;
	const { valid, restrictionSegments } = analyzeBashApproval(segment, dialect);
	return valid && restrictionSegments.some((other, i) => other === segment && restrictionSegments[i + 1] === next);
}

function commandName(word: string): string {
	return commandBasename(word.replace(/["']|\\$/gu, "")).toLowerCase();
}

function isLiteralPid(word: string): boolean {
	return /^[1-9]\d*$/u.test(word) && Number(word) <= MAX_PID;
}

function isInfoRequest(args: readonly string[]): boolean {
	return args.length === 1 && /^(?:--help|--version)$/u.test(args[0]!);
}

function judgeKill(args: readonly string[]): SignalGuardRule | undefined {
	if (args.length === 0 || isInfoRequest(args) || /^(?:-[lL]\d*|--list(?:=.*)?|--table)$/u.test(args[0]!)) return;
	let index = 0;
	let signal: string | undefined;
	const first = args[0]!;
	if (first === "-s" || first === "-n" || first === "--signal") {
		signal = args[1] ?? "";
		index = 2;
	} else if (first.startsWith("--signal=")) {
		signal = first.slice("--signal=".length);
		index = 1;
	} else if (/^-[A-Za-z0-9]/u.test(first) && args.length > 1) {
		signal = first.slice(1).replace(/^[sn](?=[A-Z0-9])/u, "");
		index = 1;
	}
	if (signal !== undefined) {
		if (!/^[A-Za-z0-9+-]+$/u.test(signal)) return "literal-target";
		// Past the signal range, some `kill`s read `-12345` as a process group.
		if (/^\d+$/u.test(signal) && Number(signal) > MAX_SIGNAL) return "process-group";
	}
	if (args[index] === "--") index++;
	const targets = args.slice(index);
	// Signal 0 only probes. A later option could still replace it, so those fall through.
	if (signal === "0" && targets.length > 0 && targets.every(target => !/^-\D/u.test(target))) return;
	if (targets.some(target => /^-|^0+$/u.test(target))) return "process-group";
	if (targets.length === 0) return "literal-target";
	// `$!` is the shell's own last background job: one PID, or nothing.
	return targets.every(
		target =>
			isLiteralPid(target) ||
			/^(?:\$!|"\$!"|\$\{!\})$/u.test(target) ||
			/^%(?:[%+-]|[A-Za-z0-9_][\w.-]*)$/u.test(target),
	)
		? undefined
		: "literal-target";
}

/**
 * `pkill [-SIGNAL] -x NAME` is the one accepted name selector: `-x` anchors the regular expression, and
 * a plain name keeps it from matching everything. `killall` is refused because its matching differs
 * between systems, and on some it takes no name and signals every process. Signal 0 only probes.
 */
function judgeByName(name: string, args: readonly string[]): SignalGuardRule | undefined {
	if (args.length === 0 || isInfoRequest(args)) return;
	let exact = false;
	let signal: string | undefined;
	const names: string[] = [];
	for (let i = 0; i < args.length; i++) {
		const arg = args[i]!;
		let candidate: string | undefined;
		if (arg === "-x" || arg === "--exact") {
			exact = true;
			continue;
		}
		if (arg === "--signal" || (name === "killall" && arg === "-s")) candidate = args[++i] ?? "";
		else if (arg.startsWith("--signal=")) candidate = arg.slice("--signal=".length);
		else if (arg.startsWith("-")) candidate = arg.slice(1);
		if (candidate === undefined) {
			names.push(arg);
			continue;
		}
		const known =
			/^\d+$/u.test(candidate) || Object.hasOwn(os.constants.signals, `SIG${candidate.replace(/^SIG/u, "")}`);
		if (!known || signal !== undefined) return "broad-name";
		signal = candidate;
	}
	if (names.length !== 1 || !/^[A-Za-z0-9_][A-Za-z0-9_.-]*$/u.test(names[0]!)) return "broad-name";
	return signal === "0" || (name === "pkill" && exact) ? undefined : "broad-name";
}

/** Index of the script operand of `sh -c`, or -1 when the shell gets no inline script. */
function inlineScriptIndex(words: readonly string[]): number {
	let inline = false;
	let index = 1;
	for (; index < words.length; index++) {
		const word = words[index]!;
		if (word === "--") {
			index++;
			break;
		}
		if (/^(?:[-+][oO]|--rcfile|--init-file)$/u.test(word)) index++;
		else if (!/^[-+]./u.test(word)) break;
		else if (word === "--command" || /^-[A-Za-z]*c/u.test(word)) inline = true;
	}
	return inline ? index : -1;
}

/**
 * The first shell word of `text` with its quotes taken off, and where it ends. Substitutions are copied
 * whole. Stops at unquoted whitespace or an operator, where the word ends.
 */
function unquotedWord(text: string): { value: string; end: number } {
	let value = "";
	let quote = "";
	let depth = 0;
	let i = 0;
	for (; i < text.length; i++) {
		const ch = text[i]!;
		if (depth > 0) {
			if (ch === "(") depth++;
			else if (ch === ")") depth--;
			value += ch;
		} else if (ch === quote) quote = "";
		else if (quote === "'") value += ch;
		else if (ch === "\\" && i + 1 < text.length) {
			const next = text[++i]!;
			value += quote && !/["\\$`]/u.test(next) ? ch + next : next;
		} else if (ch === "$" && text[i + 1] === "(") {
			depth = 1;
			value += "$(";
			i++;
		} else if (quote) value += ch;
		else if (ch === "'" || ch === '"') quote = ch;
		else if (/[\s;&|()<>]/u.test(ch)) break;
		else value += ch;
	}
	return { value, end: i };
}

/** Judges a script operand, with whatever words the analyzer joined after it. */
function judgeScript(script: string, dialect: "bash" | "zsh", depth: number): SignalGuardRule | undefined {
	// The analyzer keeps a word that holds an expansion raw: take off the quotes the outer shell removes.
	if (/^["']/u.test(script) && /[$`]/u.test(script)) {
		const { value, end } = unquotedWord(script);
		const rule = judgeCommand(value, dialect, depth + 1);
		// The quotes were the outer shell's when nothing follows, or when they hold a whole signal command
		// (no program is named `kill 123`). Otherwise they may be the script's own.
		const holdsCommand = /\s/u.test(value) && SIGNAL_COMMANDS.has(commandName(value.trimStart().split(/\s/u, 1)[0]!));
		if (rule || end === script.length || holdsCommand) return rule;
	}
	return judgeCommand(script, dialect, depth + 1);
}

/** Index of the command that ordinary launchers run; past the end when `command -v` only looks it up. */
function launchedIndex(words: readonly string[]): number | "reject" {
	const target = executionTargetIndex(words);
	if (target === "reject") return target;
	const looksUp = words
		.slice(0, target)
		.some((word, i) => commandName(word) === "command" && /^-[pvV]*[vV]/u.test(words[i + 1] ?? ""));
	return looksUp ? words.length : target;
}

function judgeView(view: CommandView, dialect: "bash" | "zsh", depth: number): SignalGuardRule | undefined {
	const { words, joined } = view;
	// The analyzer also lists a prefixed command without its assignments, which is the one judged.
	if (words.length === 0 || (joined && isShellEnvironmentAssignment(words[0]!))) return;
	if (depth > MAX_DEPTH) return words.some(word => SIGNAL_WORD_RE.test(word)) ? "unparsed" : undefined;
	const inner = (from: number, to?: number) => judgeView(subView(view, from, to), dialect, depth + 1);

	const name = commandName(words[0]!);
	if (SIGNAL_COMMANDS.has(name)) {
		return name === "kill" ? judgeKill(words.slice(1)) : judgeByName(name, words.slice(1));
	}
	// A command name that is itself an expansion (`$(which kill) …`, `${K:-kill} …`) and names one of them.
	if (/[$`]/u.test(words[0]!) && SIGNAL_WORD_RE.test(words[0]!)) return "literal-target";

	const shell = POSIX_SHELLS.has(name);
	if (shell || name === "eval" || name === "trap") {
		const index = shell ? inlineScriptIndex(words) : words[1] === "--" ? 2 : 1;
		if (index < 0 || index >= words.length) return;
		if (!joined) {
			return judgeScript(name === "eval" ? words.slice(index).join(" ") : words[index]!, dialect, depth);
		}
		let script = joined.text.slice(joined.starts[index]);
		if (name === "trap") {
			// Without word boundaries, the conditions of `trap 'kill 5' EXIT` trail the handler.
			let cut = script.lastIndexOf(" ");
			while (cut > 0 && /^[A-Z][A-Z0-9]*$/u.test(script.slice(cut + 1))) {
				script = script.slice(0, cut);
				cut = script.lastIndexOf(" ");
			}
		}
		return judgeScript(script, dialect, depth);
	}
	if (name === "xargs" || name === "parallel") {
		let index = 1;
		while (index < words.length && words[index]!.startsWith("-")) {
			index += XARGS_VALUE_OPTIONS.has(words[index]!) ? 2 : 1;
		}
		// `parallel 'kill {}' ::: …` takes a whole command line as one word.
		if (name === "parallel" && !joined && /\s/u.test(words[index] ?? "")) {
			return judgeScript(words[index]!, dialect, depth);
		}
		const target = launchedIndex(words.slice(index));
		if (target !== "reject") {
			const command = words.slice(index + target);
			if (command.length > 0 && SIGNAL_COMMANDS.has(commandName(command[0]!))) {
				const probes = commandName(command[0]!) === "kill" && !judgeKill([...command.slice(1), "$input"]);
				return probes ? undefined : "piped-target";
			}
		}
		return inner(index);
	}
	if (name === "find" || name === "gfind" || name === "fd") {
		for (let i = 1; i < words.length; i++) {
			if (!FIND_EXEC_RE.test(words[i]!) && !(name === "fd" && /^(?:-x|-X|--exec|--exec-batch)$/u.test(words[i]!))) {
				continue;
			}
			const end = words.findIndex((word, at) => at > i && /^\\?[;+]$/u.test(word));
			const rule = inner(i + 1, end < 0 ? undefined : end);
			if (rule) return rule;
		}
		return;
	}
	const target = launchedIndex(words);
	if (target === "reject") {
		// `sudo -s kill …` or `env -S 'kill …'`: options the launcher table cannot see through.
		return words.some(word => SIGNAL_COMMANDS.has(commandName(word.trim().split(/\s/u, 1)[0]!)))
			? "unparsed"
			: undefined;
	}
	return target > 0 ? inner(target) : undefined;
}

/** Whether text the parser rejected has a signal command where a command name goes. */
function mayRunSignalCommand(command: string): boolean {
	return tokenizeShellSegments(command).some(segment => {
		if (segment.some(word => SUBSTITUTED_SIGNAL_RE.test(word))) return true;
		let start = 0;
		while (
			start < segment.length &&
			(SHELL_KEYWORDS.has(segment[start]!) || isShellEnvironmentAssignment(segment[start]!))
		) {
			start++;
		}
		const words = segment.slice(start);
		const target = launchedIndex(words);
		const name = commandName((target === "reject" ? words[0] : words[target]) ?? "");
		if (SIGNAL_COMMANDS.has(name)) return true;
		const runsArguments =
			target === "reject" || POSIX_SHELLS.has(name) || /^(?:eval|trap|xargs|parallel|g?find|fd)$/u.test(name);
		return runsArguments && words.some(word => SIGNAL_WORD_RE.test(word));
	});
}

/** Cheap gate. Quotes and backslashes can split the name (`k"il"l`), so they are dropped first. */
function mentionsKill(command: string): boolean {
	return /kill/iu.test(command.replace(/["'\\]/gu, ""));
}

function judgeCommand(command: string, dialect: "bash" | "zsh", depth: number): SignalGuardRule | undefined {
	if (!mentionsKill(command)) return;
	const analysis = analyzeBashApproval(command, dialect);
	if (!analysis.valid) return mayRunSignalCommand(command) ? "unparsed" : undefined;
	for (const view of commandViews(analysis, dialect)) {
		const rule = judgeView(view, dialect, depth);
		if (rule) return rule;
	}
	return analysis.restrictionIncomplete && mayRunSignalCommand(command) ? "unparsed" : undefined;
}

/** The rule that denies `command`, or `undefined` when ordinary approval decides. */
export function signalGuardRule(
	command: string,
	resolveDialect: () => "bash" | "zsh" | null,
): SignalGuardRule | undefined {
	if (!mentionsKill(command)) return;
	// An unknown shell is read as bash: what bash cannot parse is denied only where it would run a signal command.
	const parser = resolveDialect() ?? "bash";
	const rule = judgeCommand(command, parser, 0);
	if (rule) return rule;
	const repaired = repairHeredocContinuations(command);
	return repaired ? judgeCommand(repaired, parser, 0) : undefined;
}

/** Deny reason naming the rule and the safe form. */
export function signalGuardReason(rule: SignalGuardRule): string {
	return `Blocked by signal guard (${rule}): ${RULES[rule]}. Look the process up first, then run \`kill <pid>\` with the literal number (or \`pkill -x <exact-name>\`).`;
}

/**
 * The approval prompt's details laid out as a card, independent of how a dialog draws it: which rows
 * show, in what order, and which row opens a field (so the dialog can mute its label).
 *
 * The command is agent-controlled text, so labels are only read on the rows before it: from the
 * first `Command:`/`Raw command:` row to the end of the prompt, every row is the command region,
 * shown verbatim, never dropped, moved, or parsed for labels.
 */
import { sanitizeDisplayLines } from "../render/render-utils";

/** A detail row that opens a field: a capitalized label ending in a colon (`Reason:`, `Raw command:`). */
const FIELD_LABEL = /^([A-Z][A-Za-z0-9 ]{0,31}):(?=\s|$)/;
/** The row that opens the command region: the command as typed. */
const COMMAND_FIELD = /^(Raw command|Command):(?=\s|$)/;
/** The quoted argv a policy parsed the command into: verbose, so it waits behind the expand key. */
const ARGV_LABEL = "Parsed invocations";
/**
 * Anything that can make the argv read differently from the command as typed: chains, pipes,
 * redirections, substitutions and expansions (`$(…)`, `$VAR`, `${…}`, `$'…'`), escapes, quoting,
 * globs, grouping, comments, history.
 */
const ARGV_DIVERGES = /[;&|<>`$\\'"*?[\]{}()~#!]/;
/**
 * Characters that are not space separators yet render blank: Hangul and Mongolian fillers, zero-width
 * spaces and joiners, the braille blank. With the space separators (Zs) and tab, they make up
 * {@link BLANK}: the one set the card treats as blank, marked when it runs and escaped when alone.
 */
const BLANK_LOOKING = "\\u115F\\u1160\\u180E\\u200B-\\u200D\\u2800\\u3164\\uFFA0";
/** Everything that renders blank: space separators, tab, and {@link BLANK_LOOKING}. */
const BLANK = `\\p{Zs}\\t${BLANK_LOOKING}`;
/**
 * Characters that draw nothing, draw as blank, or redraw the row, so they could hide part of a
 * command: controls, format characters, line and paragraph separators, private-use, surrogate and
 * unassigned code points, default-ignorables, variation selectors and every blank-looking
 * non-space. Shown as escapes; a tab is kept (blank runs are marked first).
 */
const INVISIBLE = new RegExp(
	`[\\p{Cc}\\p{Cf}\\p{Cs}\\p{Co}\\p{Cn}\\p{Zl}\\p{Zp}\\p{Default_Ignorable_Code_Point}\\p{Variation_Selector}${BLANK_LOOKING}]`,
	"gu",
);
/**
 * A blank run in a command wide enough to push what follows past the edge of the card, or onto
 * rows of nothing but blanks: tabs, and runs of 4+ of anything in {@link BLANK}.
 */
const BLANK_RUN = new RegExp(`\\t+|[${BLANK}]{4,}`, "gu");
/**
 * The folded command view's one pass: a blank run (marked), else a run of one code point outside
 * printable ASCII (escaped as `⟨U+XXXX⟩` or `⟨N × U+XXXX⟩`). Everything else is printable ASCII, as typed.
 */
const FOLDED_PASS = new RegExp(`(\\t+|[${BLANK}]{4,})|([^\\x20-\\x7e])\\2*`, "gu");

/** One row of the laid-out card: `label` is set on the row that opens a field; `command` on the command region's rows. */
export interface ApprovalDetailRow {
	readonly text: string;
	readonly label?: string;
	readonly command?: true;
}

/** A prompt's display rows, and whether its command can be summarized safely. */
export interface ApprovalPromptRows {
	readonly lines: string[];
	/**
	 * False when the command region spans more than one row (a newline in the command) or holds an
	 * invisible or control character: the dialog then shows every row, expanded, with no summary.
	 */
	readonly commandIsPlain: boolean;
}

/** A whitespace run as a visible marker: `⟨300 spaces⟩`, `⟨1 tab⟩`. */
function markBlankRun(run: string): string {
	const chars = [...run];
	const unit = chars.every(char => char === " ") ? "space" : chars.every(char => char === "\t") ? "tab" : "blank";
	return ` ⟨${chars.length} ${unit}${chars.length === 1 ? "" : "s"}⟩ `;
}

/** A run of one code point outside printable ASCII: `⟨U+00E9⟩`, `⟨300 × U+1D159⟩`. */
function escapeRun(run: string): string {
	const length = [...run].length;
	const code = run.codePointAt(0)!.toString(16).toUpperCase().padStart(4, "0");
	return length === 1 ? `⟨U+${code}⟩` : `⟨${length} × U+${code}⟩`;
}

function escapeInvisible(char: string): string {
	if (char === "\r") return "\\r";
	if (char === "\x1b") return "\\e";
	const code = char.codePointAt(0)!;
	return code <= 0xff ? `\\x${code.toString(16).padStart(2, "0")}` : `\\u{${code.toString(16)}}`;
}

/**
 * Split a prompt into display rows. Control and invisible characters become visible escapes
 * (`\r`, `\e`, `\x07`, `\u{202e}`) instead of being dropped, so no row can redraw or hide itself.
 *
 * `view` decides how the command region reads. `folded`, the view shown without asking: printable
 * ASCII as typed, every other code point escaped (`⟨U+00E9⟩`, runs as `⟨300 × U+1D159⟩`), blank
 * runs marked. Non-ASCII in a shell command is rare, and a code point that renders blank or wide
 * could otherwise push the command's tail out of sight. `full`, the view the expand key asks for:
 * the original Unicode, with only invisible characters escaped and blank runs marked.
 */
export function approvalPromptRows(prompt: string, view: "folded" | "full" = "full"): ApprovalPromptRows {
	const raw = prompt.split(/\r?\n/);
	while (raw.length > 1 && raw.at(-1)!.trim() === "") raw.pop();
	const commandAt = raw.findIndex((line, index) => index > 0 && COMMAND_FIELD.test(line));
	let commandHidden = false;
	const lines = raw.map((line, index) => {
		const inCommand = commandAt !== -1 && index >= commandAt;
		if (inCommand && [...line.matchAll(INVISIBLE)].some(([char]) => char !== "\t")) commandHidden = true;
		if (inCommand && view === "folded") {
			const folded = line.replace(FOLDED_PASS, (run, blanks?: string) =>
				blanks ? markBlankRun(run) : escapeRun(run),
			);
			return sanitizeDisplayLines(folded)[0] ?? "";
		}
		// A run of blanks could push the rest of the command past the edge: show its length instead.
		const marked = inCommand ? line.replace(BLANK_RUN, markBlankRun) : line;
		const visible = marked.replace(INVISIBLE, char => (char === "\t" ? char : escapeInvisible(char)));
		return sanitizeDisplayLines(visible)[0] ?? "";
	});
	return { lines, commandIsPlain: commandAt === -1 || (commandAt === lines.length - 1 && !commandHidden) };
}

interface DetailBlock {
	readonly label?: string;
	readonly rows: ApprovalDetailRow[];
}

/** Case, spacing, quotes and closing punctuation ignored, so `Run tests.` matches `run tests`. */
function normalizeSentence(text: string): string {
	return text
		.toLowerCase()
		.replace(/\s+/g, " ")
		.replace(/^["'`]+|["'`.!…:;,\s]+$/g, "")
		.trim();
}

/**
 * Lay out a prompt's detail rows as a card. Rows before the first field are the summary (the
 * agent's own description of the call). Among the rows before the command region:
 * - an `Intent:` field that adds nothing to the summary (normalized equal, or contained in it) is dropped;
 * - a `Parsed invocations:` block moves after the command; collapsed, it shows only when the
 *   one-row command has syntax that can make its argv read differently, otherwise it waits
 *   behind the expand key.
 * A blank row sets off the command region, which is kept whole and in order.
 */
export function layoutApprovalDetails(details: readonly string[], expanded: boolean): ApprovalDetailRow[] {
	const commandAt = details.findIndex(text => COMMAND_FIELD.test(text));
	const head = commandAt === -1 ? details : details.slice(0, commandAt);
	const command: ApprovalDetailRow[] =
		commandAt === -1
			? []
			: details.slice(commandAt).map((text, index) => {
					const label = index === 0 ? COMMAND_FIELD.exec(text)![1] : undefined;
					return label === undefined ? { text, command: true } : { text, label, command: true };
				});
	const lead: ApprovalDetailRow[] = [];
	const blocks: DetailBlock[] = [];
	for (const text of head) {
		const label = FIELD_LABEL.exec(text)?.[1];
		if (label !== undefined) blocks.push({ label, rows: [{ text, label }] });
		else (blocks.at(-1)?.rows ?? lead).push({ text });
	}
	const summary = normalizeSentence(lead.map(row => row.text).join(" "));
	const addsNothing = (block: DetailBlock): boolean => {
		if (block.label !== "Intent" || summary === "") return false;
		const intent = normalizeSentence(
			block.rows
				.map(row => row.text)
				.join(" ")
				.slice("Intent:".length),
		);
		return intent !== "" && summary.includes(intent);
	};
	const argv = command.length > 0 ? blocks.find(block => block.label === ARGV_LABEL) : undefined;
	const kept = blocks.filter(block => block !== argv && !addsNothing(block));
	const rows = [...lead, ...kept.flatMap(block => block.rows)];
	if (command.length > 0) {
		if (rows.length > 0) rows.push({ text: "" });
		rows.push(...command);
	}
	if (argv) {
		const value = command[0]!.text.slice(command[0]!.label!.length + 1);
		// Collapsed, the argv shows only when it says something the one-row command does not.
		if (expanded || command.length > 1 || ARGV_DIVERGES.test(value)) rows.push(...argv.rows);
	}
	return rows;
}

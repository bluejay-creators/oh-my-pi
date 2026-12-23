import type { ApprovalSimpleCommand } from "@oh-my-pi/pi-natives";

/** Subcommands that take no command to run as an argument, so a later word of theirs is only data. */
const DATA_ONLY_SUBCOMMANDS = new Set(["add", "branch", "commit", "diff", "log", "show", "stash", "status", "tag"]);

/** Subcommand names a rule can mean by the word after `git -C *` or `git -*`; any other word may be data it looks for. */
const RULE_SUBCOMMANDS = new Set([
	"branch",
	"checkout",
	"clean",
	"commit",
	"config",
	"fetch",
	"merge",
	"pull",
	"push",
	"rebase",
	"remote",
	"reset",
	"restore",
	"revert",
	"stash",
	"switch",
	"tag",
	"update-ref",
	"worktree",
]);

const GIT_OPTIONS_RULE_RE = /^git -(?:C \*|\*) ([a-z][a-z-]*)(?=[ *]|$)/u;

/**
 * Whether a `git -C * <subcommand>…` or `git -* <subcommand>…` rule names another subcommand than the
 * command runs. The `*` stands for the directory or the global options, but as a glob it also spans later
 * words, so `git -C * push*` matches `git -C repo stash push`.
 *
 * Only true for a literal `git -C <directory> <subcommand>` whose subcommand takes nothing to run
 * (`submodule foreach`, `rebase --exec` and the like keep the plain glob).
 */
export function ruleNamesOtherGitSubcommand(pattern: string, simple: ApprovalSimpleCommand | undefined): boolean {
	const named = GIT_OPTIONS_RULE_RE.exec(pattern)?.[1];
	if (!named || !RULE_SUBCOMMANDS.has(named)) return false;
	if (!simple?.expansionFree) return false;
	// A variable set in front of git can make a data-only subcommand run something.
	if (simple.assignNames.length > 0) return false;
	// An unquoted glob up to the subcommand can expand to several words and move it.
	if (simple.globWordIndices.some(index => index <= 3)) return false;
	const [executable, option, , subcommand] = simple.argv;
	return (
		executable === "git" &&
		option === "-C" &&
		subcommand !== undefined &&
		DATA_ONLY_SUBCOMMANDS.has(subcommand) &&
		!subcommand.startsWith(named)
	);
}

const CONFIG_READ_ACTIONS = new Set(["--get", "--get-all", "--get-regexp", "--list", "-l"]);
/** Options that choose where a read looks or how it prints; a rule may care, so they stay in its view. */
const CONFIG_KEPT_OPTIONS = new Set([
	"--global",
	"--includes",
	"--local",
	"--name-only",
	"--no-includes",
	"--null",
	"--show-origin",
	"--show-scope",
	"--system",
	"--worktree",
	"-z",
]);
const CONFIG_TYPE_FLAGS = new Set([
	"--bool",
	"--bool-or-int",
	"--bool-or-str",
	"--expiry-date",
	"--int",
	"--no-type",
	"--path",
]);

/**
 * `git config --bool --default=false --get a.b` as `git config --get a.b`: a literal config read without the
 * options that only shape the printed value (`--type` and its short forms, `--default`), for an `allow` rule
 * written for the plain read. `undefined` when there is nothing to drop, or when any word is not known to
 * belong to a read: without an explicit read option the same words can write.
 */
export function plainGitConfigRead(simple: ApprovalSimpleCommand): string | undefined {
	const { argv } = simple;
	if (!simple.expansionFree || simple.assignNames.length > 0 || simple.globWordIndices.length > 0) return undefined;
	if (argv[0] !== "git" || argv.some(word => word === "" || /\s/u.test(word))) return undefined;
	const config = argv[1] === "-C" ? 3 : 1;
	if (argv[config] !== "config") return undefined;
	const kept = argv.slice(0, config + 1);
	let reads = 0;
	for (let i = config + 1; i < argv.length; i++) {
		const word = argv[i]!;
		if (CONFIG_TYPE_FLAGS.has(word) || /^--(?:default|type)=/u.test(word)) continue;
		if (word === "--default" || word === "--type") {
			const value = argv[++i];
			if (value === undefined || value.startsWith("-")) return undefined;
			continue;
		}
		if (CONFIG_READ_ACTIONS.has(word)) reads++;
		else if (word.startsWith("-") && !CONFIG_KEPT_OPTIONS.has(word)) return undefined;
		kept.push(word);
	}
	return reads === 1 && kept.length < argv.length ? kept.join(" ") : undefined;
}

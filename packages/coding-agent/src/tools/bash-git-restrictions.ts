import { commandBasename } from "./bash-approval-policy";

/** Git's global options that take their value as the next word. */
const GIT_GLOBAL_VALUE_OPTIONS = new Set([
	"-C",
	"-c",
	"--attr-source",
	"--config-env",
	"--git-dir",
	"--namespace",
	"--shallow-file",
	"--super-prefix",
	"--work-tree",
]);

/** `git push` options that take their value as the next word, so it is no remote or ref. */
const PUSH_VALUE_OPTIONS = new Set([
	"-o",
	"--exec",
	"--push-option",
	"--receive-pack",
	"--recurse-submodules",
	"--repo",
]);

const REF_NAMESPACE_RE = /^(?:refs\/)?(?:heads|tags)\//u;

/** Whether `arg` is `option` or an abbreviation of it git accepts, at least as long as `shortest`. */
function isLongOption(arg: string, option: string, shortest: string): boolean {
	return arg.startsWith(shortest) && option.startsWith(arg);
}

interface GitDeletion {
	/** Positions in the subcommand's words of the refs it deletes. */
	refs: number[];
	/** Spellings of the deletion of one ref, given its name. */
	spell(name: string): string[][];
	/** Other names of the same ref. */
	aliases(name: string): string[];
}

/** Splits a subcommand's words into its options and the positions of its operands. */
function scanWords(args: readonly string[], valueOptions?: ReadonlySet<string>) {
	const options: string[] = [];
	const operands: number[] = [];
	for (let i = 1; i < args.length; i++) {
		const arg = args[i]!;
		if (arg === "--") {
			for (i++; i < args.length; i++) operands.push(i);
			break;
		}
		if (!arg.startsWith("-") || arg === "-") {
			operands.push(i);
			continue;
		}
		options.push(arg);
		if (valueOptions?.has(arg)) i++;
	}
	return { options, operands };
}

function hasShortFlag(options: readonly string[], flag: string): boolean {
	return options.some(option => /^-[A-Za-z0-9]+$/u.test(option) && option.includes(flag));
}

function pushDeletion(args: readonly string[]): GitDeletion | undefined {
	const { options, operands } = scanWords(args, PUSH_VALUE_OPTIONS);
	const [remoteIndex, ...refspecs] = operands;
	if (remoteIndex === undefined) return undefined;
	const remote = args[remoteIndex]!;
	const deletesAll = options.some(
		// `-o` takes the rest of its cluster as a value: `-od` is the push option `d`.
		option => isLongOption(option, "--delete", "--de") || /^-[A-Za-np-z0-9]*d/u.test(option),
	);
	return {
		refs: deletesAll ? refspecs : refspecs.filter(index => /^\+?:./u.test(args[index]!)),
		spell: name => [
			["push", "--delete", remote, name],
			["push", "-d", remote, name],
			["push", remote, "--delete", name],
			["push", remote, "-d", name],
			["push", remote, `:${name}`],
		],
		aliases: name => [REF_NAMESPACE_RE.test(name) ? name.replace(REF_NAMESPACE_RE, "") : `refs/heads/${name}`],
	};
}

function branchDeletion(args: readonly string[]): GitDeletion | undefined {
	const { options, operands } = scanWords(args);
	const upper = hasShortFlag(options, "D");
	if (!upper && !hasShortFlag(options, "d") && !options.some(option => isLongOption(option, "--delete", "--d"))) {
		return undefined;
	}
	const forced =
		upper || hasShortFlag(options, "f") || options.some(option => isLongOption(option, "--force", "--forc"));
	return {
		refs: operands,
		spell: name => [
			...(forced
				? [
						["branch", "-D", name],
						["branch", "--delete", "--force", name],
					]
				: []),
			["branch", "-d", name],
			["branch", "--delete", name],
		],
		aliases: () => [],
	};
}

function tagDeletion(args: readonly string[]): GitDeletion | undefined {
	const { options, operands } = scanWords(args);
	if (!hasShortFlag(options, "d") && !options.some(option => isLongOption(option, "--delete", "--d"))) {
		return undefined;
	}
	return {
		refs: operands,
		spell: name => [
			["tag", "-d", name],
			["tag", "--delete", name],
		],
		aliases: () => [],
	};
}

const DELETIONS: Record<string, (args: readonly string[]) => GitDeletion | undefined> = {
	branch: branchDeletion,
	push: pushDeletion,
	tag: tagDeletion,
};

/** Most refs one command may delete to have each looked at alone; the time grows with their square. */
const MAX_DELETED_REFS = 500;

/** Stands in for the pattern when a command deletes more refs than are looked at. */
export const TOO_MANY_DELETIONS = `(more than ${MAX_DELETED_REFS} git refs deleted at once; split the command)`;

/**
 * Other spellings of the git command in `argv`, for `deny` and `prompt` rules only:
 *
 * - without the global options before the subcommand and without the path of the executable, so a rule on
 *   `git push*` sees `git -C repo push` and `/usr/bin/git --no-pager push`;
 * - for a command that deletes branches, tags or remote refs, one command per deleted ref, in each usual
 *   form, with and without the global options, so a rule on `git branch -D main` sees
 *   `git -C repo branch -D topic main`.
 *
 * Empty when `argv` is no git command or has nothing to add; `undefined` when it deletes too many refs. An `allow` must never be judged on these:
 * they leave out words the command has.
 */
export function gitRestrictionSpellings(argv: readonly string[]): string[][] | undefined {
	if (argv.length < 2 || commandBasename(argv[0]!) !== "git") return [];
	let start = 1;
	while (start < argv.length && argv[start]!.startsWith("-")) {
		start += GIT_GLOBAL_VALUE_OPTIONS.has(argv[start]!) ? 2 : 1;
	}
	if (start >= argv.length) return [];
	const args = argv.slice(start);
	const spellings: string[][] = [];
	if (start > 1 || argv[0] !== "git") spellings.push(["git", ...args]);
	const subcommand = args[0]!;
	const deletion = Object.hasOwn(DELETIONS, subcommand) ? DELETIONS[subcommand]!(args) : undefined;
	if (!deletion) return spellings;
	if (deletion.refs.length > MAX_DELETED_REFS) return undefined;
	const deleted = new Set(deletion.refs);
	// A rule may be written with or without the global options.
	const prefixes = start > 1 ? [["git"], ["git", ...argv.slice(1, start)]] : [["git"]];
	for (const index of deletion.refs) {
		const word = args[index]!;
		// A `:ref` or `+:ref` refspec names the ref after its marker.
		const marker = subcommand === "push" ? /^\+?:?/u.exec(word)![0] : "";
		const name = word.slice(marker.length);
		for (const spelled of [name, ...deletion.aliases(name)]) {
			const alone = args.flatMap((arg, i) => (i === index ? [marker + spelled] : deleted.has(i) ? [] : [arg]));
			for (const words of [alone, ...deletion.spell(spelled)]) {
				for (const prefix of prefixes) spellings.push([...prefix, ...words]);
			}
		}
	}
	return spellings;
}

import type { BashApprovalPatternRule } from "../exec/settings";
import type { ShellToken } from "./shell-tokenize";

/** Rules that need the same literal somewhere in the text, by that literal; `""` needs none. */
type RulesByNeedle = Map<string, number[]>;

function addRule(rules: RulesByNeedle, needle: string, position: number): void {
	const known = rules.get(needle);
	if (known) known.push(position);
	else rules.set(needle, [position]);
}

function collectRules(rules: RulesByNeedle, text: string, found: Set<number>): void {
	for (const [needle, positions] of rules) {
		if (text.includes(needle)) for (const position of positions) found.add(position);
	}
}

/**
 * Narrows `bash.patterns` rules to those that could match a text, so a command of many segments is not
 * held against every rule once per segment. Only a filter: whoever asks still judges each candidate.
 *
 * A rule is skipped only when each text lacks a literal its glob cannot match without. The literal before
 * the first `*` must start the text, and the longest later one must occur in it. For a rule that starts
 * with `*` only the first later literal counts: an executable such as `*\/git*` may absorb the next space,
 * which splits the literals after it.
 */
class BashRuleIndex {
	#rules: readonly BashApprovalPatternRule[];
	#byHead = new Map<string, RulesByNeedle>();
	#headLengths: number[];
	#headless: RulesByNeedle = new Map();

	constructor(rules: readonly BashApprovalPatternRule[]) {
		this.#rules = rules;
		rules.forEach(({ match, argv }, position) => {
			const [head, ...literals] = match.split("*") as [string, ...string[]];
			if (argv || /["']/u.test(match)) {
				// An `argv` rule is matched against words, and its `match` is only a label. A quoted pattern is
				// also matched against raw spellings, which are not among the texts.
				addRule(this.#headless, "", position);
			} else if (head) {
				let rulesOfHead = this.#byHead.get(head);
				if (!rulesOfHead) this.#byHead.set(head, (rulesOfHead = new Map()));
				const longest = literals.reduce((a, b) => (b.length > a.length ? b : a), "");
				addRule(rulesOfHead, longest, position);
			} else {
				addRule(this.#headless, literals[0] ?? "", position);
			}
		});
		this.#headLengths = Array.from(new Set(Array.from(this.#byHead.keys(), head => head.length)));
	}

	candidates(texts: Iterable<string>): BashApprovalPatternRule[] {
		const found = new Set<number>();
		for (const text of new Set(texts)) {
			// `git *` also matches the bare word `git` when it is held against argv.
			const spaced = `${text} `;
			for (const length of this.#headLengths) {
				const rulesOfHead = length <= spaced.length && this.#byHead.get(spaced.slice(0, length));
				if (rulesOfHead) collectRules(rulesOfHead, spaced, found);
			}
			collectRules(this.#headless, spaced, found);
		}
		return Array.from(found)
			.sort((a, b) => a - b)
			.map(position => this.#rules[position]!);
	}
}

const indexes = new WeakMap<readonly BashApprovalPatternRule[], BashRuleIndex>();

/**
 * The `rules` that could match any of `texts`, in rule order. `texts` must hold every text the caller
 * matches rules against; argv is given joined with single spaces. `rules` must not change afterwards.
 */
export function candidateBashRules(
	rules: readonly BashApprovalPatternRule[],
	texts: Iterable<string>,
): BashApprovalPatternRule[] {
	let index = indexes.get(rules);
	if (!index) indexes.set(rules, (index = new BashRuleIndex(rules)));
	return index.candidates(texts);
}

const HASH_BASE = 0x01000193;

/**
 * Finds the raw command text behind decoded segments: for each, the first run of words, unbroken by a
 * control operator, whose values joined with spaces spell it. Segments that match none are absent.
 *
 * Each run is laid out once with prefix hashes. A start is compared only with the segment lengths that
 * end on one of its word boundaries, so repeated words do not make every segment rescan the command.
 */
export function rawSegmentSpellings(tokens: readonly ShellToken[], segments: Iterable<string>): Map<string, string> {
	const wanted = new Map<number, Map<number, string[]>>();
	for (const segment of new Set(segments)) {
		let hash = 0;
		for (let i = 0; i < segment.length; i++) hash = (Math.imul(hash, HASH_BASE) + segment.charCodeAt(i)) | 0;
		let sameLength = wanted.get(segment.length);
		if (!sameLength) wanted.set(segment.length, (sameLength = new Map()));
		const sameHash = sameLength.get(hash);
		if (sameHash) sameHash.push(segment);
		else sameLength.set(hash, [segment]);
	}
	const lengths = Array.from(wanted.keys()).sort((a, b) => a - b);
	const spellings = new Map<string, string>();

	const searchRun = (words: readonly number[]): void => {
		const text = words.map(index => (tokens[index] as ShellToken & { kind: "word" }).value).join(" ");
		const hashes = new Int32Array(text.length + 1);
		const powers = new Int32Array(text.length + 1);
		powers[0] = 1;
		for (let i = 0; i < text.length; i++) {
			hashes[i + 1] = Math.imul(hashes[i]!, HASH_BASE) + text.charCodeAt(i);
			powers[i + 1] = Math.imul(powers[i]!, HASH_BASE);
		}
		/** Word ending at each offset of `text`, plus one; the first of them when empty words share it. */
		const endingAt = new Int32Array(text.length + 1);
		const starts: number[] = [];
		let offset = 0;
		words.forEach((index, word) => {
			starts.push(offset);
			offset += (tokens[index] as ShellToken & { kind: "word" }).value.length;
			endingAt[offset] ||= word + 1;
			offset++;
		});
		starts.forEach((start, word) => {
			for (const length of lengths) {
				const end = start + length;
				if (end > text.length) break;
				const last = endingAt[end]! - 1;
				if (last < word) continue;
				const hash = (hashes[end]! - Math.imul(hashes[start]!, powers[length]!)) | 0;
				for (const segment of wanted.get(length)!.get(hash) ?? []) {
					if (spellings.has(segment) || !text.startsWith(segment, start)) continue;
					const raw = tokens.slice(words[word]!, words[last]! + 1);
					spellings.set(segment, raw.map(token => token.raw).join(""));
				}
			}
		});
	};

	let run: number[] = [];
	tokens.forEach((token, index) => {
		if (token.kind === "word") run.push(index);
		else if (/[\n;&|()]/u.test(token.raw)) {
			if (run.length > 0) searchRun(run);
			run = [];
		}
	});
	if (run.length > 0) searchRun(run);
	return spellings;
}

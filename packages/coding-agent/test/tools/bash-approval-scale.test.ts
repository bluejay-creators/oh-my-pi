/**
 * Every command here is inert text handed to the approval function. Nothing in this file runs a shell.
 */
import { describe, expect, it, spyOn } from "bun:test";
import { resolveApproval } from "@oh-my-pi/pi-coding-agent/tools/approval";
import { BashTool, CRITICAL_BASH_PATTERNS } from "@oh-my-pi/pi-coding-agent/tools/bash";
import {
	DD_TO_DEVICE,
	FETCH_PIPED_TO_SHELL,
	NETCAT_EXEC,
	RM_NO_PRESERVE_ROOT,
	RM_PROTECTED_ROOT,
} from "@oh-my-pi/pi-coding-agent/tools/bash-critical-scan";
import { rawSegmentSpellings } from "@oh-my-pi/pi-coding-agent/tools/bash-rule-index";
import { lexShellCommand } from "@oh-my-pi/pi-coding-agent/tools/shell-tokenize";
import { Settings } from "../../src/config/settings";
import recordedSets from "../fixtures/bash-approval-decisions.json" with { type: "json" };

interface Rule {
	match: string;
	approval: string;
	env?: string[];
}

function bashTool(rules: readonly Rule[], compound = false, shell = "/bin/bash"): BashTool {
	const settings = Settings.isolated({
		"bash.patterns": rules,
		"bash.allowCompoundCommands": compound,
		"bash.allowedEnvVars": ["B"],
	});
	spyOn(settings, "getShellConfig").mockReturnValue({ shell, args: ["-c"], env: {}, prefix: undefined });
	return new BashTool({ settings } as unknown as ConstructorParameters<typeof BashTool>[0]);
}

/** About 2,900 rules shaped like a real policy: a few executables, several wildcards each. */
const MANY_RULES: Rule[] = [];
for (const program of ["git", "git -C *", "*/git", "gh", "rm", "docker", "gcloud *", "kubectl"]) {
	for (let i = 0; i < 360; i++) {
		MANY_RULES.push({
			match: `${program} verb-${i % 90}*${["", " --force*", " * main*", " *:refs/*/x*"][i % 4]}`,
			approval: i % 30 === 0 ? "deny" : "prompt",
		});
	}
}
MANY_RULES.push(
	{ match: "*&& sudo *", approval: "prompt" },
	{ match: "*~/Library/Caches/*", approval: "deny" },
	{ match: "echo *", approval: "allow" },
);

/** Generous for a busy machine: each case takes well under half a second on an idle one. */
const TIME_LIMIT_MS = 4_000;

function decideInTime(command: string): unknown {
	const tool = bashTool(MANY_RULES);
	const started = performance.now();
	const decision = resolveApproval(tool, { command }, "yolo", {});
	tool.formatApprovalDetails({ command });
	expect(performance.now() - started).toBeLessThan(TIME_LIMIT_MS);
	return decision.policy;
}

function lines(count: number, line: (index: number) => string): string {
	return Array.from({ length: count }, (_, index) => line(index)).join("\n");
}

describe("bash approval time", () => {
	// The shape that froze a terminal for 41 s: under 3,000 characters, 16 lines, a function, quotes
	// and words, 4 semicolons, no other operator.
	const reported = [
		"check() {",
		'  local name="$1"; local dir="$2"; local mode="fast"',
		'  echo "checking   $name   in   $dir"; echo "mode   $mode"',
		"}",
		lines(11, i => `  check "item ${i}" "/srv/data/${i}" ${`--with-option-${i}  value  `.repeat(8)}`),
		'echo "all   done"',
	].join("\n");

	it("judges the reported short function in time", () => {
		expect(reported.length).toBeLessThan(3_000);
		expect(reported.split("\n")).toHaveLength(16);
		expect(decideInTime(reported)).toBe("allow");
	});

	it.each([
		["semicolons", lines(1_500, i => `echo step-${i}; ls dir-${i};`), "allow"],
		["and-chain", `${"cd /srv && ls -la && ".repeat(1_500)}true`, "allow"],
		[
			"distinct and-chain",
			`${Array.from({ length: 1_200 }, (_, i) => `git log ${i}`).join(" && ")} && sudo ls`,
			"prompt",
		],
		["git lines", lines(1_500, i => `git -C /srv/${i} verb-8 origin main`), "prompt"],
		["repeated words", `echo ${"a ".repeat(40_000)}; ${"echo a a a; ".repeat(500)}`, "allow"],
		[
			"here-document",
			`cat > notes <<'EOF'\n${"a line; of (text) & 'more'\n".repeat(15_000)}EOF\ngit verb-0 now`,
			"deny",
		],
		["long word", `git verb-30 ${"x".repeat(400_000)}; true`, "deny"],
		["quoted text", `git commit -m '${"it holds; many words ".repeat(15_000)}'; true`, "allow"],
		["repeated critical words", "rm -rf a curl dd if=b nc ".repeat(12_000), "allow"],
	])("stays quick on many %s", (_name, command, policy) => {
		expect(decideInTime(command)).toBe(policy);
	});

	it.each([
		["steps", lines(25_000, i => `echo ${i}`)],
		["steps in a line that does not parse", `${lines(25_000, i => `echo ${i}`)}\n( (`],
	])("asks, whatever the rules say, when there are too many %s", (_name, command) => {
		expect(decideInTime(command)).toBe("prompt");
		const tool = bashTool([{ match: "*", approval: "allow" }], true);
		expect(resolveApproval(tool, { command }, "yolo", {})).toMatchObject({
			policy: "prompt",
			reason: "Too long to check against the bash patterns",
		});
	});

	it("refuses a command that is too long and has a step a rule forbids", () => {
		const rules = [
			{ match: "forbidden *", approval: "deny" },
			{ match: "*", approval: "allow" },
		];
		const command = lines(16_500, i => `echo ${i}`);
		for (const step of ["forbidden x", "sudo forbidden x", "cd /x && forbidden 'x'"]) {
			const decision = resolveApproval(bashTool(rules), { command: `${command}\n${step}` }, "yolo", {});
			expect(decision).toMatchObject({
				policy: "deny",
				reason: "Too long to check, and a step matches bash pattern: forbidden *; split it",
			});
		}
		expect(resolveApproval(bashTool(rules), { command }, "yolo", {}).policy).toBe("prompt");
	});

	it("refuses a command that is too long even for the deny rules alone", () => {
		expect(decideInTime(lines(80_000, i => `echo ${i}`))).toBe("deny");
	});
});

describe("bash approval decisions", () => {
	// Random rules and commands with the decision the matcher made before it skipped rules by literal.
	it("match those recorded before rules were filtered", () => {
		const differences: unknown[] = [];
		for (const { shell, compound, rules, decisions } of recordedSets) {
			const tool = bashTool(rules, compound, shell);
			for (const [command, expected] of decisions) {
				const decision = tool.approval({ command });
				const actual =
					typeof decision === "string"
						? "none"
						: [decision.policy ?? "critical", decision.reason?.match(/pattern: (.*)$/s)?.[1]]
								.filter(part => part !== undefined)
								.join(" ");
				if (actual !== expected) differences.push({ rules, command, expected, actual });
			}
		}
		expect(differences).toEqual([]);
	});

	it.each([
		["bare word", "ls", "ls *", "ls; true"],
		["wrapped command", "rm -r x", "rm *", "true; sudo rm -r x"],
		["inline script", "raw spelling", "rm *pu\\\\sh*", "sh -c 'rm pu\\\\sh'"],
		["quoted pattern", "raw spelling", "rm 'a b'", "true; rm 'a b'"],
		["text that spans segments", "glob over the line", "*true; rm*", "true; rm x"],
		["executable that absorbs a space", "word glob", "*/git* push x*", "/usr/bin/git push -f x"],
	])("a deny rule still finds a %s (%s)", (_name, _why, match, command) => {
		expect(resolveApproval(bashTool([{ match, approval: "deny" }]), { command }, "yolo", {}).policy).toBe("deny");
	});
});

/** A small deterministic generator, so a failure repeats. */
function pickerFrom(seed: number): <T>(items: readonly T[]) => T {
	let state = seed;
	return items => {
		state = (Math.imul(state, 1_103_515_245) + 12_345) & 0x7fffffff;
		return items[(state >>> 8) % items.length]!;
	};
}

describe("linear scans", () => {
	it("agree with the expressions they replace", () => {
		const target =
			/(?:\/+(?:\.\/+)*(?:(?:Applications|bin|boot|dev|etc|lib(?:32|64|x32)?|opt|proc|root|sbin|sys|usr|var|Library|System|(?:home|Users)(?:\/+[^/\s;&|()<>"'`\\]+)?|private(?:\/+(?:etc|var))?)(?:\/+\.)*(?:\/+\*?)?|[.*])?|(?:~|\$(?:HOME|\{HOME\}))(?:\/+\.)*(?:\/+\*?)?)/u;
		const word = /(?!#)(?:[^\s;&|()<>"'`\\]|\\[^\n]|"[^"\\]*(?:\\.[^"\\]*)*"|'[^']*')+/u;
		const pairs = [
			[
				RM_PROTECTED_ROOT,
				new RegExp(
					String.raw`\brm[ \t]+(?:-[^\s;&|()<>"'\x60]+[ \t]+)*(?:-[a-z]*[rf][a-z]*|--recursive|--force)[ \t]+` +
						String.raw`(?:${word.source}[ \t]+)*?(["']?)${target.source}\1(?=["'\x60]?(?:[\s;&|()<>]|$))`,
					"iu",
				),
			],
			[RM_NO_PRESERVE_ROOT, /\brm\s+(?:-\S+\s+)*--no-preserve-root\b/i],
			[DD_TO_DEVICE, /\bdd\s+if=.+of=\/dev\/(?!(?:null|zero|stdout|stderr|tty|fd\/\d+)(?:[\s;&|)<>]|$))/i],
			[FETCH_PIPED_TO_SHELL, /\b(?:curl|wget|fetch)\b[^|]*\|\s*(?:bash|sh|zsh|fish)\b/i],
			[NETCAT_EXEC, /\bnc\b[^|;]*\s-[a-zA-Z]*[ec][a-zA-Z]*\s/i],
		] as const;
		const pick = pickerFrom(7);
		const pieces =
			"rm |rm -rf |-f |-x |--force |--no-preserve-root| |\n|\t|/|/etc|~|$HOME|'|\"|\\|`|;|&|(|a |#|dd if=|of=/dev/|null|sda|curl |fetch|sh|bash |nc |-e |-lc|-|K|*|."
				.split("|")
				.concat("|", "| ");
		const found = pairs.map(() => 0);
		for (let round = 0; round < 40_000; round++) {
			let text = "";
			for (let length = pick([2, 4, 7, 11]); length > 0; length--) text += pick(pieces);
			pairs.forEach(([scan, expression], index) => {
				const expected = expression.test(text);
				if (expected) found[index]!++;
				if (scan.test(text) !== expected) throw new Error(`scan ${index} differs on ${JSON.stringify(text)}`);
			});
		}
		for (const count of found) expect(count).toBeGreaterThan(20);
		for (const [scan] of pairs) expect(CRITICAL_BASH_PATTERNS).toContain(scan);
	});

	it("finds the first raw spelling of a decoded segment", () => {
		const tokens = lexShellCommand(`echo "git" push '' ; git push "a b" (git push) \\git 'push a' b\ngit push`);
		const spellings = rawSegmentSpellings(tokens, ["git push", "git push ", "push a b", "a b", "a", "push git", ""]);
		expect(Object.fromEntries(spellings)).toEqual({
			"git push": '"git" push',
			"git push ": "\"git\" push ''",
			"push a b": 'push "a b"',
			"a b": '"a b"',
			"": "''",
		});
	});
});

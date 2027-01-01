import { describe, expect, it, spyOn } from "bun:test";
import { BashTool } from "@oh-my-pi/pi-coding-agent/tools/bash";
import { gitRestrictionSpellings } from "../../src/tools/bash-git-restrictions";
import { Settings } from "../../src/config/settings";

type Policy = "allow" | "prompt" | "deny";

// Commands are inert text here: the approval function classifies them and nothing runs.
function decide(command: string, rules: [string, Policy][], shell = "/bin/bash", compound = false): string {
	const settings = Settings.isolated({
		"bash.patterns": rules.map(([match, approval]) => ({ match, approval })),
		"bash.allowCompoundCommands": compound,
	});
	spyOn(settings, "getShellConfig").mockReturnValue({ shell, args: ["-c"], env: {}, prefix: undefined });
	const bash = new BashTool({ settings } as unknown as ConstructorParameters<typeof BashTool>[0]);
	if (typeof bash.approval !== "function") throw new Error("Bash approval must be dynamic");
	const decision = bash.approval({ command });
	if (typeof decision === "string") return "unmatched";
	return decision.policy === "allow" ? "allow" : `${decision.policy} ${decision.reason?.split(": ")[1]}`;
}

const spell = (command: string) => (gitRestrictionSpellings(command.split(" ")) ?? []).map(words => words.join(" "));

describe("gitRestrictionSpellings", () => {
	it.each([
		["git -C /r push origin main", "git push origin main"],
		["git --git-dir=/r/.git --work-tree /r push", "git push"],
		["git -c a.b=c -p --no-pager push", "git push"],
		["/usr/bin/git push", "git push"],
		["git -C /r stash push", "git stash push"],
	])("drops what precedes the subcommand of %s", (command, expected) => {
		expect(spell(command)).toEqual([expected]);
	});

	it.each(["git push origin main", "git", "git -C /r", "git --version", "ls -la", "git branch", "git tag v1 HEAD"])(
		"adds nothing for %s",
		command => {
			expect(spell(command)).toEqual([]);
		},
	);

	it("names each deleted ref alone, options kept", () => {
		const spellings = spell("git branch -q -D topic main");
		expect(spellings).toContain("git branch -q -D topic");
		expect(spellings).toContain("git branch -q -D main");
		expect(spellings.every(text => !text.includes("topic main"))).toBe(true);
	});

	it("does not take an option's value or the remote for a deleted ref", () => {
		const spellings = spell("git push -o ci.skip --receive-pack x -d origin topic");
		expect(spellings).toContain("git push --delete origin topic");
		expect(spellings.some(text => /--delete origin (?:ci\.skip|x|origin)$/u.test(text))).toBe(false);
	});

	it("reads -od as the push option d, not as a deletion", () => {
		expect(spell("git push -od origin main")).toEqual([]);
	});
});

describe("restrictions on git commands with global options", () => {
	const push: [string, Policy][] = [
		["git push*", "deny"],
		["git *", "allow"],
	];

	it.each([
		"git -C /r push origin main",
		"git -C ~/r push origin main",
		'git -C "$DIR" push origin main',
		"git --git-dir=/r/.git push origin main",
		"git --git-dir /r/.git push origin main",
		"git --no-pager push origin main",
		"git -c a.b=c push origin main",
		"/usr/bin/git -C /r push origin main",
		"env A=1 git -C /r push origin main",
		"sh -c 'git -C /r push origin main'",
		"git -C /r push origin main; true",
		"git -C /r push origin main 2>&1 | tail -5",
		"cd /r && git -C . push origin main | tail -5",
		"cd /r && echo $(git -C . push origin main)",
	])("denies %s under a rule on git push", command => {
		expect(decide(command, push)).toBe("deny git push*");
	});

	it.each([
		"git -C /r stash push -m x",
		"git -C /r commit -m 'then push'",
		"git -C /r commit -m 'x; git -C d push y'",
	])("does not take a later word of %s for the subcommand", command => {
		expect(decide(command, push)).toBe("allow");
	});

	it.each([
		"git commit -m 'x; git -C d push y'; true",
		'echo "git -C d push" > note',
		"cat > note <<'EOF'\ngit -C d push\nEOF",
	])("leaves quoted and here-document text alone: %s", command => {
		expect(decide(command, push)).toBe("unmatched");
	});

	it("applies per && segment", () => {
		expect(decide("git status && git -C /r push", push, "/bin/bash", true)).toBe("deny git push*");
		expect(decide("git status && git -C /r log", push, "/bin/bash", true)).toBe("allow");
	});

	it("applies without a POSIX parser", () => {
		expect(decide("git -C r push origin main", push, "C:\\Windows\\System32\\cmd.exe")).toBe("deny git push*");
	});

	it("keeps an earlier allow", () => {
		expect(
			decide("git -C /r push origin main", [
				["git -C /r push*", "allow"],
				["git push*", "deny"],
			]),
		).toBe("allow");
	});

	it("keeps a later allow written for the command's own form against a prompt, not against a deny", () => {
		const own: [string, Policy] = ["git -C * config --get *", "allow"];
		expect(decide("git -C /r config --get a.b", [["git config *", "prompt"], own])).toBe("allow");
		expect(decide("git -C /r config --get a.b", [["git config *", "deny"], own])).toBe("deny git config *");
		expect(
			decide("git -C /r push", [
				["git push*", "prompt"],
				["git *", "allow"],
			]),
		).toBe("prompt git push*");
	});

	it("judges the spelling as its plain form: an allow listed first adds no prompt", () => {
		expect(
			decide("git --no-pager clean -n", [
				["git clean -n", "allow"],
				["git clean *", "prompt"],
			]),
		).toBe("unmatched");
	});

	it("never trades a deny for a prompt", () => {
		const rules: [string, Policy][] = [
			["git push*", "prompt"],
			["git -C * push --force*", "deny"],
		];
		expect(decide("git -C /r push --force", rules)).toBe("deny git -C * push --force*");
		expect(decide("git -C /r push --force; true", rules)).toBe("deny git -C * push --force*");
	});
});

describe("restrictions on every ref a git command deletes", () => {
	const refs: [string, Policy][] = [
		["git branch -D main", "deny"],
		["git push --delete origin main", "deny"],
		["git tag -d v1", "deny"],
		["git *", "allow"],
	];

	it.each([
		["git branch -D topic main", "git branch -D main"],
		["git branch -D main topic", "git branch -D main"],
		["git branch -d -f topic main", "git branch -D main"],
		["git branch -qD -- topic main", "git branch -D main"],
		["git branch --delete --force main", "git branch -D main"],
		["git -C /r branch -D topic main", "git branch -D main"],
		["git push --delete origin topic main", "git push --delete origin main"],
		["git push -qd origin main", "git push --delete origin main"],
		["git push --del origin main", "git push --delete origin main"],
		["git push origin topic main --delete", "git push --delete origin main"],
		["git push origin :topic :main", "git push --delete origin main"],
		["git push origin topic +:refs/heads/main", "git push --delete origin main"],
		["git -C /r push origin :main | cat", "git push --delete origin main"],
		["git tag --delete v0 v1", "git tag -d v1"],
	])("denies %s", (command, rule) => {
		expect(decide(command, refs)).toBe(`deny ${rule}`);
	});

	it.each([
		"git branch -d topic main",
		"git branch -D topic main-notes",
		"git push origin topic main",
		"git push origin topic:main",
		"git push --delete origin topic",
		"git push --dry-run origin main",
		"git push --delete upstream main",
		"git tag -d v0 v10",
		"git log -d main",
	])("does not deny %s", command => {
		expect(decide(command, refs)).toBe("allow");
	});

	it("sees a rule written with the global options", () => {
		const rules: [string, Policy][] = [
			["git -C * branch -D main", "deny"],
			["git -C * branch *", "allow"],
		];
		expect(decide("git -C /r branch -D topic main", rules)).toBe("deny git -C * branch -D main");
		expect(decide("git -C /r branch -D topic main; true", rules)).toBe("deny git -C * branch -D main");
	});

	it("sees a rule on the :ref form", () => {
		const rules: [string, Policy][] = [["git push origin :main", "prompt"]];
		expect(decide("git push --delete origin topic main", rules)).toBe("prompt git push origin :main");
	});

	it("takes a forced deletion for a deletion", () => {
		expect(decide("git branch -D topic main", [["git branch -d main", "deny"]])).toBe("deny git branch -d main");
	});
});

describe("commands that delete very many refs", () => {
	const refs = (count: number) => Array.from({ length: count }, (_, index) => `topic-${index}`).join(" ");
	const rules: [string, Policy][] = [
		["git branch -D main", "deny"],
		["git push --delete origin main", "prompt"],
		["git *", "allow"],
	];

	it("still looks at each of a few hundred, quickly", () => {
		const many: [string, Policy][] = Array.from({ length: 2_900 }, (_, i) => [`git -C * verb-${i} *`, "prompt"]);
		const started = performance.now();
		expect(decide(`git -C /r branch -D ${refs(400)} main`, [...many, ...rules])).toBe("deny git branch -D main");
		expect(decide(`cd /r; git push -d origin ${refs(400)} main`, [...many, ["git push -d * main", "deny"]])).toBe(
			"deny git push -d * main",
		);
		expect(performance.now() - started).toBeLessThan(4_000);
	});

	const refused = "deny (more than 500 git refs deleted at once; split the command)";

	it("refuses more than it looks at, when a rule could forbid one of them", () => {
		expect(decide(`git branch -D ${refs(600)}`, rules)).toBe(refused);
		expect(decide(`cd /r && git branch -D ${refs(600)}`, rules)).toBe(refused);
		expect(decide(`sudo git branch -D ${refs(600)} | cat`, rules)).toBe(refused);
	});

	it("asks when rules only ask, and leaves it alone when no rule restricts git", () => {
		const count = `git push -d origin ${refs(600)}`;
		expect(decide(count, [rules[1]!, rules[2]!])).toBe(refused.replace("deny", "prompt"));
		expect(decide(count, [["rm *", "deny"], rules[2]!])).toBe("allow");
		expect(decide(count, [rules[2]!, rules[0]!])).toBe("allow");
	});

	it("counts all steps of a chain together", () => {
		const step = `git -C /r push -d origin ${refs(450)}`;
		for (const compound of [true, false]) {
			expect(
				decide(
					Array(12)
						.fill(step)
						.map((text, i) => text.replace("/r", `/r${i}`))
						.join(" && "),
					rules,
					"/bin/bash",
					compound,
				),
			).toBe(refused);
		}
	});
});

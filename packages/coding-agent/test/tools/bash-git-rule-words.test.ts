import { describe, expect, it, spyOn } from "bun:test";
import { BashTool } from "@oh-my-pi/pi-coding-agent/tools/bash";
import { Settings } from "../../src/config/settings";

type Policy = "allow" | "prompt" | "deny";

// Commands are inert text here: the approval function classifies them and nothing runs.
function decide(command: string, rules: [string, Policy][]): string {
	const settings = Settings.isolated({
		"bash.patterns": rules.map(([match, approval]) => ({ match, approval })),
	});
	spyOn(settings, "getShellConfig").mockReturnValue({
		shell: "/bin/bash",
		args: ["-c"],
		env: {},
		prefix: undefined,
	});
	const bash = new BashTool({ settings } as unknown as ConstructorParameters<typeof BashTool>[0]);
	if (typeof bash.approval !== "function") throw new Error("Bash approval must be dynamic");
	const decision = bash.approval({ command });
	if (typeof decision === "string") return "unmatched";
	return decision.policy === "allow" ? "allow" : `${decision.policy} ${decision.reason?.split(": ")[1]}`;
}

describe("git -C * <subcommand> rules", () => {
	describe.each(["git -C * push*", "git -* push*"])("%s", match => {
		const rules: [string, Policy][] = [
			[match, "deny"],
			["git *", "allow"],
		];

		it.each([
			"git -C /r stash push",
			"git -C ~/r stash push -m main",
			"git -C /r commit -m 'then push it'",
			"git -C /r log --grep push",
			"git -C '/r/a push' status",
		])("does not match %s", command => {
			expect(decide(command, rules)).toBe("allow");
		});

		it.each([
			"git -C /r push",
			"git -C /r push origin main",
			"git -C 'a stash' push",
			// More than one option, or a value the line does not state: the glob decides.
			"git -C /a -C /b stash push",
			"git -C /r -c a.b=c push",
			'git -C "$D" stash push',
			"git -C * stash push",
			// A variable set in front of git can change what the subcommand does.
			"NAME=value git -C /r stash push",
			"A=1 NAME='two words' git -C /r diff push",
			// These subcommands run a command given as an argument.
			"git -C /r submodule foreach git push",
			"git -C /r rebase -x 'git push' main",
			"git -C /r bisect run git push",
			// A compound line keeps the whole-text match.
			"git -C /r stash push; true",
			"git -C /r stash push && git -C /r push",
		])("still matches %s", command => {
			expect(decide(command, rules)).toBe(`deny ${match}`);
		});
	});

	it.each([
		["git -C * production*", "git -C /r log origin/x production"],
		["git -C * *--no-verify*", "git -C /r commit --no-verify -m x"],
		["git -C * commit * -n", "git -C /r commit -m x -n"],
		["git -C * st*", "git -C /r stash push"],
		["git -* -m push", "git -C /r stash push -m push"],
	] satisfies [string, string][])("leaves a rule that names no subcommand alone: %s", (match, command) => {
		expect(decide(command, [[match, "prompt"]])).toBe(`prompt ${match}`);
	});
});

describe("git config reads with a value type or default", () => {
	const rules: [string, Policy][] = [
		["git config --get *", "allow"],
		["git config --list", "allow"],
		["git -C * config --get *", "allow"],
		["git config*", "prompt"],
		["git -C * config*", "prompt"],
	];

	it.each([
		"git config --bool --get core.bare",
		"git config --type=bool --default=false --get core.bare",
		"git config --type bool --get core.bare",
		"git config --default false --get core.bare",
		"git config --int --get a.b",
		"git config --no-type --list",
		"git -C /r config --path --get a.b",
	])("allows %s", command => {
		expect(decide(command, rules)).toBe("allow");
	});

	it.each([
		"git config --bool core.bare true",
		"git config --bool core.bare",
		"git config --default=x a.b",
		"git config --bool --add a.b true",
		"git config --bool --get a.b --unset",
		"git config --bool --get --replace-all a.b c",
		"git config --bool --get --list",
		"git config --default --unset --get a.b",
		"git config --bool --file /x --get a.b",
		"git config --bool --global --get a.b",
		'git config --default="$X" --get a.b',
		"git config --bool --get a.b > /x",
		"git config --bool --get a.b; git config a.b c",
		"A=1 git config --bool --get a.b",
		"git --no-pager config --bool --get a.b --edit",
	])("does not allow %s", command => {
		expect(decide(command, rules)).not.toBe("allow");
	});

	it("keeps an earlier rule on the dropped options, and any deny on the read itself", () => {
		expect(decide("git config --bool --get a.b", [["git config *--bool*", "deny"], ...rules])).toBe(
			"deny git config *--bool*",
		);
		expect(
			decide("git config --bool --get a.b", [
				["git config * a.b", "prompt"],
				["git config --get *", "allow"],
			]),
		).toBe("prompt git config * a.b");
	});
});

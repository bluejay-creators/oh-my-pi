import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { Settings } from "../../src/config/settings";
import { releaseShellSessions } from "../../src/exec/bash-executor";
import type { ToolSession } from "../../src/tools";
import { resolveApproval } from "../../src/tools/approval";
import { BashTool } from "../../src/tools/bash";

const head = "0123456789abcdef0123456789abcdef01234567";
const merge = `ghx run personal -- pr merge 9 --repo bluejay-creators/fixture --merge --match-head-commit ${head}`;
const ready = "ghx run personal -- pr ready 9 --repo bluejay-creators/fixture";
const generic = { match: "ghx run * -- pr merge*", approval: "prompt" };
let root: string;
let project: string;
let ledger: string;

beforeEach(async () => {
	root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "omp-bash-project-exceptions-")));
	project = path.join(root, "project");
	ledger = path.join(root, "ledger.jsonl");
	await fs.mkdir(path.join(project, ".omp"), { recursive: true });
});

afterEach(async () => {
	releaseShellSessions(root);
	await fs.rm(root, { recursive: true, force: true });
});

async function fixture(
	bash: Record<string, unknown> = {},
	projectBash: Record<string, unknown> = {},
	cwd = project,
): Promise<{ settings: Settings; tool: BashTool }> {
	const agentDir = path.join(root, "agent");
	await Bun.write(path.join(agentDir, "config.yml"), Bun.YAML.stringify({
		bash: {
			patterns: [generic],
			trustedProjectExceptions: [{ path: project, kinds: ["personal-pinned-pr"] }],
			projectExceptionLedgerPath: ledger,
			autoBackground: { enabled: false },
			direnv: "off",
			...bash,
		},
	}));
	await Bun.write(path.join(project, ".omp", "config.yml"), Bun.YAML.stringify({
		bash: { projectExceptions: [{ kind: "personal-pinned-pr" }], ...projectBash },
	}));
	const settings = await Settings.loadReadOnly({ agentDir, cwd });
	const session: ToolSession = {
		settings, cwd,
		hasUI: false,
		getSessionFile: () => null,
		getSessionId: () => root,
		getSessionSpawns: () => "*",
	};
	return { settings, tool: new BashTool(session) };
}

function policy(tool: BashTool, command: string, cwd?: string) {
	return resolveApproval(tool, { command, ...(cwd ? { cwd } : {}) }, "write");
}

describe("globally trusted project exceptions in Bash approval", () => {
	it("allows only canonical pinned merges and ready, without classification ledger writes", async () => {
		const { tool } = await fixture();
		for (const command of [merge, ready]) {
			expect(policy(tool, command)).toMatchObject({ policy: "allow", reason: "Trusted project exception: personal-pinned-pr" });
			tool.formatApprovalDetails({ command });
		}
		expect(await Bun.file(ledger).exists()).toBe(false);
	});

	it.each(["deny", "prompt"] as const)("keeps every global %s guard before or after the catch-all", async approval => {
		const guard = { match: "ghx run personal -- pr merge * --repo bluejay-creators/*", approval };
		for (const patterns of [[guard, generic], [generic, guard], [{ match: merge, approval: "allow" }, generic, guard]]) {
			const { tool } = await fixture({ patterns });
			expect(policy(tool, merge).policy).toBe(approval);
		}
		expect(await Bun.file(ledger).exists()).toBe(false);
	});

	it("never bypasses a different generic prompt or a project guard", async () => {
		const { tool } = await fixture({ patterns: [{ match: "ghx run *", approval: "prompt" }] });
		expect(policy(tool, merge).policy).toBe("prompt");
		const guarded = await fixture({}, { patterns: [{ match: merge, approval: "prompt" }] });
		expect(policy(guarded.tool, merge).policy).toBe("prompt");
	});

	it("does not let literal project rules bypass even the generic merge prompt", async () => {
		const { tool } = await fixture(
			{ trustedProjectExceptions: [{ path: project, kinds: ["literal"] }] },
			{ projectExceptions: [{ kind: "literal", command: merge }] },
		);
		expect(policy(tool, merge).policy).toBe("prompt");
	});

	it("allows an opted-in exact literal without adding wildcard or environment grants", async () => {
		const { tool } = await fixture(
			{ trustedProjectExceptions: [{ path: project, kinds: ["literal"] }] },
			{ projectExceptions: [{ kind: "literal", command: "printf fixture" }] },
		);
		expect(policy(tool, "printf fixture").policy).toBe("allow");
		for (const command of ["printf fixtures", "printf fixture extra", "FOO=x printf fixture", "printf fixture; printf other"])
			expect(policy(tool, command).policy).toBe("prompt");
	});

	it("does not grant sibling or nested sessions, even when tool cwd names the trusted project", async () => {
		for (const cwd of [path.join(root, "sibling"), path.join(project, "nested")]) {
			await fs.mkdir(cwd, { recursive: true });
			const { tool } = await fixture({}, {}, cwd);
			expect(policy(tool, merge, project).policy).toBe("prompt");
		}
	});

	it("keeps ordinary gh and work ghx merges unchanged", async () => {
		const trusted = await fixture();
		const untrusted = await fixture({ trustedProjectExceptions: [] });
		for (const owner of ["jubin-marut", "Marut-AI"]) {
			for (const command of [`gh pr merge 9 --repo ${owner}/fixture --merge`, `ghx run work -- pr merge 9 --repo ${owner}/fixture --merge`])
				expect(policy(trusted.tool, command)).toEqual(policy(untrusted.tool, command));
		}
	});

	it("rejects PR URLs whose repository overrides the explicit repo in gh", async () => {
		const { tool } = await fixture();
		for (const base of [merge, ready]) {
			for (const selector of [
				"https://github.com/other-owner/repo/pull/9",
				"https://github.com/bluejay-creators/other-repo/pull/9",
				"github.com/other-owner/repo/pull/9",
				"other-owner/repo#9",
				"owner:repo",
				"#9",
			]) {
				expect(policy(tool, base.replace(" 9 ", ` ${selector} `)).policy).toBe("prompt");
			}
		}
		expect(await Bun.file(ledger).exists()).toBe(false);
	});

	it("retains prompts for flags, duplicate arguments, shell syntax and malformed selectors", async () => {
		const { tool } = await fixture();
		const flags = ["--admin", "--auto", "--disable-auto", "--squash", "-s", "--rebase", "-r", "--delete-branch", "-d", "--body", "-b", "--body-file", "-F", "--subject", "-t", "--author-email", "-R", "--repo", "--match-head-commit", "--"];
		for (const base of [merge, ready]) {
			const subcommand = base === merge ? "merge" : "ready";
			for (const flag of flags) {
				for (const command of [base + " " + flag + " fixture", base.replace(`pr ${subcommand} `, `pr ${subcommand} ${flag} fixture `)])
					expect(policy(tool, command).policy).toBe("prompt");
			}
			for (const op of [";", "&&", "||", "|", "&", "\n"])
				for (const command of [`${base}${op}printf fixture`, `printf fixture${op}${base}`])
					expect(policy(tool, command).policy).toBe("prompt");
			for (const tail of [" > /tmp/out", " < /tmp/in", " 2>&1", " $(printf fixture)", " `printf fixture`", " $HEAD", " ${HEAD}", " extra"])
				expect(policy(tool, base + tail).policy).toBe("prompt");
			for (const token of ["not-a-number", "0", "-1", "1 extra", "1;printf"])
				expect(policy(tool, base.replace(" 9 ", ` ${token} `)).policy).toBe("prompt");
			for (const repo of ["jubin-marut/fixture", "Marut-AI/fixture", "bluejay-creators/nested/repo", "bluejay-creators/", "bluejay-creators/.."])
				expect(policy(tool, base.replace("bluejay-creators/fixture", repo)).policy).toBe("prompt");
		}
		for (const sha of ["0123456", "g".repeat(40), "a".repeat(39), "a".repeat(41), "$HEAD"])
			expect(policy(tool, merge.replace(head, sha)).policy).toBe("prompt");
		expect(policy(tool, merge.replace(` --match-head-commit ${head}`, "")).policy).toBe("prompt");
		expect(await Bun.file(ledger).exists()).toBe(false);
	});
});

it("cannot hide typed audit eligibility behind an earlier literal entry", async () => {
	const { tool } = await fixture(
		{ trustedProjectExceptions: [{ path: project, kinds: ["literal", "personal-pinned-pr"] }] },
		{ projectExceptions: [{ kind: "literal", command: ready }, { kind: "personal-pinned-pr" }] },
	);
	expect(policy(tool, ready)).toMatchObject({ policy: "allow", reason: "Trusted project exception: personal-pinned-pr" });
});

describe("project exception ledger spending", () => {
	it("records merge and ready before their local execution, never during classification", async () => {
		const { tool } = await fixture();
		const bin = path.join(root, "bin");
		const marker = path.join(root, "executed");
		await Bun.write(path.join(bin, "ghx"), `#!/bin/sh\ntest -s ${JSON.stringify(ledger)} || exit 17\nprintf 'ran\\n' >> ${JSON.stringify(marker)}\n`);
		await fs.chmod(path.join(bin, "ghx"), 0o700);
		// The persistent embedded shell owns execution PATH; the synchronous
		// getShellConfig snapshot is only used by approval classification.
		await tool.execute("fixture-path", { command: `export PATH=${JSON.stringify(`${bin}:/usr/bin:/bin`)}` });
		const resolved = await tool.execute("fixture-path-proof", { command: "command -v ghx" });
		expect(resolved.content.find(block => block.type === "text")?.text.trim()).toBe(path.join(bin, "ghx"));
		for (const command of [merge, ready]) {
			expect(policy(tool, command).policy).toBe("allow");
			const result = await tool.execute("project-spend", { command, timeout: 5 });
			if (result.isError) throw new Error(JSON.stringify(result));
		}
		expect(await Bun.file(marker).text()).toBe("ran\nran\n");
		const records = Bun.JSONL.parse(await Bun.file(ledger).text());
		expect(records).toMatchObject([
			{ operation: "merge", pr: "9", repo: "bluejay-creators/fixture", sha: head, sessionId: root },
			{ operation: "ready", pr: "9", repo: "bluejay-creators/fixture", sha: null, sessionId: root },
		]);
		expect((await fs.stat(ledger)).mode & 0o777).toBe(0o600);
	});

	it("does not write for cancelled or invalid-cwd calls", async () => {
		const { tool } = await fixture();
		await expect(tool.execute("cancelled", { command: merge }, AbortSignal.abort())).rejects.toThrow("aborted");
		await expect(tool.execute("invalid-cwd", { command: ready, cwd: "./missing" })).rejects.toThrow("Working directory");
		expect(await Bun.file(ledger).exists()).toBe(false);
	});

	it("fails closed before execution when the ledger cannot be safely appended", async () => {
		const { tool } = await fixture();
		await fs.mkdir(ledger);
		await expect(tool.execute("unsafe-ledger", { command: merge })).rejects.toThrow();
		expect((await fs.stat(ledger)).isDirectory()).toBe(true);
	});
});

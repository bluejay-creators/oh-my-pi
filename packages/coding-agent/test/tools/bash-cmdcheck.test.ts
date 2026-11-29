import { afterEach, beforeEach, describe, expect, it, spyOn, type Mock } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { logger } from "@oh-my-pi/pi-utils";
import { Settings } from "../../src/config/settings";
import { BashTool } from "../../src/tools/bash";
import { resolveApproval } from "../../src/tools/approval";
import type { ToolSession } from "../../src/tools";
import * as checkerTrust from "../../src/tools/bash-cmdcheck-trust";
import { getBashCmdcheckEnvironment, recordBashCmdcheckEnvironment } from "../../src/tools/bash-cmdcheck";
import type { AgentToolContext } from "@oh-my-pi/pi-agent-core";
import * as checkerModule from "../../src/tools/bash-cmdcheck";

import { releaseShellSessions } from "../../src/exec/bash-executor";
const BUN = process.execPath;
const response = (verdict = "allow", commandClass = "read") => ({ version: 1, verdict, class: commandClass, reason: "fixture", segments: [] });
const SAFE_SHELL_STATE = "set +o physical\nset +o xtrace\nshopt -s expand_aliases\n";

describe("bash command checker front layer", () => {
	let dir: string;
	let executable: string;
	let behavior: string;
	let record: string;
	let log: Mock<typeof logger.debug>;
	let trust: Mock<typeof checkerTrust.resolveImmutableCmdcheckFile>;
	let lastSession: ToolSession;
	beforeEach(() => {
		dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "omp-cmdcheck-")));
		executable = path.join(dir, "checker");
		behavior = path.join(dir, "behavior.json");
		record = path.join(dir, "calls.jsonl");
		fs.writeFileSync(executable, `#!${BUN}
import * as fs from 'node:fs';
const behavior = JSON.parse(fs.readFileSync(${JSON.stringify(behavior)}, 'utf8'));
const envFd = Number(process.argv[process.argv.indexOf('--env-json')+1]);
const transportedEnv = JSON.parse(fs.readFileSync(envFd, 'utf8'));
const envStat = fs.fstatSync(envFd);
fs.appendFileSync(${JSON.stringify(record)}, JSON.stringify({argv:process.argv.slice(2),cwd:process.cwd(),stdin:fs.readFileSync(0,'utf8'),env:process.env,transportedEnv,envMode:envStat.mode & 0o777,envLinks:envStat.nlink})+'\\n');
if (behavior.crash) process.exit(3);
// Exercise the OS process deadline: fake JS timers cannot kill a spawned process.
if (behavior.sleep) { process.on('SIGTERM', () => {}); await Bun.sleep(behavior.sleep); }
const output = behavior.output;
if (output && Array.isArray(output.segments) && !output.segments.length && !behavior.emptySegments) {
  output.segments = JSON.parse(process.argv[process.argv.indexOf('--executables-json')+1]).map(segment => ({...segment, kind: output.class === 'quoted-data' ? 'data' : 'read'}));
}
process.stdout.write(behavior.raw ?? JSON.stringify(output));
`, { mode: 0o755 });
		setBehavior({ output: response() });
		log = spyOn(logger, "debug").mockImplementation(() => {});
		// Process integration is separate from the immutable-file trust tests.
		trust = spyOn(checkerTrust, "resolveImmutableCmdcheckFile").mockImplementation(value => typeof value === "string" ? value : undefined);
	});
	afterEach(() => {
		releaseShellSessions(dir);
		log.mockRestore();
		trust.mockRestore();
		fs.rmSync(dir, { recursive: true, force: true });
	});

	function setBehavior(value: object): void {
		fs.writeFileSync(behavior, JSON.stringify(value));
	}

	function subject(config: Record<string, unknown> = {}, overrides: Record<string, unknown> = {}, global = true, seededCwd: string | false = dir): BashTool {
		const settings = Settings.isolated({ "bash.patterns": [{ match: "*", approval: "prompt" }], "bash.autoBackground.enabled": false, "async.enabled": false, ...overrides });
		spyOn(settings, "getGlobalSettings").mockReturnValue(global ? {
			bash: { cmdcheck: { enabled: true, path: executable, policy: path.join(dir, "policy.json"), ...config } },
		} : {});
		lastSession = { settings, cwd: dir, hasUI: false, skills: [], getSessionSpawns: () => null, getClientBridge: () => undefined, getSessionFile: () => null, getSessionId: () => dir } as ToolSession;
		if (seededCwd !== false) recordBashCmdcheckEnvironment(lastSession, seededCwd, { PATH: process.env.PATH ?? "" }, SAFE_SHELL_STATE);
		return new BashTool(lastSession);
	}

	function calls(): Array<{ argv: string[]; cwd: string; stdin: string; env: Record<string, string>;
		transportedEnv: Record<string, string>; envMode: number; envLinks: number }> {
		return fs.existsSync(record) ? fs.readFileSync(record, "utf8").trim().split("\n").map(line => JSON.parse(line)) : [];
	}

	for (const commandClass of ["read", "quoted-data"]) {
		it(`allows ${commandClass} with no prompt in every mode`, () => {
			setBehavior({ output: response("allow", commandClass) });
			const bash = subject();
			for (const mode of ["always-ask", "write", "yolo"] as const) {
				expect(bash.approval({ command: "/usr/bin/printf 'example'" })).toEqual({ tier: "write", policy: "allow" });
				expect(resolveApproval(bash, { command: "/usr/bin/printf 'example'" }, mode).policy).toBe("allow");
			}
		});
	}

	it("passes exact stdin, argument boundaries and the execution cwd without shell interpolation", () => {
		const cwd = path.join(dir, "with spaces");
		fs.mkdirSync(cwd);
		const command = "/usr/bin/printf '%s' '$(touch never); secret'";
		subject({}, {}, true, cwd).approval({ command, cwd: "with spaces" });
		const snapshotPath = process.env.PATH;
		const call = calls()[0]!;
		expect(call.cwd).toBe(cwd);
		expect(call.stdin).toBe(command);
		expect(call.argv.slice(0, 6)).toEqual(["check", "--cwd", cwd, "--policy", path.join(dir, "policy.json"), "--json"]);
		if (snapshotPath !== undefined) expect(call.argv.slice(6, 10)).toEqual(["--path", snapshotPath, "--path-source", "shell"]);
		expect(JSON.parse(call.argv.at(-1)!)).toEqual([{ argv: ["/usr/bin/printf", "%s", "$(touch never); secret"], resolvedExecutable: fs.realpathSync("/usr/bin/printf") }]);
		expect(fs.existsSync(path.join(cwd, "never"))).toBe(false);
		expect(JSON.stringify(log.mock.calls)).not.toContain(command);
		expect(log.mock.calls.at(-1)).toEqual(["bash.cmdcheck", { verdict: "allow", class: "read", latencyMs: expect.any(Number) }]);
	});

	it("rechecks revised commands instead of caching a previous allow", () => {
		const bash = subject();
		expect(bash.approval({ command: "/usr/bin/printf first" })).toEqual({ tier: "write", policy: "allow" });
		setBehavior({ output: response("deny") });
		expect(bash.approval({ command: "/usr/bin/printf revised" })).toMatchObject({ policy: "deny", override: true });
		expect(calls().map(call => call.stdin)).toEqual(["/usr/bin/printf first", "/usr/bin/printf revised"]);
	});

	it("passes the refreshed shell PATH rather than the process snapshot", () => {
		const settings = Settings.isolated();
		spyOn(settings, "getGlobalSettings").mockReturnValue({ bash: { cmdcheck: {
			enabled: true, path: executable, policy: path.join(dir, "policy"),
		} } });
		spyOn(settings, "getShellConfig").mockReturnValue({ shell: "/bin/bash", args: ["-c"],
			env: { PATH: "/untrusted:/usr/bin:/bin" }, prefix: undefined });
		const session = { settings, cwd: dir } as ToolSession;
		recordBashCmdcheckEnvironment(session, dir, { PATH: "/untrusted:/usr/bin:/bin" }, SAFE_SHELL_STATE);
		new BashTool(session).approval({ command: "/usr/bin/printf example" });
		expect(calls()[0]?.argv.slice(6, 10)).toEqual(["--path", "/untrusted:/usr/bin:/bin", "--path-source", "shell"]);
	});

	it("keeps denies in compound units and ordinary env wrappers", () => {
		for (const compound of [false, true]) {
			for (const command of ["/usr/bin/env LANG=C /usr/bin/printf example", "/bin/echo first; /usr/bin/printf example"]) {
				const bash = subject({}, { "bash.allowCompoundCommands": compound,
					"bash.patterns": [{ match: "*", approval: "allow" }, { match: "/usr/bin/printf *", approval: "deny" }] });
				expect(bash.approval({ command })).toEqual({ tier: "exec", override: true,
					policy: "deny", reason: "Blocked by bash pattern: /usr/bin/printf *" });
			}
		}
	});

	it("ignores allows in any other class", () => {
		for (const commandClass of ["write", "READ", "unknown", ""]) {
			setBehavior({ output: response("allow", commandClass) });
			expect(subject().approval({ command: "/usr/bin/printf example" })).toEqual(subject({ enabled: false }).approval({ command: "/usr/bin/printf example" }));
		}
	});

	it("honors every operator deny even behind earlier prompt or allow rules", () => {
		for (const approval of ["prompt", "allow"] as const) {
			const bash = subject({}, { "bash.patterns": [{ match: "*", approval }, { match: "/usr/bin/printf *", approval: "deny" }] });
			expect(bash.approval({ command: "/usr/bin/printf example" })).toEqual({ tier: "exec", override: true, policy: "deny", reason: "Blocked by bash pattern: /usr/bin/printf *" });
		}
	});

	it("keeps operator deny authority when project rules allow", () => {
		const settings = Settings.isolated({ "bash.patterns": [{ match: "*", approval: "allow" }] });
		spyOn(settings, "getGlobalSettings").mockReturnValue({ bash: { cmdcheck: { enabled: true, path: executable, policy: path.join(dir, "policy") } } });
		spyOn(settings, "grantAuthority").mockReturnValue(Settings.isolated({ "bash.patterns": [{ match: "/usr/bin/printf *", approval: "deny" }] }));
		expect(new BashTool({ settings, cwd: dir } as ToolSession).approval({ command: "/usr/bin/printf example" })).toMatchObject({ policy: "deny" });
	});

	it("denies explicitly even in yolo", () => {
		setBehavior({ output: response("deny", "policy") });
		const bash = subject();
		expect(bash.approval({ command: "/usr/bin/printf example" })).toEqual({ tier: "exec", override: true, policy: "deny", reason: "Blocked by command checker" });
		expect(resolveApproval(bash, { command: "/usr/bin/printf example" }, "yolo").policy).toBe("deny");
	});

	for (const [name, value, config] of [
		["defer", { output: response("defer") }, {}],
		["timeout", { sleep: 500, output: response() }, { timeoutMs: 60 }],
		["crash", { crash: true }, {}],
		["garbage", { raw: "not JSON" }, {}],
		["malformed", { output: { verdict: "allow", class: "read" } }, {}],
		["oversized", { raw: "x".repeat(70 * 1024) }, {}],
		["missing", { output: response() }, { path: "/nonexistent/agent-cmdcheck" }],
	] as const) {
		it(`${name} preserves the existing engine exactly`, () => {
			setBehavior(value);
			for (const approval of ["allow", "prompt", "deny"] as const) {
				const overrides = { "bash.patterns": [{ match: "*", approval }] };
				const baseline = subject({ enabled: false }, overrides);
				const actual = subject({ ...config }, overrides);
				const started = performance.now();
				expect(actual.approval({ command: "/usr/bin/printf example" })).toEqual(baseline.approval({ command: "/usr/bin/printf example" }));
				if (name === "timeout") expect(performance.now() - started).toBeLessThan(350);
				for (const mode of ["always-ask", "write", "yolo"] as const) {
					expect(resolveApproval(actual, { command: "/usr/bin/printf example" }, mode)).toEqual(resolveApproval(baseline, { command: "/usr/bin/printf example" }, mode));
				}
			}
		});
	}

	it("enforces the default one-second deadline", () => {
		setBehavior({ sleep: 1500, output: response() });
		const started = performance.now();
		expect(subject().approval({ command: "/usr/bin/printf example" })).toEqual(subject({ enabled: false }).approval({ command: "/usr/bin/printf example" }));
		const elapsed = performance.now() - started;
		expect(elapsed).toBeGreaterThan(900);
		expect(elapsed).toBeLessThan(1300);
	});

	it("disabled and project-only settings never execute", () => {
		subject({ enabled: false }).approval({ command: "/usr/bin/printf example" });
		subject({}, { "bash.cmdcheck.enabled": true, "bash.cmdcheck.path": executable, "bash.cmdcheck.policy": path.join(dir, "policy") }, false).approval({ command: "/usr/bin/printf example" });
		expect(calls()).toEqual([]);
	});

	it("ignores project-selected binary, policy, timeout and enabled fields", async () => {
		const agentDir = path.join(dir, "agent");
		const project = path.join(dir, "project");
		await Bun.write(path.join(agentDir, "config.yml"), JSON.stringify({ bash: { cmdcheck: { enabled: true, path: executable, policy: path.join(dir, "global-policy") } } }));
		await Bun.write(path.join(project, ".omp", "config.yml"), JSON.stringify({ bash: { cmdcheck: { enabled: false, path: "/missing/project-checker", policy: "/project/policy", timeoutMs: 1 } } }));
		const settings = await Settings.loadReadOnly({ cwd: project, agentDir });
		const session = { settings, cwd: project } as ToolSession;
		recordBashCmdcheckEnvironment(session, project, { PATH: process.env.PATH ?? "" }, SAFE_SHELL_STATE);
		expect(new BashTool(session).approval({ command: "/usr/bin/printf example" })).toEqual({ tier: "write", policy: "allow" });
		expect(calls()[0]?.argv).toContain(path.join(dir, "global-policy"));
	});

	it("rejects mutable checker and policy configuration before execution", () => {
		trust.mockRestore();
		for (const config of [{}, { path: process.execPath }, { policy: process.execPath }]) {
			expect(subject(config).approval({ command: "/usr/bin/printf example" })).toEqual(
				subject({ enabled: false }).approval({ command: "/usr/bin/printf example" }));
		}
		expect(calls()).toEqual([]);
	});

	it("uses the physical cwd for symlink inputs and a hoisted cd", () => {
		const physical = path.join(dir, "physical");
		const logical = path.join(dir, "logical");
		fs.mkdirSync(physical);
		fs.symlinkSync(physical, logical);
		const bash = subject({}, {}, true, physical);
		bash.approval({ command: "/usr/bin/printf example", cwd: logical });
		bash.approval({ command: `cd ${logical} && /usr/bin/printf example` });
		expect(calls().map(call => ({ cwd: call.cwd, stdin: call.stdin }))).toEqual([
			{ cwd: physical, stdin: "/usr/bin/printf example" },
			{ cwd: physical, stdin: "/usr/bin/printf example" },
		]);
		expect(calls().every(call => call.argv[2] === physical)).toBe(true);
	});

	it("binds bare in-process leaves to builtin identities rather than PATH", () => {
		const bash = subject();
		recordBashCmdcheckEnvironment(lastSession, dir, { PATH: "/usr/bin:/bin" }, SAFE_SHELL_STATE);
		bash.approval({ command: "ls" });
		expect(calls()[0]?.argv.slice(6, 10)).toEqual(["--path", "/usr/bin:/bin", "--path-source", "shell"]);
		expect(JSON.parse(calls()[0]!.argv.at(-1)!)).toEqual([{ argv: ["ls"], resolvedExecutable: "omp-builtin:ls" }]);
	});

	it("passes exactly the seeded Git environment with seed provenance", () => {
		const bash = subject();
		const env = {
			PATH: "/usr/bin:/bin", HOME: path.join(dir, "seed-home"), XDG_CONFIG_HOME: path.join(dir, "seed-xdg"),
			GIT_CONFIG_GLOBAL: path.join(dir, "global.gitconfig"), GIT_CONFIG_SYSTEM: "/dev/null",
			GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "core.sshCommand", GIT_CONFIG_VALUE_0: "/bin/false",
			GIT_SSH_COMMAND: "/bin/false", GIT_TEST_EMPTY: "", UNRELATED_SECRET: "not-for-checker",
			RIPGREP_CONFIG_PATH: "/seed/rg.conf", GH_PAGER: "seed-gh-pager", PAGER: "seed-pager", GH_FORCE_TTY: "1",
			GH_CONFIG_DIR: "/seed/gh", GIT_PAGER: "seed-git-pager", LESS: "-R", LESSOPEN: "|seed-less %s",
			BASH_ENV: "", ENV: "", CDPATH: "", SHELLOPTS: "", BASHOPTS: "", "BASH_FUNC_probe%%": "() { echo private-function-body; }",
		};
		recordBashCmdcheckEnvironment(lastSession, dir, env, SAFE_SHELL_STATE);
		env.GIT_CONFIG_VALUE_0 = "changed-after-refresh";
		bash.approval({ command: "/usr/bin/printf example" });
		const argv = calls()[0]!.argv;
		expect(argv[argv.indexOf("--env-source") + 1]).toBe("seed");
		expect(calls()[0]!.transportedEnv).toEqual({
			PATH: "/usr/bin:/bin", HOME: path.join(dir, "seed-home"), XDG_CONFIG_HOME: path.join(dir, "seed-xdg"),
			GIT_CONFIG_GLOBAL: path.join(dir, "global.gitconfig"), GIT_CONFIG_SYSTEM: "/dev/null",
			GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "core.sshCommand", GIT_CONFIG_VALUE_0: "/bin/false",
			GIT_SSH_COMMAND: "/bin/false", GIT_TEST_EMPTY: "",
			RIPGREP_CONFIG_PATH: "/seed/rg.conf", GH_PAGER: "seed-gh-pager", PAGER: "seed-pager", GH_FORCE_TTY: "1",
			GH_CONFIG_DIR: "/seed/gh", GIT_PAGER: "seed-git-pager", LESS: "-R", LESSOPEN: "|seed-less %s",
			BASH_ENV: "", ENV: "", CDPATH: "", SHELLOPTS: "", BASHOPTS: "", "BASH_FUNC_probe%%": "",
		});
		expect(JSON.stringify(log.mock.calls)).not.toContain("global.gitconfig");
		expect(JSON.stringify(log.mock.calls)).not.toContain("private-function-body");
		expect(JSON.stringify(calls()[0])).not.toContain("private-function-body");
	});

	it("never executes with a snapshot, then scrubs the child and privately transports a refreshed seed", () => {
		const overrides = { HOME: path.join(dir, "process-home"), XDG_CONFIG_HOME: path.join(dir, "process-xdg"),
			GIT_CONFIG_GLOBAL: path.join(dir, "process.gitconfig"), GIT_TRANSPORT_TEST: "process-git", UNRELATED_SECRET: "private-sentinel",
			RIPGREP_CONFIG_PATH: "/process/rg.conf", GH_PAGER: "process-gh-pager", PAGER: "process-pager",
			GH_FORCE_TTY: "1", GH_CONFIG_DIR: "/process/gh", GIT_PAGER: "process-git-pager", LESS: "-R", LESSOPEN: "|process-less %s" };
		const saved = Object.fromEntries(Object.keys(overrides).map(key => [key, process.env[key]]));
		Object.assign(process.env, overrides);
		try {
			const bash = subject({}, {}, true, false);
			expect(bash.approval({ command: "/usr/bin/printf example" })).toEqual({ tier: "exec", override: true, policy: "prompt", reason: "Prompt required by bash pattern: *" });
			expect(calls()).toEqual([]);
			const snapshot = getBashCmdcheckEnvironment(lastSession, dir);
			expect(snapshot.source).toBe("snapshot");
			expect(snapshot.seedStatus).toBe("unseeded");
			recordBashCmdcheckEnvironment(lastSession, dir, Object.fromEntries(Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined)), SAFE_SHELL_STATE);
			bash.approval({ command: "/usr/bin/printf example" });
			const call = calls()[0]!;
			expect(call.argv[call.argv.indexOf("--env-source") + 1]).toBe("seed");
			const expected: Record<string, string> = {};
			for (const [key, value] of Object.entries(process.env)) {
				if (value !== undefined && (["PATH", "HOME", "XDG_CONFIG_HOME", "RIPGREP_CONFIG_PATH", "GH_PAGER", "PAGER",
					"GH_FORCE_TTY", "GH_CONFIG_DIR", "GIT_PAGER", "LESS", "LESSOPEN", "BASH_ENV", "ENV", "CDPATH", "SHELLOPTS", "BASHOPTS"].includes(key) || key.startsWith("GIT_"))) expected[key] = value;
				if (key.startsWith("BASH_FUNC_")) expected[key] = "";
			}
			expect(call.transportedEnv).toEqual(expected);
			expect(Object.keys(call.env).filter(key => ["PATH", "HOME", "XDG_CONFIG_HOME", "RIPGREP_CONFIG_PATH",
				"GH_PAGER", "PAGER", "GH_FORCE_TTY", "GH_CONFIG_DIR", "LESS", "LESSOPEN"].includes(key) || key.startsWith("GIT_"))).toEqual([]);
			expect(call.env.UNRELATED_SECRET).toBeUndefined();
			expect(JSON.stringify(log.mock.calls)).not.toContain("private-sentinel");
			expect(call.argv[call.argv.indexOf("--env-json") + 1]).toBe("3");
			expect(call.envMode).toBe(0o600);
			expect(call.envLinks).toBe(0);
		} finally {
			for (const [key, value] of Object.entries(saved)) {
				if (value === undefined) delete process.env[key];
				else process.env[key] = value;
			}
		}
	});

	it("clears failed or session/cwd-mismatched shell refreshes instead of trusting stale PATH", () => {
		subject();
		recordBashCmdcheckEnvironment(lastSession, dir, { PATH: "/usr/bin:/bin" }, SAFE_SHELL_STATE);
		expect(getBashCmdcheckEnvironment(lastSession, dir).source).toBe("shell");
		expect(getBashCmdcheckEnvironment(lastSession, path.join(dir, "other")).source).toBe("snapshot");
		const sessionId = spyOn(lastSession, "getSessionId").mockReturnValue("new-session");
		expect(getBashCmdcheckEnvironment(lastSession, dir).source).toBe("snapshot");
		// An old async refresh finishing after a switch must retain its captured identity.
		recordBashCmdcheckEnvironment(lastSession, dir, { PATH: "/usr/bin:/bin" }, "", { sessionId: dir });
		expect(getBashCmdcheckEnvironment(lastSession, dir).source).toBe("snapshot");
		sessionId.mockRestore();
		recordBashCmdcheckEnvironment(lastSession, dir);
		expect(getBashCmdcheckEnvironment(lastSession, dir).source).toBe("snapshot");
	});

	it("defers unresolved, shadowed, unaudited builtin, shell function and alias executables without invoking the checker", () => {
		const bash = subject();
		fs.writeFileSync(path.join(dir, "git"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
		recordBashCmdcheckEnvironment(lastSession, dir, { PATH: `${dir}:/usr/bin:/bin` }, SAFE_SHELL_STATE);
		bash.approval({ command: "git status" });
		recordBashCmdcheckEnvironment(lastSession, dir, { PATH: "/usr/bin:/bin" }, SAFE_SHELL_STATE + "ls ()\n{\n false;\n}\n");
		bash.approval({ command: "ls" });
		recordBashCmdcheckEnvironment(lastSession, dir, { PATH: "/usr/bin:/bin" }, SAFE_SHELL_STATE + "alias ls='false'\n");
		bash.approval({ command: "ls" });
		bash.approval({ command: "printf -v variable %s example" });
		bash.approval({ command: "missing-approval-executable" });
		bash.approval({ command: "./ls" });
		bash.approval({ command: "$PROGRAM example" });
		expect(calls()).toEqual([]);
	});

	for (const invalid of [
		{ ...response(), version: undefined },
		{ ...response(), version: 2 },
		{ ...response(), extra: true },
		{ ...response(), class: "new-class" },
		{ ...response(), segments: [null] },
		{ ...response(), segments: [{ argv: [1], kind: "read", resolvedExecutable: "/usr/bin/printf" }] },
		{ ...response(), segments: [{ argv: ["/usr/bin/printf", "example"], kind: "write", resolvedExecutable: "/usr/bin/printf" }] },
		{ ...response(), segments: [{ argv: ["/usr/bin/printf", "example"], kind: "read", resolvedExecutable: "/usr/bin/false" }] },
		{ ...response(), segments: [{ argv: ["/usr/bin/false"], kind: "read", resolvedExecutable: "/usr/bin/printf" }] },
		{ ...response(), segments: [{ argv: ["/usr/bin/printf", "example"], kind: "read", resolvedExecutable: "printf" }] },
	]) {
		it(`rejects unsupported or mismatched response ${JSON.stringify(invalid)}`, () => {
			setBehavior({ output: invalid });
			expect(subject().approval({ command: "/usr/bin/printf example" })).toEqual(
				subject({ enabled: false }).approval({ command: "/usr/bin/printf example" }));
		});
	}

	it("rejects an allow response with no executable segments", () => {
		setBehavior({ output: response(), emptySegments: true });
		expect(subject().approval({ command: "/usr/bin/printf example" })).toEqual(
			subject({ enabled: false }).approval({ command: "/usr/bin/printf example" }));
	});

	it("falls back to a real final-command prompt when admission's checker allow is lost", async () => {
		const bash = subject();
		const input = { command: `cd ${dir} && /usr/bin/printf example` };
		expect(bash.approval(input)).toEqual({ tier: "write", policy: "allow" });
		setBehavior({ output: response("defer") });
		const approve = spyOn({ approve: async (_prompt: { full: string }) => "deny" as const }, "approve");
		const context = { settings: lastSession.settings, hasUI: true, ui: { approve, select: async () => undefined } } as unknown as AgentToolContext;
		await expect(bash.execute("lost-checker-allow", input, undefined, undefined, context)).rejects.toThrow("Tool call denied by user");
		expect(approve).toHaveBeenCalledTimes(1);
		expect(approve.mock.calls[0]?.[0]).toMatchObject({ full: expect.stringContaining("/usr/bin/printf example") });
		expect(calls().map(call => call.stdin)).toEqual(["/usr/bin/printf example", "/usr/bin/printf example"]);
	});

	it("enforces a final checker deny instead of executing an earlier allow", async () => {
		const bash = subject();
		const input = { command: "/usr/bin/printf example" };
		expect(bash.approval(input)).toEqual({ tier: "write", policy: "allow" });
		setBehavior({ output: response("deny", "policy") });
		await expect(bash.execute("final-deny", input)).rejects.toThrow("Blocked by command checker");
	});

	for (const command of [
		"/bin/cat <<'EOF' && \\\nbody\nEOF\n/usr/bin/printf example\n",
		"git worktree add ../checker-scratch feature/checker",
	]) {
		it(`checks the identical prepared command at admission and execution: ${command.split("\n")[0]}`, async () => {
			const checker = spyOn(checkerModule, "checkBashCommand")
				.mockReturnValueOnce({ verdict: "allow", class: "read" })
				.mockReturnValue({ verdict: "defer", class: "unknown" });
			try {
				const bash = subject({}, { "worktree.clone": true });
				expect(bash.approval({ command })).toEqual({ tier: "write", policy: "allow" });
				const approve = spyOn({ approve: async (_prompt: { full: string }) => "deny" as const }, "approve");
				const context = { settings: lastSession.settings, hasUI: true, ui: { approve, select: async () => undefined } } as unknown as AgentToolContext;
				await expect(bash.execute("prepared-input", { command }, undefined, undefined, context)).rejects.toThrow("Tool call denied by user");
				expect(checker.mock.calls).toHaveLength(2);
				expect(checker.mock.calls[0]?.slice(1, 3)).toEqual(checker.mock.calls[1]?.slice(1, 3));
				expect(checker.mock.calls[0]?.[1]).not.toBe(command);
				expect(approve).toHaveBeenCalledTimes(1);
			} finally { checker.mockRestore(); }
		});
	}

	for (const [command, argv, commandClass] of [
		["echo hello", ["echo", "hello"], "quoted-data"],
		["pwd", ["pwd"], "read"],
		["printf '%s' hello", ["printf", "%s", "hello"], "quoted-data"],
		["cat file", ["cat", "file"], "read"],
		["ls", ["ls"], "read"],
		["head file", ["head", "file"], "read"],
		["wc file", ["wc", "file"], "read"],
	] as const) {
		it(`transports and validates the exact native identity for ${command}`, () => {
			setBehavior({ output: response("allow", commandClass) });
			expect(subject().approval({ command })).toEqual({ tier: "write", policy: "allow" });
			expect(JSON.parse(calls()[0]!.argv.at(-1)!)).toEqual([{ argv: [...argv], resolvedExecutable: `omp-builtin:${argv[0]}` }]);
		});
	}

	it("rejects builtin markers that do not name the exact bare dispatched leaf", () => {
		for (const [command, argv, identity] of [
			["echo hello", ["echo", "hello"], "omp-builtin:pwd"],
			["/usr/bin/printf example", ["/usr/bin/printf", "example"], "omp-builtin:printf"],
			["/usr/bin/printf example", ["/usr/bin/printf", "example"], "omp-builtin:/usr/bin/printf"],
		] as const) {
			setBehavior({ output: { ...response(), segments: [{ argv, kind: "read", resolvedExecutable: identity }] } });
			expect(subject().approval({ command })).toEqual(subject({ enabled: false }).approval({ command }));
		}
	});

	it("keeps services, PTY and ACP terminal backends on today's verdict without executing the checker", () => {
		for (const input of [{ command: "cat file", name: "service" }, { command: "cat file", pty: true }]) {
			const actual = subject().approval(input);
			expect(actual).toEqual(subject({ enabled: false }).approval(input));
		}
		const bridged = subject();
		Object.assign(lastSession, { getClientBridge: () => ({ capabilities: { terminal: true } }) });
		expect(bridged.approval({ command: "cat file" })).toEqual(subject({ enabled: false }).approval({ command: "cat file" }));
		expect(calls()).toEqual([]);
		expect(bridged.approval({ command: "cat file", async: true })).toEqual({ tier: "write", policy: "allow" });
		expect(JSON.parse(calls()[0]!.argv.at(-1)!)).toEqual([{ argv: ["cat", "file"], resolvedExecutable: "omp-builtin:cat" }]);
	});
	it("only invokes the checker after a real native completion refresh, and invalidates on the next run", async () => {
		const bash = subject({}, { "bash.direnv": "off", "bashInterceptor.enabled": false }, true, false);
		expect(bash.approval({ command: "ls" })).toMatchObject({ policy: "prompt" });
		expect(calls()).toEqual([]);
		const result = await bash.execute("first-native-seed", { command: "printf '%s' ready" });
		expect(result.content[0]).toMatchObject({ type: "text", text: expect.stringContaining("ready") });
		const started = performance.now();
		while (getBashCmdcheckEnvironment(lastSession, dir).seedStatus === "pending" && performance.now() - started < 600) await Bun.sleep(5);
		const environment = getBashCmdcheckEnvironment(lastSession, dir);
		expect(environment).toMatchObject({ source: "shell", seedStatus: "ready", shellStateKnown: true });
		expect(environment.script).toContain("set +o xtrace");
		expect(environment.script).toContain("shopt -");
		expect(bash.approval({ command: "ls" })).toEqual({ tier: "write", policy: "allow" });
		const generation = environment.generation!;
		await bash.execute("private-xtrace", { command: "set -x" });
		const refreshed = performance.now();
		while (getBashCmdcheckEnvironment(lastSession, dir).seedStatus === "pending" && performance.now() - refreshed < 600) await Bun.sleep(5);
		expect(getBashCmdcheckEnvironment(lastSession, dir).generation).toBeGreaterThan(generation);
		expect(getBashCmdcheckEnvironment(lastSession, dir).shellStateKnown).toBe(false);
		const count = calls().length;
		expect(bash.approval({ command: "ls" })).toMatchObject({ policy: "prompt" });
		expect(calls()).toHaveLength(count);
	});

	for (const command of ["bash -c 'ls'", "sh -euo pipefail -c 'pwd'", "set -eu; cd sub; ls", "printf '%s' text | cut -c1 | tr a b | uniq -c | tail -n1", "command -v git; type ls; which git"]) {
		it(`passes proved native list leaves through the checker: ${command}`, () => {
			expect(subject().approval({ command })).toEqual({ tier: "write", policy: "allow" });
			expect(calls()).toHaveLength(1);
			const bindings: Array<{ resolvedExecutable: string }> = JSON.parse(calls()[0]!.argv.at(-1)!);
			expect(bindings.every(item => item.resolvedExecutable.startsWith("omp-builtin:"))).toBe(true);
		});
	}

	for (const command of ["bash -xc 'ls'", 'bash -c "$PROGRAM"', `bash -c 'sh -c "bash -c ls"'`, "/bin/bash -c 'ls'", 'for f in file; do cat "$f"; done', "if true; then ls; fi", "sort"]) {
		it(`keeps unproved controls and wrappers on today's engine: ${command}`, () => {
			expect(subject().approval({ command })).toEqual(subject({ enabled: false }).approval({ command }));
			expect(calls()).toEqual([]);
		});
	}

	it("checks global denies against raw, prepared and unwrapped command sources", () => {
		for (const match of ["bash *", "ls *"]) {
			const command = `cd ${dir} && bash -c 'ls file'`;
			expect(subject({}, { "bash.patterns": [{ match: "*", approval: "allow" }, { match, approval: "deny" }] }).approval({ command })).toMatchObject({ policy: "deny" });
		}
	});

	it("does not give a native identity to a mounted command that preempts the utility", () => {
		const checker = subject();
		Object.assign(lastSession, { isToolActive: () => true, toolCommands: { mountedNames: new Set(["ls"]) } });
		expect(checker.approval({ command: "ls" })).toMatchObject({ policy: "prompt" });
		expect(calls()).toEqual([]);
	});
	it("resolves SelfShell's fresh intrinsics without inheriting a parent's enable/alias/function state", () => {
		const bash = subject();
		recordBashCmdcheckEnvironment(lastSession, dir, { PATH: "/usr/bin:/bin" },
			SAFE_SHELL_STATE + "enable -n pwd\nalias ls='false'\n");
		expect(bash.approval({ command: "bash -c 'pwd; ls'" })).toEqual({ tier: "write", policy: "allow" });
		expect(JSON.parse(calls()[0]!.argv.at(-1)!)).toEqual([
			{ argv: ["pwd"], resolvedExecutable: "omp-builtin:pwd" },
			{ argv: ["ls"], resolvedExecutable: "omp-builtin:ls" },
		]);
	});

	it("preserves global denies through both wrapper levels and the original intermediate shell", () => {
		for (const match of ["sh *", "ls *"]) {
			const command = `bash -c 'sh -c "ls file"'`;
			expect(subject({}, { "bash.patterns": [{ match: "*", approval: "allow" }, { match, approval: "deny" }] }).approval({ command })).toMatchObject({ policy: "deny" });
		}
	});
});

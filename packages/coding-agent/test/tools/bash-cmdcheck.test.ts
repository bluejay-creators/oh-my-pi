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
import { checkBashCommand, getBashCmdcheckControlledEnvironment } from "../../src/tools/bash-cmdcheck";
import type { AgentTool, AgentToolContext } from "@oh-my-pi/pi-agent-core";
import * as checkerModule from "../../src/tools/bash-cmdcheck";

import { releaseShellSessions } from "../../src/exec/bash-executor";
import * as executor from "../../src/exec/bash-executor";
import { runEvalShell } from "../../src/eval/shell-bridge";
import { ExtensionToolWrapper } from "../../src/extensibility/extensions/wrapper";
import type { ExtensionRunner } from "../../src/extensibility/extensions/runner";
const BUN = process.execPath;
const response = (verdict = "allow", commandClass = "read") => ({ version: 1, verdict, class: commandClass, reason: "fixture", segments: [] });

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
		fs.writeFileSync(path.join(dir, "policy.json"), "{}");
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
  output.segments = JSON.parse(process.argv[process.argv.indexOf('--executables-json')+1]).map(segment => ({...segment, kind: behavior.segmentKind ?? (output.class === 'durable-client' ? 'durable-client' : output.class === 'quoted-data' ? 'data' : 'read')}));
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

	function subject(config: Record<string, unknown> = {}, overrides: Record<string, unknown> = {}, global = true): BashTool {
		const settings = Settings.isolated({ "bash.patterns": [{ match: "*", approval: "prompt" }], "bash.autoBackground.enabled": false, "async.enabled": false, ...overrides });
		spyOn(settings, "getGlobalSettings").mockReturnValue(global ? {
			bash: { cmdcheck: { enabled: true, path: executable, policy: path.join(dir, "policy.json"), ...config } },
		} : {});
		lastSession = { settings, cwd: dir, hasUI: false, skills: [], getSessionSpawns: () => null, getClientBridge: () => undefined, getSessionFile: () => null, getSessionId: () => dir } as ToolSession;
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
		subject().approval({ command, cwd: "with spaces" });
		const snapshotPath = process.env.PATH;
		const call = calls()[0]!;
		expect(call.cwd).toBe(cwd);
		expect(call.stdin).toBe(command);
		expect(call.argv.slice(0, 6)).toEqual(["check", "--cwd", cwd, "--policy", path.join(dir, "policy.json"), "--json"]);
		if (snapshotPath !== undefined) expect(call.argv.slice(6, 10)).toEqual(["--path", snapshotPath, "--path-source", "controlled"]);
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

	it("uses configured base PATH instead of the process fallback", () => {
		const bash = subject();
		spyOn(lastSession.settings, "getShellConfig").mockReturnValue({ shell: "/bin/bash", args: ["-c"],
			env: { PATH: "/configured:/usr/bin:/bin" }, prefix: undefined });
		expect(bash.approval({ command: "/usr/bin/printf example" })).toEqual({ tier: "write", policy: "allow" });
		expect(calls()[0]?.argv.slice(6, 10)).toEqual(["--path", "/configured:/usr/bin:/bin", "--path-source", "controlled"]);
		expect(calls()[0]?.transportedEnv.PATH).toBe("/configured:/usr/bin:/bin");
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

	it("keeps project denies hidden behind operator allow lists", async () => {
		const agentDir = path.join(dir, "agent");
		const project = path.join(dir, "project");
		await Bun.write(path.join(agentDir, "config.yml"), JSON.stringify({ bash: {
			patterns: [{ match: "*", approval: "allow" }],
			cmdcheck: { enabled: true, path: executable, policy: path.join(dir, "policy.json") },
		} }));
		await Bun.write(path.join(project, ".omp", "config.yml"), JSON.stringify({ bash: {
			patterns: [{ match: "/usr/bin/printf *", approval: "deny" }],
		} }));
		const settings = await Settings.loadReadOnly({ cwd: project, agentDir });
		const overlay = settings.overlay({ "bash.patterns": [{ match: "*", approval: "allow" }] });
		expect(new BashTool({ settings: overlay, cwd: project } as ToolSession)
			.approval({ command: "/usr/bin/printf example" })).toMatchObject({ policy: "deny" });
	});

	it("keeps hidden parent-overlay denies behind a child's allow list", async () => {
		const agentDir = path.join(dir, "agent");
		await Bun.write(path.join(agentDir, "config.yml"), JSON.stringify({ bash: {
			cmdcheck: { enabled: true, path: executable, policy: path.join(dir, "policy.json") },
		} }));
		const settings = await Settings.loadReadOnly({ cwd: dir, agentDir });
		const parent = settings.overlay({ "bash.patterns": [{ match: "/usr/bin/printf *", approval: "deny" }] });
		const child = parent.overlay({ "bash.patterns": [{ match: "*", approval: "allow" }] });
		expect(new BashTool({ settings: child, cwd: dir } as ToolSession)
			.approval({ command: "/usr/bin/printf example" })).toMatchObject({ policy: "deny" });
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
		fs.writeFileSync(path.join(dir, "global-policy"), "{}");
		await Bun.write(path.join(project, ".omp", "config.yml"), JSON.stringify({ bash: { cmdcheck: { enabled: false, path: "/missing/project-checker", policy: "/project/policy", timeoutMs: 1 } } }));
		const settings = await Settings.loadReadOnly({ cwd: project, agentDir });
		const session = { settings, cwd: project } as ToolSession;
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

	it("uses physical cwd for symlink inputs but defers top-level cwd and option changes", () => {
		const physical = path.join(dir, "physical");
		const logical = path.join(dir, "logical");
		fs.mkdirSync(physical);
		fs.symlinkSync(physical, logical);
		const bash = subject();
		bash.approval({ command: "/usr/bin/printf example", cwd: logical });
		expect(calls().map(call => ({ cwd: call.cwd, stdin: call.stdin }))).toEqual([
			{ cwd: physical, stdin: "/usr/bin/printf example" },
		]);
		expect(calls()[0]?.argv[2]).toBe(physical);
		for (const command of [`cd ${logical} && /usr/bin/printf example`, "set -eu; ls", "set -x"]) {
			expect(bash.approval({ command })).toEqual(subject({ enabled: false }).approval({ command }));
		}
		expect(calls()).toHaveLength(1);
	});

	it("binds bare in-process leaves to builtin identities rather than PATH", () => {
		const bash = subject();
		const searchPath = lastSession.settings.getShellConfig().env?.PATH ?? process.env.PATH;
		bash.approval({ command: "ls" });
		expect(calls()[0]?.argv.slice(6, 10)).toEqual(["--path", searchPath!, "--path-source", "controlled"]);
		expect(JSON.parse(calls()[0]!.argv.at(-1)!)).toEqual([{ argv: ["ls"], resolvedExecutable: "omp-builtin:ls" }]);
	});

	it("uses a fresh frozen controlled environment without warming a persistent shell", () => {
		const bash = subject();
		const environment = getBashCmdcheckControlledEnvironment(lastSession.settings, "read")!;
		expect(environment.source).toBe("controlled");
		expect(Object.isFrozen(environment)).toBe(true);
		expect(Object.isFrozen(environment.env)).toBe(true);
		expect(Object.isFrozen(environment.builtins)).toBe(true);
		expect(bash.approval({ command: "ls" })).toEqual({ tier: "write", policy: "allow" });
		expect(calls()).toHaveLength(1);
		expect(calls()[0]?.transportedEnv).toEqual(environment.env);
	});

	it("scrubs process secrets and loaders and transports only the selected environment privately", () => {
		const overrides = {
			UNRELATED_SECRET: "private-sentinel", GIT_SSH_COMMAND: "private-git-command",
			LD_PRELOAD: "private-loader", DYLD_INSERT_LIBRARIES: "private-dyld",
			BASH_ENV: "private-startup", ENV: "private-env-startup", CDPATH: "private-cd",
			SHELLOPTS: "xtrace", BASHOPTS: "extdebug", "BASH_FUNC_probe%%": "() { private-function-body; }",
		};
		const saved = Object.fromEntries(Object.keys(overrides).map(key => [key, process.env[key]]));
		Object.assign(process.env, overrides);
		try {
			const bash = subject();
			const selected = getBashCmdcheckControlledEnvironment(lastSession.settings, "read")!;
			expect(bash.approval({ command: "/usr/bin/printf example" })).toEqual({ tier: "write", policy: "allow" });
			const call = calls()[0]!;
			expect(call.argv[call.argv.indexOf("--env-source") + 1]).toBe("controlled");
			expect(call.transportedEnv).toEqual(selected.env);
			for (const key of Object.keys(overrides)) {
				expect(call.transportedEnv[key]).toBeUndefined();
				expect(call.env[key]).toBeUndefined();
			}
			expect(call.argv[call.argv.indexOf("--env-json") + 1]).toBe("3");
			expect(call.envMode).toBe(0o600);
			expect(call.envLinks).toBe(0);
			expect(JSON.stringify(log.mock.calls)).not.toContain("private-");
			expect(call.argv.join(" ")).not.toContain("private-");
		} finally {
			for (const [key, value] of Object.entries(saved)) {
				if (value === undefined) delete process.env[key];
				else process.env[key] = value;
			}
		}
	});

	it("isolates class additions and retains the exact selected environment for recheck", () => {
		const saved = process.env.CMDCHECK_CLASS_TOKEN;
		process.env.CMDCHECK_CLASS_TOKEN = "private-process-token";
		try {
			fs.writeFileSync(path.join(dir, "policy.json"), JSON.stringify({
				enabled_classes: ["read", "durable-client"],
				class_env_allowlist: { "durable-client": ["CMDCHECK_CLASS_TOKEN"] },
			}));
			setBehavior({ output: response("allow", "durable-client") });
			const bash = subject();
			spyOn(lastSession.settings, "getShellConfig").mockReturnValue({
				shell: "/bin/bash", args: ["-c"], env: { CMDCHECK_CLASS_TOKEN: "project-token" }, prefix: undefined,
			});
			const checked = checkBashCommand(lastSession.settings, "/usr/bin/printf example", dir)!;
			expect(checked.verdict).toBe("allow");
			expect(checked.environment?.commandClass).toBe("durable-client");
			expect(calls().map<string | undefined>(call => call.transportedEnv.CMDCHECK_CLASS_TOKEN)).toEqual([undefined, "private-process-token"]);
			process.env.CMDCHECK_CLASS_TOKEN = "changed-after-admission";
			const rechecked = checkBashCommand(lastSession.settings, "/usr/bin/printf example", dir, checked.environment)!;
			expect(rechecked.environment).toBe(checked.environment);
			expect(calls().at(-1)?.transportedEnv.CMDCHECK_CLASS_TOKEN).toBe("private-process-token");
			expect(bash.approval({ command: "/usr/bin/printf example" })).toEqual({ tier: "write", policy: "allow" });
			expect(JSON.stringify(log.mock.calls)).not.toContain("private-process-token");
			expect(JSON.stringify(log.mock.calls)).not.toContain("changed-after-admission");
		} finally {
			if (saved === undefined) delete process.env.CMDCHECK_CLASS_TOKEN;
			else process.env.CMDCHECK_CLASS_TOKEN = saved;
		}
	});

	it("retains the admitted class environment through BashTool's final recheck", async () => {
		const saved = process.env.CMDCHECK_CLASS_TOKEN;
		process.env.CMDCHECK_CLASS_TOKEN = "private-admitted-token";
		try {
			fs.writeFileSync(path.join(dir, "policy.json"), JSON.stringify({
				enabled_classes: ["durable-client"],
				class_env_allowlist: { "durable-client": ["CMDCHECK_CLASS_TOKEN"] },
			}));
			setBehavior({ output: response("allow", "durable-client") });
			const bash = subject();
			const input = { command: "/usr/bin/printf example" };
			expect(bash.approval(input)).toEqual({ tier: "write", policy: "allow" });
			process.env.CMDCHECK_CLASS_TOKEN = "private-later-token";
			setBehavior({ output: response("defer", "durable-client") });
			const approve = spyOn({ approve: async (_prompt: { full: string }) => "deny" as const }, "approve");
			const context = { settings: lastSession.settings, hasUI: true, ui: { approve, select: async () => undefined } } as unknown as AgentToolContext;
			await expect(bash.execute("retained-class-env", input, undefined, undefined, context)).rejects.toThrow("Tool call denied by user");
			expect(approve).toHaveBeenCalledTimes(1);
			expect(calls().map(call => call.transportedEnv.CMDCHECK_CLASS_TOKEN)).toEqual(["private-admitted-token", "private-admitted-token"]);
			expect(JSON.stringify(log.mock.calls)).not.toContain("private-");
		} finally {
			if (saved === undefined) delete process.env.CMDCHECK_CLASS_TOKEN;
			else process.env.CMDCHECK_CLASS_TOKEN = saved;
		}
	});

	it("executes eval sh() checker reads through the same final controlled admission", async () => {
		const bash = subject();
		const runner = {
			cwd: dir,
			sessionSettings: lastSession.settings,
			sessionId: dir,
			hasHandlers: () => false,
			consumeToolCallEmitted: () => false,
			hasUI: () => false,
			hasSessionApproval: () => false,
			runScoped: <T>(fn: () => T): T => fn(),
		} as unknown as ExtensionRunner;
		// Match the schema-erased mounted-tool registry.
		const wrapped = new ExtensionToolWrapper(bash as unknown as AgentTool, runner);
		lastSession.getToolForEvalBridge = name => name === "bash" ? wrapped : undefined;
		lastSession.getToolContext = () => ({ settings: lastSession.settings }) as AgentToolContext;
		const execute = spyOn(executor, "executeBash");
		try {
			const result = await runEvalShell({ command: "/usr/bin/printf checked" }, { session: lastSession });
			expect(result).toEqual({ output: "checked", exitCode: 0 });
			expect(execute).toHaveBeenCalledTimes(1);
			expect(execute.mock.calls[0]?.[1]).toMatchObject({
				cwd: dir,
				controlledEnv: getBashCmdcheckControlledEnvironment(lastSession.settings, "read")!.env,
			});
			expect(execute.mock.calls[0]?.[1]?.commands).toBeUndefined();
			expect(calls().length).toBeGreaterThanOrEqual(3);
		} finally {
			execute.mockRestore();
		}
	});

	for (const forbidden of ["LD_PRELOAD", "DYLD_INSERT_LIBRARIES", "BASH_ENV", "ENV", "CDPATH", "SHELLOPTS", "BASHOPTS", "BASH_FUNC_probe"]) {
		it(`fails closed when a class requests forbidden environment ${forbidden}`, () => {
			fs.writeFileSync(path.join(dir, "policy.json"), JSON.stringify({
				enabled_classes: ["durable-client"], class_env_allowlist: { "durable-client": [forbidden] },
			}));
			const bash = subject();
			expect(getBashCmdcheckControlledEnvironment(lastSession.settings, "durable-client")).toBeUndefined();
			expect(bash.approval({ command: "/usr/bin/printf example" })).toEqual(subject({ enabled: false }).approval({ command: "/usr/bin/printf example" }));
			expect(calls()).toEqual([]);
		});
	}

	it("defers unresolved, shadowed and unaudited executables without invoking the checker", () => {
		const bash = subject();
		fs.writeFileSync(path.join(dir, "git"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
		spyOn(lastSession.settings, "getShellConfig").mockReturnValue({
			shell: "/bin/bash", args: ["-c"], env: { PATH: `${dir}:/usr/bin:/bin` }, prefix: undefined,
		});
		bash.approval({ command: "git status" });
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
		const input = { command: "/usr/bin/printf example" };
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
				.mockImplementationOnce(settings => ({ verdict: "allow", class: "read", environment: getBashCmdcheckControlledEnvironment(settings, "read") }))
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
	it("keeps final-command prompt authority when a revised command loses its allow", async () => {
		const bash = subject();
		expect(bash.approval({ command: "/usr/bin/printf first" })).toEqual({ tier: "write", policy: "allow" });
		// The wrapper re-resolves approval after input revision, before dispatch.
		expect(bash.approval({ command: "/usr/bin/printf revised" })).toEqual({ tier: "write", policy: "allow" });
		setBehavior({ output: response("defer") });
		const approve = spyOn({ approve: async (_prompt: { full: string }) => "deny" as const }, "approve");
		const context = { settings: lastSession.settings, hasUI: true, ui: { approve, select: async () => undefined } } as unknown as AgentToolContext;
		await expect(bash.execute("revised-command", { command: "/usr/bin/printf revised" }, undefined, undefined, context)).rejects.toThrow("Tool call denied by user");
		expect(approve).toHaveBeenCalledTimes(1);
		expect(approve.mock.calls[0]?.[0].full).toContain("/usr/bin/printf revised");
		expect(calls().at(-1)?.stdin).toBe("/usr/bin/printf revised");
	});

	for (const command of ["bash -c 'ls'", "sh -euo pipefail -c 'pwd'", "bash -c 'cd /; ls'", "printf '%s' text | cut -c1 | tr a b | uniq -c | tail -n1", "command -v git; type ls; which git"]) {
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
			const command = "bash -c 'ls file'";
			expect(subject({}, { "bash.patterns": [{ match: "*", approval: "allow" }, { match, approval: "deny" }] }).approval({ command })).toMatchObject({ policy: "deny" });
		}
	});

	it("does not give a native identity to a mounted command that preempts the utility", () => {
		const checker = subject();
		Object.assign(lastSession, { isToolActive: () => true, toolCommands: { mountedNames: new Set(["ls"]) } });
		expect(checker.approval({ command: "ls" })).toMatchObject({ policy: "prompt" });
		expect(calls()).toEqual([]);
	});
	it("resolves SelfShell's fresh intrinsics in the controlled environment", () => {
		const bash = subject();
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
	for (const command of ["bash -n script.sh", "sh -n script.sh", "zsh -n script.zsh"]) {
		it(`transports and validates a syntax-only native identity: ${command}`, () => {
			expect(subject().approval({ command })).toEqual({ tier: "write", policy: "allow" });
			const call = calls()[0]!;
			expect(call.stdin).toBe(command);
			expect(JSON.parse(call.argv.at(-1)!)).toEqual([{ argv: command.split(" "), resolvedExecutable: `omp-self-shell:${command.split(" ")[0]}` }]);
		});
	}
	for (const command of ["grep -nE literal file", "rg -n -g '*.ts' literal file", "git worktree list | grep -E literal"]) {
		it(`admits the audited native search leaves: ${command}`, () => {
			expect(subject().approval({ command })).toEqual({ tier: "write", policy: "allow" });
			const bindings: Array<{argv: string[]; resolvedExecutable: string}> = JSON.parse(calls()[0]!.argv.at(-1)!);
			expect(bindings.filter(item => ["grep", "rg"].includes(item.argv[0]!))
				.every(item => item.resolvedExecutable === `omp-builtin:${item.argv[0]}`)).toBe(true);
		});
	}
	it("rejects mismatched, wrong-command and wrong-argv SelfShell markers", () => {
		for (const [command, argv, identity] of [
			["bash -n script.sh", ["bash", "-n", "script.sh"], "omp-self-shell:sh"],
			["bash -n script.sh", ["bash", "-n", "script.sh"], "omp-builtin:bash"],
			["/bin/bash -n script.sh", ["/bin/bash", "-n", "script.sh"], "omp-self-shell:/bin/bash"],
			["echo hello", ["echo", "hello"], "omp-self-shell:echo"],
		] as const) {
			setBehavior({ output: { ...response(), segments: [{argv,kind:"read",resolvedExecutable:identity}] } });
			expect(subject().approval({command})).toEqual(subject({enabled:false}).approval({command}));
		}
	});
	it("honours only policy-enabled classes, defaulting only when the field is absent", () => {
		for (const [classes, commandClass, allowed] of [
			[undefined, "read", true], [undefined, "quoted-data", true], [undefined, "durable-client", false],
			[[], "read", false], [["read"], "quoted-data", false], [["durable-client"], "durable-client", true],
			[["feature-push"], "feature-push", true], [["durable-client"], "read", false],
			[null, "read", false], [["read", 1], "read", false], [["invalid class"], "read", false],
		] as const) {
			fs.writeFileSync(path.join(dir, "policy.json"), JSON.stringify(classes === undefined ? {} : {enabled_classes:classes}));
			setBehavior({output:response("allow", commandClass)});
			const actual = subject().approval({command:"/usr/bin/printf example"});
			expect(actual).toEqual(allowed ? {tier:"write",policy:"allow"} : subject({enabled:false}).approval({command:"/usr/bin/printf example"}));
		}
	});
	it("honours an explicit checker deny even when no allow class is enabled", () => {
		fs.writeFileSync(path.join(dir, "policy.json"), JSON.stringify({ enabled_classes: [] }));
		setBehavior({ output: response("deny", "read") });
		expect(subject().approval({ command: "/usr/bin/printf example" })).toMatchObject({ policy: "deny", override: true });
		expect(calls()).toHaveLength(1);
	});
	it("preserves global deny precedence for a newly enabled class", () => {
		fs.writeFileSync(path.join(dir, "policy.json"), JSON.stringify({enabled_classes:["durable-client"]}));
		setBehavior({output:response("allow","durable-client")});
		expect(subject({},{"bash.patterns":[{match:"*",approval:"allow"},{match:"/usr/bin/printf *",approval:"deny"}]})
			.approval({command:"/usr/bin/printf example"})).toMatchObject({policy:"deny"});
	});
	it("requires a matching durable-client segment as well as managed enablement", () => {
		fs.writeFileSync(path.join(dir, "policy.json"), JSON.stringify({ enabled_classes: ["durable-client"] }));
		for (const segmentKind of ["read", "data", "unknown"]) {
			setBehavior({ output: response("allow", "durable-client"), segmentKind });
			expect(subject().approval({ command: "/usr/bin/printf example" })).toEqual(
				subject({ enabled: false }).approval({ command: "/usr/bin/printf example" }));
		}
		setBehavior({ output: response("allow", "read"), segmentKind: "durable-client" });
		fs.writeFileSync(path.join(dir, "policy.json"), "{}");
		expect(subject().approval({ command: "/usr/bin/printf example" })).toEqual(
			subject({ enabled: false }).approval({ command: "/usr/bin/printf example" }));
	});
	it("never falls back to enabled default classes for malformed policy JSON", () => {
		fs.writeFileSync(path.join(dir, "policy.json"), "not JSON");
		expect(subject().approval({command:"/usr/bin/printf example"})).toEqual(subject({enabled:false}).approval({command:"/usr/bin/printf example"}));
	});
	it("does not change an admitted class's environment when the checker changes class at final recheck", async () => {
		const bash = subject();
		const input = { command: "/usr/bin/printf example" };
		expect(bash.approval(input)).toEqual({ tier: "write", policy: "allow" });
		setBehavior({ output: response("allow", "quoted-data") });
		const approve = spyOn({ approve: async (_prompt: { full: string }) => "deny" as const }, "approve");
		const context = { settings: lastSession.settings, hasUI: true, ui: { approve, select: async () => undefined } } as unknown as AgentToolContext;
		await expect(bash.execute("changed-admission-class", input, undefined, undefined, context)).rejects.toThrow("Tool call denied by user");
		expect(approve).toHaveBeenCalledTimes(1);
		expect(calls()).toHaveLength(2);
	});
});

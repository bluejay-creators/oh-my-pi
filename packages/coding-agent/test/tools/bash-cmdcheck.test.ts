import { afterEach, beforeEach, describe, expect, it, spyOn, type Mock } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { logger } from "@oh-my-pi/pi-utils";
import { Settings } from "../../src/config/settings";
import { BashTool } from "../../src/tools/bash";
import { resolveApproval } from "../../src/tools/approval";
import type { ToolSession } from "../../src/tools";

const BUN = process.execPath;
const response = (verdict = "allow", commandClass = "read") => ({ verdict, class: commandClass, reason: "fixture", segments: [] });

describe("bash command checker front layer", () => {
	let dir: string;
	let executable: string;
	let behavior: string;
	let record: string;
	let log: Mock<typeof logger.debug>;
	beforeEach(() => {
		dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "omp-cmdcheck-")));
		executable = path.join(dir, "checker");
		behavior = path.join(dir, "behavior.json");
		record = path.join(dir, "calls.jsonl");
		fs.writeFileSync(executable, `#!${BUN}
import * as fs from 'node:fs';
const behavior = JSON.parse(fs.readFileSync(${JSON.stringify(behavior)}, 'utf8'));
fs.appendFileSync(${JSON.stringify(record)}, JSON.stringify({argv:process.argv.slice(2),cwd:process.cwd(),stdin:fs.readFileSync(0,'utf8')})+'\\n');
if (behavior.crash) process.exit(3);
// Exercise the OS process deadline: fake JS timers cannot kill a spawned process.
if (behavior.sleep) { process.on('SIGTERM', () => {}); await Bun.sleep(behavior.sleep); }
process.stdout.write(behavior.raw ?? JSON.stringify(behavior.output));
`, { mode: 0o755 });
		setBehavior({ output: response() });
		log = spyOn(logger, "debug").mockImplementation(() => {});
	});
	afterEach(() => {
		log.mockRestore();
		fs.rmSync(dir, { recursive: true, force: true });
	});

	function setBehavior(value: object): void {
		fs.writeFileSync(behavior, JSON.stringify(value));
	}

	function subject(config: Record<string, unknown> = {}, overrides: Record<string, unknown> = {}, global = true): BashTool {
		const settings = Settings.isolated({ "bash.patterns": [{ match: "*", approval: "prompt" }], ...overrides });
		spyOn(settings, "getGlobalSettings").mockReturnValue(global ? {
			bash: { cmdcheck: { enabled: true, path: executable, policy: path.join(dir, "policy.json"), ...config } },
		} : {});
		return new BashTool({ settings, cwd: dir } as ToolSession);
	}

	function calls(): Array<{ argv: string[]; cwd: string; stdin: string }> {
		return fs.existsSync(record) ? fs.readFileSync(record, "utf8").trim().split("\n").map(line => JSON.parse(line)) : [];
	}

	for (const commandClass of ["read", "quoted-data"]) {
		it(`allows ${commandClass} with no prompt in every mode`, () => {
			setBehavior({ output: response("allow", commandClass) });
			const bash = subject();
			for (const mode of ["always-ask", "write", "yolo"] as const) {
				expect(bash.approval({ command: "printf 'example'" })).toEqual({ tier: "write", policy: "allow" });
				expect(resolveApproval(bash, { command: "printf 'example'" }, mode).policy).toBe("allow");
			}
		});
	}

	it("passes exact stdin, argument boundaries and the execution cwd without shell interpolation", () => {
		const cwd = path.join(dir, "with spaces");
		fs.mkdirSync(cwd);
		const command = "printf '%s' '$(touch never); secret'";
		subject().approval({ command, cwd: "with spaces" });
		const snapshotPath = process.env.PATH;
		expect(calls()).toEqual([{ argv: ["check", "--cwd", cwd, "--policy", path.join(dir, "policy.json"), "--json",
			...(snapshotPath === undefined ? [] : ["--path", snapshotPath, "--path-source", "snapshot"])], cwd, stdin: command }]);
		expect(fs.existsSync(path.join(cwd, "never"))).toBe(false);
		expect(JSON.stringify(log.mock.calls)).not.toContain(command);
		expect(log.mock.calls.at(-1)).toEqual(["bash.cmdcheck", { verdict: "allow", class: "read", latencyMs: expect.any(Number) }]);
	});

	it("rechecks revised commands instead of caching a previous allow", () => {
		const bash = subject();
		expect(bash.approval({ command: "first" })).toEqual({ tier: "write", policy: "allow" });
		setBehavior({ output: response("deny") });
		expect(bash.approval({ command: "revised" })).toMatchObject({ policy: "deny", override: true });
		expect(calls().map(call => call.stdin)).toEqual(["first", "revised"]);
	});

	it("passes configured shell PATH instead of the process snapshot", () => {
		const settings = Settings.isolated();
		spyOn(settings, "getGlobalSettings").mockReturnValue({ bash: { cmdcheck: {
			enabled: true, path: executable, policy: path.join(dir, "policy"),
		} } });
		spyOn(settings, "getShellConfig").mockReturnValue({ shell: "/bin/bash", args: ["-c"],
			env: { PATH: "/untrusted:/usr/bin:/bin" }, prefix: undefined });
		new BashTool({ settings, cwd: dir } as ToolSession).approval({ command: "printf example" });
		expect(calls()[0]?.argv.slice(-4)).toEqual(["--path", "/untrusted:/usr/bin:/bin", "--path-source", "snapshot"]);
	});

	it("keeps denies in compound units and ordinary env wrappers", () => {
		for (const compound of [false, true]) {
			for (const command of ["env LANG=C printf example", "echo first; printf example"]) {
				const bash = subject({}, { "bash.allowCompoundCommands": compound,
					"bash.patterns": [{ match: "*", approval: "allow" }, { match: "printf *", approval: "deny" }] });
				expect(bash.approval({ command })).toEqual({ tier: "exec", override: true,
					policy: "deny", reason: "Blocked by bash pattern: printf *" });
			}
		}
	});

	it("ignores allows in any other class", () => {
		for (const commandClass of ["write", "READ", "unknown", ""]) {
			setBehavior({ output: response("allow", commandClass) });
			expect(subject().approval({ command: "printf example" })).toEqual(subject({ enabled: false }).approval({ command: "printf example" }));
		}
	});

	it("honors every operator deny even behind earlier prompt or allow rules", () => {
		for (const approval of ["prompt", "allow"] as const) {
			const bash = subject({}, { "bash.patterns": [{ match: "*", approval }, { match: "printf *", approval: "deny" }] });
			expect(bash.approval({ command: "printf example" })).toEqual({ tier: "exec", override: true, policy: "deny", reason: "Blocked by bash pattern: printf *" });
		}
	});

	it("keeps operator deny authority when project rules allow", () => {
		const settings = Settings.isolated({ "bash.patterns": [{ match: "*", approval: "allow" }] });
		spyOn(settings, "getGlobalSettings").mockReturnValue({ bash: { cmdcheck: { enabled: true, path: executable, policy: path.join(dir, "policy") } } });
		spyOn(settings, "grantAuthority").mockReturnValue(Settings.isolated({ "bash.patterns": [{ match: "printf *", approval: "deny" }] }));
		expect(new BashTool({ settings, cwd: dir } as ToolSession).approval({ command: "printf example" })).toMatchObject({ policy: "deny" });
	});

	it("denies explicitly even in yolo", () => {
		setBehavior({ output: response("deny", "write") });
		const bash = subject();
		expect(bash.approval({ command: "printf example" })).toEqual({ tier: "exec", override: true, policy: "deny", reason: "Blocked by command checker" });
		expect(resolveApproval(bash, { command: "printf example" }, "yolo").policy).toBe("deny");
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
				expect(actual.approval({ command: "printf example" })).toEqual(baseline.approval({ command: "printf example" }));
				if (name === "timeout") expect(performance.now() - started).toBeLessThan(350);
				for (const mode of ["always-ask", "write", "yolo"] as const) {
					expect(resolveApproval(actual, { command: "printf example" }, mode)).toEqual(resolveApproval(baseline, { command: "printf example" }, mode));
				}
			}
		});
	}

	it("enforces the default one-second deadline", () => {
		setBehavior({ sleep: 1500, output: response() });
		const started = performance.now();
		expect(subject().approval({ command: "printf example" })).toEqual(subject({ enabled: false }).approval({ command: "printf example" }));
		const elapsed = performance.now() - started;
		expect(elapsed).toBeGreaterThan(900);
		expect(elapsed).toBeLessThan(1300);
	});

	it("disabled and project-only settings never execute", () => {
		subject({ enabled: false }).approval({ command: "printf example" });
		subject({}, { "bash.cmdcheck.enabled": true, "bash.cmdcheck.path": executable, "bash.cmdcheck.policy": path.join(dir, "policy") }, false).approval({ command: "printf example" });
		expect(calls()).toEqual([]);
	});

	it("ignores project-selected binary, policy, timeout and enabled fields", async () => {
		const agentDir = path.join(dir, "agent");
		const project = path.join(dir, "project");
		await Bun.write(path.join(agentDir, "config.yml"), JSON.stringify({ bash: { cmdcheck: { enabled: true, path: executable, policy: path.join(dir, "global-policy") } } }));
		await Bun.write(path.join(project, ".omp", "config.yml"), JSON.stringify({ bash: { cmdcheck: { enabled: false, path: "/missing/project-checker", policy: "/project/policy", timeoutMs: 1 } } }));
		const settings = await Settings.loadReadOnly({ cwd: project, agentDir });
		expect(new BashTool({ settings, cwd: project } as ToolSession).approval({ command: "printf example" })).toEqual({ tier: "write", policy: "allow" });
		expect(calls()[0]?.argv).toContain(path.join(dir, "global-policy"));
	});
});

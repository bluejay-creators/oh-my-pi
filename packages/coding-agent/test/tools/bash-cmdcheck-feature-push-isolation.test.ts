import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { Shell } from "@oh-my-pi/pi-natives";
import { proveCmdcheckFeaturePush, type CmdcheckFeaturePushPlan, type GitApprovalCommand } from "../../src/tools/bash-git-feature-push";
import { buildIsolatedFeaturePushCommand, resolveFeaturePushExecutionTools } from "../../src/tools/bash-cmdcheck-feature-push";
import { lexShellCommand } from "../../src/tools/shell-tokenize";

const git = fs.realpathSync(Bun.which("git")!);
const branch = "agents/feature";
const gh = fs.realpathSync(Bun.which("gh")!);

describe("isolated feature-push dispatch", () => {
	let root: string;
	let source: string;
	let target: string;
	let targetUrl: string;
	let evil: string;
	let env: Record<string, string>;
	let request: GitApprovalCommand;
	function run(...args: string[]) {
		const result = Bun.spawnSync([git, ...args], { cwd: source, env, stdout: "pipe", stderr: "pipe" });
		if (result.exitCode !== 0) throw new Error(result.stderr.toString());
		return result.stdout.toString().trim();
	}
	function plan(...args: string[]): CmdcheckFeaturePushPlan {
		request.argv = ["git", "push", ...args];
		const proven = proveCmdcheckFeaturePush(request, ["bluejay-creators"], []);
		if (!proven) throw new Error("Expected a real-repository GitHub proof");
		// Production proof forbids local transports. Substitute a real local bare endpoint only
		// at the dispatcher test seam, so no test contacts GitHub or mocks the Git subprocess.
		return { ...proven, argv: [...proven.argv.slice(0, -2), targetUrl, proven.argv.at(-1)!] };
	}
	async function dispatch(proven: CmdcheckFeaturePushPlan) {
		const tools = resolveFeaturePushExecutionTools(env, source, gh);
		if (!tools) throw new Error("Missing trusted mktemp/rm");
		const shell = new Shell({ sessionEnv: env, inheritEnv: false });
		let output = "";
		const result = await shell.run({ command: buildIsolatedFeaturePushCommand(proven, tools), cwd: source, env, timeoutMs: 5000 },
			(error, chunk) => { if (error) throw error; output += chunk; });
		const isolated = /^cmdcheck feature-push isolated view: (.+)$/mu.exec(output)?.[1];
		expect(isolated).toBeDefined();
		expect(fs.existsSync(isolated!)).toBe(false);
		return { result, output };
	}
	beforeEach(() => {
		root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "omp-push-isolation-")));
		source = path.join(root, "source");
		target = path.join(root, "proved.git");
		targetUrl = pathToFileURL(target).href;
		evil = path.join(root, "redirected.git");
		fs.mkdirSync(source);
		env = { PATH: process.env.PATH!, HOME: root, GIT_TERMINAL_PROMPT: "0" };
		run("init", "--bare", target);
		run("init", "--bare", evil);
		run("init", "-b", branch);
		run("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "--allow-empty", "-m", "fixture");
		run("remote", "add", "origin", "https://github.com/bluejay-creators/proof.git");
		run("config", `branch.${branch}.remote`, "origin");
		run("config", `branch.${branch}.merge`, `refs/heads/${branch}`);
		request = { argv: [], configArgv: [], executable: git, directory: source, environment: env, searchPath: env.PATH,
			configOverride: false, repositoryOverride: false, pathUncertain: false, unknown: false };
	});
	afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

	it("ignores local/global rewrites and operand-named remote aliases added after proof", async () => {
		const proven = plan("origin", branch);
		run("config", `url.${evil}.insteadOf`, targetUrl);
		run("config", `remote.${targetUrl}.url`, evil);
		run("config", "--global", `url.${evil}.insteadOf`, targetUrl);
		expect(run("remote", "get-url", "--push", targetUrl)).toBe(evil);
		const { result, output } = await dispatch(proven);
		expect(result.exitCode).toBe(0);
		expect(run("--git-dir", target, "rev-parse", `refs/heads/${branch}`)).toBe(run("rev-parse", "HEAD"));
		expect(Bun.spawnSync([git, "--git-dir", evil, "show-ref", "--verify", "--quiet", `refs/heads/${branch}`], { env }).exitCode).toBe(1);
		expect(output).toContain("GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null");
	});
	it("uses an explicit OID lease without any tracking refs in the temporary view", async () => {
		const previous = run("rev-parse", "HEAD");
		run("push", target, `HEAD:refs/heads/${branch}`);
		run("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "--allow-empty", "-m", "next");
		const proven = plan(`--force-with-lease=${branch}:${previous}`, "origin", branch);
		expect(Bun.spawnSync([git, "show-ref", "--verify", "--quiet", `refs/remotes/origin/${branch}`], { cwd: source, env }).exitCode).toBe(1);
		const { result } = await dispatch(proven);
		expect(result.exitCode).toBe(0);
		expect(run("--git-dir", target, "rev-parse", `refs/heads/${branch}`)).toBe(run("rev-parse", "HEAD"));
	});
	for (const upstream of [false, true]) {
		it(`writes original upstream configuration only when requested: ${upstream}`, async () => {
			const proven = plan(...(upstream ? ["-u", "origin", branch] : ["origin", branch]));
			run("config", "--unset", `branch.${branch}.remote`);
			run("config", "--unset", `branch.${branch}.merge`);
			const { result } = await dispatch(proven);
			expect(result.exitCode).toBe(0);
			if (upstream) {
				expect(run("config", "--local", "--get", `branch.${branch}.remote`)).toBe("origin");
				expect(run("config", "--local", "--get", `branch.${branch}.merge`)).toBe(`refs/heads/${branch}`);
			} else {
				expect(Bun.spawnSync([git, "config", "--local", "--get", `branch.${branch}.remote`], { cwd: source, env }).exitCode).toBe(1);
			}
		});
	}
	it("cleans the temporary view and does not set upstream after a failed push", async () => {
		const proven = plan("-u", "origin", branch);
		run("config", "--unset", `branch.${branch}.remote`);
		run("config", "--unset", `branch.${branch}.merge`);
		fs.rmSync(target, { recursive: true, force: true });
		const { result } = await dispatch(proven);
		expect(result.exitCode).not.toBe(0);
		expect(Bun.spawnSync([git, "config", "--local", "--get", `branch.${branch}.remote`], { cwd: source, env }).exitCode).toBe(1);
		expect(Bun.spawnSync([git, "show-ref", "--verify", "--quiet", `refs/remotes/origin/${branch}`], { cwd: source, env }).exitCode).toBe(1);
	});
	it("updates origin tracking after success so the next implicit lease is pinned correctly", async () => {
		const first = run("rev-parse", "HEAD");
		expect((await dispatch(plan("origin", branch))).result.exitCode).toBe(0);
		expect(run("rev-parse", `refs/remotes/origin/${branch}`)).toBe(first);
		run("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "--allow-empty", "-m", "next");
		const leased = plan("--force-with-lease", "origin", branch);
		expect(leased.argv).toContain(`--force-with-lease=refs/heads/${branch}:${first}`);
		expect((await dispatch(leased)).result.exitCode).toBe(0);
		const pushed = run("rev-parse", "HEAD");
		expect(run("--git-dir", target, "rev-parse", `refs/heads/${branch}`)).toBe(pushed);
		expect(run("rev-parse", `refs/remotes/origin/${branch}`)).toBe(pushed);
	});
	it("passes only the realpath trusted gh helper with fixed auth argv", () => {
		const tools = resolveFeaturePushExecutionTools(env, source, gh);
		const helper = tools?.credentialHelper;
		if (!tools || !helper) throw new Error("Missing immutable gh helper");
		expect(helper).toStartWith("/nix/store/");
		expect(fs.realpathSync(helper)).toBe(helper);
		const command = buildIsolatedFeaturePushCommand(plan("origin", branch), tools);
		const words = lexShellCommand(command).flatMap(token => token.kind === "word" ? [token.value] : []);
		expect(words.filter(word => word.startsWith("credential.helper=") && word !== "credential.helper=")).toEqual([
			`credential.helper=!'${helper}' auth git-credential`,
		]);
		expect(command).not.toContain("GH_TOKEN");
	});
});

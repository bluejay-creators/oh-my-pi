import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { proveCmdcheckFeaturePush, type GitApprovalCommand } from "../../src/tools/bash-git-feature-push";

const executable = fs.realpathSync(Bun.which("git")!);
const branch = "agents/feature";
const url = "https://github.com/bluejay-creators/proof.git";

describe("pinned feature-push Git proof", () => {
	let directory: string;
	let environment: Record<string, string>;
	let git: GitApprovalCommand;
	function run(...argv: string[]) {
		const result = Bun.spawnSync([executable, ...argv], { cwd: directory, env: environment, stdout: "pipe", stderr: "pipe" });
		if (result.exitCode !== 0) throw new Error(result.stderr.toString());
		return result.stdout.toString().trim();
	}
	function prove(...args: string[]) {
		git.argv = ["git", "push", ...args];
		return proveCmdcheckFeaturePush(git, ["bluejay-creators"], []);
	}
	beforeEach(() => {
		directory = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "omp-pinned-git-")));
		environment = { PATH: process.env.PATH!, HOME: directory };
		run("init", "-b", branch);
		run("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "--allow-empty", "-m", "fixture");
		run("remote", "add", "origin", url);
		run("config", `branch.${branch}.remote`, "origin");
		run("config", `branch.${branch}.merge`, `refs/heads/${branch}`);
		git = { argv: [], configArgv: [], executable, directory, environment, searchPath: environment.PATH,
			configOverride: false, repositoryOverride: false, pathUncertain: false, unknown: false };
	});
	afterEach(() => fs.rmSync(directory, { recursive: true, force: true }));

	for (const args of [[], ["origin", branch], ["origin", `HEAD:${branch}`], ["-u", "origin", branch],
		["--set-upstream", "origin", branch], ["--force-with-lease"], ["--force-with-lease", "origin", branch],
		[`--force-with-lease=${branch}`, "origin", branch], [`--force-with-lease=${branch}:HEAD`, "origin", branch]]) {
		it(`constructs a pinned non-recursive plan for ${JSON.stringify(args)}`, () => {
			const plan = prove(...args);
			expect(plan?.argv.slice(0, 3)).toEqual([executable, "push", "--no-recurse-submodules"]);
			expect(plan?.argv.slice(-2)).toEqual([url, `${run("rev-parse", "HEAD")}:refs/heads/${branch}`]);
		});
	}
	it("captures the tracking OID as the explicit lease expectation", () => {
		const oid = run("rev-parse", "HEAD");
		run("update-ref", `refs/remotes/origin/${branch}`, oid);
		expect(prove("--force-with-lease", "origin", branch)?.argv).toContain(`--force-with-lease=refs/heads/${branch}:${oid}`);
	});
	it("uses an empty lease only for proven absent tracking refs or explicit absence", () => {
		expect(prove("--force-with-lease")?.argv).toContain(`--force-with-lease=refs/heads/${branch}:`);
		expect(prove(`--force-with-lease=${branch}:`, "origin", branch)?.argv).toContain(`--force-with-lease=refs/heads/${branch}:`);
	});
	it("captures upstream configuration only when explicitly requested", () => {
		expect(prove("origin", branch)?.upstream).toBeUndefined();
		expect(prove("-u", "origin", branch)?.upstream).toEqual({ branch, destination: `refs/heads/${branch}` });
	});
	for (const key of ["remote.origin.receivepack", "push.pushOption", "remote.origin.push", "remote.pushDefault", `branch.${branch}.pushRemote`]) {
		it(`defers ${key}`, () => {
			run("config", key, "other");
			expect(prove("origin", branch)).toBeUndefined();
		});
	}
	for (const target of ["/tmp/local.git", "file:///tmp/local.git", "ext::custom", "https://github.com/other/repo.git", "https://example.invalid/bluejay-creators/repo.git"]) {
		it(`defers untrusted transport/owner ${target}`, () => {
			run("remote", "set-url", "origin", target);
			expect(prove("origin", branch)).toBeUndefined();
		});
	}
	for (const target of ["git@github.com:bluejay-creators/proof.git", "ssh://git@github.com/bluejay-creators/proof.git"]) {
		it(`defers SSH transport ${target}`, () => {
			run("remote", "set-url", "origin", target);
			expect(prove("origin", branch)).toBeUndefined();
		});
	}
	for (const variable of ["insteadOf", "pushInsteadOf"]) {
		it(`computes trusted ${variable} exactly as Git does`, () => {
			run("remote", "set-url", "origin", "fixture:proof.git");
			run("config", `url.https://github.com/bluejay-creators/.${variable}`, "fixture:");
			expect(prove("origin", branch)?.argv.at(-2)).toBe(run("remote", "get-url", "--push", "origin"));
		});
	}
	it("uses explicit pushurl instead of pushInsteadOf", () => {
		run("remote", "set-url", "origin", "fixture:proof.git");
		run("config", "url.https://github.com/other/.pushInsteadOf", "fixture:");
		run("config", "remote.origin.pushurl", url);
		expect(prove("origin", branch)?.argv.at(-2)).toBe(url);
	});
	it("defers a second-stage URL rewrite", () => {
		run("remote", "set-url", "origin", "fixture:proof.git");
		run("config", "url.https://github.com/bluejay-creators/.insteadOf", "fixture:");
		run("config", "url.https://github.com/other/.insteadOf", "https://github.com/bluejay-creators/");
		expect(prove("origin", branch)).toBeUndefined();
	});
	it("retains the source and URL after repository mutation", () => {
		const oid = run("rev-parse", "HEAD");
		const plan = prove("origin", branch);
		run("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "--allow-empty", "-m", "new");
		run("remote", "set-url", "origin", "https://github.com/other/mutated.git");
		expect(plan?.argv.slice(-2)).toEqual([url, `${oid}:refs/heads/${branch}`]);
	});
	it("disables recursive submodule config in the constructed argv", () => {
		run("config", "push.recurseSubmodules", "on-demand");
		expect(prove("origin", branch)?.argv).toContain("--no-recurse-submodules");
	});
	for (const name of ["Prod", "prod/topic"]) {
		it(`preserves accepted case-sensitive branch ${name}`, () => {
			run("branch", name);
			expect(prove("origin", name)?.argv.at(-1)).toEndWith(`:refs/heads/${name}`);
		});
	}
});

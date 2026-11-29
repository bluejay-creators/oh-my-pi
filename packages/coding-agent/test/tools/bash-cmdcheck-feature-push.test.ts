import { afterEach, beforeEach, describe, expect, it, spyOn, type Mock } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Settings } from "../../src/config/settings";
import { checkBashCommand, type CmdcheckEnvironment } from "../../src/tools/bash-cmdcheck";
import { checkCmdcheckFeaturePush } from "../../src/tools/bash-cmdcheck-feature-push";
import * as trust from "../../src/tools/bash-cmdcheck-trust";
import * as dispatch from "../../src/tools/bash-cmdcheck-dispatch";
import { BashTool } from "../../src/tools/bash";
import type { ToolSession } from "../../src/tools";

const git = fs.realpathSync(Bun.which("git")!);
const gh = fs.realpathSync(Bun.which("gh")!);
const branch = "agents/feature";

describe("reviewed feature-push hook route", () => {
	let dir: string;
	let env: Record<string, string>;
	let policy: string;
	let executable: string;
	let settings: Settings;
	let restoreTrust: Mock<typeof trust.resolveImmutableCmdcheckFile>;
	let savedEnvironment: Record<string, string | undefined>;
	function run(...args: string[]): string {
		const result = Bun.spawnSync([git, "-C", dir, ...args], { env, stdout: "pipe", stderr: "pipe" });
		if (result.exitCode !== 0) throw new Error(result.stderr.toString());
		return result.stdout.toString().trim();
	}
	function writePolicy(overrides: Record<string, unknown> = {}): void {
		fs.writeFileSync(policy, JSON.stringify({ enabled_classes: ["feature-push"], feature_push_allowed_owners: ["bluejay-creators"],
			feature_push_git: git, feature_push_gh: gh,
			protected_branches: ["HEAD", "main", "master", "personal", "pilot", "prod", "production", "release/*", "staging", "trunk"],
			...overrides }));
	}
	function environment(): CmdcheckEnvironment {
		return { source: "controlled", builtins: [], path: env.PATH!, env };
	}
	function checked(command: string) {
		return checkBashCommand(settings, command, dir, environment());
	}
	function tool(assigned = settings): BashTool {
		return new BashTool({ settings: assigned, cwd: dir, hasUI: false, skills: [],
			getSessionSpawns: () => null, getClientBridge: () => undefined, getSessionFile: () => null,
			getSessionId: () => dir } as unknown as ToolSession);
	}
	beforeEach(() => {
		dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "omp-feature-push-")));
		env = { PATH: process.env.PATH!, HOME: dir, GIT_TERMINAL_PROMPT: "0", GIT_PAGER: "cat",
			GIT_EDITOR: "true", GIT_SEQUENCE_EDITOR: "true", PAGER: "cat", GH_PAGER: "cat", LESS: "FRX" };
		savedEnvironment = Object.fromEntries(Object.keys(env).map(key => [key, process.env[key]]));
		Object.assign(process.env, env);
		run("init", "-b", branch);
		run("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "--allow-empty", "-m", "fixture");
		run("remote", "add", "origin", "https://github.com/bluejay-creators/proof-fixture.git");
		run("config", `branch.${branch}.remote`, "origin");
		run("config", `branch.${branch}.merge`, `refs/heads/${branch}`);
		policy = path.join(dir, "policy.json");
		writePolicy();
		executable = path.join(dir, "checker");
		fs.writeFileSync(executable, `#!${process.execPath}\nprocess.stdout.write(JSON.stringify({version:1,verdict:'defer',class:'unknown',reason:'not read',segments:[]}));\n`, { mode: 0o755 });
		restoreTrust = spyOn(trust, "resolveImmutableCmdcheckFile").mockImplementation(value => typeof value === "string" ? value : undefined);
		settings = Settings.isolated({ "bash.patterns": [{ match: "*", approval: "prompt" }] });
		spyOn(settings, "getGlobalSettings").mockReturnValue({ bash: { cmdcheck: { enabled: true, path: executable, policy } } });
	});
	afterEach(() => {
		restoreTrust.mockRestore();
		for (const [key, value] of Object.entries(savedEnvironment)) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
		fs.rmSync(dir, { recursive: true, force: true });
	});

	for (const command of [
		"git push", `git push origin ${branch}`, `git push origin HEAD:${branch}`,
		`git push -u origin ${branch}`, `git push --set-upstream origin ${branch}`,
		"git push --force-with-lease", `git push --force-with-lease origin ${branch}`,
		`git push --force-with-lease=${branch} origin ${branch}`,
		`git push --force-with-lease=${branch}: origin ${branch}`,
		`git push --force-with-lease=${branch}:HEAD origin ${branch}`,
		`git push --force-with-lease=refs/heads/${branch} origin refs/heads/${branch}`,
		`git push origin refs/heads/${branch}`, `git push origin HEAD:refs/heads/${branch}`,
	]) it(`allows ${command}`, () => {
		expect(checked(command)).toMatchObject({ verdict: "allow", class: "feature-push" });
	});

	for (const suffix of [
		`--force origin ${branch}`, `-f origin ${branch}`, `origin +${branch}`,
		`--delete origin ${branch}`, `-d origin ${branch}`, `origin :${branch}`,
		"--tags origin", "--all origin", "--mirror origin", `--no-verify origin ${branch}`,
		`--repo=origin ${branch}`, `--repo origin ${branch}`, `-o option origin ${branch}`,
		`--push-option=option origin ${branch}`, `--receive-pack=evil origin ${branch}`, `--exec=evil origin ${branch}`,
		`upstream ${branch}`, `other ${branch}`, `https://example.invalid/repo ${branch}`,
		"origin HEAD", "origin", `origin ${branch} extra`, `origin ${branch}:other`,
		"origin refs/tags/v1", "origin refs/remotes/origin/feature", "origin missing", "origin '$BRANCH'",
		"origin $BRANCH", "origin agents/*", "origin agents/{one,two}", "origin $(printf feature)",
		`--force-with-lease=other origin ${branch}`, `--force-with-lease= origin ${branch}`,
	]) it(`defers git push ${suffix}`, () => {
		expect(checked(`git push ${suffix}`)?.verdict).not.toBe("allow");
	});

	for (const protectedName of ["main", "master", "trunk", "staging", "personal", "pilot", "prod", "production", "release/v1"]) {
		it(`defers protected ${protectedName}`, () => {
			run("branch", protectedName);
			for (const target of [protectedName, `HEAD:${protectedName}`, `HEAD:refs/heads/${protectedName}`]) {
				expect(checked(`git push origin ${target}`)?.verdict).not.toBe("allow");
			}
			run("checkout", protectedName);
			run("config", `branch.${protectedName}.remote`, "origin");
			run("config", `branch.${protectedName}.merge`, `refs/heads/${protectedName}`);
			expect(checked("git push")?.verdict).not.toBe("allow");
		});
	}
	for (const command of [
		`git push origin ${branch} && echo done`, `echo ok; git push origin ${branch}`,
		`git push origin ${branch} | cat`, `git push origin ${branch} >/dev/null`,
		`(git push origin ${branch})`, `bash -c 'git push origin ${branch}'`,
		`env git push origin ${branch}`, `LABEL=value git push origin ${branch}`,
		`git -C . push origin ${branch}`, `git -c push.default=current push origin ${branch}`,
	]) it(`defers structured source ${command}`, () => {
		expect(checked(command)?.verdict).not.toBe("allow");
	});
	it("requires the policy class opt-in", () => {
		writePolicy({ enabled_classes: ["read", "quoted-data"] });
		expect(checked(`git push origin ${branch}`)?.verdict).not.toBe("allow");
	});
	it("preserves checker deny", () => {
		fs.writeFileSync(executable, `#!${process.execPath}\nprocess.stdout.write(JSON.stringify({version:1,verdict:'deny',class:'policy',reason:'deny',segments:[]}));\n`);
		expect(checked(`git push origin ${branch}`)?.verdict).toBe("deny");
	});
	it("preserves global deny precedence", () => {
		const denied = Settings.isolated({ "bash.patterns": [{ match: "git push *", approval: "deny" }] });
		spyOn(denied, "getGlobalSettings").mockReturnValue(settings.getGlobalSettings());
		expect(tool(denied).approval({ command: `git push origin ${branch}` })).toMatchObject({ policy: "deny" });
	});
	it("honours the local route end to end over an operator prompt", () => {
		expect(tool().approval({ command: `git push origin ${branch}` })).toMatchObject({ policy: "allow" });
	});
	it("does not turn a hoisted cd chain into a whole-command push grant", () => {
		expect(tool().approval({ command: `cd ${dir} && git push origin ${branch}` })).not.toMatchObject({ policy: "allow" });
	});
	it("retains feature auth for local proof/dispatch but strips it from the final Go deny probe", () => {
		const savedConfig = process.env.GH_CONFIG_DIR;
		process.env.GH_CONFIG_DIR = "/fixture/original-gh-config";
		writePolicy({ class_env_allowlist: { "feature-push": ["GH_CONFIG_DIR"] } });
		fs.writeFileSync(executable, `#!${process.execPath}
import fs from 'node:fs';
const env = JSON.parse(fs.readFileSync(Number(process.argv[process.argv.indexOf('--env-json')+1]), 'utf8'));
if (Object.hasOwn(env, 'GH_CONFIG_DIR')) process.exit(9);
process.stdout.write(JSON.stringify({version:1,verdict:'defer',class:'unknown',reason:'not read',segments:[]}));
`);
		try {
			const command = `git push origin ${branch}`;
			const admitted = checked(command);
			expect(admitted?.verdict).toBe("allow");
			process.env.PATH = path.join(dir, "changed-path");
			process.env.GH_CONFIG_DIR = "/fixture/changed-gh-config";
			const rechecked = checkBashCommand(settings, command, dir, admitted!.environment);
			expect(rechecked?.verdict).toBe("allow");
			expect(rechecked?.environment).toBe(admitted!.environment);
			expect(rechecked?.environment?.env.GH_CONFIG_DIR).toBe("/fixture/original-gh-config");
		} finally {
			if (savedConfig === undefined) delete process.env.GH_CONFIG_DIR;
			else process.env.GH_CONFIG_DIR = savedConfig;
		}
	});
	it("cannot switch a retained feature grant into a read grant when branch proof stops holding", () => {
		const command = `git push origin ${branch}`;
		const admitted = checked(command);
		run("config", "remote.origin.receivepack", "unsafe");
		fs.writeFileSync(executable, `#!${process.execPath}
const segments = JSON.parse(process.argv[process.argv.indexOf('--executables-json')+1]).map(segment => ({...segment,kind:'read'}));
process.stdout.write(JSON.stringify({version:1,verdict:'allow',class:'read',reason:'changed classification',segments}));
`);
		expect(checkBashCommand(settings, command, dir, admitted!.environment)?.verdict).not.toBe("allow");
	});
	it("preserves a checker deny during a retained feature recheck", () => {
		const command = `git push origin ${branch}`;
		const admitted = checked(command);
		fs.writeFileSync(executable, `#!${process.execPath}\nprocess.stdout.write(JSON.stringify({version:1,verdict:'deny',class:'policy',reason:'deny',segments:[]}));\n`);
		expect(checkBashCommand(settings, command, dir, admitted!.environment)?.verdict).toBe("deny");
	});
	it("defers detached, absent and other-remote upstreams", () => {
		run("checkout", "--detach");
		expect(checked("git push")?.verdict).not.toBe("allow");
		run("checkout", branch);
		run("config", "--unset", `branch.${branch}.merge`);
		expect(checked("git push")?.verdict).not.toBe("allow");
		run("config", `branch.${branch}.merge`, `refs/heads/${branch}`);
		run("config", `branch.${branch}.remote`, "other");
		expect(checked("git push")?.verdict).not.toBe("allow");
	});
	it("defers tags, ambiguous sources and unsafe repository configuration", () => {
		run("tag", branch);
		expect(checked(`git push origin ${branch}`)?.verdict).not.toBe("allow");
		run("tag", "-d", branch);
		run("config", "remote.origin.push", "refs/heads/*:refs/heads/*");
		expect(checked(`git push origin ${branch}`)?.verdict).not.toBe("allow");
	});
	it("restricts leases to the pane's current branch", () => {
		run("branch", "agents/other");
		expect(checked("git push --force-with-lease origin refs/heads/agents/other")?.verdict).not.toBe("allow");
	});
	it("requires a trusted executable", () => {
		expect(checkCmdcheckFeaturePush("git push", dir, "omp-builtin:git", env, ["bluejay-creators"], [], gh)).toBeUndefined();
	});
	for (const [key, value] of [["GIT_DIR", ".git"], ["GIT_CONFIG_COUNT", "1"], ["GIT_PAGER", "evil"],
		["GIT_EDITOR", "false"], ["GIT_TERMINAL_PROMPT", "1"], ["PAGER", "less"], ["BASH_ENV", "/tmp/init"]]) {
		it(`defers changed selected ${key}`, () => {
			env[key!] = value!;
			expect(checkCmdcheckFeaturePush(`git push origin ${branch}`, dir, git, env, ["bluejay-creators"], [], gh)).toBeUndefined();
		});
	}
	it("uses the proof environment rather than host Git overrides", () => {
		const saved = process.env.GIT_DIR;
		process.env.GIT_DIR = path.join(dir, "not-a-repository");
		try {
			expect(checked(`git push origin ${branch}`)?.verdict).toBe("allow");
		} finally {
			if (saved === undefined) delete process.env.GIT_DIR;
			else process.env.GIT_DIR = saved;
		}
	});
	for (const url of ["/tmp/local.git", "file:///tmp/local.git", "ext::custom remote", "https://example.invalid/bluejay-creators/repo.git",
		"https://github.com/other/repo.git", "ssh://git@github.com:22/bluejay-creators/repo.git"]) {
		it(`defers untrusted origin ${url}`, () => {
			run("remote", "set-url", "origin", url);
			expect(checked(`git push origin ${branch}`)?.verdict).not.toBe("allow");
		});
	}
	for (const [key, value] of [["remote.origin.receivepack", "custom-program"], ["push.pushOption", "side-effect"],
		["remote.origin.push", "refs/heads/*:refs/heads/*"], ["remote.pushDefault", "other"],
		[`branch.${branch}.pushRemote`, "other"]]) {
		it(`defers unsafe configuration ${key}`, () => {
			run("config", key!, value!);
			expect(checked(`git push origin ${branch}`)?.verdict).not.toBe("allow");
		});
	}
	it("forces non-recursive execution despite recurseSubmodules configuration", () => {
		run("config", "push.recurseSubmodules", "on-demand");
		expect(checked(`git push origin ${branch}`)?.command).toContain("'--no-recurse-submodules'");
	});
	it("pins the source object, fully qualified destination and lease expectation", () => {
		const oid = run("rev-parse", "HEAD");
		run("update-ref", `refs/remotes/origin/${branch}`, oid);
		const result = checked(`git push --force-with-lease origin ${branch}`);
		expect(result?.command).toContain(`'${oid}:refs/heads/${branch}'`);
		expect(result?.command).toContain(`'--force-with-lease=refs/heads/${branch}:${oid}'`);
		expect(result?.command).not.toContain("'origin'");
		expect(result?.command).toContain("cmdcheck feature-push executing:");
	});
	it("constructs upstream configuration only after a successful pinned push", () => {
		const ordinary = checked(`git push origin ${branch}`)?.command;
		const upstream = checked(`git push -u origin ${branch}`)?.command;
		expect(ordinary).not.toContain("'config'");
		expect(upstream).toContain(`'config' '--local' '--replace-all' 'branch.${branch}.remote' 'origin'`);
		expect(upstream).toContain(`'config' '--local' '--replace-all' 'branch.${branch}.merge' 'refs/heads/${branch}'`);
	});
	it("binds insteadOf rewrites to an allowed GitHub owner", () => {
		run("remote", "set-url", "origin", "fixture:proof-fixture.git");
		run("config", "url.https://github.com/bluejay-creators/.insteadOf", "fixture:");
		expect(checked(`git push origin ${branch}`)?.command).toContain("'https://github.com/bluejay-creators/proof-fixture.git'");
		run("config", "--unset", "url.https://github.com/bluejay-creators/.insteadOf");
		run("config", "url.https://github.com/other/.insteadOf", "fixture:");
		expect(checked(`git push origin ${branch}`)?.verdict).not.toBe("allow");
	});
	it("binds pushInsteadOf and explicit pushurl using Git's precedence", () => {
		run("remote", "set-url", "origin", "fixture:proof-fixture.git");
		run("config", "url.https://github.com/other/.pushInsteadOf", "fixture:");
		expect(checked(`git push origin ${branch}`)?.verdict).not.toBe("allow");
		run("config", "remote.origin.pushurl", "https://github.com/bluejay-creators/explicit.git");
		expect(checked(`git push origin ${branch}`)?.command).toContain("'https://github.com/bluejay-creators/explicit.git'");
	});
	it("rejects a second-stage rewrite of the pinned URL", () => {
		run("remote", "set-url", "origin", "fixture:proof-fixture.git");
		run("config", "url.https://github.com/bluejay-creators/.insteadOf", "fixture:");
		run("config", "url.https://github.com/other/.insteadOf", "https://github.com/bluejay-creators/");
		expect(checked(`git push origin ${branch}`)?.verdict).not.toBe("allow");
	});
	it("does not re-resolve source, destination or origin after producing the plan", () => {
		const oid = run("rev-parse", "HEAD");
		const result = checked(`git push origin ${branch}`);
		run("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "--allow-empty", "-m", "moved");
		run("remote", "set-url", "origin", "https://github.com/other/changed.git");
		expect(result?.command).toContain(`'${oid}:refs/heads/${branch}'`);
		expect(result?.command).toContain("'https://github.com/bluejay-creators/proof-fixture.git'");
		expect(result?.command).not.toContain(run("rev-parse", "HEAD"));
		expect(result?.command).not.toContain("other/changed");
	});
	it("requires an explicit policy owner list", () => {
		writePolicy({ feature_push_allowed_owners: undefined });
		expect(checked("git push")?.verdict).not.toBe("allow");
	});
	for (const name of ["Prod", "prod/topic", "kstage"]) {
		it(`preserves case-sensitive protection semantics for ${name}`, () => {
			run("branch", name);
			expect(checked(`git push origin ${name}`)?.verdict).toBe("allow");
		});
	}
	it("honours policy-only protected names and wildcard namespaces", () => {
		writePolicy({ protected_branches: ["captain/live", "locked/*"] });
		for (const name of ["captain/live", "locked/topic"]) {
			run("branch", name);
			for (const target of [name, `HEAD:${name}`, `refs/heads/${name}`]) {
				expect(checked(`git push origin ${target}`)?.verdict).not.toBe("allow");
			}
		}
	});
	it("keeps pilot protected for Marut-AI even when omitted from policy", () => {
		run("remote", "set-url", "origin", "https://github.com/Marut-AI/proof-fixture.git");
		run("branch", "pilot");
		writePolicy({ feature_push_allowed_owners: ["Marut-AI"], protected_branches: [] });
		for (const target of ["pilot", "HEAD:pilot", "refs/heads/pilot"]) {
			expect(checked(`git push origin ${target}`)?.verdict).not.toBe("allow");
		}
	});
	it("requires a structurally valid protected_branches policy", () => {
		for (const protected_branches of [undefined, "pilot", [null], ["$(dynamic)"]]) {
			writePolicy({ protected_branches });
			expect(checked(`git push origin ${branch}`)?.verdict).not.toBe("allow");
		}
	});
	for (const pattern of [`git push origin ${branch}`, `git push origin *:${branch}`, "git push * agents/*"]) {
		it(`preserves today's protected-name prompt ${pattern}`, () => {
			const guarded = Settings.isolated({ "bash.patterns": [{ match: pattern, approval: "prompt" }] });
			spyOn(guarded, "getGlobalSettings").mockReturnValue(settings.getGlobalSettings());
			const target = pattern.includes(":") ? `HEAD:${branch}` : branch;
			expect(tool(guarded).approval({ command: `git push origin '${target}'` })).toMatchObject({ policy: "prompt" });
		});
	}
	it("keeps deny precedence over a protected-name prompt", () => {
		const guarded = Settings.isolated({ "bash.patterns": [
			{ match: `git push origin ${branch}`, approval: "prompt" }, { match: "git push *", approval: "deny" },
		] });
		spyOn(guarded, "getGlobalSettings").mockReturnValue(settings.getGlobalSettings());
		expect(tool(guarded).approval({ command: `git push origin ${branch}` })).toMatchObject({ policy: "deny" });
	});
	for (const url of ["git@github.com:bluejay-creators/proof.git", "ssh://git@github.com/bluejay-creators/proof.git",
		"git+ssh://git@github.com/bluejay-creators/proof.git", "http://github.com/bluejay-creators/proof.git"]) {
		it(`defers every non-HTTPS transport ${url}`, () => {
			run("remote", "set-url", "origin", url);
			expect(checked(`git push origin ${branch}`)?.verdict).not.toBe("allow");
		});
	}
	for (const field of ["feature_push_git", "feature_push_gh"]) {
		for (const kind of ["missing", "relative", "directory", "symlink", "noncanonical", "wrong-program"]) {
			it(`fails closed for ${field}: ${kind}`, () => {
				const pinned = field === "feature_push_git" ? git : gh;
				const alias = path.join(dir, field === "feature_push_git" ? "git" : "gh");
				fs.symlinkSync(pinned, alias);
				const invalid = kind === "missing" ? undefined : kind === "relative" ? path.basename(pinned) :
					kind === "directory" ? path.dirname(pinned) : kind === "symlink" ? alias :
					kind === "noncanonical" ? `${path.dirname(pinned)}/../bin/${path.basename(pinned)}` :
					field === "feature_push_git" ? gh : git;
				writePolicy({ [field]: invalid });
				expect(checked(`git push origin ${branch}`)?.verdict).not.toBe("allow");
			});
		}
	}
	it("uses policy-pinned Git and gh without any PATH lookup, even with hostile git/gh/auth entries", () => {
		const bin = path.join(dir, "poison-bin");
		fs.mkdirSync(bin);
		const marker = path.join(dir, "looked-up-auth");
		fs.writeFileSync(path.join(bin, "git"), `#!/bin/sh
exit 92
`, { mode: 0o755 });
		fs.symlinkSync(fs.realpathSync(Bun.which("env")!), path.join(bin, "gh"));
		fs.writeFileSync(path.join(bin, "auth"), `#!/bin/sh
touch '${marker}'
exit 93
`, { mode: 0o755 });
		env.PATH = `${bin}:${env.PATH}`;
		const shell = settings.getShellConfig();
		spyOn(settings, "getShellConfig").mockReturnValue({ ...shell, env: { ...shell.env, PATH: env.PATH } });
		const lookup = spyOn(dispatch, "resolveBashCmdcheckExecutable");
		const which = spyOn(Bun, "which");
		try {
			const result = checked(`git push origin ${branch}`);
			expect(result?.verdict).toBe("allow");
			expect(result?.command).toContain(git);
			expect(result?.command).toContain(gh);
			expect(result?.command).not.toContain(bin);
			expect(lookup.mock.calls.filter(([argv]) => path.basename(argv[0] ?? "") === "git")).toHaveLength(0);
			expect(which.mock.calls.filter(([name]) => name === "git" || name === "gh")).toHaveLength(0);
			expect(fs.existsSync(marker)).toBe(false);
		} finally {
			lookup.mockRestore();
			which.mockRestore();
		}
	});
});

import { describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import { shellBuiltins } from "@oh-my-pi/pi-natives";
import { resolveBashCmdcheckEnv, resolveBashCmdcheckExecutable } from "../../src/tools/bash-cmdcheck-dispatch";

const enabled = shellBuiltins({ PI_DISABLE_UUTILS_BUILTINS: "0", PI_DISABLE_UUTILS_DESTRUCTIVE: "0",
	PI_DISABLE_RM_BUILTIN: "0", PI_DISABLE_MV_BUILTIN: "0", PI_DISABLE_NOHUP_BUILTIN: "0" }, false);
const searchPath = "/usr/bin:/bin";

describe("command checker native dispatch identity", () => {
	for (const argv of [["echo", "hello"], ["pwd"], ["printf", "%s", "hello"], ["cat", "file"],
		["ls"], ["head", "file"], ["wc", "file"]]) {
		it(`binds ${argv.join(" ")} to the in-process implementation without PATH`, () => {
			expect(resolveBashCmdcheckExecutable(argv, "/", undefined, enabled)).toBe(`omp-builtin:${argv[0]}`);
		});
	}


	for (const [name, flags] of [
		["cat", ["-A", "-b", "-e", "-E", "-n", "-s", "-t", "-T", "-u", "-v", "--show-all", "--number-nonblank",
			"--show-ends", "--number", "--squeeze-blank", "--show-tabs", "--show-nonprinting", "-Abenstv"]],
		["ls", ["-l", "-a", "-A", "-h", "-1", "-t", "-S", "-r", "-d", "-F", "--long", "--all", "--almost-all",
			"--human-readable", "--reverse", "--directory", "--classify", "-laAh1tSrdF"]],
		["head", ["-q", "-v", "-z", "--quiet", "--silent", "--verbose", "--zero-terminated", "-qvz"]],
		["wc", ["-c", "-m", "-l", "-L", "-w", "--bytes", "--chars", "--lines", "--max-line-length", "--words", "-cmlLw"]],
	] as const) {
		it(`matches the audited ${name} flag table and literal -- delimiter`, () => {
			for (const flag of flags) {
				expect(resolveBashCmdcheckExecutable([name, flag, "file"], "/", undefined, enabled)).toBe(`omp-builtin:${name}`);
			}
			expect(resolveBashCmdcheckExecutable([name, "--", "--literal-path"], "/", undefined, enabled)).toBe(`omp-builtin:${name}`);
			expect(resolveBashCmdcheckExecutable([name, "-"], "/", undefined, enabled)).toBe(`omp-builtin:${name}`);
		});
	}

	it("matches exactly head's unsigned decimal uint64 value forms", () => {
		for (const args of [["-n", "0"], ["-c", "10"], ["--lines", "18446744073709551615"],
			["--bytes", "0000000000000000000000000001"], ["-n10"], ["-qc10"], ["--lines=10"], ["--bytes=0"]]) {
			expect(resolveBashCmdcheckExecutable(["head", ...args, "file"], "/", undefined, enabled)).toBe("omp-builtin:head");
		}
		for (const args of [["-n"], ["-c", "-1"], ["--lines", "18446744073709551616"], ["--bytes=1K"],
			["-n+1"], ["--lines="], ["--bytes", "1.5"], ["-n10z"]]) {
			expect(resolveBashCmdcheckExecutable(["head", ...args], "/", searchPath, enabled)).toBeUndefined();
		}
	});

	it("matches literal intrinsic echo, pwd and printf forms without external flag assumptions", () => {
		for (const argv of [["echo"], ["echo", "-neE", "-n", "payload", "--", "-x"], ["pwd", "-LP", "-L", "--"],
			["printf", "--", "-literal"], ["printf", "%s %% \\a\\b\\e\\f\\n\\r\\t\\v\\\\", "payload"]]) {
			expect(resolveBashCmdcheckExecutable(argv, "/", undefined, enabled)).toBe(`omp-builtin:${argv[0]}`);
		}
		for (const argv of [["echo", "--"], ["echo", "-"], ["echo", "-x", "payload"], ["pwd", "file"],
			["pwd", "--", "-P"], ["printf"], ["printf", "-v", "var", "%s", "value"], ["printf", "%d", "1"],
			["printf", "%n"], ["printf", "%02s"], ["printf", "\\x41"], ["printf", "\\101"], ["printf", "\\u0041"],
			["printf", "\\"]]) {
			expect(resolveBashCmdcheckExecutable(argv, "/", searchPath, enabled)).toBeUndefined();
		}
	});

	it("never assumes unaudited external GNU options are builtin options", () => {
		for (const argv of [["ls", "-R"], ["ls", "-L"], ["ls", "-H"], ["ls", "--color=always"],
			["ls", "--hyperlink"], ["ls", "--classify=always"], ["wc", "--files0-from", "list"],
			["cat", "--help"], ["head", "--version"]]) {
			expect(resolveBashCmdcheckExecutable(argv, "/", searchPath, enabled)).toBeUndefined();
		}
	});
	it("bypasses builtin dispatch for absolute executable paths", () => {
		expect(resolveBashCmdcheckExecutable(["/bin/cat", "file"], "/", searchPath, enabled)).toBe(fs.realpathSync("/bin/cat"));
	});

	it("honors native utility gates instead of claiming a disabled builtin", () => {
		const disabled = shellBuiltins({ PI_DISABLE_UUTILS_BUILTINS: "1" }, false);
		expect(disabled).not.toContain("cat");
		expect(resolveBashCmdcheckExecutable(["cat", "file"], "/", searchPath, disabled)).toBe(fs.realpathSync("/bin/cat"));
	});

	it("matches time's proven unsupported-option fallback to PATH", () => {
		expect(resolveBashCmdcheckExecutable(["time", "-o", "out", "/usr/bin/printf", "example"], "/", searchPath, enabled))
			.toBe(fs.realpathSync("/usr/bin/time"));
		expect(resolveBashCmdcheckExecutable(["time", "-p", "/usr/bin/printf", "example"], "/", searchPath, enabled)).toBeUndefined();
	});


	it("defers unsupported or unaudited builtin argv rather than inventing a PATH identity", () => {
		for (const argv of [["cat", "--unrecognized"], ["head", "--unrecognized"], ["grep", "--recursive", "pattern", "file"],
			["rg", "--pre", "command", "pattern", "file"], ["printf", "-v", "variable", "%s", "value"], ["eval", "false"], ["env", "git", "status"]]) {
			expect(resolveBashCmdcheckExecutable(argv, "/", searchPath, enabled)).toBeUndefined();
		}
	});
	for (const argv of [["cd", "sub"], ["cd", "/tmp"], ["set", "-euo", "pipefail"], ["set", "-e", "-o", "nounset"],
		["command", "-v", "ls", "git"], ["type", "ls"], ["which", "git"],
		["cut", "-f", "1,2-4,5-", "-d", ":", "-s"], ["cut", "-c1-2"], ["cut", "-f1", "-d\u{10348}"],
		["tr", "-d", "\\n"], ["tr", "-cs", "a-z", "_"], ["tr", "--", "a", "b"],
		["uniq", "-cdui"], ["uniq", "--"], ["tail", "-n0"], ["tail", "-n", "18446744073709551615"]]) {
		it(`binds audited state/lookup/stdin form ${argv.join(" ")}`, () => {
			expect(resolveBashCmdcheckExecutable(argv, undefined, undefined, enabled)).toBe(`omp-builtin:${argv[0]}`);
		});
	}
	for (const argv of [["cd"], ["cd", "-"], ["cd", "--", "sub"], ["cd", ""], ["set"], ["set", "+e"],
		["set", "-x"], ["set", "-o"], ["set", "-o", "extglob"], ["set", "--", "args"],
		["command", "-V", "ls"], ["command", "-v", "../ls"], ["type", "-a", "ls"], ["which", "-a", "git"],
		["cut", "-c0"], ["cut", "-c2-1"], ["cut", "-c18446744073709551616"], ["cut", "-c1", "-f1"],
		["cut", "-s", "-c1"], ["cut", "-f1", "-d", ""], ["cut", "-f1", "-d", "ab"], ["cut", "-f1", "-d", "\n"],
		["cut", "-c1", "file"], ["tr", "-d", "a", "b"], ["tr", "-t", "a", "b"], ["tr", "", "b"],
		["uniq", "--count"], ["uniq", "-cc"], ["uniq", "input", "output"], ["tail"], ["tail", "-f"],
		["tail", "--lines=1"], ["tail", "-n+1"], ["tail", "-n18446744073709551616"], ["tail", "-n1", "file"],
		["sort"], ["sort", "-n"]]) {
		it(`defers unaudited state/filter/shell form ${argv.join(" ")}`, () => {
			expect(resolveBashCmdcheckExecutable(argv, "/", searchPath, enabled)).toBeUndefined();
		});
	}
});

describe("command checker SelfShell syntax-only identity", () => {
	for (const argv of [["bash", "-n", "script.sh"], ["sh", "-n", "script.sh"], ["zsh", "-n", "script.zsh"],
		["bash", "-n", "first.sh", "second.sh"], ["zsh", "-n", "first.zsh", "second.zsh"]]) {
		it(`proves ${argv[0]} noexec without a PATH interpreter`, () => {
			expect(resolveBashCmdcheckExecutable(argv, "/", undefined, enabled)).toBe(`omp-self-shell:${argv[0]}`);
		});
	}
	for (const argv of [["bash", "-n"], ["sh", "-n", "one", "two"], ["bash", "-nx", "script.sh"],
		["bash", "-n", "--", "script.sh"], ["bash", "-n", ""], ["bash", "-n", "-"],
		["bash", "-n", "-c", "command"], ["bash", "--norc", "-n", "script.sh"]]) {
		it(`defers unproved syntax form ${argv.join(" ")}`, () => {
			expect(resolveBashCmdcheckExecutable(argv, "/", undefined, enabled)).toBeUndefined();
		});
	}
	it("does not label an absolute interpreter native", () => {
		for (const interpreter of ["/bin/bash", "/bin/sh"]) {
			expect(resolveBashCmdcheckExecutable([interpreter, "-n", "script"], "/", searchPath, enabled))
				.toBe(fs.realpathSync(interpreter));
			expect(resolveBashCmdcheckExecutable([interpreter, "-c", "ls"], "/", searchPath, enabled)).toBeUndefined();
		}
	});
});

describe("command checker literal external env wrapper dispatch", () => {
	const environment = { path: searchPath, env: { PATH: searchPath }, builtins: enabled };
	it("binds only the external inner executable and preserves its exact source for denies", () => {
		const argv = ["env", "-u", "IGNORE", "LANG=C", "/usr/bin/printf", "%s", "literal with spaces"];
		const source = "env -u IGNORE LANG=C /usr/bin/printf '%s' 'literal with spaces'";
		expect(resolveBashCmdcheckEnv(argv, source, "/", environment)).toEqual({
			argv: argv.slice(4), resolvedExecutable: fs.realpathSync("/usr/bin/printf"),
			innerCommand: "/usr/bin/printf '%s' 'literal with spaces'",
		});
	});
	it("also proves a trusted absolute outer env without assuming it is native", () => {
		const argv = ["/usr/bin/env", "LANG=C", "/usr/bin/printf", "value"];
		expect(resolveBashCmdcheckEnv(argv, argv.join(" "), "/", { ...environment, builtins: [] }))
			.toMatchObject({ argv: argv.slice(2), resolvedExecutable: fs.realpathSync("/usr/bin/printf") });
	});
	for (const argv of [["env"], ["env", "-i", "/usr/bin/printf"], ["env", "-u"], ["env", "-u", "BAD-NAME", "/usr/bin/printf"],
		["env", "--unset=KEY", "/usr/bin/printf"], ["env", "-S", "printf value"], ["env", "LANG=C"],
		["env", "echo", "value"], ["env", "git", "status"], ["env", "bash", "-c", "ls"]]) {
		it(`defers unsupported or native/reserved inner argv ${argv.join(" ")}`, () => {
			expect(resolveBashCmdcheckEnv(argv, argv.join(" "), "/", environment)).toBeUndefined();
		});
	}
	it("does not assume a disabled outer env is native", () => {
		expect(resolveBashCmdcheckEnv(["env", "/usr/bin/printf", "value"], "env /usr/bin/printf value", "/",
			{ ...environment, builtins: [] })).toBeUndefined();
	});
});

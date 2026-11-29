import { describe, expect, it } from "bun:test";
import { unwrapBashCmdcheckSource } from "../../src/tools/bash-cmdcheck-source";
import { resolveBashCmdcheckExecutable } from "../../src/tools/bash-cmdcheck-dispatch";
import { shellBuiltins } from "@oh-my-pi/pi-natives";

const enabled = shellBuiltins({ PI_DISABLE_UUTILS_BUILTINS: "0" });

describe("command checker classification-only native SelfShell", () => {
	for (const command of ["bash -c 'ls -la; pwd'", "sh -e -u -o pipefail -c 'ls -la; pwd'", "bash -euo pipefail -c 'ls -la; pwd'", 'bash -c "ls -la; pwd"']) {
		it(`unwraps the literal wrapper ${command}`, () => {
			const source = unwrapBashCmdcheckSource(command, {});
			expect(source?.command).toBe("( ls -la; pwd )");
			expect(source?.segments.map(segment => segment.argv)).toEqual([["ls", "-la"], ["pwd"]]);
			expect(source?.segments.map(segment => resolveBashCmdcheckExecutable(segment.argv!, "/", undefined, enabled)))
				.toEqual(["omp-builtin:ls", "omp-builtin:pwd"]);
		});
	}
	it("unwraps at most two nested native interpreters, with subshell cwd scope", () => {
		expect(unwrapBashCmdcheckSource(`bash -c 'sh -c "cd sub; pwd"'`, {})?.command).toBe("( ( cd sub; pwd ) )");
		expect(unwrapBashCmdcheckSource(`bash -c 'sh -c "bash -c ls"'`, {})).toBeUndefined();
	});
	for (const command of ['bash -c "$PROGRAM"', "bash -c '$PROGRAM'", "bash -xc 'ls'", "bash -c 'ls' extra", "bash -c 'ls' > result", "bash -o extglob -c 'ls'", "bash -c", "bash -c ''", "bash -c ls -u"]) {
		it(`defers unproven wrapper ${command}`, () => {
			expect(unwrapBashCmdcheckSource(command, {})).toBeUndefined();
		});
	}
	for (const key of ["BASH_ENV", "ENV", "CDPATH", "SHELLOPTS", "BASHOPTS", "BASH_FUNC_probe%%"]) {
		it(`does not unwrap with inherited ${key} presence, including empty`, () => {
			expect(unwrapBashCmdcheckSource("bash -c 'ls'", { [key]: "" })).toBeUndefined();
		});
	}
	it("does not mistake an alias, function, or mounted command for SelfShell", () => {
		for (const script of ["bash ()\n{ false; }", "alias bash='false'"])
			expect(unwrapBashCmdcheckSource("bash -c 'ls'", {}, script)).toBeUndefined();
		expect(unwrapBashCmdcheckSource("bash -c 'ls'", {}, undefined, new Set(["bash"]))).toBeUndefined();
	});
	it("preserves surrounding operators and the original non-wrapper source", () => {
		expect(unwrapBashCmdcheckSource("echo before && bash -c 'pwd' | cat", {})?.command).toBe("echo before && ( pwd ) | cat");
		expect(unwrapBashCmdcheckSource("cd sub; pwd", {})?.command).toBe("cd sub; pwd");
	});
});

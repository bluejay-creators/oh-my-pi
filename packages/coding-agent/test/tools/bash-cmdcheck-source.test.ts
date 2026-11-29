import { describe, expect, it } from "bun:test";
import { changesPersistentBashState, unwrapBashCmdcheckSource } from "../../src/tools/bash-cmdcheck-source";
import { resolveBashCmdcheckExecutable } from "../../src/tools/bash-cmdcheck-dispatch";
import { shellBuiltins } from "@oh-my-pi/pi-natives";

const enabled = shellBuiltins({ PI_DISABLE_UUTILS_BUILTINS: "0" }, false);

describe("command checker classification-only native SelfShell", () => {
	for (const command of ["bash -c 'ls -la; pwd'", "sh -e -u -o pipefail -c 'ls -la; pwd'",
		"bash -euo pipefail -c 'ls -la; pwd'", "bash -o errexit -o nounset -c 'ls -la; pwd'",
		'bash -c "ls -la; pwd"']) {
		it(`unwraps the literal wrapper ${command}`, () => {
			const source = unwrapBashCmdcheckSource(command, {});
			expect(source?.command).toBe("( ls -la; pwd )");
			expect(source?.segments.map(segment => segment.argv)).toEqual([["ls", "-la"], ["pwd"]]);
			expect(source?.segments.map(segment => resolveBashCmdcheckExecutable(segment.argv!, "/", undefined, enabled)))
				.toEqual(["omp-builtin:ls", "omp-builtin:pwd"]);
			expect(source?.denyCommands).toContain("ls -la; pwd");
			expect(source?.denyCommands).toContain("ls -la");
			expect(source?.denyCommands).toContain("pwd");
		});
	}
	it("unwraps at most two nested native interpreters, with subshell cwd scope", () => {
		expect(unwrapBashCmdcheckSource(`bash -c 'sh -c "cd sub; pwd"'`, {})?.command).toBe("( ( cd sub; pwd ) )");
		expect(unwrapBashCmdcheckSource(`bash -c 'sh -c "bash -c ls"'`, {})).toBeUndefined();
	});
	for (const command of ['bash -c "$PROGRAM"', "bash -c '$PROGRAM'", "bash -xc 'ls'", "bash -x -c 'ls'",
		"bash -c 'ls' extra", "bash -c 'ls' > result", "bash -o extglob -c 'ls'", "bash -o xtrace -c 'ls'",
		"bash -o \"$OPTION\" -c 'ls'", "bash -o -c 'ls'", "bash --norc -c 'ls'", "bash +e -c 'ls'",
		"bash -c", "bash -c ''", "bash -c ls -u"]) {
		it(`defers unproven wrapper ${command}`, () => {
			expect(unwrapBashCmdcheckSource(command, {})).toBeUndefined();
		});
	}
	for (const key of ["BASH_ENV", "ENV", "CDPATH", "SHELLOPTS", "BASHOPTS", "BASH_FUNC_probe%%"]) {
		it(`does not unwrap with inherited ${key} presence, including empty`, () => {
			expect(unwrapBashCmdcheckSource("bash -c 'ls'", { [key]: "" })).toBeUndefined();
		});
	}
	it("does not mistake mounted commands for SelfShell", () => {
		for (const name of ["bash", "sh"]) {
			expect(unwrapBashCmdcheckSource(`${name} -c 'ls'`, {}, new Set([name]))).toBeUndefined();
		}
	});
	it("preserves surrounding operators and the original non-wrapper source", () => {
		expect(unwrapBashCmdcheckSource("echo before && bash -c 'pwd' | cat", {})?.command).toBe("echo before && ( pwd ) | cat");
		expect(unwrapBashCmdcheckSource("cd sub; pwd", {})?.command).toBe("cd sub; pwd");
	});
	for (const command of ["for x in a; do ls; done", "if true; then ls; fi", "while true; do ls; done",
		"until false; do ls; done", "case x in x) ls;; esac", "function probe { ls; }",
		"bash -c 'for x in a; do ls; done'"]) {
		it(`conservatively defers shell control flow ${command}`, () => {
			expect(unwrapBashCmdcheckSource(command, {})).toBeUndefined();
		});
	}
	it("leaves absolute interpreters external instead of unwrapping their programs", () => {
		const command = "/bin/bash -c 'cd sub; pwd'";
		expect(unwrapBashCmdcheckSource(command, {})?.command).toBe(command);
	});
});

describe("command checker persistent state deferral", () => {
	for (const command of ["cd sub", "echo before; cd sub", "pushd sub", "popd", "set -e",
		"pwd && set -o pipefail"]) {
		it(`defers top-level state change ${command}`, () => {
			expect(changesPersistentBashState(command)).toBe(true);
		});
	}
	for (const command of ["pwd", "echo cd set pushd popd", "(cd sub; pwd)", "(pushd sub; popd; set -e)",
		"bash -c 'cd sub; set -e; pwd'", "sh -c 'pushd sub; popd'"]) {
		it(`retains scoped or non-state command ${command}`, () => {
			expect(changesPersistentBashState(command)).toBe(false);
		});
	}
	it("still defers state changes following scoped commands", () => {
		expect(changesPersistentBashState("(cd sub); set -e")).toBe(true);
		expect(changesPersistentBashState("bash -c 'cd sub'; cd other")).toBe(true);
	});
});

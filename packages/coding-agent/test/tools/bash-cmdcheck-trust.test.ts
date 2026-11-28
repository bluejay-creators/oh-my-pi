import { describe, expect, it, spyOn } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { resolveImmutableCmdcheckFile } from "../../src/tools/bash-cmdcheck-trust";

const immutableExecutable = fs.realpathSync(process.execPath);

describe("immutable command checker configuration", () => {
	it("accepts the root-owned immutable runtime store object as binary or readable file", () => {
		expect(resolveImmutableCmdcheckFile(immutableExecutable, true)).toBe(immutableExecutable);
		expect(resolveImmutableCmdcheckFile(immutableExecutable, false)).toBe(immutableExecutable);
	});

	it("rejects mutable, relative, missing and home paths for both binary and policy", () => {
		for (const executable of [true, false]) {
			for (const candidate of ["/tmp/checker", path.join(os.homedir(), ".nix-profile/bin/checker"), "checker", "/nix/store/missing/checker", undefined]) {
				expect(resolveImmutableCmdcheckFile(candidate, executable)).toBeUndefined();
			}
		}
	});

	it("rejects a store spelling whose realpath escapes the store", () => {
		const realpath = spyOn(fs, "realpathSync").mockReturnValue("/tmp/swappable-checker");
		try {
			expect(resolveImmutableCmdcheckFile(immutableExecutable, true)).toBeUndefined();
			expect(resolveImmutableCmdcheckFile(immutableExecutable, false)).toBeUndefined();
		} finally { realpath.mockRestore(); }
	});

	for (const mutation of ["file-owner", "file-write", "directory-owner", "directory-write"] as const) {
		it(`rejects ${mutation} for binary and policy`, () => {
			const stat = fs.statSync;
			const access = fs.accessSync;
			const directory = path.dirname(immutableExecutable);
			const statMock = spyOn(fs, "statSync").mockImplementation(((file: fs.PathLike) => {
				const result = stat(file);
				if (file === immutableExecutable && mutation === "file-owner") result.uid = os.userInfo().uid;
				if (file === immutableExecutable && mutation === "file-write") result.mode |= 0o200;
				if (file === directory && mutation === "directory-owner") result.uid = os.userInfo().uid;
				return result;
			}) as typeof fs.statSync);
			const accessMock = spyOn(fs, "accessSync").mockImplementation((file, mode) => {
				if (mutation === "directory-write" && file === directory && mode === fs.constants.W_OK) return;
				access(file, mode);
			});
			try {
				for (const executable of [true, false]) expect(resolveImmutableCmdcheckFile(immutableExecutable, executable)).toBeUndefined();
			} finally { statMock.mockRestore(); accessMock.mockRestore(); }
		});
	}
});

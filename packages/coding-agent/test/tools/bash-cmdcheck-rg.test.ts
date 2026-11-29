import { describe, expect, it } from "bun:test";
import { isAuditedNativeRgArgv } from "../../src/tools/bash-cmdcheck-rg";

describe("audited native rg argv", () => {
	it("admits literal patterns, implicit inputs, stdin and multiple paths", () => {
		for (const argv of [
			["rg", "needle"],
			["rg", "needle", "src/file.ts"],
			["rg", "needle", "src", "test", "-"],
			["rg", "-"],
			["rg", ""],
			["rg", "a b|[<>];$(printf x)\\d+", "path with spaces"],
			["rg", "["], // Regex validity is native rg's job, not dispatch's.
		] as const) {
			expect(isAuditedNativeRgArgv(argv)).toBe(true);
		}
	});

	it("admits every Go native-marker flag, repeats and interspersed options", () => {
		for (const flag of ["-n", "-i", "-F", "-l", "-c", "--no-heading"]) {
			expect(isAuditedNativeRgArgv(["rg", flag, "needle", "src"])).toBe(true);
			expect(isAuditedNativeRgArgv(["rg", flag, flag, "needle"])).toBe(true);
		}
		for (const argv of [
			["rg", "-niFlc", "needle", "src"],
			["rg", "-nncc", "needle"],
			["rg", "needle", "-n", "src", "-i", "test", "--no-heading"],
		] as const) {
			expect(isAuditedNativeRgArgv(argv)).toBe(true);
		}
	});

	it("consumes exactly one glob/type value, including attached cluster payloads", () => {
		for (const argv of [
			["rg", "-g", "*.ts", "needle", "src"],
			["rg", "-g*.ts", "needle"],
			["rg", "-nig*.{ts,tsx}", "needle"],
			["rg", "-ng", "!vendor/**", "needle"],
			["rg", "--type", "ts", "needle"],
			["rg", "--type=ts", "needle"],
			["rg", "-g", "*.ts", "--type=ts", "-g", "!vendor/**", "needle"],
			["rg", "needle", "src", "-g", "*.ts", "--type", "ts", "test"],
			["rg", "-g", "", "needle"],
			["rg", "--type=", "needle"],
			["rg", "--type", "", "needle"],
			["rg", "-g", "-", "needle"],
			["rg", "--type", "-", "needle"],
			["rg", "-g=*.ts", "needle"],
			["rg", "-g=", "needle"],
			["rg", "-g--pre=helper", "needle"],
			["rg", "--type=--pre", "needle"],
			["rg", "-ng--unknown", "needle"],
			["rg", "-g", "[<>];$(printf x)*", "needle"],
		] as const) {
			expect(isAuditedNativeRgArgv(argv)).toBe(true);
		}
	});

	it("ends options only at an unconsumed literal --", () => {
		for (const argv of [
			["rg", "--", "-needle", "--pre", "--config=literal"],
			["rg", "needle", "--", "--type", "-g", "--"],
			["rg", "-g*.ts", "--", "-needle", "src"],
			["rg", "--no-heading", "--", "--"],
			["rg", "needle", "--"],
		] as const) {
			expect(isAuditedNativeRgArgv(argv)).toBe(true);
		}
	});

	it("requires the literal native name and a pattern operand", () => {
		for (const argv of [
			[], ["rg"], ["grep", "needle"], ["/usr/bin/rg", "needle"], ["./rg", "needle"],
			["omp-builtin:rg", "needle"], ["rg", "--"], ["rg", "-niFlc", "--no-heading"],
			["rg", "-g", "*.ts"], ["rg", "-g*.ts"], ["rg", "--type=ts"],
			["rg", "--type", "ts", "--"],
		] as const) {
			expect(isAuditedNativeRgArgv(argv)).toBe(false);
		}
	});

	it("rejects missing or option-shaped separate values even when Go consumes them", () => {
		for (const option of ["-g", "-nig", "--type"]) {
			expect(isAuditedNativeRgArgv(["rg", "needle", option])).toBe(false);
			for (const value of ["-n", "--no-heading", "--", "--pre", "-unknown", "-*.ts"]) {
				expect(isAuditedNativeRgArgv(["rg", option, value, "needle", "src"])).toBe(false);
			}
		}
		for (const argv of [
			["rg", "-g", "--type=ts", "needle"],
			["rg", "--type", "-g*.ts", "needle"],
			["rg", "--no-heading=true", "needle"],
			["rg", "--no-heading=", "needle"],
			["rg", "-ni=F", "needle"],
		] as const) {
			expect(isAuditedNativeRgArgv(argv)).toBe(false);
		}
	});

	it("defers native-specific PATH fallback traps and unknown abbreviations", () => {
		for (const option of [
			"--pre=helper", "--pre-glob=*.ts", "--config=file", "--mmap", "--debug", "--trace",
			"--hostname-bin=helper", "--hyperlink-format=default", "--pcre2-version", "--unknown",
			"--no-head", "--typ=ts", "-Z", "-Q", "-niZ", "-1",
		]) {
			expect(isAuditedNativeRgArgv(["rg", option, "needle", "src"])).toBe(false);
		}
	});

	it("does not widen Go's native grammar to native or external rg aliases", () => {
		for (const option of [
			"--line-number", "--ignore-case", "--fixed-strings", "--files-with-matches", "--count",
			"--glob=*.ts", "-tjs", "--type-not=js", "-efoo", "--regexp=foo", "--files",
			"--no-config", "--heading", "--json", "--stats", "--hidden", "--no-ignore", "-u",
			"-S", "-s", "-v", "-w", "-x", "-H", "-q", "-o", "-a", "-U", "-P", "-0",
			"-A1", "--max-count=1", "--threads=1", "--color=never", "--sort=path",
		]) {
			expect(isAuditedNativeRgArgv(["rg", option, "needle", "src"])).toBe(false);
		}
	});

	it("defers preprocessing, auxiliary input files, traversal changes and passthrough", () => {
		for (const args of [
			["--pre", "helper"], ["-z"], ["--search-zip"], ["-f", "patterns"], ["--file=patterns"],
			["--ignore-file", "rules"], ["-L"], ["--follow"], ["--type-add=custom:*.ts"],
			["--passthru"], ["--passthrough"], ["-r", "replacement"], ["--replace=replacement"],
		] as const) {
			expect(isAuditedNativeRgArgv(["rg", ...args, "needle", "src"])).toBe(false);
		}
	});

	it("does not mutate readonly argv or try to authorize input paths", () => {
		const argv = Object.freeze(["rg", "-nig*.ts", "needle", "/uninspected/input"]);
		expect(isAuditedNativeRgArgv(argv)).toBe(true);
		expect(argv).toEqual(["rg", "-nig*.ts", "needle", "/uninspected/input"]);
	});
});

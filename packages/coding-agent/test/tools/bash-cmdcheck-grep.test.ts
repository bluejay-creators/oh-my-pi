import { describe, expect, it } from "bun:test";
import { isAuditedNativeGrepArgv } from "../../src/tools/bash-cmdcheck-grep";

describe("audited native grep argv", () => {
	it("accepts every Go-audited short flag, clusters, and repeated flags", () => {
		for (const flag of "niEFvclwo") {
			expect(isAuditedNativeGrepArgv(["grep", `-${flag}`, "PAT"])).toBe(true);
		}
		for (const args of [
			["-E", "PAT"],
			["-nEvi", "PAT"],
			["-n", "-E", "-v", "-i", "PAT"],
			["-niEFvclwo", "PAT", "notes.txt"],
			["-nn", "-i", "-i", "-E", "-F", "-E", "PAT"],
			["PAT", "-n", "notes.txt", "-i"],
		]) {
			expect(isAuditedNativeGrepArgv(["grep", ...args])).toBe(true);
		}
	});

	it("accepts implicit stdin and literal file operands without interpreting pattern bytes", () => {
		for (const args of [
			["PAT"],
			[""],
			["-"],
			["PAT", "-"],
			["PAT", "notes.txt", "src/index.ts"],
			["PAT", "docs/release notes.txt", "./-n"],
			["^a|b$", "notes.txt"],
			["$(not-a-command); `not-a-command` > /not/a/path", "notes.txt"],
			["first\nsecond\tλ[", "notes.txt"],
		]) {
			expect(isAuditedNativeGrepArgv(["grep", ...args])).toBe(true);
		}
	});

	it("consumes one literal -e value, including attached and repeated patterns", () => {
		for (const args of [
			["-e", "PAT"],
			["-e", ""],
			["-e", "-n"],
			["-e", "--"],
			["-e", "--unknown"],
			["-e", "-123"],
			["-ePAT", "notes.txt"],
			["-e=PAT", "notes.txt"],
			["-nePAT", "notes.txt"],
			["-ne", "->", "notes.txt"],
			["-e--pre=not-a-command", "notes.txt"],
			["-e", "first", "-e", "second", "notes.txt"],
			["-nefirst", "-ie", "second", "notes.txt", "-e", "third"],
			["notes.txt", "-e", "PAT"],
			["-e", "/not/a/path; not-a-command", "notes.txt"],
		]) {
			expect(isAuditedNativeGrepArgv(["grep", ...args])).toBe(true);
		}
	});

	it("ends option parsing only at an unconsumed delimiter", () => {
		for (const args of [
			["--", "-n"],
			["--", "--"],
			["-n", "--", "-PAT", "notes.txt"],
			["PAT", "--", "-r", "--unknown"],
			["-e", "PAT", "--", "-e", "--unknown"],
			["-e", "--", "notes.txt"],
		]) {
			expect(isAuditedNativeGrepArgv(["grep", ...args])).toBe(true);
		}
	});

	it("rejects missing patterns and missing values even inside clusters", () => {
		for (const args of [
			[], ["--"], ["-n"], ["-nEvi", "--"], ["-e"], ["-ne"],
			["-e", "PAT", "-e"], ["PAT", "-ne"], ["-e", "--", "-e"],
		]) {
			expect(isAuditedNativeGrepArgv(["grep", ...args])).toBe(false);
		}
	});

	it("rejects external-only grammar, aliases, and unknown options that can fall through to PATH", () => {
		for (const flag of [
			"-G", "-P", "-x", "-H", "-h", "-L", "-q", "-r", "-R", "-a", "-z", "-Z", "-b", "-s",
			"-y", "-I", "-D", "-d", "-O", "-p", "-S", "-T", "-U", "-u", "-V", "-Q", "-1",
			"--extended-regexp", "--fixed-strings", "--ignore-case", "--invert-match", "--line-number",
			"--recursive", "--only-matching", "--quiet", "--files-with-matches", "--files-without-match",
			"--regexp", "--regexp=PAT", "--help", "--version", "--color=never", "--no-ignore-case",
			"--pre", "--search-zip", "--unknown", "--line-num", "-nQ", "-n=1",
		]) {
			expect(isAuditedNativeGrepArgv(["grep", flag, "PAT"])).toBe(false);
		}
		for (const args of [
			["-f", "patterns.txt", "notes.txt"], ["-fpatterns.txt", "notes.txt"],
			["-m", "1", "PAT"], ["-m1", "PAT"], ["-A1", "PAT"], ["-B1", "PAT"], ["-C1", "PAT"],
			["--file=patterns.txt", "notes.txt"], ["--include=*.ts", "PAT"],
			["--exclude", "*.ts", "PAT"], ["--exclude-dir=vendor", "PAT"],
			["-e", "PAT", "--unknown"], ["PAT", "-nQ"],
		]) {
			expect(isAuditedNativeGrepArgv(["grep", ...args])).toBe(false);
		}
	});

	it("requires the exact native name and never mutates readonly argv", () => {
		for (const argv of [[], ["rg", "PAT"], ["egrep", "PAT"], ["/usr/bin/grep", "PAT"], ["./grep", "PAT"]]) {
			expect(isAuditedNativeGrepArgv(argv)).toBe(false);
		}
		const argv = Object.freeze(["grep", "-nEePAT", "notes.txt", "--", "-q"]);
		expect(isAuditedNativeGrepArgv(argv)).toBe(true);
		expect(argv).toEqual(["grep", "-nEePAT", "notes.txt", "--", "-q"]);
	});
});

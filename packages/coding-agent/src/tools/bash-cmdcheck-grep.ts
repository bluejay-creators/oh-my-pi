/**
 * Native argv shape only; the Go checker still owns input paths and policy.
 *
 * crates/shell/src/host.rs:621-635 falls through to PATH when the extra reports
 * an unknown option. crates/builtins/src/extras.rs:207-209 probes Grep's parser
 * after its rewrite. grep.rs:175-187,194-246,274-275 proves this short-option
 * subset, repeated flags, and literal/repeated -e values; :409-411,1439-1462
 * proves the pattern/file split. The Go checker's builtin_filters.go:16,50-75
 * admits only these options, not the external grep grammar or long aliases.
 */
export function isAuditedNativeGrepArgv(argv: readonly string[]): boolean {
	if (argv[0] !== "grep") return false;
	let options = true;
	let hasPattern = false;
	for (let index = 1; index < argv.length; index++) {
		const arg = argv[index]!;
		if (options && arg === "--") {
			options = false;
			continue;
		}
		if (!options || arg === "-" || !arg.startsWith("-")) {
			hasPattern = true;
			continue;
		}
		if (arg.startsWith("--")) return false;
		for (let letter = 1; letter < arg.length; letter++) {
			const flag = arg[letter]!;
			if ("niEFvclwo".includes(flag)) continue;
			if (flag !== "e") return false;
			// -e consumes the cluster's entire suffix, or exactly one next word.
			// That word is pattern data even when empty or beginning with '-'.
			if (letter + 1 === arg.length && ++index === argv.length) return false;
			hasPattern = true;
			break;
		}
	}
	return hasPattern;
}

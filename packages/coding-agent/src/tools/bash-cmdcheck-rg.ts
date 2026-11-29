/**
 * Proves only argv admission, not inventory, shadowing, input paths or policy.
 *
 * Native: crates/builtins/src/rg.rs:59-70,129-138,201-202,293-294,
 * 320-322,352-362,484-486,512-514. Its clap parser permits interspersed
 * options, short clusters, attached values and `--`; args_override_self
 * permits repeated flags. Unlike -e, -g/--type do not allow separate
 * hyphen-prefixed values (a lone `-` is a value).
 *
 * Unknown arguments can run PATH's rg: crates/shell/src/host.rs:621-635,
 * crates/builtins/src/extras.rs:188-209. Do not infer native admission from
 * external ripgrep's option set.
 *
 * Go cmdcheck: builtin_filters.go:17-25,50-75 and grammar.go:36-61.
 * The native-marker grammar is deliberately narrower than readGrammars["rg"]:
 * even native long aliases not listed there must defer. Go retains literal
 * payload and recursive input validation (execution.go:155-165).
 */
export function isAuditedNativeRgArgv(argv: readonly string[]): boolean {
	if (argv[0] !== "rg") return false;
	let literal = false;
	let hasPattern = false;
	for (let i = 1; i < argv.length; i++) {
		const arg = argv[i]!;
		if (literal || arg === "-" || !arg.startsWith("-")) {
			hasPattern = true;
			continue;
		}
		if (arg === "--") {
			literal = true;
			continue;
		}
		if (arg === "--no-heading" || arg.startsWith("--type=")) continue;
		let needsValue = arg === "--type";
		if (!needsValue) {
			if (arg.startsWith("--")) return false;
			for (let j = 1; j < arg.length; j++) {
				switch (arg[j]) {
					case "n":
					case "i":
					case "F":
					case "l":
					case "c":
						continue;
					case "g":
						// The rest of a cluster is glob data, never more flags.
						needsValue = j + 1 === arg.length;
						j = arg.length;
						break;
					default:
						return false;
				}
			}
		}
		if (needsValue) {
			const value = argv[++i];
			// Go consumes any next word, but native clap does not consume an option.
			if (value === undefined || (value !== "-" && value.startsWith("-"))) return false;
		}
	}
	return hasPattern;
}

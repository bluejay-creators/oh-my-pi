import * as fs from "node:fs";
import * as path from "node:path";
import { shellBuiltins, shellReservedCommandNames } from "@oh-my-pi/pi-natives";
import { resolveTrustedApprovalExecutable } from "./bash-executable-trust";

const extraNames = new Set(shellBuiltins({
	PI_DISABLE_UUTILS_BUILTINS: "0", PI_DISABLE_UUTILS_DESTRUCTIVE: "0",
	PI_DISABLE_RM_BUILTIN: "0", PI_DISABLE_MV_BUILTIN: "0", PI_DISABLE_NOHUP_BUILTIN: "0",
}));
const reservedNames = new Set(shellReservedCommandNames());
const intrinsicNames = ["echo", "pwd", "printf"];

const fileBuiltinFlags: Record<string, { short: string; long: readonly string[] }> = {
	cat: { short: "AbeEnstTuv", long: ["--show-all", "--number-nonblank", "--show-ends", "--number",
		"--squeeze-blank", "--show-tabs", "--show-nonprinting"] },
	ls: { short: "laAh1tSrdF", long: ["--long", "--all", "--almost-all", "--human-readable", "--reverse", "--directory", "--classify"] },
	head: { short: "qvz", long: ["--quiet", "--silent", "--verbose", "--zero-terminated"] },
	wc: { short: "cmlLw", long: ["--bytes", "--chars", "--lines", "--max-line-length", "--words"] },
};

function unsignedCount(value: string | undefined): boolean {
	if (value === undefined || !/^[0-9]+$/u.test(value)) return false;
	let start = 0;
	while (value[start] === "0") start++;
	const digits = value.length - start;
	return digits < 20 || (digits === 20 && value.slice(start) <= "18446744073709551615");
}

/** Exact marker grammar audited with the checker; this is NOT the external GNU/BSD flag table. */
function auditedBuiltinArgv(argv: readonly string[]): boolean {
	const name = argv[0]!;
	if (name === "echo") {
		for (let index = 1; index < argv.length; index++) {
			const arg = argv[index]!;
			if (/^-[neE]+$/u.test(arg)) continue;
			return !arg.startsWith("-");
		}
		return true;
	}
	if (name === "pwd") {
		for (let index = 1; index < argv.length; index++) {
			const arg = argv[index]!;
			if (arg === "--") return index === argv.length - 1;
			if (!/^-[LP]+$/u.test(arg)) return false;
		}
		return true;
	}
	if (name === "printf") {
		const format = argv[argv[1] === "--" ? 2 : 1];
		if (format === undefined || (argv[1] !== "--" && format.startsWith("-"))) return false;
		for (let index = 0; index < format.length; index++) {
			if (format[index] === "%" && !["s", "%"].includes(format[++index] ?? "")) return false;
			if (format[index] === "\\" && !"abefnrtv\\".includes(format[++index] ?? "\0")) return false;
		}
		return true;
	}
	const flags = fileBuiltinFlags[name];
	if (!flags) return false;
	let options = true;
	for (let index = 1; index < argv.length; index++) {
		const arg = argv[index]!;
		if (!options || arg === "-" || !arg.startsWith("-")) continue;
		if (arg === "--") {
			options = false;
			continue;
		}
		if (arg.startsWith("--")) {
			if (flags.long.includes(arg)) continue;
			const equals = arg.indexOf("=");
			const option = equals < 0 ? arg : arg.slice(0, equals);
			if (name !== "head" || !["--lines", "--bytes"].includes(option) ||
				!unsignedCount(equals < 0 ? argv[++index] : arg.slice(equals + 1))) return false;
			continue;
		}
		for (let letter = 1; letter < arg.length; letter++) {
			if (flags.short.includes(arg[letter]!)) continue;
			if (name !== "head" || !"nc".includes(arg[letter]!) ||
				!unsignedCount(letter + 1 < arg.length ? arg.slice(letter + 1) : argv[++index])) return false;
			break;
		}
	}
	return true;
}
/** Native time.rs:58-85: unknown option letters before COMMAND fall through to PATH. */
function timeUsesPath(argv: readonly string[]): boolean {
	for (const arg of argv.slice(1)) {
		if (arg === "--" || arg === "-" || !arg.startsWith("-")) break;
		if (!/^[lpv]+$/u.test(arg.slice(1))) return true;
	}
	return false;
}

/** Mirror native precedence; never substitute a PATH executable for a utility that runs in-process. */
export function resolveBashCmdcheckExecutable(
	argv: readonly string[], cwd: string, searchPath: string | undefined,
	enabledBuiltins: readonly string[], script?: string,
): string | undefined {
	const program = argv[0];
	if (!program) return undefined;
	if (!path.isAbsolute(program)) {
		if (program.includes("/")) return undefined;
		const escaped = program.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
		if (script && new RegExp(`^(?:${escaped}\\s*\\(\\)|alias ${escaped}=)`, "mu").test(script)) return undefined;
		const intrinsic = intrinsicNames.includes(program);
		const disabled = script && new RegExp(`^enable -n ${escaped}$`, "mu").test(script);
		if (intrinsic && !disabled) return auditedBuiltinArgv(argv) ? `omp-builtin:${program}` : undefined;
		if (reservedNames.has(program) && !extraNames.has(program) && program !== "git" && !disabled) return undefined;
		if (enabledBuiltins.includes(program)) {
			if (!(program === "time" && timeUsesPath(argv))) {
				return auditedBuiltinArgv(argv) ? `omp-builtin:${program}` : undefined;
			}
		}
		if (searchPath === undefined || process.platform === "win32") return undefined;
	}
	const selected = resolveTrustedApprovalExecutable(program, searchPath, cwd);
	if (!selected) return undefined;
	try { return fs.realpathSync(selected); } catch { return undefined; }
}

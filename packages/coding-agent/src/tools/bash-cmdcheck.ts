import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import * as os from "node:os";
import { logger } from "@oh-my-pi/pi-utils";
import { shellBuiltins } from "@oh-my-pi/pi-natives";
import type { Settings } from "../config/settings";
import type { ToolSession } from ".";
import { resolveImmutableCmdcheckFile } from "./bash-cmdcheck-trust";
import { resolveBashCmdcheckExecutable } from "./bash-cmdcheck-dispatch";
import { unwrapBashCmdcheckSource } from "./bash-cmdcheck-source";

export interface CmdcheckEnvironment {
	path?: string;
	source: "shell" | "snapshot";
	script?: string;
	env: Record<string, string>;
	builtins: readonly string[];
	generation?: number;
	seedStatus?: "ready" | "pending" | "stale" | "unseeded";
	shellStateKnown?: boolean;
}

interface ShellEnvironmentSeed {
	sessionId: string | undefined;
	generation: number;
	status: "ready" | "pending" | "stale";
	cwd?: string;
	environment?: CmdcheckEnvironment;
}
export interface BashCmdcheckSeedIdentity {
	sessionId: string | undefined;
	generation: number;
	deadline: number;
}
const shellEnvironments = new WeakMap<ToolSession, ShellEnvironmentSeed>();
const CHECKER_ENV_KEYS = ["PATH", "HOME", "XDG_CONFIG_HOME", "RIPGREP_CONFIG_PATH", "GH_PAGER", "PAGER",
	"GH_FORCE_TTY", "GH_CONFIG_DIR", "GIT_PAGER", "LESS", "LESSOPEN", "BASH_ENV", "ENV", "CDPATH", "SHELLOPTS", "BASHOPTS"];
const SET_OPTIONS = new Set("allexport braceexpand emacs errexit errtrace functrace hashall histexpand history ignoreeof interactive-comments keyword monitor noclobber noexec noglob nolog notify nounset onecmd physical pipefail posix privileged verbose vi xtrace".split(" "));
const SAFE_SET_OPTIONS = new Set("braceexpand errexit hashall interactive-comments nounset pipefail".split(" "));
const SHOPT_OPTIONS = new Set("array_expand_once assoc_expand_once autocd bash_source_fullpath cdable_vars cdspell checkhash checkjobs checkwinsize cmdhist compat31 compat32 compat40 compat41 compat42 compat43 compat44 complete_fullquote direxpand dirspell dotglob execfail expand_aliases extdebug extglob extquote failglob force_fignore globasciiranges globskipdots globstar gnu_errfmt histappend histreedit histverify hostcomplete huponexit inherit_errexit interactive_comments lastpipe lithist localvar_inherit localvar_unset login_shell mailwarn no_empty_cmd_completion nocaseglob nocasematch noexpand_translation nullglob patsub_replacement progcomp progcomp_alias promptvars restricted_shell shift_verbose sourcepath varredir_close xpg_echo".split(" "));
const SAFE_SHOPT_OPTIONS = new Set("cmdhist complete_fullquote expand_aliases extquote force_fignore globasciiranges globskipdots hostcomplete interactive_comments patsub_replacement progcomp promptvars sourcepath".split(" "));

/** Unknown options, inherited traps and private xtrace state cannot acquire a checker grant. */
function knownShellState(script: string | undefined): boolean {
	if (!script || /^trap(?: |$)/mu.test(script) ||
		/^(?:preexec|chpwd|precmd|periodic|zshexit|zshaddhistory|TRAP[A-Z0-9]+)\s*\(\)/mu.test(script) ||
		/^declare [^\n]*\b(?:preexec|chpwd|precmd|periodic|zshexit|zshaddhistory)_functions=/mu.test(script)) return false;
	let xtraceOff = false, physicalOff = false, aliasesKnown = false;
	for (const line of script.split("\n")) {
		const set = /^set ([+-])o ([a-z-]+)$/u.exec(line);
		if (set) {
			if (!SET_OPTIONS.has(set[2]!) || (set[1] === "-" && !SAFE_SET_OPTIONS.has(set[2]!))) return false;
			if (set[2] === "xtrace") xtraceOff = set[1] === "+";
			if (set[2] === "physical") physicalOff = set[1] === "+";
			continue;
		}
		const shopt = /^shopt -([su]) ([a-z0-9_]+)$/u.exec(line);
		if (!shopt) break;
		if (!SHOPT_OPTIONS.has(shopt[2]!) || (shopt[1] === "s" && !SAFE_SHOPT_OPTIONS.has(shopt[2]!))) return false;
		if (shopt[2] === "expand_aliases") aliasesKnown = true;
	}
	return xtraceOff && physicalOff && aliasesKnown;
}

function checkerEnabled(settings: Settings): boolean {
	const bash = settings.getGlobalSettings?.().bash;
	const config = bash && typeof bash === "object" ? (bash as Record<string, unknown>).cmdcheck : undefined;
	return !!config && typeof config === "object" && (config as Record<string, unknown>).enabled === true;
}

/** Invalidate before native execution as well as when the latest completion begins its refresh. */
export function beginBashCmdcheckRefresh(session: ToolSession, sessionId: string | undefined, timeoutMs = 500): BashCmdcheckSeedIdentity {
	const generation = (shellEnvironments.get(session)?.generation ?? 0) + 1;
	shellEnvironments.set(session, { sessionId, generation, status: "pending" });
	return { sessionId, generation, deadline: performance.now() + timeoutMs };
}

export function invalidateBashCmdcheckEnvironment(session: ToolSession, sessionId: string | undefined): void {
	if (checkerEnabled(session.settings)) beginBashCmdcheckRefresh(session, sessionId, Number.POSITIVE_INFINITY);
}

/** Off the critical path. A late result cannot replace a newer, pending, failed or expired generation. */
export function refreshBashCmdcheckEnvironment(session: ToolSession, cwd: string, sessionId: string | undefined,
	read: (signal: AbortSignal) => Promise<{ env: Record<string, string>; script: string }>): void {
	if (!checkerEnabled(session.settings)) return;
	const started = performance.now();
	const identity = beginBashCmdcheckRefresh(session, sessionId);
	const controller = new AbortController();
	const expired = Promise.withResolvers<never>();
	controller.signal.addEventListener("abort", () => expired.reject(new Error("Shell seed deadline exceeded")), { once: true });
	const timeout = setTimeout(() => {
		recordBashCmdcheckEnvironment(session, cwd, undefined, undefined, identity);
		controller.abort();
	}, 500);
	timeout.unref();
	const pending = Promise.resolve().then(() => read(controller.signal));
	void Promise.race([pending, expired.promise])
		.then(seed => recordBashCmdcheckEnvironment(session, cwd, seed.env, seed.script, identity))
		.catch(() => recordBashCmdcheckEnvironment(session, cwd, undefined, undefined, identity))
		.finally(() => {
			clearTimeout(timeout);
			const latest = shellEnvironments.get(session);
			const status = latest?.generation === identity.generation ? latest.status : "superseded";
			logger.debug("bash.cmdcheck.seed", { verdict: status === "ready" && latest?.environment?.shellStateKnown ? "ready" : "defer",
				class: status, latencyMs: performance.now() - started });
		});
}

/** Transport only environment variables that can select executable/configuration/pager behavior. */
function checkerEnvironment(env: Record<string, string | undefined>): Record<string, string> {
	const selected: Record<string, string> = {};
	for (const [key, value] of Object.entries(env)) {
		if (value === undefined) continue;
		if (key.startsWith("BASH_FUNC_")) selected[key] = ""; // Presence only: never transmit exported function bodies.
		else if (CHECKER_ENV_KEYS.includes(key) || key.startsWith("GIT_")) {
			selected[key] = value;
		}
	}
	return selected;
}

/** Called only after a real persistent-shell refresh; a failed refresh clears stale state. */
export function recordBashCmdcheckEnvironment(session: ToolSession, cwd: string, env?: Record<string, string>, script?: string,
	identity: { sessionId: string | undefined; generation?: number; deadline?: number } = { sessionId: session.getSessionId?.() ?? undefined }): void {
	const current = shellEnvironments.get(session);
	if (identity.generation !== undefined && (!current || current.sessionId !== identity.sessionId ||
		current.generation !== identity.generation || current.status !== "pending")) return;
	const generation = identity.generation ?? (current?.generation ?? 0) + 1;
	if (!env || (identity.deadline !== undefined && performance.now() > identity.deadline)) {
		shellEnvironments.set(session, { sessionId: identity.sessionId, generation, status: "stale" });
		return;
	}
	shellEnvironments.set(session, { sessionId: identity.sessionId, generation, status: "ready", cwd: fs.realpathSync(cwd),
		environment: { path: env.PATH, source: "shell", script, env: checkerEnvironment(env), generation,
			seedStatus: "ready", shellStateKnown: knownShellState(script),
			builtins: shellBuiltins(session.settings.getShellConfig().env) } });
}

export function getBashCmdcheckEnvironment(session: ToolSession, cwd: string): CmdcheckEnvironment {
	const cached = shellEnvironments.get(session);
	const current = cached?.sessionId === (session.getSessionId?.() ?? undefined) ? cached : undefined;
	if (current?.status === "ready" && current.cwd === cwd && current.environment) return current.environment;
	const shell = session.settings.getShellConfig();
	return { path: shell.env?.PATH ?? process.env.PATH, source: "snapshot", generation: current?.generation,
		seedStatus: current?.status === "pending" ? "pending" : current?.status === "stale" ? "stale" : "unseeded",
		shellStateKnown: false, env: checkerEnvironment(process.env), builtins: shellBuiltins(shell.env) };
}

const CMD_CHECK_CLASSES = ["read", "quoted-data", "unknown", "policy"];

export interface CmdcheckResult {
	verdict: "allow" | "defer" | "deny";
	class: string;
	/** Classification-only unwrapped source, also checked against global deny rules. Never logged. */
	classifiedCommands?: readonly string[];
}

/** Only the persisted global layer may choose or enable an approval executable. */
export function checkBashCommand(settings: Settings, command: string, cwd: string, environment: CmdcheckEnvironment, toolCommands?: ReadonlySet<string>): CmdcheckResult | undefined {
	const started = performance.now();
	let verdict = "defer";
	let commandClass = "unavailable";
	let environmentFd: number | undefined;
	let environmentDirectory: string | undefined;
	try {
		const bash = settings.getGlobalSettings?.().bash;
		const config = bash && typeof bash === "object" ? (bash as Record<string, unknown>).cmdcheck : undefined;
		if (!config || typeof config !== "object" || (config as Record<string, unknown>).enabled !== true) {
			verdict = "disabled";
			return undefined;
		}
		if (environment.source !== "shell" || environment.seedStatus !== "ready" || !environment.shellStateKnown) {
			commandClass = environment.source === "shell" ? "shell-state" : environment.seedStatus ?? "unseeded";
			return undefined;
		}
		const { path: configuredExecutable, policy: configuredPolicy, timeoutMs } = config as Record<string, unknown>;
		const executable = resolveImmutableCmdcheckFile(configuredExecutable, true);
		const policy = resolveImmutableCmdcheckFile(configuredPolicy, false);
		if (!executable || !policy) {
			commandClass = "untrusted-config";
			return undefined;
		}
		cwd = fs.realpathSync(cwd);
		const source = unwrapBashCmdcheckSource(command, environment.env, environment.script, toolCommands);
		if (!source) { commandClass = "unresolved"; return undefined; }
		const segments = source.segments;
		const resolutionCwd = segments.some(segment => segment.cwdUnknown || segment.cwdUnknownAfter || segment.argv?.[0] === "cd") ? undefined : cwd;
		const executables: Array<{ argv: string[]; resolvedExecutable: string }> = [];
		for (const segment of segments) {
			const argv = segment.argv;
			if (!argv?.length || segment.unknownArgv?.length || toolCommands?.has(argv[0]!)) {
				commandClass = "unresolved";
				return undefined;
			}
			const selected = resolveBashCmdcheckExecutable(argv, resolutionCwd, environment.path, environment.builtins,
				segment.nativeShellChild ? undefined : environment.script);
			if (!selected) {
				commandClass = "unresolved";
				return undefined;
			}
			executables.push({ argv: [...argv], resolvedExecutable: selected });
		}
		const timeout = typeof timeoutMs === "number" && Number.isFinite(timeoutMs) && timeoutMs > 0
			? Math.max(1, Math.min(1000, Math.floor(timeoutMs))) : 1000;
		const argv = ["check", "--cwd", cwd, "--policy", policy, "--json"];
		if (environment.path !== undefined) argv.push("--path", environment.path, "--path-source", environment.source);
		// An unlinked read-only descriptor keeps configuration out of argv and inherited env.
		environmentDirectory = fs.mkdtempSync(path.join(os.tmpdir(), "omp-cmdcheck-env-"));
		const environmentFile = path.join(environmentDirectory, "environment.json");
		fs.writeFileSync(environmentFile, JSON.stringify(environment.env), { flag: "wx", mode: 0o600 });
		environmentFd = fs.openSync(environmentFile, "r");
		fs.unlinkSync(environmentFile);
		fs.rmdirSync(environmentDirectory);
		environmentDirectory = undefined;
		argv.push("--env-json", "3", "--env-source", environment.source === "shell" ? "seed" : "snapshot");
		argv.push("--executables-json", JSON.stringify(executables));
		const result = spawnSync(executable, argv, {
			cwd,
			input: source.command,
			encoding: "utf8",
			shell: false,
			// The immutable executable needs no inherited environment. Git inputs travel only in --env-json.
			env: {},
			timeout,
			killSignal: "SIGKILL",
			maxBuffer: 64 * 1024,
			stdio: ["pipe", "pipe", "ignore", environmentFd],
		});
		if (result.error || result.status !== 0 || result.signal || performance.now() - started > timeout) {
			commandClass = (result.error as NodeJS.ErrnoException | undefined)?.code === "ETIMEDOUT"
				? "timeout" : "failed";
			return undefined;
		}
		const output: unknown = JSON.parse(result.stdout);
		if (!output || typeof output !== "object" || Array.isArray(output)) return undefined;
		const value = output as Record<string, unknown>;
		if (value.version !== 1 || Object.keys(value).some(key =>
			!["version", "verdict", "class", "reason", "segments"].includes(key)) ||
			(value.verdict !== "allow" && value.verdict !== "defer" && value.verdict !== "deny") ||
			typeof value.class !== "string" || !CMD_CHECK_CLASSES.includes(value.class) ||
			typeof value.reason !== "string" || !Array.isArray(value.segments) ||
			value.segments.some(segment => !segment || typeof segment !== "object" || Array.isArray(segment) ||
				Object.keys(segment).some(key => !["argv", "kind", "resolvedExecutable"].includes(key)) ||
				!Array.isArray(segment.argv) || !segment.argv.length || segment.argv.some((arg: unknown) => typeof arg !== "string") ||
				!["read", "data", "unknown"].includes(segment.kind) || typeof segment.resolvedExecutable !== "string" ||
				(value.verdict === "allow" && !path.isAbsolute(segment.resolvedExecutable) &&
					(!/^[A-Za-z][A-Za-z0-9._-]*$/u.test(segment.argv[0]) ||
						segment.resolvedExecutable !== `omp-builtin:${segment.argv[0]}`)))) {
			commandClass = "malformed";
			return undefined;
		}
		if (value.verdict === "allow" && (value.segments.length !== executables.length ||
			value.segments.some((segment, index) => segment.resolvedExecutable !== executables[index]!.resolvedExecutable ||
				!Bun.deepEquals(segment.argv, executables[index]!.argv) ||
				(value.class === "read" ? segment.kind !== "read" : !["read", "data"].includes(segment.kind))))) {
			commandClass = "mismatched";
			return undefined;
		}
		verdict = value.verdict;
		// Only validated protocol enums enter logs; never command source or the checker reason.
		commandClass = value.class;
		return { verdict: value.verdict, class: value.class, ...(source.command !== command ? { classifiedCommands: [source.command, ...source.denyCommands] } : {}) };
	} catch {
		commandClass = "failed";
		return undefined;
	} finally {
		if (environmentFd !== undefined) fs.closeSync(environmentFd);
		if (environmentDirectory !== undefined) fs.rmSync(environmentDirectory, { recursive: true, force: true });
		logger.debug("bash.cmdcheck", { verdict, class: commandClass, latencyMs: performance.now() - started });
	}
}

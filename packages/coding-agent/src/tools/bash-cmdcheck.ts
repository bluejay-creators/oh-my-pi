import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import * as os from "node:os";
import { logger } from "@oh-my-pi/pi-utils";
import { Shell, shellBuiltins } from "@oh-my-pi/pi-natives";
import type { Settings } from "../config/settings";
import { NON_INTERACTIVE_ENV } from "../exec/non-interactive-env";
import { resolveImmutableCmdcheckFile } from "./bash-cmdcheck-trust";
import { isBashCmdcheckSyntaxArgv, resolveBashCmdcheckEnv, resolveBashCmdcheckExecutable } from "./bash-cmdcheck-dispatch";
import { unwrapBashCmdcheckSource } from "./bash-cmdcheck-source";
import { checkCmdcheckFeaturePush, resolvePinnedFeaturePushExecutable } from "./bash-cmdcheck-feature-push";

export interface CmdcheckEnvironment {
	readonly path: string;
	readonly source: "controlled";
	readonly env: Readonly<Record<string, string>>;
	readonly builtins: readonly string[];
	readonly commandClass?: string;
}

export interface CmdcheckResult {
	verdict: "allow" | "defer" | "deny";
	class: string;
	/** Exact immutable environment retained for an honoured allow. Never logged. */
	environment?: CmdcheckEnvironment;
	/** Reviewed constructed execution source, when a class supplies one. */
	command?: string;
	/** Original/intermediate/leaf sources checked against every layer's denies. */
	classifiedCommands?: readonly string[];
}

interface ManagedPolicy {
	path: string;
	enabledClasses: readonly string[];
	classEnv: Readonly<Record<string, readonly string[]>>;
}
const DEFAULT_ENABLED_CLASSES = Object.freeze(["read", "quoted-data"]);
const NO_ENABLED_CLASSES: readonly string[] = Object.freeze([]);
const CLASS_ID = /^[a-z][a-z0-9-]{0,63}$/u;
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/u;
const BASE_ENV = ["HOME", "LANG", "TERM", "USER", "TMPDIR"];
const FIXED_DEFAULTS = ["GIT_PAGER", "GIT_EDITOR", "GIT_SEQUENCE_EDITOR", "GIT_TERMINAL_PROMPT", "PAGER", "GH_PAGER", "LESS"];

function checkerConfig(settings: Settings): Record<string, unknown> | undefined {
	const bash = settings.getGlobalSettings?.().bash;
	const config = bash && typeof bash === "object" ? (bash as Record<string, unknown>).cmdcheck : undefined;
	return config && typeof config === "object" && !Array.isArray(config) ? config as Record<string, unknown> : undefined;
}
function readManagedPolicy(settings: Settings): ManagedPolicy | undefined {
	const config = checkerConfig(settings);
	if (config?.enabled !== true) return undefined;
	const policy = resolveImmutableCmdcheckFile(config.policy, false);
	if (!policy) return undefined;
	let fd: number | undefined;
	try {
		fd = fs.openSync(policy, "r");
		if (fs.fstatSync(fd).size > 64 * 1024) return undefined;
		const decoded: unknown = JSON.parse(fs.readFileSync(fd, "utf8"));
		if (!decoded || typeof decoded !== "object" || Array.isArray(decoded)) return undefined;
		const object = decoded as Record<string, unknown>;
		const classes = Object.hasOwn(object, "enabled_classes") ? object.enabled_classes : DEFAULT_ENABLED_CLASSES;
		if (!Array.isArray(classes) || classes.some(value => typeof value !== "string" || !CLASS_ID.test(value))) return undefined;
		const rawEnv = object.class_env_allowlist ?? {};
		if (!rawEnv || typeof rawEnv !== "object" || Array.isArray(rawEnv)) return undefined;
		const classEnv: Record<string, readonly string[]> = Object.create(null);
		for (const [name, values] of Object.entries(rawEnv)) {
			if (!CLASS_ID.test(name) || !Array.isArray(values) ||
				values.some(value => typeof value !== "string" || !ENV_NAME.test(value))) return undefined;
			classEnv[name] = Object.freeze(values);
		}
		return { path: policy, enabledClasses: Object.freeze(classes), classEnv: Object.freeze(classEnv) };
	} catch { return undefined; }
	finally { if (fd !== undefined) fs.closeSync(fd); }
}

/** Operator policy switch, independent of project settings or persistent shell state. */
export function getBashCmdcheckEnabledClasses(settings: Settings): readonly string[] {
	return readManagedPolicy(settings)?.enabledClasses ?? NO_ENABLED_CLASSES;
}
export function isForbiddenCmdcheckEnv(name: string): boolean {
	return name.startsWith("LD_") || name.startsWith("DYLD_") || name.startsWith("BASH_FUNC_") ||
		["BASH_ENV", "ENV", "CDPATH", "SHELLOPTS", "BASHOPTS"].includes(name);
}

/** A stale native addon must not silently ignore inheritEnv:false. */
export function getBashCmdcheckControlledEnvironment(settings: Settings, commandClass?: string): CmdcheckEnvironment | undefined {
	const policy = readManagedPolicy(settings);
	if (!policy || typeof Shell.prototype.inheritsEnv !== "function") return undefined;
	if (commandClass !== undefined && !policy.enabledClasses.includes(commandClass)) return undefined;
	const searchPath = settings.getShellConfig().env?.PATH ?? process.env.PATH;
	if (searchPath === undefined) return undefined;
	const env: Record<string, string> = { PATH: searchPath };
	for (const [key, value] of Object.entries(process.env)) {
		if (value !== undefined && (BASE_ENV.includes(key) || key.startsWith("LC_"))) env[key] = value;
	}
	env.HOME ??= os.homedir();
	for (const name of commandClass === undefined ? [] : policy.classEnv[commandClass] ?? []) {
		if (isForbiddenCmdcheckEnv(name)) return undefined;
		const value = process.env[name];
		if (value !== undefined && name !== "PATH") env[name] = value;
	}
	for (const key of FIXED_DEFAULTS) env[key] = NON_INTERACTIVE_ENV[key]!;
	const builtins = Object.freeze(shellBuiltins(env, false));
	return Object.freeze({ path: searchPath, source: "controlled", env: Object.freeze(env), builtins, commandClass });
}

function timeoutMs(config: Record<string, unknown>): number {
	const value = config.timeoutMs;
	return typeof value === "number" && Number.isFinite(value) && value > 0
		? Math.max(1, Math.min(1000, Math.floor(value))) : 1000;
}

/** One total deadline covers class-specific envs; auth never leaks into another class. */
export function checkBashCommand(settings: Settings, command: string, cwd: string, environment?: CmdcheckEnvironment,
	toolCommands?: ReadonlySet<string>): CmdcheckResult | undefined {
	const config = checkerConfig(settings);
	const started = performance.now();
	if (config?.enabled !== true) {
		logger.debug("bash.cmdcheck", { verdict: "disabled", class: "unavailable", latencyMs: performance.now() - started });
		return undefined;
	}
	const deadline = started + timeoutMs(config);
	if (environment?.commandClass === "feature-push") {
		// The Go deny/read probe gets no class-specific auth selectors. Every value still comes
		// from the retained admission, while all Git proofs and actual dispatch keep that exact object.
		const base: Record<string, string> = {};
		for (const [key, value] of Object.entries(environment.env)) {
			if (key === "PATH" || BASE_ENV.includes(key) || key.startsWith("LC_") || FIXED_DEFAULTS.includes(key)) base[key] = value;
		}
		const probe: CmdcheckEnvironment = Object.freeze({ path: environment.path, source: "controlled",
			env: Object.freeze(base), builtins: Object.freeze(shellBuiltins(base, false)), commandClass: "feature-push" });
		const result = checkWithEnvironment(settings, command, cwd, probe, toolCommands, deadline, environment);
		return result?.verdict === "deny" || (result?.class === "feature-push" && result.command &&
			result.environment === environment) ? result : undefined;
	}
	if (environment) {
		const result = checkWithEnvironment(settings, command, cwd, environment, toolCommands, deadline);
		return result?.verdict === "allow" && environment.commandClass !== undefined && result.class !== environment.commandClass
			? undefined : result;
	}
	const classes = getBashCmdcheckEnabledClasses(settings);
	let attempted = false;
	for (const commandClass of classes.length ? classes : [undefined]) {
		if (performance.now() >= deadline) break;
		const selected = getBashCmdcheckControlledEnvironment(settings, commandClass === "feature-push" ? undefined : commandClass);
		if (!selected) continue;
		attempted = true;
		const result = checkWithEnvironment(settings, command, cwd, selected, toolCommands, deadline);
		if (result?.verdict === "deny") return result;
		if (result?.verdict === "allow" && result.class === commandClass) return result;
	}
	if (!attempted) {
		logger.debug("bash.cmdcheck", { verdict: "defer", class: performance.now() >= deadline ? "timeout" : "controlled-unavailable", latencyMs: performance.now() - started });
	}
	return undefined;
}
function validIdentity(argv: string[], identity: string): boolean {
	return path.isAbsolute(identity) || (/^[A-Za-z][A-Za-z0-9._-]*$/u.test(argv[0]!) &&
		(identity === `omp-builtin:${argv[0]}` || (isBashCmdcheckSyntaxArgv(argv) && identity === `omp-self-shell:${argv[0]}`)));
}
function checkWithEnvironment(settings: Settings, command: string, cwd: string, environment: CmdcheckEnvironment,
	toolCommands: ReadonlySet<string> | undefined, deadline: number, retainedFeatureEnvironment?: CmdcheckEnvironment): CmdcheckResult | undefined {
	const started = performance.now();
	let verdict = "defer", commandClass = "unavailable";
	let environmentFd: number | undefined;
	let environmentDirectory: string | undefined;
	try {
		const config = checkerConfig(settings);
		if (config?.enabled !== true || environment.source !== "controlled") return undefined;
		const executable = resolveImmutableCmdcheckFile(config.path, true);
		const policy = readManagedPolicy(settings);
		if (!executable || !policy) { commandClass = "untrusted-config"; return undefined; }
		cwd = fs.realpathSync(cwd);
		const source = unwrapBashCmdcheckSource(command, environment.env, toolCommands);
		if (!source) { commandClass = "unresolved"; return undefined; }
		const resolutionCwd = source.segments.some(segment => segment.cwdUnknown || segment.cwdUnknownAfter || segment.argv?.[0] === "cd") ? undefined : cwd;
		const leaf = source.segments[0]?.argv;
		const featureAttempt = policy.enabledClasses.includes("feature-push") && source.command === command &&
			source.segments.length === 1 && leaf?.[1] === "push" && path.basename(leaf[0] ?? "") === "git";
		const featurePolicy = featureAttempt
			? JSON.parse(fs.readFileSync(policy.path, "utf8")) as Record<string, unknown> : undefined;
		const featureGit = featurePolicy && resolvePinnedFeaturePushExecutable(featurePolicy.feature_push_git, "git");
		if (featureAttempt && (!featureGit || (leaf![0] !== "git" && leaf![0] !== featureGit))) {
			commandClass = "untrusted-feature-git";
			return undefined;
		}
		const executables: Array<{ argv: string[]; resolvedExecutable: string }> = [];
		const classifiedCommands = [source.command, ...source.denyCommands];
		for (const segment of source.segments) {
			const argv = segment.argv;
			if (!argv?.length || segment.unknownArgv?.length || toolCommands?.has(argv[0]!)) { commandClass = "unresolved"; return undefined; }
			const isEnv = argv[0] === "env" || (path.isAbsolute(argv[0]!) && path.basename(argv[0]!) === "env");
			const wrapped = isEnv ? resolveBashCmdcheckEnv(argv, segment.text, resolutionCwd, environment, toolCommands) : undefined;
			if (isEnv && (!wrapped || segment.resolvedExpansion)) { commandClass = "unresolved"; return undefined; }
			const selected = featureAttempt ? featureGit : wrapped?.resolvedExecutable ??
				resolveBashCmdcheckExecutable(argv, resolutionCwd, environment.path, environment.builtins);
			if (!selected) { commandClass = "unresolved"; return undefined; }
			executables.push({ argv: wrapped?.argv ?? [...argv], resolvedExecutable: selected });
			if (wrapped) classifiedCommands.push(wrapped.innerCommand);
		}
		const remaining = Math.floor(deadline - performance.now());
		if (remaining <= 0) { commandClass = "timeout"; return undefined; }
		const argv = ["check", "--cwd", cwd, "--policy", policy.path, "--json", "--path", environment.path,
			"--path-source", "controlled", "--env-json", "3", "--env-source", "controlled",
			"--executables-json", JSON.stringify(executables)];
		environmentDirectory = fs.mkdtempSync(path.join(os.tmpdir(), "omp-cmdcheck-env-"));
		const file = path.join(environmentDirectory, "environment.json");
		fs.writeFileSync(file, JSON.stringify(environment.env), { flag: "wx", mode: 0o600 });
		environmentFd = fs.openSync(file, "r");
		fs.unlinkSync(file);
		fs.rmdirSync(environmentDirectory);
		environmentDirectory = undefined;
		const result = spawnSync(executable, argv, { cwd, input: source.command, encoding: "utf8", shell: false,
			env: {}, timeout: remaining, killSignal: "SIGKILL", maxBuffer: 64 * 1024,
			stdio: ["pipe", "pipe", "ignore", environmentFd] });
		if (result.error || result.status !== 0 || result.signal || performance.now() > deadline) {
			commandClass = (result.error as NodeJS.ErrnoException | undefined)?.code === "ETIMEDOUT" ? "timeout" : "failed";
			return undefined;
		}
		const output: unknown = JSON.parse(result.stdout);
		if (!output || typeof output !== "object" || Array.isArray(output)) return undefined;
		const value = output as Record<string, unknown>;
		if (value.version !== 1 || Object.keys(value).some(key => !["version", "verdict", "class", "reason", "segments"].includes(key)) ||
			(value.verdict !== "allow" && value.verdict !== "defer" && value.verdict !== "deny") ||
			typeof value.class !== "string" || !CLASS_ID.test(value.class) || typeof value.reason !== "string" || !Array.isArray(value.segments)) {
			commandClass = "malformed"; return undefined;
		}
		for (let index = 0; index < value.segments.length; index++) {
			const segment = value.segments[index];
			if (!segment || typeof segment !== "object" || Array.isArray(segment) ||
				Object.keys(segment).some(key => !["argv", "kind", "resolvedExecutable"].includes(key)) ||
				!Array.isArray(segment.argv) || !segment.argv.length || segment.argv.some((arg: unknown) => typeof arg !== "string") ||
				!["read", "data", "unknown", "durable-client"].includes(segment.kind) || typeof segment.resolvedExecutable !== "string") {
				commandClass = "malformed"; return undefined;
			}
			if (value.verdict === "allow" && (!validIdentity(segment.argv, segment.resolvedExecutable) ||
				value.segments.length !== executables.length || segment.resolvedExecutable !== executables[index]!.resolvedExecutable ||
				!Bun.deepEquals(segment.argv, executables[index]!.argv) ||
				(value.class === "read" ? segment.kind !== "read" : value.class === "durable-client"
					? !policy.enabledClasses.includes("durable-client") || !["read", "data", "durable-client"].includes(segment.kind)
					: !["read", "data"].includes(segment.kind)))) {
				commandClass = "mismatched"; return undefined;
			}
		}
		if (value.verdict === "allow" && (!value.segments.length || (value.class === "durable-client" &&
			!value.segments.some(segment => segment.kind === "durable-client")))) {
			commandClass = "mismatched"; return undefined;
		}
		// The checker owns read classification; this reviewed hook increment owns only a whole literal push.
		// Keep a checker deny authoritative, and do not let unwrapping widen this route.
		if (value.verdict !== "deny" && featureAttempt && featurePolicy && featureGit) {
			const featureEnvironment = retainedFeatureEnvironment ?? (environment.commandClass === "feature-push"
				? environment : getBashCmdcheckControlledEnvironment(settings, "feature-push"));
			const selected = featureGit;
			const owners = featurePolicy.feature_push_allowed_owners;
			const protectedBranches = featurePolicy.protected_branches;
			const execution = selected && featureEnvironment && Array.isArray(owners) && owners.length > 0 &&
				owners.every(owner => typeof owner === "string" && /^[A-Za-z0-9][A-Za-z0-9-]{0,38}$/u.test(owner)) &&
				Array.isArray(protectedBranches) && protectedBranches.every(branch => typeof branch === "string" &&
					(branch === "*" || /^[A-Za-z0-9][A-Za-z0-9._/-]*(?:\/\*)?$/u.test(branch))) &&
				checkCmdcheckFeaturePush(command, cwd, selected, featureEnvironment.env, owners, protectedBranches, featurePolicy.feature_push_gh);
			if (execution && featureEnvironment) {
				verdict = "allow";
				commandClass = "feature-push";
				return { verdict: "allow", class: "feature-push", environment: featureEnvironment, command: execution,
					classifiedCommands: [execution] };
			}
		}
		verdict = value.verdict;
		commandClass = value.class;
		return { verdict: value.verdict, class: value.class, ...(value.verdict === "allow" ? { environment } : {}),
			classifiedCommands };
	} catch { commandClass = "failed"; return undefined; }
	finally {
		if (environmentFd !== undefined) fs.closeSync(environmentFd);
		if (environmentDirectory !== undefined) fs.rmSync(environmentDirectory, { recursive: true, force: true });
		logger.debug("bash.cmdcheck", { verdict, class: commandClass, latencyMs: performance.now() - started });
	}
}

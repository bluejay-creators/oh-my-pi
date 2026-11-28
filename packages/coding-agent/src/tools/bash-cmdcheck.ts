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
import { extractApprovalShellSegments } from "./shell-tokenize";

export interface CmdcheckEnvironment {
	path?: string;
	source: "shell" | "snapshot";
	script?: string;
	env: Record<string, string>;
	builtins: readonly string[];
}

const shellEnvironments = new WeakMap<ToolSession, { sessionId: string | undefined; cwd: string; environment: CmdcheckEnvironment }>();
const CHECKER_ENV_KEYS = ["PATH", "HOME", "XDG_CONFIG_HOME", "RIPGREP_CONFIG_PATH", "GH_PAGER", "PAGER",
	"GH_FORCE_TTY", "GH_CONFIG_DIR", "GIT_PAGER", "LESS", "LESSOPEN"];

/** Transport only environment variables that can select executable/configuration/pager behavior. */
function checkerEnvironment(env: Record<string, string | undefined>): Record<string, string> {
	const selected: Record<string, string> = {};
	for (const [key, value] of Object.entries(env)) {
		if (value !== undefined && (CHECKER_ENV_KEYS.includes(key) || key.startsWith("GIT_"))) {
			selected[key] = value;
		}
	}
	return selected;
}

/** Called only after a real persistent-shell refresh; a failed refresh clears stale state. */
export function recordBashCmdcheckEnvironment(session: ToolSession, cwd: string, env?: Record<string, string>, script?: string,
	identity = { sessionId: session.getSessionId?.() ?? undefined }): void {
	if (!env) {
		shellEnvironments.delete(session);
		return;
	}
	shellEnvironments.set(session, { sessionId: identity.sessionId, cwd: fs.realpathSync(cwd),
		environment: { path: env.PATH, source: "shell", script, env: checkerEnvironment(env),
			builtins: shellBuiltins(session.settings.getShellConfig().env) } });
}

export function getBashCmdcheckEnvironment(session: ToolSession, cwd: string): CmdcheckEnvironment {
	const cached = shellEnvironments.get(session);
	if (cached && cached.sessionId === (session.getSessionId?.() ?? undefined) && cached.cwd === cwd) return cached.environment;
	const shell = session.settings.getShellConfig();
	return { path: shell.env?.PATH ?? process.env.PATH, source: "snapshot",
		env: checkerEnvironment(process.env), builtins: shellBuiltins(shell.env) };
}

const CMD_CHECK_CLASSES = ["read", "quoted-data", "unknown", "policy"];

export interface CmdcheckResult {
	verdict: "allow" | "defer" | "deny";
	class: string;
}

/** Only the persisted global layer may choose or enable an approval executable. */
export function checkBashCommand(settings: Settings, command: string, cwd: string, environment: CmdcheckEnvironment): CmdcheckResult | undefined {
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
		const { path: configuredExecutable, policy: configuredPolicy, timeoutMs } = config as Record<string, unknown>;
		const executable = resolveImmutableCmdcheckFile(configuredExecutable, true);
		const policy = resolveImmutableCmdcheckFile(configuredPolicy, false);
		if (!executable || !policy) {
			commandClass = "untrusted-config";
			return undefined;
		}
		cwd = fs.realpathSync(cwd);
		const segments = extractApprovalShellSegments(command);
		if (!segments?.length) return undefined;
		const executables: Array<{ argv: string[]; resolvedExecutable: string }> = [];
		for (const segment of segments) {
			const argv = segment.argv;
			if (!argv?.length || segment.unknownArgv?.length || segment.shellStateUnknown ||
				segment.cwdUnknown || segment.cwdUnknownAfter) {
				commandClass = "unresolved";
				return undefined;
			}
			const selected = resolveBashCmdcheckExecutable(argv, cwd, environment.path, environment.builtins, environment.script);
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
			input: command,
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
		return { verdict: value.verdict, class: value.class };
	} catch {
		commandClass = "failed";
		return undefined;
	} finally {
		if (environmentFd !== undefined) fs.closeSync(environmentFd);
		if (environmentDirectory !== undefined) fs.rmSync(environmentDirectory, { recursive: true, force: true });
		logger.debug("bash.cmdcheck", { verdict, class: commandClass, latencyMs: performance.now() - started });
	}
}

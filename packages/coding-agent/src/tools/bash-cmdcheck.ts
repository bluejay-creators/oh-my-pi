import { spawnSync } from "node:child_process";
import * as path from "node:path";
import { logger } from "@oh-my-pi/pi-utils";
import type { Settings } from "../config/settings";

interface CmdcheckResult {
	verdict: "allow" | "defer" | "deny";
	class: string;
}

/** Only the persisted global layer may choose or enable an approval executable. */
export function checkBashCommand(settings: Settings, command: string, cwd: string, searchPath?: string): CmdcheckResult | undefined {
	const started = performance.now();
	let verdict = "defer";
	let commandClass = "unavailable";
	try {
		const bash = settings.getGlobalSettings?.().bash;
		const config = bash && typeof bash === "object" ? (bash as Record<string, unknown>).cmdcheck : undefined;
		if (!config || typeof config !== "object" || (config as Record<string, unknown>).enabled !== true) {
			verdict = "disabled";
			return undefined;
		}
		const { path: executable, policy, timeoutMs } = config as Record<string, unknown>;
		if (typeof executable !== "string" || !path.isAbsolute(executable) ||
			typeof policy !== "string" || !path.isAbsolute(policy)) {
			commandClass = "invalid-config";
			return undefined;
		}
		const timeout = typeof timeoutMs === "number" && Number.isFinite(timeoutMs) && timeoutMs > 0
			? Math.max(1, Math.min(1000, Math.floor(timeoutMs))) : 1000;
		const argv = ["check", "--cwd", cwd, "--policy", policy, "--json"];
		if (searchPath !== undefined) argv.push("--path", searchPath, "--path-source", "snapshot");
		const result = spawnSync(executable, argv, {
			cwd,
			input: command,
			encoding: "utf8",
			shell: false,
			timeout,
			killSignal: "SIGKILL",
			maxBuffer: 64 * 1024,
			stdio: ["pipe", "pipe", "ignore"],
		});
		if (result.error || result.status !== 0 || result.signal || performance.now() - started > timeout) {
			commandClass = (result.error as NodeJS.ErrnoException | undefined)?.code === "ETIMEDOUT"
				? "timeout" : "failed";
			return undefined;
		}
		const output: unknown = JSON.parse(result.stdout);
		if (!output || typeof output !== "object") return undefined;
		const value = output as Record<string, unknown>;
		if ((value.verdict !== "allow" && value.verdict !== "defer" && value.verdict !== "deny") ||
			typeof value.class !== "string" || typeof value.reason !== "string" || !Array.isArray(value.segments)) {
			commandClass = "malformed";
			return undefined;
		}
		verdict = value.verdict;
		// Do not copy arbitrary checker strings into logs: they may contain source text.
		commandClass = ["read", "quoted-data"].includes(value.class) ? value.class : "other";
		return { verdict: value.verdict, class: value.class };
	} catch {
		commandClass = "failed";
		return undefined;
	} finally {
		logger.debug("bash.cmdcheck", { verdict, class: commandClass, latencyMs: performance.now() - started });
	}
}

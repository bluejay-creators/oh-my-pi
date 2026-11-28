import { randomBytes } from "node:crypto";
import { readFile, stat } from "node:fs/promises";
import { isAbsolute } from "node:path";
import { logger } from "@oh-my-pi/pi-utils";
import type { Settings } from "../config/settings";
import { attachedCaptainRole } from "./captain-grant-attachment";
import { type CaptainShellAction, type GrantPin, captainShellActionDigest, parseCaptainGrantJson, trustedGrantExecutable, trustedGrantFile, trustedGrantPins, verifyCaptainGrantProof } from "./captain-grant-proof";
import { cfgToolsCaptainGrant, DEFAULT_CAPTAIN_GRANT_POLICY } from "./settings";
import { extractGrantApprovalShellSegment } from "./shell-tokenize";

const KNOWN_INPUTS: Record<string, true> = {
	command: true, cwd: true, i: true, timeout: true, pty: true, async: true, notify: true, name: true, ready: true,
};
const EMPTY_STDIN = new Uint8Array(0);

interface CaptainGrantPolicy {
	v: 1;
	helper: string;
	interpreters: string[];
	pins: string;
	presencePolicy: string;
	signerSocket: string;
	delivery: "signer-ledger";
	durableSocket: string;
	role?: string;
	auditHome?: string;
}

async function readCaptainGrantPolicy(path: string): Promise<CaptainGrantPolicy | undefined> {
	const file = await trustedGrantFile(path);
	if (!file || (await stat(file)).size > 16_384) return;
	const raw = parseCaptainGrantJson(new TextDecoder("utf-8", { fatal: true }).decode(await readFile(file)));
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return;
	const policy = raw as Record<string, unknown>;
	const paths = ["helper", "pins", "presencePolicy", "signerSocket", "durableSocket"];
	const fields = ["v", ...paths, "interpreters", "delivery", "role", "auditHome"];
	if (policy.v !== 1 || policy.delivery !== "signer-ledger" || Object.keys(policy).some(key => !fields.includes(key)) ||
		paths.some(key => typeof policy[key] !== "string" || !isAbsolute(policy[key] as string)) ||
		!Array.isArray(policy.interpreters) || policy.interpreters.length < 1 || policy.interpreters.length > 8 ||
		policy.interpreters.some(value => typeof value !== "string" || !isAbsolute(value)) ||
		(policy.role !== undefined && (typeof policy.role !== "string" || !policy.role)) ||
		(policy.auditHome !== undefined && (typeof policy.auditHome !== "string" || !isAbsolute(policy.auditHome)))) return;
	return policy as unknown as CaptainGrantPolicy;
}

export interface CaptainGrantInvocation {
	argv: readonly string[];
	env: Record<string, string | undefined>;
	action: CaptainShellAction;
	role: string;
	callId: string;
	nonce: string;
	pins: readonly GrantPin[];
}

export interface VerifiedCaptainSpend {
	grantId: string;
	askId: string;
	spendId: number;
}

/** Bounded helper transport plus native proof verification; this never executes the approved shell command. */
export async function requestCaptainGrantProof(
	request: CaptainGrantInvocation,
	signal?: AbortSignal,
): Promise<VerifiedCaptainSpend | undefined> {
	let child: Bun.Subprocess<Uint8Array<ArrayBuffer>, "pipe", "ignore"> | undefined;
	const deadline = Promise.withResolvers<undefined>();
	let stopped = false;
	const stop = () => { stopped = true; child?.kill("SIGKILL"); deadline.resolve(undefined); };
	const timer = setTimeout(stop, 1000);
	signal?.addEventListener("abort", stop, { once: true });
	try {
		if (signal?.aborted) return;
		return await Promise.race([
			(async () => {
				const reply = async (args: string[], stdin: Uint8Array<ArrayBuffer>): Promise<unknown> => {
					if (stopped || signal?.aborted) throw new Error("Captain grant deadline");
					child = Bun.spawn([...request.argv, ...args], { stdin, stdout: "pipe",
						stderr: "ignore", cwd: "/", env: request.env });
					const reader = child.stdout.getReader();
					const chunks: Uint8Array[] = [];
					let size = 0;
					for (;;) {
						const { value, done } = await reader.read();
						if (done) break;
						size += value.length;
						if (size > 131_072) throw new Error("Oversized captain grant proof");
						chunks.push(value);
					}
					if (await child.exited !== 0 || stopped || signal?.aborted) throw new Error("Captain grant helper failed");
					return parseCaptainGrantJson(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks)));
				};
				const digest = captainShellActionDigest(request.action);
				const discovery = await reply(["offer-status", "--action-sha256", digest], EMPTY_STDIN);
				if (!discovery || typeof discovery !== "object" || Array.isArray(discovery)) return;
				const status = discovery as Record<string, unknown>;
				if (status.state !== "decided" || status.action_sha256 !== digest || status.role !== request.role ||
					typeof status.card_id !== "string" || !/^act-[0-9a-f]{32}$/.test(status.card_id) ||
					!Array.isArray(status.grant_ids) || status.grant_ids.length !== 1 || typeof status.grant_ids[0] !== "string") return;
				const result = await reply([
					"authorize", "--hook", "omp", "--require-uv-single-use", "--card-id", status.card_id,
					"--role", request.role, "--call-id", request.callId, "--action-file", "-",
					"--attempt-nonce", request.nonce, "--include-proof",
				], new TextEncoder().encode(JSON.stringify(request.action)));
				if (!verifyCaptainGrantProof(result, request.pins, request) || result.receipt.card_id !== status.card_id ||
					result.receipt.grant_id !== status.grant_ids[0]) return;
				return { grantId: result.receipt.grant_id, askId: result.receipt.card_id, spendId: result.receipt.signer_seq };
			})().catch(() => undefined),
			deadline.promise,
		]);
	} finally {
		clearTimeout(timer);
		signal?.removeEventListener("abort", stop);
		child?.kill("SIGKILL");
	}
}

/** Only the final native bash prompt may cross this seam. Errors retain that prompt. */
export async function spendCaptainGrant(
	params: unknown,
	cwd: string,
	callId: string,
	sessionId: string,
	settings?: Settings,
	signal?: AbortSignal,
): Promise<boolean> {
	if (!settings || !sessionId || signal?.aborted || !params || typeof params !== "object") return false;
	const selection = cfgToolsCaptainGrant.get(settings);
	if (selection.enabled !== true || !isAbsolute(cwd)) return false;
	const input = params as Record<string, unknown>;
	if (typeof input.command !== "string" || input.cwd !== cwd) return false;
	// Reject unknown execution semantics, shell state, expansion and every compound separator.
	if (Object.keys(input).some(key => !Object.hasOwn(KNOWN_INPUTS, key))) return false;
	const command = input.command;
	if (!extractGrantApprovalShellSegment(command)) return false;
	const controller = new AbortController();
	const timeout = Promise.withResolvers<false>();
	const timer = setTimeout(() => { controller.abort(); timeout.resolve(false); }, 1000);
	const cancel = () => { controller.abort(); timeout.resolve(false); };
	signal?.addEventListener("abort", cancel, { once: true });
	if (signal?.aborted) cancel();
	try {
		return await Promise.race([
			(async () => {
				const config = await readCaptainGrantPolicy(selection.file ?? DEFAULT_CAPTAIN_GRANT_POLICY);
				if (!config || controller.signal.aborted) return false;
				const [argv, pins, policy] = await Promise.all([
					(async () => {
						for (const interpreter of config.interpreters) {
							const candidate = await trustedGrantExecutable(config.helper, interpreter);
							if (candidate) return candidate;
						}
						return undefined;
					})(),
					trustedGrantPins(config.pins),
					trustedGrantFile(config.presencePolicy),
				]);
				if (!argv || !pins || !policy || controller.signal.aborted) return false;
				const role = await attachedCaptainRole(config.durableSocket!, sessionId, config.role, controller.signal);
				if (!role || controller.signal.aborted) return false;
				const action = { command, cwd, tool: "shell" as const };
				const nonce = randomBytes(32).toString("hex");
				// No pane environment reaches Python: it cannot replace pins, policy, modules or the interpreter.
				const env: Record<string, string> = {
					PATH: "/usr/bin:/bin",
					_CAPTAIN_SIGNER_REEXEC: "1",
					CAPTAIN_SIGNER_PUBKEYS: config.pins!,
					CAPTAIN_PRESENCE_POLICY: policy,
					CAPTAIN_SIGNER_SOCK: config.signerSocket!,
					CAPTAIN_GRANT_SESSION_ID: sessionId,
				};
				if (config.auditHome && isAbsolute(config.auditHome)) env.FM_HOME = config.auditHome;
				const spent = await requestCaptainGrantProof({ argv, env, action, role, callId, nonce, pins }, controller.signal);
				if (!spent || controller.signal.aborted) return false;
				logger.info("Captain grant spent", { ...spent, at: new Date().toISOString(), sessionId, toolCallId: callId });
				if (await attachedCaptainRole(config.durableSocket!, sessionId, role, controller.signal) !== role ||
					controller.signal.aborted) return false;
				return true;
			})().catch(() => false),
			timeout.promise,
		]);
	} finally {
		controller.abort();
		clearTimeout(timer);
		signal?.removeEventListener("abort", cancel);
	}
}

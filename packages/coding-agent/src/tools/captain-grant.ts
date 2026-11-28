import { randomBytes } from "node:crypto";
import { readFile, stat } from "node:fs/promises";
import { isAbsolute } from "node:path";
import { logger } from "@oh-my-pi/pi-utils";
import type { Settings } from "../config/settings";
import { getTerminalId } from "../utils/ttyid";
import { type CaptainGrantRequester, type CaptainGrantSpender, type GrantPin, parseCaptainGrantJson, trustedGrantExecutable, trustedGrantFile, trustedGrantPins, verifyCaptainGrantProof } from "./captain-grant-proof";
import { cfgToolsCaptainGrant, DEFAULT_CAPTAIN_GRANT_POLICY } from "./settings";
import { extractGrantApprovalShellSegment } from "./shell-tokenize";
import { type CaptainGrantAction, type CaptainGrantActionKind, captainGrantActionDigest, isCaptainGrantAction } from "./captain-grant-action";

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
	auditHome?: string;
}

async function readCaptainGrantPolicy(path: string): Promise<CaptainGrantPolicy | undefined> {
	const file = await trustedGrantFile(path);
	if (!file || (await stat(file)).size > 16_384) return;
	const raw = parseCaptainGrantJson(new TextDecoder("utf-8", { fatal: true }).decode(await readFile(file)));
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return;
	const policy = raw as Record<string, unknown>;
	const paths = ["helper", "pins", "presencePolicy", "signerSocket"];
	const fields = ["v", ...paths, "interpreters", "delivery", "auditHome"];
	if (policy.v !== 1 || policy.delivery !== "signer-ledger" || Object.keys(policy).some(key => !fields.includes(key)) ||
		paths.some(key => typeof policy[key] !== "string" || !isAbsolute(policy[key] as string)) ||
		!Array.isArray(policy.interpreters) || policy.interpreters.length < 1 || policy.interpreters.length > 8 ||
		policy.interpreters.some(value => typeof value !== "string" || !isAbsolute(value)) ||
		(policy.auditHome !== undefined && (typeof policy.auditHome !== "string" || !isAbsolute(policy.auditHome)))) return;
	return policy as unknown as CaptainGrantPolicy;
}

export interface CaptainGrantInvocation {
	argv: readonly string[];
	env: Record<string, string | undefined>;
	actionKind: CaptainGrantActionKind;
	action: CaptainGrantAction;
	spender: CaptainGrantSpender;
	callId: string;
	nonce: string;
	pins: readonly GrantPin[];
}

export interface VerifiedCaptainSpend {
	grantId: string;
	askId: string;
	spendId: number;
	requester: CaptainGrantRequester;
	spender: CaptainGrantSpender;
}

/** Host observations for auditing only. Same-UID processes can forge identity claims. */
export function currentCaptainGrantSpender(sessionId: string): CaptainGrantSpender {
	const observed = process.env.HERDR_PANE_ID ?? getTerminalId();
	const pane = observed && observed.length <= 200 && !/[\u0000-\u001f\u007f]/.test(observed) ? observed : null;
	return { label: "UNVERIFIED", session_id: sessionId, pid: process.pid, pane };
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
				const digest = captainGrantActionDigest(request.actionKind, request.action);
				const discovery = await reply(["offer-status", "--action-sha256", digest], EMPTY_STDIN);
				if (!discovery || typeof discovery !== "object" || Array.isArray(discovery)) return;
				const status = discovery as Record<string, unknown>;
				if (status.state !== "decided" || status.action_sha256 !== digest || typeof status.role !== "string" ||
					!/^[A-Za-z0-9._:-]{1,120}$/.test(status.role) ||
					typeof status.card_id !== "string" || !/^act-[0-9a-f]{32}$/.test(status.card_id) ||
					!Array.isArray(status.grant_ids) || status.grant_ids.length !== 1 || typeof status.grant_ids[0] !== "string") return;
				const result = await reply([
					"authorize", "--hook", "omp", "--require-uv-single-use", "--card-id", status.card_id,
					"--role", status.role, "--call-id", request.callId, "--action-file", "-",
					"--attempt-nonce", request.nonce, "--include-proof", "--spender-json", JSON.stringify(request.spender),
				], new TextEncoder().encode(JSON.stringify(request.action)));
				if (!verifyCaptainGrantProof(result, request.pins, request) || result.receipt.card_id !== status.card_id ||
					result.receipt.grant_id !== status.grant_ids[0] || result.bundle.card_view.requester.role !== status.role) return;
				return { grantId: result.receipt.grant_id, askId: result.receipt.card_id, spendId: result.receipt.signer_seq,
					requester: result.bundle.card_view.requester, spender: request.spender };
			})().catch(() => undefined),
			deadline.promise,
		]);
	} finally {
		clearTimeout(timer);
		signal?.removeEventListener("abort", stop);
		child?.kill("SIGKILL");
	}
}

/** One deadline spans caller canonicalization and every grant-verification step. */
export async function withCaptainGrantDeadline<T>(
	operation: (signal: AbortSignal) => Promise<T>,
	signal?: AbortSignal,
): Promise<T | undefined> {
	const controller = new AbortController();
	const deadline = Promise.withResolvers<undefined>();
	const cancel = () => { controller.abort(); deadline.resolve(undefined); };
	const timer = setTimeout(cancel, 1000);
	signal?.addEventListener("abort", cancel, { once: true });
	try {
		if (signal?.aborted) return;
		return await Promise.race([operation(controller.signal), deadline.promise]);
	} finally {
		controller.abort();
		clearTimeout(timer);
		signal?.removeEventListener("abort", cancel);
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
	if (!params || typeof params !== "object") return false;
	const input = params as Record<string, unknown>;
	if (typeof input.command !== "string" || input.cwd !== cwd ||
		Object.keys(input).some(key => !Object.hasOwn(KNOWN_INPUTS, key)) ||
		!extractGrantApprovalShellSegment(input.command)) return false;
	return verifyCaptainGrant("shell", { tool: "shell", command: input.command, cwd },
		{ callId, sessionId, settings, signal });
}

export interface CaptainGrantContext {
	callId: string;
	sessionId: string;
	settings?: Settings;
	signal?: AbortSignal;
}

/** Shared verification; action kinds select schema, signed tier and lifetime, not caller identity. */
export async function verifyCaptainGrant(
	actionKind: CaptainGrantActionKind,
	actionObject: CaptainGrantAction,
	context: CaptainGrantContext,
): Promise<boolean> {
	const { callId, sessionId, settings, signal } = context;
	if (!settings || !sessionId || signal?.aborted || !isCaptainGrantAction(actionKind, actionObject)) return false;
	const selection = cfgToolsCaptainGrant.get(settings);
	if (selection.enabled !== true) return false;
	try {
		return await withCaptainGrantDeadline(async grantSignal => {
			const config = await readCaptainGrantPolicy(selection.file ?? DEFAULT_CAPTAIN_GRANT_POLICY);
			if (!config || grantSignal.aborted) return false;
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
			if (!argv || !pins || !policy || grantSignal.aborted) return false;
			const nonce = randomBytes(32).toString("hex");
			// No pane environment reaches Python: it cannot replace pins, policy, modules or the interpreter.
			const env: Record<string, string> = {
				PATH: "/usr/bin:/bin",
				_CAPTAIN_SIGNER_REEXEC: "1",
				CAPTAIN_SIGNER_PUBKEYS: config.pins,
				CAPTAIN_PRESENCE_POLICY: policy,
				CAPTAIN_SIGNER_SOCK: config.signerSocket,
				CAPTAIN_GRANT_SESSION_ID: sessionId,
			};
			if (config.auditHome) env.FM_HOME = config.auditHome;
			const spender = currentCaptainGrantSpender(sessionId);
			const spent = await requestCaptainGrantProof({
				argv, env, actionKind, action: actionObject, spender, callId, nonce, pins,
			}, grantSignal);
			if (!spent || grantSignal.aborted) return false;
			logger.info("Captain grant spent; UNVERIFIED requesting role/pane",
				{ ...spent, actionKind, at: new Date().toISOString(), sessionId, toolCallId: callId });
			return true;
		}, signal) ?? false;
	} catch {
		return false;
	}
}

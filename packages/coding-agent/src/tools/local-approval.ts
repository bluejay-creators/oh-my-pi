import type { AgentTool, AgentToolContext, ToolCallContext } from "@oh-my-pi/pi-agent-core";
import type { Settings } from "../config/settings";
import type { ExtensionUIDialogOptions } from "../extensibility/extensions/types";
import type { SessionManager } from "../session/session-manager";
import type { ResolvedApproval } from "./approval";
import type { ToolSession } from "./registry";
import { cfgToolsMaxTimeout } from "./settings";
import { effectiveBashTimeout } from "./tool-timeouts";

/** Host-only transport: parsed HTML and serialized form data cannot supply these symbols. */
export const localApprovalOption = Symbol("omp.localApprovalOption");
export const localApprovalOwner = Symbol("omp.localApprovalOwner");
export const LOCAL_APPROVAL_ACTION = "approve-once";
/** A local controller invokes this on any signal-aborted ask; it never crosses the extension UI boundary. */
export const localApprovalAborted = Symbol("omp.localApprovalAborted");
export const LOCAL_APPROVAL_EXPIRY_MS = 30_000;
const localApprovalForeground = Symbol("omp.localApprovalForeground");
interface ExecutionContext {
	[localApprovalForeground]?: { readonly tool: LocalApprovalTargetTool; used: boolean };
}
/** Internal execution capability: never part of the model's ask proposal or returned HTML form data. */
export function grantLocalApprovalForeground(tool: LocalApprovalTargetTool, context: AgentToolContext): void {
	(context as ExecutionContext)[localApprovalForeground] = { tool, used: false };
}
export function takeLocalApprovalForeground(tool: LocalApprovalTargetTool, context: AgentToolContext | undefined): boolean {
	const grant = (context as ExecutionContext | undefined)?.[localApprovalForeground];
	if (grant?.tool !== tool || grant.used) return false;
	grant.used = true;
	return true;
}

export interface FrozenBashOperation {
	readonly command: string;
	readonly timeout?: number;
	readonly pty?: boolean;
	readonly cwd: string;
}
export interface LocalApprovalOffer extends FrozenBashOperation {
	readonly effectiveTimeout: number | undefined;
	approve(): void;
}
export interface LocalApprovalDialogOptions extends ExtensionUIDialogOptions {
	[localApprovalOption]?: LocalApprovalOffer;
	[localApprovalAborted]?: () => void;
}
export interface LocalApprovalTargetTool {
	readonly [localApprovalOwner]?: ToolSession;
}
export interface LocalApprovalTarget {
	readonly signature: LocalTurnSignature | undefined;
	readonly args: Record<string, unknown>;
	readonly argsRewritten: boolean;
	readonly resolved: ResolvedApproval;
	readonly cwd: string;
	readonly tool: AgentTool & LocalApprovalTargetTool;
	readonly settings: Settings | undefined;
	readonly forward: boolean;
	readonly safety: boolean;
	readonly privateApproval: boolean;
	readonly acpBypass: boolean;
}
export interface LocalTurnSignature {
	readonly batchId: string;
	readonly schedule: ToolCallContext["toolCalls"];
}

/** Exact visible source: no unprintable/default-ignorable code point can hide shell input. */
// U+E000-E0FF is NOT written `\uE0000-\uE0FF`: the latter spans ASCII too.
const UNSAFE_PREVIEW_CONTENT =
	/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F\p{Cf}\p{Cs}\u034F\u115F-\u1160\u17B4-\u17B5\u180B-\u180F\u2028\u3164\uFFA0\uFFF8\uFFF9\uFFFB\uFE00-\uFE0F\uE000-\uF8FF\u00A0\u1680\u2000-\u200A\u202F\u205F\u3000\u{E0000}-\u{E007F}\u{E0100}-\u{E01EF}\u{F0000}-\u{FFFFD}\u{100000}-\u{10FFFD}]/u;
export const LOCAL_APPROVAL_MAX_COMMAND_BYTES = 16_384;
export function isDirectlyVisibleCommand(command: string): boolean {
	return !UNSAFE_PREVIEW_CONTENT.test(command) && Buffer.byteLength(command, "utf8") <= LOCAL_APPROVAL_MAX_COMMAND_BYTES;
}
/** The exact Ask schema: only foreground command, timeout and pty are eligible. */
export function frozenOperation(args: unknown, cwd: string): FrozenBashOperation | undefined {
	if (args === null || typeof args !== "object" || Array.isArray(args)) return undefined;
	const input = args as Record<string, unknown>;
	if (typeof input.command !== "string" || input.command.length === 0) return undefined;
	if (!isDirectlyVisibleCommand(input.command)) return undefined;
	if (Object.keys(input).some(key => key !== "command" && key !== "timeout" && key !== "pty")) return undefined;
	if (
		input.timeout !== undefined &&
		(typeof input.timeout !== "number" || !Number.isFinite(input.timeout) || input.timeout < 0)
	)
		return undefined;
	if (input.pty !== undefined && typeof input.pty !== "boolean") return undefined;
	return Object.freeze({
		command: input.command,
		cwd,
		...(Object.hasOwn(input, "timeout") ? { timeout: input.timeout as number } : {}),
		...(Object.hasOwn(input, "pty") ? { pty: input.pty as boolean } : {}),
	});
}

/** Sole provider direct calls only, never background, nested or programmatic work. */
export function directlyScheduled(context: AgentToolContext | undefined, toolCallId: string, name: string): boolean {
	const call = context?.toolCall;
	if (!call || context.parentToolCallId !== undefined || context.programmatic === true) return false;
	if (call.total !== 1 || call.index !== 0 || call.toolCalls.length !== 1) return false;
	return call.toolCalls[0]?.id === toolCallId && call.toolCalls[0]?.name === name;
}
export function localTurnSignature(context: AgentToolContext | undefined): LocalTurnSignature | undefined {
	const call = context?.toolCall;
	const scheduled = call?.toolCalls[0];
	if (!call || !scheduled || !directlyScheduled(context, scheduled.id, scheduled.name)) return undefined;
	return { batchId: call.batchId, schedule: call.toolCalls };
}

type SessionJournal = Pick<SessionManager, "getEntries" | "getLeafId" | "branchNavigationRevision">;
interface ConversationEpoch {
	readonly manager: SessionJournal;
	readonly leaf: string | null;
	readonly navigation: number;
	readonly assistantIndex: number;
	readonly assistantId: string | undefined;
	readonly message: object;
}
function journalFor(owner: ToolSession): SessionJournal | undefined {
	const manager = owner.sessionManager as Partial<SessionJournal> | undefined;
	if (
		typeof manager?.getEntries !== "function" ||
		typeof manager.getLeafId !== "function" ||
		typeof manager.branchNavigationRevision !== "number"
	)
		return undefined;
	return manager as SessionJournal;
}
function conversationEpoch(manager: SessionJournal | undefined): ConversationEpoch | undefined {
	if (!manager) return undefined;
	const entries = manager.getEntries();
	for (let i = entries.length - 1; i >= 0; i--) {
		const entry = entries[i];
		if (entry?.type === "message" && entry.message.role === "assistant")
			return {
				manager,
				leaf: manager.getLeafId(),
				navigation: manager.branchNavigationRevision,
				assistantIndex: i,
				assistantId: entry.id,
				message: entry.message,
			};
	}
	return undefined;
}
function sameJournalBoundary(before: ConversationEpoch, now: ConversationEpoch | undefined): boolean {
	return (
		now !== undefined &&
		before.manager === now.manager &&
		before.leaf === now.leaf &&
		before.navigation === now.navigation &&
		before.assistantIndex === now.assistantIndex
	);
}

interface Ticket {
	readonly operation: FrozenBashOperation;
	readonly owner: ToolSession;
	readonly history: ConversationEpoch;
	successor: LocalTurnSignature | undefined;
	successorHistory: ConversationEpoch | undefined;
	successorMessage: object | undefined;
	successorTurn: boolean;
	expiresAt: number;
}
interface Pending {
	readonly ticket: Ticket;
	readonly unsubscribe: () => void;
}

/** One approved action and exactly the next model execution; every attempt consumes. */
export class LocalApprovalStore {
	#native: (() => boolean) | undefined;
	#dialog:
		| { readonly offer: LocalApprovalOffer; readonly ticket: Ticket; readonly unsubscribe: () => void }
		| undefined;
	#failedOffer: LocalApprovalOffer | undefined;
	#pending: Pending | undefined;

	attach(native: () => boolean): void {
		if (this.#native !== native) this.discard();
		this.#native = native;
	}
	form(options: ExtensionUIDialogOptions, args: unknown, owner: ToolSession, context?: AgentToolContext): void {
		this.discard();
		if (this.#native?.() !== true || !context?.sessionManager) return;
		const operation = frozenOperation(args, owner.cwd);
		if (!operation || !localTurnSignature(context)) return;
		const history = conversationEpoch(journalFor(owner));
		if (!history) return;
		const session = owner.getAgentSession?.();
		const subscribe = session?.subscribe;
		if (!session || typeof subscribe !== "function") return;
		const ticket: Ticket = {
			operation,
			owner,
			history,
			successor: undefined,
			successorHistory: undefined,
			successorMessage: undefined,
			successorTurn: false,
			expiresAt: Infinity,
		};
		const effectiveTimeout = effectiveBashTimeout(operation.timeout, cfgToolsMaxTimeout.get(owner.settings));
		const offer: LocalApprovalOffer = { ...operation, effectiveTimeout, approve: () => this.#approve(ticket, offer) };
		this.#failedOffer = offer;
		let listener: Parameters<typeof subscribe>[0];
		const unsubscribe = subscribe.call(session, event => listener(event));
		if (typeof unsubscribe !== "function") return;
		this.#failedOffer = undefined;
		listener = event => {
			if (event.type === "agent_start") {
				this.#failedOffer = offer;
				this.discard();
				return;
			}
			if (event.type === "turn_start") {
				if (ticket.successorTurn) this.discard();
				else ticket.successorTurn = true;
				return;
			}
			if (event.type === "message_end" && event.message.role === "assistant") {
				if (ticket.successorMessage) this.discard();
				else ticket.successorMessage = event.message;
			} else if (
				(event.type === "message_end" && event.message.role === "user") ||
				(event.type === "queue_update" && (event.steering.length > 0 || event.followUp.length > 0))
			) {
				this.#failedOffer = offer;
				this.discard();
			}
		};
		if (this.#failedOffer === offer) {
			unsubscribe();
			return;
		}
		this.#dialog = { offer, ticket, unsubscribe };
		(options as LocalApprovalDialogOptions)[localApprovalOption] = offer;
	}
	#approve(ticket: Ticket, offer: LocalApprovalOffer): void {
		if (this.#dialog?.offer !== offer || this.#native?.() !== true) return;
		const { unsubscribe } = this.#dialog;
		if (!sameJournalBoundary(ticket.history, conversationEpoch(ticket.history.manager))) {
			this.cancel();
			return;
		}
		ticket.expiresAt = Date.now() + LOCAL_APPROVAL_EXPIRY_MS;
		this.#dialog = undefined;
		this.#pending = { ticket, unsubscribe };
	}
	discard(): void {
		this.#dialog?.unsubscribe();
		this.#dialog = undefined;
		this.#pending?.unsubscribe();
		this.#pending = undefined;
	}
	/** Detach the UI and an unapproved listener; keep the approved pending listener. */
	close(): void {
		const pending = this.#pending;
		this.#pending = undefined;
		this.discard();
		this.#pending = pending;
	}
	/** Esc, abort, auto-timeout or a dialog error removes its future approval. */
	cancel(): void {
		this.discard();
	}
	hold(context?: AgentToolContext): void {
		if (!this.#pending) return;
		const ticket = this.#pending.ticket;
		ticket.successor = localTurnSignature(context);
		ticket.successorHistory = conversationEpoch(journalFor(ticket.owner));
		if (!ticket.successorMessage || ticket.successorHistory?.message !== ticket.successorMessage) this.discard();
	}
	consume(target: LocalApprovalTarget): boolean {
		const pending = this.#pending;
		this.#pending = undefined;
		pending?.unsubscribe();
		const ticket = pending?.ticket;
		if (
			!ticket?.successor ||
			!ticket.successorHistory ||
			!target.signature ||
			target.signature.batchId !== ticket.successor.batchId ||
			target.signature.schedule !== ticket.successor.schedule ||
			Date.now() > ticket.expiresAt ||
			target.argsRewritten
		)
			return false;
		if (
			!target.forward ||
			!Object.hasOwn(target.tool, localApprovalOwner) ||
			target.safety ||
			target.privateApproval ||
			target.acpBypass ||
			this.#native?.() !== true ||
			target.resolved.source !== "mode" ||
			target.tool[localApprovalOwner] !== ticket.owner ||
			target.cwd !== ticket.operation.cwd ||
			target.settings !== ticket.owner.settings
		)
			return false;
		const args = frozenOperation(target.args, target.cwd);
		return args !== undefined && Bun.deepEquals(args, ticket.operation);
	}
}

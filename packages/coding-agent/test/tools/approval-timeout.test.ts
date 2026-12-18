import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import type {
	ExtensionApprovalAnswer,
	ToolApprovalRequestedEvent,
	ToolApprovalResolvedEvent,
	ToolApprovalTimedOutEvent,
} from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import {
	ApprovalBroker,
	type ApprovalRequestSubject,
	ToolApprovalTimeoutError,
} from "@oh-my-pi/pi-coding-agent/tools/approval";

const prompt = { full: "Allow tool: probe", compact: "Allow tool: probe" };
const buildPrompt = async () => prompt;
const subject = (approvalId: string): ApprovalRequestSubject => ({
	sessionId: "session",
	approvalId,
	toolCallId: `call-${approvalId}`,
	toolName: "probe",
	approvalMode: "always-ask",
	safetyChecks: false,
});

/** A dialog that lets the test pick the answer (or never resolves, for hang detection). */
function dialog() {
	const opened = Promise.withResolvers<{ signal?: AbortSignal; timeout?: number; onTimeout?: () => void }>();
	const answer = Promise.withResolvers<ExtensionApprovalAnswer>();
	const ui = {
		select: vi.fn(async () => undefined),
		approve: vi.fn(
			async (_prompt: unknown, options?: { signal?: AbortSignal; timeout?: number; onTimeout?: () => void }) => {
				opened.resolve(options ?? {});
				return answer.promise;
			},
		),
		notify: vi.fn(),
	};
	return { ui, opened: opened.promise, answer };
}

interface BrokerFixture {
	broker: ApprovalBroker;
	events: Array<ToolApprovalRequestedEvent | ToolApprovalResolvedEvent | ToolApprovalTimedOutEvent>;
}

/** A broker with all three handlers declared and recording; timer values configurable per test. */
function brokerWith(timeoutSeconds: number, escalate = true): BrokerFixture {
	const journal = SessionManager.inMemory();
	const events: BrokerFixture["events"] = [];
	return {
		broker: new ApprovalBroker({
			hasHandlers: () => true,
			emit: async event => {
				events.push(event);
			},
			records: () => journal,
			approvalTimeoutSeconds: () => timeoutSeconds,
			approvalTimeoutEscalate: () => escalate,
		}),
		events,
	};
}

/** Flush the microtask queue so promise chains (request → emit → resolve handlers → outcome) settle. */
async function flushAsync(): Promise<void> {
	for (let i = 0; i < 8; i++) await Promise.resolve();
}

describe("approval timeout", () => {
	beforeEach(() => vi.useFakeTimers());
	afterEach(() => vi.useRealTimers());

	it("denies and emits tool_approval_timed_out when the dialog deadline expires", async () => {
		const { broker, events } = brokerWith(1);
		const { ui, opened } = dialog();
		const outcome = broker.request(ui, buildPrompt, { subject: subject("t"), answerable: true });
		outcome.catch(() => {}); // absorb the rejection until we assert it below
		const dialogArgs = await opened;
		// The dialog sees the deadline it should render.
		expect(dialogArgs.timeout).toBe(1000);
		vi.advanceTimersByTime(1000);
		await expect(outcome).rejects.toThrow(ToolApprovalTimeoutError);
		await flushAsync();
		expect(events.map(event => event.type)).toEqual([
			"tool_approval_requested",
			"tool_approval_resolved",
			"tool_approval_timed_out",
		]);
		const resolved = events[1]!;
		expect(resolved.type === "tool_approval_resolved" && resolved.approved).toBe(false);
		const timedOut = events[2]!;
		expect(timedOut).toMatchObject({
			type: "tool_approval_timed_out",
			sessionId: "session",
			approvalId: "t",
			toolCallId: "call-t",
			toolName: "probe",
			timeoutMs: 1000,
		});
	});

	it("an answer that lands before the deadline wins; the fired timer is cancelled", async () => {
		const { broker, events } = brokerWith(60);
		const { ui, opened, answer } = dialog();
		const outcome = broker.request(ui, buildPrompt, { subject: subject("t"), answerable: true });
		await opened;
		answer.resolve("once");
		expect(await outcome).toEqual({ answer: "once", by: "local" });
		// Advancing past the deadline must not retro-deny the request or emit a timeout.
		vi.advanceTimersByTime(120_000);
		await flushAsync();
		expect(events.some(event => event.type === "tool_approval_timed_out")).toBe(false);
		expect(events.map(event => event.type)).toEqual(["tool_approval_requested", "tool_approval_resolved"]);
	});

	it("a keypress that lands before the timer wins; later timer fires are no-ops (single settle)", async () => {
		const { broker, events } = brokerWith(1);
		const { ui, opened, answer } = dialog();
		const outcome = broker.request(ui, buildPrompt, { subject: subject("t"), answerable: true });
		const dialogArgs = await opened;
		// The user's answer resolves first.
		answer.resolve("deny");
		expect(await outcome).toEqual({ answer: "deny", by: "local" });
		// Now the timer fires (because the test never cancelled it) AND a stalled UI countdown
		// calls its own onTimeout — both must be re-settle no-ops.
		vi.advanceTimersByTime(5000);
		dialogArgs.onTimeout?.();
		await flushAsync();
		expect(events.filter(event => event.type === "tool_approval_timed_out")).toHaveLength(0);
		expect(events.filter(event => event.type === "tool_approval_resolved")).toHaveLength(1);
	});

	it("a timer that fires before the answer is observed denies, and the late answer is dropped", async () => {
		const { broker, events } = brokerWith(1);
		const { ui, opened, answer } = dialog();
		const outcome = broker.request(ui, buildPrompt, { subject: subject("t"), answerable: true });
		outcome.catch(() => {});
		await opened;
		vi.advanceTimersByTime(1000);
		await expect(outcome).rejects.toThrow(ToolApprovalTimeoutError);
		// A resolve queued after the timeout finishes is a no-op even if it was promised.
		answer.resolve("once");
		await flushAsync();
		const resolved = events.find(event => event.type === "tool_approval_resolved");
		expect(resolved?.type === "tool_approval_resolved" && resolved.approved).toBe(false);
	});

	it("no deadline when approvalTimeoutSeconds is 0", async () => {
		const { broker, events } = brokerWith(0);
		const { ui, opened, answer } = dialog();
		const outcome = broker.request(ui, buildPrompt, { subject: subject("t"), answerable: true });
		const dialogArgs = await opened;
		expect(dialogArgs.timeout).toBeUndefined();
		// Time passes; the dialog is still open because no timer was armed.
		vi.advanceTimersByTime(60 * 60 * 1000);
		await flushAsync();
		expect(events.some(event => event.type === "tool_approval_timed_out")).toBe(false);
		// Now the host answers; resolution flows normally.
		answer.resolve("once");
		expect(await outcome).toEqual({ answer: "once", by: "local" });
	});

	it("a UI-driven countdown expires the request before the broker's own timer fires", async () => {
		const { broker, events } = brokerWith(60);
		const { ui, opened } = dialog();
		const outcome = broker.request(ui, buildPrompt, { subject: subject("t"), answerable: true });
		outcome.catch(() => {});
		const dialogArgs = await opened;
		dialogArgs.onTimeout?.();
		await expect(outcome).rejects.toThrow(ToolApprovalTimeoutError);
		await flushAsync();
		expect(events.map(event => event.type)).toEqual([
			"tool_approval_requested",
			"tool_approval_resolved",
			"tool_approval_timed_out",
		]);
	});

	it("suppresses tool_approval_timed_out when escalation is disabled", async () => {
		const { broker, events } = brokerWith(1, false);
		const { ui, opened } = dialog();
		const outcome = broker.request(ui, buildPrompt, { subject: subject("t"), answerable: true });
		outcome.catch(() => {});
		await opened;
		vi.advanceTimersByTime(1000);
		await expect(outcome).rejects.toThrow(ToolApprovalTimeoutError);
		await flushAsync();
		expect(events.some(event => event.type === "tool_approval_timed_out")).toBe(false);
		// The denial is still reported.
		expect(events.map(event => event.type)).toEqual(["tool_approval_requested", "tool_approval_resolved"]);
	});

	it("aborting before the deadline rejects as AbortError, not as a timeout", async () => {
		const { broker, events } = brokerWith(60);
		const { ui, opened } = dialog();
		const turn = new AbortController();
		const outcome = broker.request(ui, buildPrompt, {
			subject: subject("t"),
			answerable: true,
			signal: turn.signal,
		});
		await opened;
		turn.abort();
		await expect(outcome).rejects.toThrow(/Aborted/);
		vi.advanceTimersByTime(120_000);
		await flushAsync();
		expect(events.some(event => event.type === "tool_approval_timed_out")).toBe(false);
	});
});

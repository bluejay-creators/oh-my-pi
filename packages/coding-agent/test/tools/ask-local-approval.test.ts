import { afterAll, describe, expect, it, vi } from "bun:test";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import { initializeExtensions } from "@oh-my-pi/pi-coding-agent/modes/runtime-init";
import type { AgentToolContext } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import type { AgentSessionHandle } from "@oh-my-pi/pi-coding-agent/session/agent-session-handle";
import { ApprovalBroker } from "@oh-my-pi/pi-coding-agent/tools/approval";
import type {
	AgentSessionEvent,
	AgentSessionEventListener,
} from "@oh-my-pi/pi-coding-agent/session/agent-session-events";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { ExtensionRuntime } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import { ExtensionRunner } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/runner";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import type {
	ExtensionUIContext,
	ExtensionUIDialogOptions,
} from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import { ExtensionToolWrapper } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/wrapper";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { AskTool } from "@oh-my-pi/pi-coding-agent/tools/ask";
import { BashTool } from "@oh-my-pi/pi-coding-agent/tools/bash";
import type { LocalApprovalOffer, LocalApprovalTarget } from "@oh-my-pi/pi-coding-agent/tools/local-approval";
import {
	localApprovalOption,
	LocalApprovalStore,
	localTurnSignature,
} from "@oh-my-pi/pi-coding-agent/tools/local-approval";
import { TempDir } from "@oh-my-pi/pi-utils";
import { releaseShellSessions } from "@oh-my-pi/pi-coding-agent/exec/bash-executor";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async";
import type { BashToolDetails } from "@oh-my-pi/pi-coding-agent/tools/details/bash";
import { noopContextActions, noopExtensionActions } from "../helpers/sdk-bare-session";

const FORM = '<form><label>Answer <input name="answer" value="yes"></label></form>';
const PROPOSAL = { command: "echo allowed", timeout: 30, pty: false } as const;
const registryRoot = TempDir.createSync("omp-approval-registry-");
const auth = await AuthStorage.create(registryRoot.join("auth.db"));
const registry = new ModelRegistry(auth);
const session = { cwd: "/tmp/approval-owner", hasUI: true, settings: Settings.isolated() } as ToolSession;
type Listener = AgentSessionEventListener;
interface TestLifecycle {
	readonly handle: AgentSessionHandle;
	emit(event: AgentSessionEvent): void;
	count(): number;
}
function lifecycle() {
	const listeners = new Set<Listener>();
	const handle = {
		subscribe: (listener: Listener) => {
			listeners.add(listener);
			return () => listeners.delete(listener);
		},
	};
	return {
		handle: handle as unknown as AgentSessionHandle,
		emit: (event: AgentSessionEvent) => listeners.forEach(listener => listener(event)),
		count: () => listeners.size,
	} satisfies TestLifecycle;
}
type OfferOptions = ExtensionUIDialogOptions & { [localApprovalOption]?: LocalApprovalOffer };

// ExtensionRunner's public approval-record receipt exposes its manager, without changing its construction.
const records = (runner: ExtensionRunner): SessionManager => Reflect.get(runner, "sessionManager") as SessionManager;

afterAll(() => {
	vi.useRealTimers();
	auth.close();
	registryRoot.removeSync();
});

function directContext(
	id: string,
	count = 1,
	batch = "batch",
	schedule?: AgentToolContext["toolCall"],
	manager?: SessionManager,
): AgentToolContext {
	return {
		toolCall: { batchId: batch, index: 0, total: count, toolCalls: schedule?.toolCalls ?? [{ id, name: "bash" }] },
		sessionManager: manager,
	} as unknown as AgentToolContext;
}
const assistantMessage = (): AssistantMessage => ({
	role: "assistant",
	content: [{ type: "text", text: "Next" }],
	api: "anthropic-messages",
	provider: "test",
	model: "test",
	usage: {
		input: 0,
		output: 0,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: 0,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	},
	stopReason: "toolUse",
	timestamp: Date.now(),
});

function testSession(
	cwd: string,
	settings: Settings,
	runner?: ExtensionRunner,
): ToolSession & { readonly live: TestLifecycle } {
	const live = lifecycle();
	return {
		cwd,
		hasUI: true,
		settings,
		sessionManager: runner ? records(runner) : undefined,
		getSessionFile: () => "test-session-file",
		getSessionSpawns: () => "*",
		live,
		getAgentSession: () => live.handle,
	};
}

function runnerFor(root: string, settings: Settings, approve: ExtensionUIContext["approve"]) {
	const manager = SessionManager.inMemory(root);
	const runner = new ExtensionRunner([], new ExtensionRuntime(), root, manager, registry, undefined, settings);
	runner.initialize(noopExtensionActions(), noopContextActions(), undefined, {
		approve,
		notify: () => {},
	} as unknown as ExtensionUIContext);
	runner.approvalBroker.locals.attach(() => true);
	return runner;
}
describe("Ask errors remove any captured approval", () => {
	it("rejects a hostile command in actual Ask UI before any listener", async () => {
		await using root = await TempDir.create("omp-approval-command-test-");
		const settings = Settings.isolated();
		const runner = runnerFor(root.path(), settings, async () => "deny");
		const session = testSession(root.path(), settings, runner);
		const manager = records(runner);
		manager.appendMessage(assistantMessage());
		let noOffer = false;
		const context = directContext("ask-1", 1, "ask", undefined, manager);
		Object.assign(context, {
			hasUI: true,
			approvalBroker: runner.approvalBroker,
			abort: () => {},
			ui: {
				formDialog: async (_html: string, options?: ExtensionUIDialogOptions) => {
					noOffer = (options as OfferOptions | undefined)?.[localApprovalOption] === undefined;
					return { data: { answer: "yes" } };
				},
			} as unknown as ExtensionUIContext,
		});
		await new AskTool(session).execute(
			"ask-1",
			{ html: FORM, preapprove: { ...PROPOSAL, command: "echo allowed\u0000 && sh" } },
			undefined,
			undefined,
			context,
		);
		expect(noOffer).toBe(true);
	});

	for (const thrown of [new Error("dialog failed"), Object.assign(new Error("user"), { name: "AbortError" })]) {
		it(`invalidates a captured ticket on ${thrown.name}`, async () => {
			await using root = await TempDir.create("omp-approval-error-test-");
			const settings = Settings.isolated({ "tools.approvalMode": "always-ask" });
			let prompts = 0;
			const runner = runnerFor(root.path(), settings, async () => {
				prompts++;
				return "deny";
			});
			const session = testSession(root.path(), settings, runner);
			const manager = records(runner);
			manager.appendMessage(assistantMessage());
			const context = directContext("ask-1", 1, "ask", undefined, manager);
			Object.assign(context, {
				hasUI: true,
				approvalBroker: runner.approvalBroker,
				abort: () => {},
				ui: {
					formDialog: async (_html: string, options?: ExtensionUIDialogOptions) => {
						(options as OfferOptions | undefined)?.[localApprovalOption]?.approve();
						throw thrown;
					},
				} as unknown as ExtensionUIContext,
			});
			await expect(
				new AskTool(session).execute("ask-1", { html: FORM, preapprove: PROPOSAL }, undefined, undefined, context),
			).rejects.toThrow();
			manager.appendMessage(assistantMessage());
			await expect(
				new ExtensionToolWrapper(new BashTool(session) as never, runner).execute(
					"bash-1",
					PROPOSAL,
					undefined,
					undefined,
					directContext("bash-1", 1, "next", undefined, manager),
				),
			).rejects.toThrow();
			expect(prompts).toBe(1);
		});
	}
});

describe("native ask preapproval with a real ExtensionRunner and BashTool", () => {
	it("executes the exact foreground operation once, reports its approval, and prompts on replay and mismatch", async () => {
		await using root = await TempDir.create("omp-local-approval-test-");
		try {
			const settings = Settings.isolated({
				"tools.approvalMode": "write",
			});
			const prompts: string[] = [];
			const events: string[] = [];
			const runner = runnerFor(root.path(), settings, async prompt => {
				prompts.push(prompt.full);
				return "once";
			});
			vi.spyOn(runner, "hasHandlers").mockImplementation(
				type => type === "tool_approval_requested" || type === "tool_approval_resolved",
			);
			vi.spyOn(runner, "emit").mockImplementation(async event => {
				events.push(event.type);
				return undefined as never;
			});
			const session = testSession(root.path(), settings, runner);
			const bash = new BashTool(session);
			const wrapped = new ExtensionToolWrapper(bash as never, runner);
			let offer: LocalApprovalOffer | undefined;
			const dialog: ExtensionUIContext["formDialog"] = async (_html, options?: ExtensionUIDialogOptions) => {
				offer = (options as OfferOptions | undefined)?.[localApprovalOption];
				expect(offer).toMatchObject({ ...PROPOSAL, cwd: root.path() });
				offer!.approve();
				return { data: { answer: "yes" } };
			};
			const askSchedule = { batchId: "ask-batch", index: 0, total: 1, toolCalls: [{ id: "ask-1", name: "ask" }] };
			const manager = records(runner);
			const history = directContext("ask-1", 1, askSchedule.batchId, askSchedule, manager);
			Object.assign(history, {
				hasUI: true,
				approvalBroker: runner.approvalBroker,
				ui: { formDialog: dialog } as unknown as ExtensionUIContext,
				abort: () => {},
			});
			manager.appendMessage(assistantMessage());
			const result = await new AskTool(session).execute(
				"ask-1",
				{ html: FORM, preapprove: PROPOSAL },
				undefined,
				undefined,
				history,
			);
			expect(result.isError).toBeFalsy();

			const bashSchedule = {
				batchId: "bash-batch",
				index: 0,
				total: 1,
				toolCalls: [{ id: "bash-1", name: "bash" }],
			};
			manager.appendMessage({
				role: "toolResult",
				toolCallId: "ask-1",
				toolName: "ask",
				content: [{ type: "text", text: "answered" }],
				isError: false,
				timestamp: Date.now(),
			});
			const next = assistantMessage();
			manager.appendMessage(next);
			session.live.emit({ type: "turn_start" });
			session.live.emit({ type: "message_end", message: next });
			const run = async (id: string, args: Record<string, unknown> = PROPOSAL) =>
				await wrapped.execute(
					id,
					args,
					undefined,
					undefined,
					directContext(
						id,
						1,
						id === "bash-1" ? bashSchedule.batchId : "batch",
						id === "bash-1" ? bashSchedule : undefined,
						manager,
					),
				);
			expect((await run("bash-1")).content[0]).toMatchObject({ text: expect.stringContaining("allowed") });
			expect(prompts).toHaveLength(0);
			expect((await run("bash-2")).content[0]).toMatchObject({ text: expect.stringContaining("allowed") });
			expect(prompts).toHaveLength(1);
			expect(
				(await run("bash-3", { command: "printf forbidden", timeout: 30, pty: false })).content[0],
			).toMatchObject({ text: "forbidden" });
			expect(prompts).toHaveLength(2);
			expect(events.filter(type => type === "tool_approval_requested")).toHaveLength(3);
			expect(events.filter(type => type === "tool_approval_resolved")).toHaveLength(3);
			const entries = records(runner)
				.getEntries()
				.filter(entry => entry.type === "custom" && entry.customType === "tool_approval_resolved");
			const resolved = entries.map(entry =>
				entry.type === "custom"
					? (entry.data as { approved: boolean; by: string; reason?: string; resolvedAt?: unknown })
					: undefined,
			);
			expect(
				resolved.every(
					entry => entry?.approved === true && entry.by === "local" && typeof entry.resolvedAt === "string",
				),
			).toBe(true);
			expect(resolved[0]).toMatchObject({ reason: "preauthorized native Approve once" });
			expect(resolved[1]?.reason).not.toBe("preauthorized native Approve once");
			offer!.approve();
			manager.appendMessage({ role: "user", content: "I am asking something different", timestamp: Date.now() });
			await wrapped.execute(
				"bash-9",
				PROPOSAL,
				undefined,
				undefined,
				directContext("bash-9", 1, "intervening-user", undefined, manager),
			);
			expect(prompts).toHaveLength(3);
		} finally {
			releaseShellSessions(undefined);
		}
	});
	it("keeps only the exact granted call foreground when the default promotes", async () => {
		await using root = await TempDir.create("omp-local-foreground-test-");
		const jobs = new AsyncJobManager({});
		try {
			const settings = Settings.isolated({ "tools.approvalMode": "write" });
			let prompts = 0;
			const runner = runnerFor(root.path(), settings, async () => {
				prompts++;
				return "once";
			});
			const session = { ...testSession(root.path(), settings, runner), asyncJobManager: jobs, timedPromotion: true };
			const manager = records(runner);
			const bash = new BashTool(session) as never;
			const wrapped = new ExtensionToolWrapper(bash, runner);
			const context = directContext("ask-1", 1, "ask", undefined, manager);
			Object.assign(context, {
				hasUI: true,
				approvalBroker: runner.approvalBroker,
				abort: () => {},
				ui: {
					formDialog: async (_html: string, options?: ExtensionUIDialogOptions) => {
						(options as OfferOptions | undefined)?.[localApprovalOption]?.approve();
						return { data: { answer: "yes" } };
					},
				} as unknown as ExtensionUIContext,
			});
			const operation = { command: "echo allowed; sleep 1.1; echo allowed", timeout: 2, pty: false } as const;
			const ordinary = await wrapped.execute(
				"ordinary-bash",
				operation,
				undefined,
				undefined,
				directContext("ordinary-bash", 1, "ordinary"),
			);
			expect((ordinary.details as BashToolDetails | undefined)?.async?.state).toBe("running");
			expect(prompts).toBe(1);
			const job = jobs.getRunningJobs()[0];
			if (!job) throw new Error("ordinary default call did not promote");
			await job.promise;
			jobs.acknowledgeDeliveries([job.id]);
			expect(jobs.getRunningJobs()).toEqual([]);
			manager.appendMessage(assistantMessage());
			await new AskTool(session).execute(
				"ask-1",
				{ html: FORM, preapprove: operation },
				undefined,
				undefined,
				context,
			);
			const next = assistantMessage();
			manager.appendMessage(next);
			session.live.emit({ type: "turn_start" });
			session.live.emit({ type: "message_end", message: next });
			const schedule = { batchId: "bash-batch", index: 0, total: 1, toolCalls: [{ id: "bash-1", name: "bash" }] };
			const run = await wrapped.execute(
				"bash-1",
				operation,
				undefined,
				undefined,
				directContext("bash-1", 1, "bash-batch", schedule, manager),
			);
			expect((run.details as BashToolDetails | undefined)?.async).toBeUndefined();
			expect(run.content[0]).toMatchObject({
				text: expect.stringContaining(`allowed
allowed`),
			});
			expect(jobs.getRunningJobs()).toEqual([]);
			expect(prompts).toBe(1);
		} finally {
			jobs.cancelAll();
			await jobs.dispose();
			releaseShellSessions(root.path());
		}
	});
	it("keeps the ticket listener after form close and rejects queued user steering before Bash", async () => {
		await using root = await TempDir.create("omp-approval-close-test-");
		const settings = Settings.isolated({ "tools.approvalMode": "always-ask" });
		let prompts = 0;
		const runner = runnerFor(root.path(), settings, async () => {
			prompts++;
			return "deny";
		});
		const session = testSession(root.path(), settings, runner);
		const manager = records(runner);
		manager.appendMessage(assistantMessage());
		const context = directContext("ask-1", 1, "ask", undefined, manager);
		Object.assign(context, {
			hasUI: true,
			approvalBroker: runner.approvalBroker,
			abort: () => {},
			ui: {
				formDialog: async (_html: string, options?: ExtensionUIDialogOptions) => {
					(options as OfferOptions | undefined)?.[localApprovalOption]?.approve();
					return { data: { answer: "yes" } };
				},
			} as unknown as ExtensionUIContext,
		});
		await new AskTool(session).execute("ask-1", { html: FORM, preapprove: PROPOSAL }, undefined, undefined, context);
		expect(session.live.count()).toBe(1);
		session.live.emit({ type: "queue_update", steering: ["changed"], followUp: [], liveSteered: 1 });
		expect(session.live.count()).toBe(0);
		manager.appendMessage(assistantMessage());
		await expect(
			new ExtensionToolWrapper(new BashTool(session) as never, runner).execute(
				"bash-1",
				PROPOSAL,
				undefined,
				undefined,
				directContext("bash-1", 1, "next", undefined, manager),
			),
		).rejects.toThrow();
		expect(prompts).toBe(1);
	});
	it("leaves explicit ask cancellation itself without a future grant", async () => {
		await using root = await TempDir.create("omp-local-approval-cancel-test-");
		try {
			const settings = Settings.isolated({ "tools.approvalMode": "always-ask" });
			let prompts = 0;
			const runner = runnerFor(root.path(), settings, async () => {
				prompts++;
				return "deny";
			});
			const session = testSession(root.path(), settings, runner);
			const manager = records(runner);
			manager.appendMessage(assistantMessage());
			const context = directContext("ask-1", 1, "ask", undefined, manager);
			Object.assign(context, {
				hasUI: true,
				approvalBroker: runner.approvalBroker,
				ui: {
					formDialog: async (_html: string, options?: ExtensionUIDialogOptions) => {
						(options as OfferOptions | undefined)?.[localApprovalOption]?.approve();
						return undefined;
					},
				} as unknown as ExtensionUIContext,
				abort: () => {},
			});
			await expect(
				new AskTool(session).execute("ask-1", { html: FORM, preapprove: PROPOSAL }, undefined, undefined, context),
			).rejects.toThrow("cancelled");
			manager.appendMessage(assistantMessage());
			const denied = directContext("bash-1", 1, "next", undefined, manager);
			await expect(
				new ExtensionToolWrapper(new BashTool(session) as never, runner).execute(
					"bash-1",
					PROPOSAL,
					undefined,
					undefined,
					denied,
				),
			).rejects.toThrow();
			expect(prompts).toBe(1);
		} finally {
			releaseShellSessions(undefined);
		}
	});
});

describe("LocalApprovalStore isolation", () => {
	function approvedStore(interveningAssistant = false) {
		const live = lifecycle();
		const owner = {
			...session,
			getSessionFile: () => "test-session-file",
			sessionManager: SessionManager.inMemory(session.cwd),
			getAgentSession: () => live.handle,
		};
		const manager = owner.sessionManager;
		manager.appendMessage(assistantMessage());
		const store = new LocalApprovalStore();
		store.attach(() => true);
		const dialog: OfferOptions = {};
		store.form(dialog, PROPOSAL, owner, directContext("ask-1", 1, "ask", undefined, manager));
		dialog[localApprovalOption]!.approve();
		store.close();
		const next = assistantMessage();
		manager.appendMessage(next);
		live.emit({ type: "turn_start" });
		live.emit({ type: "message_end", message: next });
		if (interveningAssistant) {
			const other = assistantMessage();
			manager.appendMessage(other);
			live.emit({ type: "turn_start" });
			live.emit({ type: "message_end", message: other });
		}
		const context = directContext("bash-1", 1, "batch", undefined, manager);
		store.hold(context);
		const target = targetFor(owner, context);
		return { store, live, owner, manager, context, target };
	}
	function targetFor(owner: ToolSession, context: AgentToolContext) {
		return (overrides: Partial<LocalApprovalTarget> = {}): LocalApprovalTarget => ({
			tool: new BashTool(owner) as LocalApprovalTarget["tool"],
			args: PROPOSAL,
			signature: localTurnSignature(context),
			argsRewritten: false,
			cwd: owner.cwd,
			settings: owner.settings,
			resolved: { tier: "exec", policy: "prompt", override: false, source: "mode" },
			forward: true,
			safety: false,
			privateApproval: false,
			acpBypass: false,
			...overrides,
		});
	}

	it("validates visible source without weakening the rest of the isolation rules", () => {
		for (const command of [
			"echo \u202Eallowed",
			"echo \u200Ballowed",
			"echo\u00A0allowed",
			"echo\u202Fallowed",
			"printf allowed\roverwritten",
			"printf allowed\r\noverwritten",
			"echo \u001Ballowed",
			"echo \u034Fallowed",
			"echo \uFE0Fallowed",
			"echo \uE0000allowed",
			"echo \u180Ballowed",
			"echo \uFFF9allowed",
			"a".repeat(16_385),
		]) {
			const live = lifecycle();
			const manager = SessionManager.inMemory(session.cwd);
			const owner = {
				...session,
				getSessionFile: () => "test-session-file",
				sessionManager: manager,
				getAgentSession: () => live.handle,
			};
			manager.appendMessage(assistantMessage());
			const store = new LocalApprovalStore();
			store.attach(() => true);
			const dialog: OfferOptions = {};
			store.form(dialog, { ...PROPOSAL, command }, owner, directContext("ask-1", 1, "ask", undefined, manager));
			expect(dialog[localApprovalOption]).toBeUndefined();
			expect(live.count()).toBe(0);
		}
		const live = lifecycle();
		const manager = SessionManager.inMemory(session.cwd);
		const owner = {
			...session,
			getSessionFile: () => "test-session-file",
			sessionManager: manager,
			getAgentSession: () => live.handle,
		};
		manager.appendMessage(assistantMessage());
		const store = new LocalApprovalStore();
		store.attach(() => true);
		for (const command of ["echo allowed\nsecond", "echo allowed\targument", "printf 'first  line\\nsecond α 四'"]) {
			const dialog: OfferOptions = {};
			store.form(dialog, { ...PROPOSAL, command }, owner, directContext("ask-1", 1, "ask", undefined, manager));
			expect(dialog[localApprovalOption]?.command).toBe(command);
		}
	});

	it("computes the effective timeout only as host preview metadata", () => {
		for (const testcase of [
			{ cap: 120, proposed: undefined, effective: 120 },
			{ cap: 120, proposed: 0, effective: 120 },
			{ cap: 120, proposed: 7200, effective: 120 },
			{ cap: 0, proposed: 0, effective: undefined },
		] as const) {
			const settings = Settings.isolated({ "tools.maxTimeout": testcase.cap });
			const owner = { ...testSession(session.cwd, settings), sessionManager: SessionManager.inMemory(session.cwd) };
			(owner.sessionManager as SessionManager).appendMessage(assistantMessage());
			const store = new LocalApprovalStore();
			store.attach(() => true);
			const dialog: OfferOptions = {};
			store.form(
				dialog,
				{ command: "echo allowed", timeout: testcase.proposed, pty: false },
				owner,
				directContext("ask-1", 1, "ask", undefined, owner.sessionManager),
			);
			expect(dialog[localApprovalOption]).toMatchObject({
				effectiveTimeout: testcase.effective,
				timeout: testcase.proposed,
				pty: false,
			});
			store.discard();
		}
	});

	it("keeps requiring the lifecycle owner and real message history", () => {
		const manager = SessionManager.inMemory(session.cwd);
		const store = new LocalApprovalStore();
		store.attach(() => true);
		for (const owner of [
			session,
			{ ...session, sessionManager: manager },
			{ ...session, sessionManager: manager, getAgentSession: () => ({}) },
			{ ...session, sessionManager: manager, getAgentSession: () => ({ subscribe: () => undefined }) },
		] as ToolSession[]) {
			manager.appendMessage(assistantMessage());
			const dialog: OfferOptions = {};
			store.form(dialog, PROPOSAL, owner, directContext("ask-1", 1, "ask", undefined, manager));
			expect(dialog[localApprovalOption]).toBeUndefined();
		}
		const emptyHistory: OfferOptions = {};
		const live = lifecycle();
		const emptyManager = SessionManager.inMemory(session.cwd);
		store.form(
			emptyHistory,
			PROPOSAL,
			{ ...session, sessionManager: emptyManager, getAgentSession: () => live.handle },
			directContext("ask-1", 1, "ask", undefined, emptyManager),
		);
		expect(emptyHistory[localApprovalOption]).toBeUndefined();
		expect(live.count()).toBe(0);
	});

	it("invalidates a pending approval when the conversation boundary moved", () => {
		const live = lifecycle();
		const manager = SessionManager.inMemory(session.cwd);
		const owner = {
			...session,
			sessionManager: manager,
			getAgentSession: () => live.handle,
		};
		manager.appendMessage(assistantMessage());
		const store = new LocalApprovalStore();
		store.attach(() => true);
		const dialog: OfferOptions = {};
		store.form(dialog, PROPOSAL, owner, directContext("ask-1", 1, "ask", undefined, manager));
		manager.appendMessage(assistantMessage());
		dialog[localApprovalOption]?.approve();
		expect(live.count()).toBe(0);
	});

	it("does not expose an offer if the session invalidates it during subscription", () => {
		const manager = SessionManager.inMemory(session.cwd);
		let unsubscribed = 0;
		const owner = {
			...session,
			sessionManager: manager,
			getAgentSession: () =>
				({
					subscribe: (listener: Listener) => {
						listener({ type: "agent_start" });
						return () => unsubscribed++;
					},
				}) as unknown as AgentSessionHandle,
		};
		manager.appendMessage(assistantMessage());
		const store = new LocalApprovalStore();
		store.attach(() => true);
		const dialog: OfferOptions = {};
		store.form(dialog, PROPOSAL, owner, directContext("ask-1", 1, "ask", undefined, manager));
		expect(dialog[localApprovalOption]).toBeUndefined();
		expect(unsubscribed).toBe(1);
	});

	it("invalidates on real session events and intervening model turns", () => {
		for (const event of [
			{ type: "agent_start" },
			{ type: "message_end", message: { role: "user" as const, content: "changed", timestamp: Date.now() } },
			{ type: "queue_update", steering: ["stop"], followUp: [], liveSteered: 1 },
			{ type: "queue_update", steering: [], followUp: ["next"], liveSteered: 0 },
		] satisfies AgentSessionEvent[]) {
			const { store, live, target } = approvedStore();
			live.emit(event);
			expect(store.consume(target())).toBe(false);
		}
		const ending = approvedStore();
		expect(ending.live.count()).toBe(1);
		ending.live.emit({ type: "turn_start" });
		expect(ending.store.consume(ending.target())).toBe(false);
		const { store: intervening, target: interveningTarget } = approvedStore(true);
		expect(intervening.consume(interveningTarget())).toBe(false);
	});

	it("attributes an extension-first answer, never the consumed local ticket", async () => {
		const manager = SessionManager.inMemory(session.cwd);
		const reporting = {
			hasHandlers: (type: "tool_approval_requested" | "tool_approval_resolved") =>
				type === "tool_approval_requested",
			emit: async event => {
				if (event.type === "tool_approval_requested" && event.approvalId === "extension-first")
					broker.resolve(event.approvalId, "once");
				return [];
			},
			records: () => manager,
		} satisfies ConstructorParameters<typeof ApprovalBroker>[0];
		const broker = new ApprovalBroker(reporting);
		const prompt = async () => ({ full: "Approve once", compact: "Approve once" });
		const options = (id: string) => ({
			subject: {
				approvalId: id,
				toolCallId: id,
				toolName: "bash",
				approvalMode: "write" as const,
				sessionId: "test-session",
				safetyChecks: false,
			},
			answerable: true,
			preauthorized: true,
		});
		const waiting = Promise.withResolvers<"deny">();
		const ui = { approve: () => waiting.promise, select: async () => waiting.promise };
		expect((await broker.request(ui, prompt, options("extension-first"))).by).toBe("extension");
		expect((await broker.request(ui, prompt, options("local-first"))).by).toBe("local");
		const resolved = manager
			.getEntries()
			.filter(entry => entry.type === "custom" && entry.customType === "tool_approval_resolved");
		const reasons = resolved.map(entry =>
			entry.type === "custom" ? (entry.data as { reason?: string }).reason : undefined,
		);
		expect(reasons).toEqual([undefined, "preauthorized native Approve once"]);
	});
	it("does not allow a later model command or closed native session", () => {
		const { store, target } = approvedStore();
		store.attach(() => false);
		expect(store.consume(target())).toBe(false);
	});

	it("accepts the exact successor while closing later scheduled Bash replay", () => {
		const { store, target } = approvedStore();
		expect(store.consume(target())).toBe(true);
		expect(store.consume(target())).toBe(false);
		const other = approvedStore();
		other.store.hold(directContext("read-1", 1, "read", undefined, SessionManager.inMemory(session.cwd)));
		expect(other.store.consume(other.target())).toBe(false);
	});
	it("rejects modified commands, malformed forms and wrong owners", () => {
		for (const args of [
			{ command: "echo different", timeout: 30, pty: false },
			{ command: "echo allowed", pty: false },
			{ command: "echo allowed", timeout: 30, pty: true },
			{ command: "echo allowed", timeout: 30, pty: false, async: true },
			{ command: "echo allowed", timeout: 30, pty: false, name: "server" },
		]) {
			const { store, target } = approvedStore();
			expect(store.consume(target({ args }))).toBe(false);
		}
		for (const args of [
			{ ...PROPOSAL, command: ">hallucinated", async: true },
			{ command: "echo allowed", timeout: 0, pty: "false" },
			{ command: "echo allowed", timeout: -1, pty: false },
			{ command: "echo allowed", timeout: Number.POSITIVE_INFINITY, pty: false },
			{ command: "echo allowed", timeout: "30", pty: false },
			{ command: "echo allowed", cwd: session.cwd, command2: "rm -rf x" },
		]) {
			const store = new LocalApprovalStore();
			const manager = SessionManager.inMemory(session.cwd);
			manager.appendMessage(assistantMessage());
			const live = lifecycle();
			const owner = { ...session, sessionManager: manager, getAgentSession: () => live.handle };
			store.attach(() => true);
			const options: OfferOptions = {};
			store.form(options, args, owner, directContext("ask-1", 1, "ask", undefined, manager));
			expect(live.count()).toBe(0);
			expect(options[localApprovalOption]).toBeUndefined();
		}
		const { store, target } = approvedStore();
		expect(store.consume(target({ tool: session as unknown as LocalApprovalTarget["tool"] }))).toBe(false);
		const { store: switched, target: switchedTarget } = approvedStore();
		switched.attach(() => true);
		function owner() {
			return true;
		}
		switched.attach(owner);
		expect(switched.consume(switchedTarget())).toBe(false);
		const { store: other, target: otherTarget } = approvedStore();
		expect(
			other.consume(
				otherTarget({
					tool: new BashTool({ ...session, settings: Settings.isolated() }) as LocalApprovalTarget["tool"],
				}),
			),
		).toBe(false);
	});

	it("rejects indirect, unsafe, masked, remote, expired, or unapproved use", () => {
		const clock = vi.spyOn(Date, "now").mockReturnValue(1_000);
		for (const override of [
			{ forward: false },
			{ safety: true },
			{ privateApproval: true },
			{ acpBypass: true },
			{ argsRewritten: true },
			{
				resolved: {
					tier: "exec" as const,
					policy: "prompt" as const,
					override: true,
					source: "restriction" as const,
				},
			},
			{ resolved: { tier: "exec" as const, policy: "prompt" as const, override: true, source: "tool" as const } },
			{ cwd: "/tmp/other" },
			{ settings: Settings.isolated() },
		]) {
			const { store, target } = approvedStore();
			expect(store.consume(target(override))).toBe(false);
		}
		const { store, target } = approvedStore();
		store.attach(() => false);
		expect(store.consume(target())).toBe(false);
		const { store: expired, target: expiredTarget } = approvedStore();
		clock.mockReturnValue(31_002);
		expect(expired.consume(expiredTarget())).toBe(false);
		const { store: discarded, target: discardedTarget } = approvedStore();
		discarded.discard();
		expect(discarded.consume(discardedTarget())).toBe(false);
		const { store: unseen, target: unseenTarget } = approvedStore();
		unseen.form({}, PROPOSAL, session);
		unseen.cancel();
		expect(unseen.consume(unseenTarget())).toBe(false);
		const notNative = new LocalApprovalStore();
		notNative.attach(() => false);
		notNative.form({}, PROPOSAL, session);
		const { target: remoteTarget } = approvedStore();
		expect(notNative.consume(remoteTarget())).toBe(false);
		const { store: fresh, target: freshTarget } = approvedStore();
		fresh.form({}, { command: "echo allowed", timeout: 0, pty: false }, session);
		expect(fresh.consume(freshTarget())).toBe(false);
	});

	it("executes the next assistant's approved foreground Bash through a real AgentSession", async () => {
		await using root = await TempDir.create("omp-live-approval-");
		const authStorage = await AuthStorage.create(":memory:");
		authStorage.keys.setRuntime("mock", "test-key");
		const manager = SessionManager.inMemory(root.path());
		const mock = createMockModel({
			responses: [
				{
					content: [
						{ type: "toolCall", id: "ask-1", name: "ask", arguments: { html: FORM, preapprove: PROPOSAL } },
					],
				},
				{ content: [{ type: "toolCall", id: "bash-1", name: "bash", arguments: PROPOSAL }] },
				{ content: ["done"], stopReason: "stop" },
			],
		});
		const { session, setToolUIContext } = await createAgentSession({
			cwd: root.path(),
			agentDir: root.path(),
			authStorage,
			modelRegistry: new ModelRegistry(authStorage),
			settings: Settings.isolated({
				"tools.approvalMode": "always-ask",
				"compaction.enabled": false,
				"retry.enabled": false,
			}),
			sessionManager: manager,
			disableExtensionDiscovery: true,
			skills: [],
			contextFiles: [],
			promptTemplates: [],
			slashCommands: [],
			enableMCP: false,
			enableLsp: false,
			enableIrc: false,
			bindProcessState: false,
			skipPythonPreflight: true,
			rules: [],
			preloadedCustomToolPaths: [],
			toolNames: ["ask", "bash"],
			model: mock,
			hasUI: true,
		});
		session.agent.streamFn = mock.stream;
		try {
			let formCount = 0;
			let approvalPrompts = 0;
			const events: string[] = [];
			session.subscribe(event => {
				events.push(`${event.type}:${event.type === "message_end" ? event.message.role : ""}`);
			});
			const ui = {
				formDialog: async (_html: string, options?: ExtensionUIDialogOptions) => {
					formCount++;
					(options as OfferOptions | undefined)?.[localApprovalOption]?.approve();
					return { data: { answer: "yes" } };
				},
				approve: async () => {
					approvalPrompts++;
					return "deny";
				},
			} as unknown as ExtensionUIContext;
			setToolUIContext(ui, true);
			await initializeExtensions(session, {
				reportSendError: () => {},
				reportRuntimeError: () => {},
				uiContext: ui,
			});
			session.extensionRunner!.initialize(noopExtensionActions(), noopContextActions(), undefined, ui);
			session.extensionRunner!.approvalBroker.locals.attach(() => true);
			await session.prompt("approve the operation");
			await session.waitForIdle();
			expect(formCount).toBe(1);
			expect(approvalPrompts).toBe(0);
			const requested = manager
				.getEntries()
				.filter(entry => entry.type === "custom" && entry.customType === "tool_approval_requested");
			expect(requested).toHaveLength(1);
			const bash = session.agent.state.messages.find(
				message => message.role === "toolResult" && message.toolName === "bash",
			);
			expect(bash?.role === "toolResult" && bash.content).toEqual([{ type: "text", text: "allowed\n" }]);
			expect(
				session.agent.state.messages
					.filter(message => message.role === "toolResult")
					.map(message => message.toolName),
			).toEqual(["ask", "bash"]);
			expect(events.filter(event => event === "message_end:assistant")).toHaveLength(3);
		} finally {
			await session.dispose();
			authStorage.close();
			releaseShellSessions(undefined);
		}
	});
});

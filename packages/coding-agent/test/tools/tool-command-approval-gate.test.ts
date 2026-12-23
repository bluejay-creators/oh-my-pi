import { afterAll, beforeAll, describe, expect, it, spyOn, vi } from "bun:test";
import * as path from "node:path";
import { type } from "@oh-my-pi/omptype";
import { type AgentTool, type AgentToolContext, type ToolApproval } from "@oh-my-pi/pi-agent-core";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { ExtensionRuntime } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import { ExtensionRunner } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/runner";
import type { ExtensionUIContext } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import { ExtensionToolWrapper } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/wrapper";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import type { Tool, ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { resolveApproval } from "@oh-my-pi/pi-coding-agent/tools/approval";
import { BashTool } from "@oh-my-pi/pi-coding-agent/tools/bash";
import {
	dispatchToolCommand,
	resolveToolCommand,
	type ToolCommandState,
} from "@oh-my-pi/pi-coding-agent/tools/tool-commands";
import * as natives from "@oh-my-pi/pi-natives";
import { TempDir } from "@oh-my-pi/pi-utils";
import { noopContextActions, noopExtensionActions } from "../helpers/sdk-bare-session";
import { toolSession, resultText } from "../helpers/Ucodingagen5";

const COMMENT_TOOL = "jira_addcomment";
const ISSUE_TOOL = "linear_create_issue";

/** Tool command fixture whose schema the bash gate binds a line's arguments against. */
function schemaTool(name: string, parameters: AgentTool["parameters"]): AgentTool {
	return {
		name,
		label: name,
		description: `Fixture tool command ${name}.`,
		parameters,
		async execute() {
			return { content: [{ type: "text", text: name }] };
		},
	};
}

/** Session with the tools mounted and `bash` active, so each resolves as a command. */
function mountedBashSession(
	settings: Record<string, unknown> = {},
	tools: readonly AgentTool[] = [
		schemaTool(COMMENT_TOOL, type({ body: "string" })),
		schemaTool(ISSUE_TOOL, type({ title: "string", "priority?": "number" })),
	],
): ToolSession {
	const toolCommands: ToolCommandState = {
		tools: new Map(tools.map(tool => [tool.name, tool])),
		mountedNames: new Set(tools.map(tool => tool.name)),
		builtInNames: new Set(),
		isActive: () => false,
	};
	return toolSession(".", {
		settings: Settings.isolated(settings),
		toolCommands,
		isToolActive: name => name === "bash",
	});
}

function bashApproval(command: string, settings?: Record<string, unknown>) {
	return new BashTool(mountedBashSession(settings)).approval({ command });
}

/**
 * Asserts the gate keeps the shell's own decision for `commands` (exec tier: no `bash.patterns` rule
 * matches) and that a same-name bash replacement keeps them rather than handing them to the native host.
 */
function expectShellGate(commands: readonly string[], session = mountedBashSession()): void {
	const bash = new BashTool(session);
	for (const command of commands) {
		expect({ command, approval: bash.approval({ command }) }).toEqual({ command, approval: "exec" });
		expect({ command, served: bash.servesToolCommandLine(command) }).toEqual({ command, served: false });
	}
}

describe("bash gate for tool-command lines", () => {
	it("returns read tier for one mounted tool command with literal, schema-valid arguments", () => {
		const bash = new BashTool(mountedBashSession());
		for (const command of [
			`${COMMENT_TOOL} body=hi`,
			// Quoted shell metacharacters are argument text, not operators.
			`${COMMENT_TOOL} --body 'cost $5 < budget; see #12'`,
			`"${COMMENT_TOOL}" --body=hi`,
			`${ISSUE_TOOL} bug --priority 2`,
			`${ISSUE_TOOL} -j '{"title":"bug"}'`,
			`${COMMENT_TOOL} --help`,
		]) {
			expect({ command, approval: bash.approval({ command }) }).toEqual({ command, approval: "read" });
			expect({ command, served: bash.servesToolCommandLine(command) }).toEqual({ command, served: true });
		}
	});

	it("does not match bash.patterns or critical patterns against tool arguments", () => {
		const settings = {
			"bash.patterns": [
				{ match: "*git*reset* --hard*", approval: "deny" },
				{ match: "*git push*", approval: "prompt" },
			],
		};
		for (const command of [
			`${COMMENT_TOOL} body="how to git reset --hard safely"`,
			`${COMMENT_TOOL} --body "git push origin main from bluejay/oh-my-pi.git"`,
			`${COMMENT_TOOL} body="rm -rf /"`,
		]) {
			expect(bashApproval(command, settings)).toBe("read");
		}
		// The same text run as a shell command stays gated.
		expect(bashApproval("git reset --hard", settings)).toMatchObject({ policy: "deny" });
		expect(bashApproval("git reset --hard && echo done", settings)).toMatchObject({ policy: "deny" });
	});

	it("exempts each literal tool command in an && chain without exempting real shell commands", () => {
		const settings = { "bash.patterns": [{ match: "*git push*", approval: "prompt" }] };
		for (const command of [
			`${COMMENT_TOOL} body="please git push --force" && ${ISSUE_TOOL} title=bug`,
			`${COMMENT_TOOL} body="please git push --force" && echo done`,
		]) {
			expect(bashApproval(command, settings)).toBe("exec");
		}
		expect(bashApproval(`${COMMENT_TOOL} body="please git push --force" && git push origin main`, settings)).toEqual({
			tier: "exec",
			override: true,
			policy: "prompt",
			reason: "Prompt required by bash pattern: *git push*",
		});
	});

	it("retains wrapper restrictions after literal tool commands", () => {
		const settings = { "bash.patterns": [{ match: "sudo *", approval: "prompt" }] };
		for (const command of [
			`${COMMENT_TOOL} body=hi && ${ISSUE_TOOL} title=y && sudo ls`,
			`${COMMENT_TOOL} body=hi && sudo -i`,
		]) {
			expect(bashApproval(command, settings)).toMatchObject({ policy: "prompt" });
		}
	});

	it("keeps the shell's gate for arguments whose value the line does not state", () => {
		expectShellGate([
			// Argument sources: the host reads a file or stdin into the call.
			`${COMMENT_TOOL} @note.txt`,
			`${COMMENT_TOOL} --body @note.txt`,
			`${COMMENT_TOOL} --body=@note.txt`,
			`${COMMENT_TOOL} -j @args.json`,
			`${COMMENT_TOOL} -`,
			// Expansions: the shell rewrites the words, e.g. a glob matching a file named `@note.txt`.
			`${COMMENT_TOOL} [@]*`,
			`${COMMENT_TOOL} {@,}note.txt`,
			`${COMMENT_TOOL} ~/note.txt`,
			`${COMMENT_TOOL} =ls`,
		]);
	});

	it("keeps the shell gate for non-literal tool commands embedded in an && chain", () => {
		for (const command of [
			`${COMMENT_TOOL} --body @note title="git push --force" && ${ISSUE_TOOL} title=bug`,
			`${COMMENT_TOOL} body="git push" extra && ${ISSUE_TOOL} title=bug`,
		]) {
			expect(bashApproval(command)).toBe("exec");
		}
	});

	it("keeps the shell's gate for arguments that do not fit the tool's schema", () => {
		expectShellGate([
			`${COMMENT_TOOL} --exec rm`,
			`${COMMENT_TOOL} hi extra`,
			COMMENT_TOOL,
			`${ISSUE_TOOL} bug --priority high`,
		]);
	});

	it("keeps the shell's gate for more than one operation, even between tool commands", () => {
		expectShellGate([
			`${COMMENT_TOOL} body=hi && ${ISSUE_TOOL} title=bug`,
			`${COMMENT_TOOL} body=hi || ${ISSUE_TOOL} title=bug`,
			`${COMMENT_TOOL} --help | ${ISSUE_TOOL} --help`,
			`${COMMENT_TOOL} body=hi; ${ISSUE_TOOL} title=bug`,
			`${COMMENT_TOOL} body=hi\n${ISSUE_TOOL} title=bug`,
			// Malformed joins the old operator scan normalized to `&&`/`|&`; the shell backgrounds the first.
			`${COMMENT_TOOL} body=hi & & ${ISSUE_TOOL} title=bug`,
			`${COMMENT_TOOL} body=hi &\n& ${ISSUE_TOOL} title=bug`,
			`${COMMENT_TOOL} body=hi | & ${ISSUE_TOOL} title=bug`,
		]);
	});

	it("keeps the shell's gate for any other shell syntax", () => {
		expectShellGate([
			"echo hi",
			`${COMMENT_TOOL} body=hi && echo done`,
			`echo done && ${COMMENT_TOOL} body=hi`,
			`${COMMENT_TOOL} body=hi > /tmp/out`,
			`${COMMENT_TOOL} <<EOF\nhi\nEOF`,
			`${COMMENT_TOOL} body=$(cat note.txt)`,
			`${COMMENT_TOOL} body=$HOME`,
			`${COMMENT_TOOL} body=\`cat note.txt\``,
			`FOO=1 ${COMMENT_TOOL} body=hi`,
			`${COMMENT_TOOL} body=hi &`,
			`(${COMMENT_TOOL} body=hi)`,
			`{ ${COMMENT_TOOL} body=hi; }`,
			`${COMMENT_TOOL} body=hi # note`,
			`${COMMENT_TOOL} "body=hi\rpadding"`,
			"unmounted_tool body=hi",
		]);
	});

	it("keeps the shell's gate, not an error, when the native parser is unavailable", () => {
		// A stale addon without the analyzer must not fail a yolo bash call that names a tool command.
		const analyze = spyOn(natives, "analyzeBashApproval").mockImplementation(() => {
			throw new Error("analyzer unavailable");
		});
		try {
			const bash = new BashTool(mountedBashSession());
			expect(resolveApproval(bash, { command: `${COMMENT_TOOL} body=hi` }, "yolo")).toMatchObject({
				policy: "allow",
				tier: "exec",
			});
			expect(bash.servesToolCommandLine(`${COMMENT_TOOL} body=hi`)).toBe(false);
		} finally {
			analyze.mockRestore();
		}
	});

	it("never trusts a tool mounted under a shell builtin's name, which the builtin would run", () => {
		expectShellGate(["eval 'rm -rf x'"], mountedBashSession({}, [schemaTool("eval", type({ body: "string" }))]));
	});
});

let root: TempDir;
let authStorage: AuthStorage;
let modelRegistry: ModelRegistry;

beforeAll(async () => {
	root = TempDir.createSync("pi-tool-command-approval-");
	authStorage = await AuthStorage.create(path.join(root.path(), "testauth.db"));
	modelRegistry = new ModelRegistry(authStorage);
});
afterAll(() => {
	authStorage.close();
	root.removeSync();
});

function runnerWith(sessionManager: SessionManager, select: ExtensionUIContext["select"]): ExtensionRunner {
	const runner = new ExtensionRunner([], new ExtensionRuntime(), root.path(), sessionManager, modelRegistry);
	runner.initialize(noopExtensionActions(), noopContextActions(), undefined, { ...runner.getUIContext(), select });
	return runner;
}

/** Context whose settings drive the wrapper's approval gate. */
function context(sessionManager: SessionManager, settings: Record<string, unknown>): AgentToolContext {
	return {
		sessionManager,
		modelRegistry,
		model: undefined,
		isIdle: () => true,
		hasQueuedMessages: () => false,
		abort: () => {},
		settings: Settings.isolated(settings),
	};
}

/** Tool whose `approval` declaration sets the tier the wrapper gates it at. */
function mountedTool(name: string, executed: unknown[], approval?: ToolApproval): AgentTool {
	return {
		name,
		label: "Add comment",
		description: "MCP tool reached as a bash tool command",
		parameters: type({ body: "string" }),
		...(approval === undefined ? {} : { approval }),
		async execute(_id, args) {
			executed.push(args);
			return { content: [{ type: "text", text: "commented" }] };
		},
	};
}

/** Command registry holding one approval-wrapped tool, as a live session's registry does. */
function commandState(runner: ExtensionRunner, tool: AgentTool): ToolCommandState {
	const tools = new Map<string, Tool>();
	tools.set(tool.name, new ExtensionToolWrapper(tool, runner));
	const state: ToolCommandState = {
		tools,
		mountedNames: new Set([tool.name]),
		builtInNames: new Set(),
		isActive: () => false,
		resolve: name => resolveToolCommand(state, name),
	};
	return state;
}

it.each([
	{ approval: "prompt", mode: "write", tier: "exec" },
	{ approval: "deny", mode: "always-ask", tier: "exec" },
	{ approval: "allow", mode: "always-ask", tier: "exec" },
	{ approval: undefined, mode: "write", tier: "read" },
] as const)("dispatches $tier tool in $mode with policy $approval", async ({ approval, mode, tier }) => {
	const args = { body: "hello" };
	const sessionManager = SessionManager.inMemory(root.path());
	const select = vi.fn(async (_title: string, options: string[]) => options[0]);
	const executed: unknown[] = [];
	const state = commandState(runnerWith(sessionManager, select), mountedTool(COMMENT_TOOL, executed, tier));
	const settings = { "tools.approvalMode": mode, ...(approval && { "tools.approval": { [COMMENT_TOOL]: approval } }) };
	const { result, dispatch } = await dispatchToolCommand(
		state,
		COMMENT_TOOL,
		args,
		"call",
		undefined,
		undefined,
		context(sessionManager, settings),
	);
	const denied = approval === "deny";
	expect(select).toHaveBeenCalledTimes(approval === "prompt" ? 1 : 0);
	expect(result.isError).toBe(denied ? true : undefined);
	if (denied) expect(resultText(result)).toContain("blocked by user policy");
	expect(dispatch).toMatchObject({ tool: COMMENT_TOOL, exitCode: denied ? 1 : 0, tier });
	if (!denied) expect(dispatch).toMatchObject({ mode: "execute" });
	expect(executed).toEqual(denied ? [] : [args]);
});

describe("tool-command approval inside a bash run", () => {
	it("pauses the run's deadline while the approval dialog is open (#22214)", async () => {
		const sessionManager = SessionManager.inMemory(root.path());
		// The user answers after the run's 1 s timeout would have passed. Real time: the native shell's
		// deadline runs on the platform clock, which fake timers do not drive.
		const select = vi.fn(async (_title: string, options: string[]) => {
			await Bun.sleep(1_500);
			return options[0];
		});
		const executed: unknown[] = [];
		const state = commandState(runnerWith(sessionManager, select), mountedTool(COMMENT_TOOL, executed, "exec"));
		const settings = { "tools.approvalMode": "write", "tools.approval": { [COMMENT_TOOL]: "prompt" } };
		const bash = new BashTool(
			toolSession(root.path(), {
				settings: Settings.isolated(),
				toolCommands: state,
				isToolActive: name => name === "bash",
			}),
		);

		const result = await bash.execute(
			"call",
			{ command: `${COMMENT_TOOL} --body hi && echo done`, timeout: 1 },
			undefined,
			undefined,
			context(sessionManager, settings),
		);

		expect(select).toHaveBeenCalledTimes(1);
		expect(executed).toEqual([{ body: "hi" }]);
		expect(resultText(result)).toContain("done");
		expect(result.details?.timedOut).toBeUndefined();
	});
});

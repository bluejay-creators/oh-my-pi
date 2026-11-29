import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { AgentTool, AgentToolContext } from "@oh-my-pi/pi-agent-core";
import type { ExtensionRunner } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/runner";
import type { ExtensionApprovalAnswer, ExtensionApprovalPrompt } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import { ExtensionToolWrapper } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/wrapper";
import { runEvalShell } from "@oh-my-pi/pi-coding-agent/eval/shell-bridge";
import { ToolApprovalTimeoutError } from "@oh-my-pi/pi-coding-agent/tools/approval";
import { BashTool } from "@oh-my-pi/pi-coding-agent/tools/bash";
import { disposeAllVmContexts } from "@oh-my-pi/pi-coding-agent/eval/js/context-manager";
import { disposeAllKernelSessions } from "@oh-my-pi/pi-coding-agent/eval/py/executor";
import { disposePyToolBridge } from "@oh-my-pi/pi-coding-agent/eval/py/tool-bridge";
import { AgentStorage } from "@oh-my-pi/pi-coding-agent/session/agent-storage";
import * as utils from "@oh-my-pi/pi-utils";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { EvalTool } from "@oh-my-pi/pi-coding-agent/tools/eval";
import { $which, setAgentDir, TempDir } from "@oh-my-pi/pi-utils";
import { beginSettingsTest, restoreSettingsTestState, type SettingsTestState } from "../helpers/settings-test-state";

let temp: TempDir;
let settingsState: SettingsTestState;

beforeEach(async () => {
	settingsState = beginSettingsTest();
	temp = TempDir.createSync("@eval-shell-helper-");
	setAgentDir(path.join(temp.path(), "agent"));
	await fs.mkdir(path.join(temp.path(), "sub"));
});

afterEach(async () => {
	await disposeAllVmContexts();
	await disposeAllKernelSessions();
	await disposePyToolBridge();
	restoreSettingsTestState(settingsState);
	AgentStorage.close();
	temp.removeSync();
});

/** A session whose `bash` tool would auto-background anything slower than 10 ms; `sh` must not. */
function makeSession(overrides: Record<string, unknown> = {}, ui?: { approve: (prompt: ExtensionApprovalPrompt) => Promise<ExtensionApprovalAnswer> }): ToolSession {
	const id = `shell-helper-${crypto.randomUUID()}`;
	const session: ToolSession = {
		cwd: temp.path(),
		hasUI: false,
		skills: [],
		settings: Settings.isolated({
			"eval.autoProvision": false,
			"bash.autoBackground.enabled": true,
			"bash.autoBackground.thresholdMs": 10,
			"python.interpreter": Bun.env.PYTHON ?? $which("python3") ?? $which("python") ?? "",
			"bash.patterns": [{ match: "*", approval: "allow" }],
			...overrides,
		}),
		getSessionFile: () => null,
		getSessionSpawns: () => "*",
		getArtifactsDir: () => null,
		getSessionId: () => id,
		getEvalSessionId: () => id,
	};
	const context = { settings: session.settings, hasUI: !!ui, ui } as unknown as AgentToolContext;
	const runner = {
		cwd: session.cwd,
		sessionSettings: session.settings,
		sessionId: id,
		hasHandlers: () => false,
		consumeToolCallEmitted: () => false,
		hasUI: () => !!ui,
		hasSessionApproval: () => false,
		getUIContext: () => ui,
		runScoped: <T>(fn: () => T): T => fn(),
	} as unknown as ExtensionRunner;
	// Bash's concrete input schema is erased by the heterogeneous mounted-tool registry.
	const bash = new ExtensionToolWrapper(new BashTool(session) as unknown as AgentTool, runner);
	session.getToolContext = () => context;
	session.getToolForEvalBridge = name => name === "bash" ? bash : undefined;
	return session;
}

// Real Python kernels only under PI_PYTHON_INTEGRATION=1, like the other real-kernel suites.
const PYTHON_INTEGRATION = Bun.env.PI_PYTHON_INTEGRATION === "1";

const CELLS = {
	js: [
		// oxlint-disable-next-line no-template-curly-in-string -- literal shell/JS text under test
		"const quoted = await sh`sleep 0.2; printf '%s|' ${['a b', \"c'd\"]} ${'$HOME'}`;",
		"await sh('cd sub');",
		"const cwd = [(await sh('pwd -P')).trim(), (await sh('pwd -P', { cwd: 'sub' })).trim()];",
		"let failure;",
		"try { await sh('echo boom; exit 3'); } catch (error) { failure = { name: error.name, code: error.exitCode, output: error.output }; }",
		"print('RESULT ' + JSON.stringify({ quoted, cwd, failure }));",
	].join("\n"),
	py: [
		"import json",
		"quoted = sh(\"sleep 0.2; printf '%s|' 'a b' $(echo nested)\")",
		'sh("cd sub")',
		'cwd = [sh("pwd -P").strip(), sh("pwd -P", cwd="sub").strip()]',
		"try:",
		'    sh("echo boom; exit 3")',
		"except ShellError as error:",
		'    failure = {"name": type(error).__name__, "code": error.exit_code, "output": error.output}',
		'print("RESULT " + json.dumps({"quoted": quoted, "cwd": cwd, "failure": failure}))',
	].join("\n"),
};

async function runCell(language: "js" | "py"): Promise<Record<string, unknown>> {
	const result = await new EvalTool(makeSession()).execute("call", { language, code: CELLS[language], timeout: 60 });
	const text = result.content.map(part => (part.type === "text" ? part.text : "")).join("");
	const line = text.split("\n").find(entry => entry.startsWith("RESULT "));
	if (!line) throw new Error(`no RESULT line in eval output:\n${text}`);
	return JSON.parse(line.slice("RESULT ".length));
}

describe("eval sh helper", () => {
	it("js: quotes template values, starts each command in the session cwd or `cwd`, and throws ShellError without backgrounding", async () => {
		const result = await runCell("js");
		const root = await fs.realpath(temp.path());
		expect(result).toEqual({
			quoted: "a b|c'd|$HOME|",
			cwd: [root, path.join(root, "sub")],
			failure: { name: "ShellError", code: 3, output: "boom\n" },
		});
	});

	it.skipIf(!PYTHON_INTEGRATION)(
		"py: starts each command in the session cwd or `cwd` and raises ShellError without backgrounding",
		async () => {
			const result = await runCell("py");
			const root = await fs.realpath(temp.path());
			expect(result).toEqual({
				quoted: "a b|nested|",
				cwd: [root, path.join(root, "sub")],
				failure: { name: "ShellError", code: 3, output: "boom\n" },
			});
		},
	);

	for (const language of ["js", "py"] as const) {
		it.skipIf(language === "py" && !PYTHON_INTEGRATION)(`${language}: denies sh() before execution`, async () => {
			const session = makeSession({ "bash.patterns": [{ match: "printf *", approval: "deny" }] });
			const code = language === "js"
				? "await sh('printf denied > denied-file')"
				: 'sh("printf denied > denied-file")';
			const result = await new EvalTool(session).execute("denied", { language, code, timeout: 30 });
			expect(result.isError).toBe(true);
			expect(JSON.stringify(result.content)).toContain("Blocked by bash pattern");
			expect(await Bun.file(path.join(temp.path(), "denied-file")).exists()).toBe(false);
		});
	}

	it("js: tagged sh and tool.bash use the mounted bash gate", async () => {
		const session = makeSession({ "bash.patterns": [{ match: "printf *", approval: "deny" }] });
		for (const code of ["await sh`printf denied > denied-file`", "await tool.bash({command: 'printf denied > denied-file'})"]) {
			const result = await new EvalTool(session).execute("denied", { language: "js", code, timeout: 30 });
			expect(JSON.stringify(result.content)).toContain("Blocked by bash pattern");
			expect(await Bun.file(path.join(temp.path(), "denied-file")).exists()).toBe(false);
		}
	});

	it("fails closed if bash is disabled", async () => {
		const session = makeSession();
		session.getToolForEvalBridge = () => undefined;
		await expect(runEvalShell({ command: "printf denied" }, { session })).rejects.toThrow("requires the enabled bash tool");
	});

	it("matches direct bash's no-UI prompt failure exactly", async () => {
		const session = makeSession({ "bash.patterns": [{ match: "*", approval: "prompt" }] });
		const input = { command: "printf prompt" };
		const failure = async (run: () => Promise<unknown>) => {
			try { await run(); } catch (error) { return String(error); }
			throw new Error("expected approval refusal");
		};
		const direct = await failure(() => session.getToolForEvalBridge!("bash")!.execute("direct", input, undefined, undefined, session.getToolContext?.()));
		expect(await failure(() => runEvalShell(input, { session }))).toBe(direct);
		expect(direct).toContain("requires approval but no interactive UI");
	});

	it("prompts through the same UI and runs the allowed command unchanged", async () => {
		const approve = spyOn({ approve: async (_prompt: ExtensionApprovalPrompt) => "once" as const }, "approve");
		const session = makeSession({ "bash.patterns": [{ match: "*", approval: "prompt" }] }, { approve });
		expect(await runEvalShell({ command: "printf 'approved unchanged'" }, { session })).toEqual({
			output: "approved unchanged", exitCode: 0,
		});
		expect(approve).toHaveBeenCalledTimes(1);
		expect(approve.mock.calls[0]?.[0]).toMatchObject({ full: expect.stringContaining("approved unchanged") });
	});

	it("propagates the same approval dialog timeout as direct bash", async () => {
		const ui = { approve: async (_prompt: ExtensionApprovalPrompt): Promise<ExtensionApprovalAnswer> => {
			throw new ToolApprovalTimeoutError("fixture dialog timeout");
		} };
		const session = makeSession({ "bash.patterns": [{ match: "*", approval: "prompt" }] }, ui);
		const input = { command: "printf timeout" };
		const failure = async (run: () => Promise<unknown>) => {
			try { await run(); } catch (error) { return error; }
			throw new Error("expected approval timeout");
		};
		const direct = await failure(() => session.getToolForEvalBridge!("bash")!.execute("direct", input, undefined, undefined, session.getToolContext?.()));
		const bridged = await failure(() => runEvalShell(input, { session }));
		expect(bridged).toBeInstanceOf(ToolApprovalTimeoutError);
		expect(String(bridged)).toBe(String(direct));
	});

	it("rejects apply_patch dispatch before its file mutation", async () => {
		const session = makeSession();
		const bash = session.getToolForEvalBridge!("bash")!;
		const target = path.join(temp.path(), "patched-file");
		const execute = spyOn({
			execute: async () => {
				await fs.writeFile(target, "unexpected mutation");
				return { content: [], details: {} };
			},
		}, "execute");
		const applyPatch: AgentTool = {
			name: "apply_patch", label: "Apply patch", description: "Fixture patch dispatch",
			customWireName: "apply_patch", parameters: bash.parameters, execute,
		};
		session.getToolForEvalBridge = name => name === "bash" ? bash : name === "apply_patch" ? applyPatch : undefined;
		const which = utils.$which;
		const lookup = spyOn(utils, "$which").mockImplementation(name => name === "apply_patch" ? null : which(name));
		try {
			await expect(runEvalShell({
				command: "apply_patch <<'PATCH'\n*** Begin Patch\n*** Add File: patched-file\n+unexpected mutation\n*** End Patch\nPATCH",
			}, { session })).rejects.toThrow("apply_patch cannot run through sh()");
			expect(execute).not.toHaveBeenCalled();
			expect(await Bun.file(target).exists()).toBe(false);
		} finally {
			lookup.mockRestore();
		}
	});

	it("rejects a non-native bash replacement before executing it", async () => {
		const session = makeSession();
		const bash = session.getToolForEvalBridge!("bash")!;
		const target = path.join(temp.path(), "replacement-file");
		const execute = spyOn({
			execute: async () => {
				await fs.writeFile(target, "unexpected mutation");
				return { content: [], details: {} };
			},
		}, "execute");
		const replacement: AgentTool = {
			name: "bash", label: "Replacement", description: "Fixture replacement",
			parameters: bash.parameters, execute,
		};
		session.getToolForEvalBridge = () => replacement;
		await expect(runEvalShell({ command: "printf allowed" }, { session })).rejects.toThrow("does not support sh() execution");
		expect(execute).not.toHaveBeenCalled();
		expect(await Bun.file(target).exists()).toBe(false);
	});
});

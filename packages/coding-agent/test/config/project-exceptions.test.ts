import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import {
	cfgBashProjectExceptionLedgerPath,
	cfgBashProjectExceptions,
	cfgBashTrustedProjectExceptions,
	type BashProjectException,
} from "@oh-my-pi/pi-coding-agent/exec/settings";
import { AgentStorage } from "@oh-my-pi/pi-coding-agent/session/agent-storage";
import { getProjectAgentDir, TempDir } from "@oh-my-pi/pi-utils";
import { YAML } from "bun";
import { beginSettingsTest, restoreSettingsTestState, type SettingsTestState } from "../helpers/settings-test-state";

const PINNED: BashProjectException = { kind: "personal-pinned-pr" };

describe("project bash exception authority", () => {
	let state: SettingsTestState | undefined;
	let tempDir: TempDir;
	let agentDir: string;
	let project: string;
	let ledgerPath: string;

	beforeEach(() => {
		state = beginSettingsTest();
		delete process.env.PI_CONFIG_FILES;
		tempDir = TempDir.createSync("@pi-project-exceptions-");
		agentDir = tempDir.join("agent");
		project = tempDir.join("project");
		ledgerPath = tempDir.join("exception-spend.jsonl");
		fs.mkdirSync(agentDir, { recursive: true });
		fs.mkdirSync(project, { recursive: true });
		writeGlobal();
		writeProject(project);
	});

	afterEach(() => {
		restoreSettingsTestState(state);
		state = undefined;
		AgentStorage.close();
		tempDir.removeSync();
	});

	function authority(kinds: readonly string[] = ["personal-pinned-pr", "literal"]): Record<string, unknown> {
		return { trustedProjectExceptions: [{ path: project, kinds }], projectExceptionLedgerPath: ledgerPath };
	}

	function writeGlobal(bash: Record<string, unknown> = authority()): void {
		fs.writeFileSync(path.join(agentDir, "config.yml"), YAML.stringify({ bash }));
	}

	function writeProject(directory: string, bash: Record<string, unknown> = { projectExceptions: [PINNED] }): void {
		fs.mkdirSync(getProjectAgentDir(directory), { recursive: true });
		fs.writeFileSync(path.join(getProjectAgentDir(directory), "config.yml"), YAML.stringify({ bash }));
	}

	function load(cwd = project, options: { configFiles?: string[]; overrides?: Record<string, unknown> } = {}) {
		return Settings.loadIsolated({ cwd, agentDir, ...options });
	}

	it("returns only globally permitted opt-ins from the startup native config", async () => {
		const literal: BashProjectException = { kind: "literal", command: "git status --short" };
		writeProject(project, { projectExceptions: [PINNED, literal] });
		const settings = await load();
		const result = settings.getBashProjectExceptions();
		expect(result).toEqual({ projectDirectory: fs.realpathSync(project), ledgerPath, rules: [PINNED, literal] });
		expect(Object.isFrozen(result)).toBe(true);
		expect(Object.isFrozen(result?.rules)).toBe(true);
		expect(Object.isFrozen(result?.rules[0])).toBe(true);
	});

	it("cannot self-authorize with project trust or a project ledger", async () => {
		writeGlobal({});
		writeProject(project, { ...authority(), projectExceptions: [PINNED] });
		expect((await load()).getBashProjectExceptions()).toBeUndefined();
	});

	it("does not treat --config or environment config files as global trust", async () => {
		writeGlobal({});
		const overlay = tempDir.join("overlay.yml");
		fs.writeFileSync(overlay, YAML.stringify({ bash: authority() }));
		expect((await load(project, { configFiles: [overlay] })).getBashProjectExceptions()).toBeUndefined();
		process.env.PI_CONFIG_FILES = overlay;
		expect((await load()).getBashProjectExceptions()).toBeUndefined();
	});

	it("does not treat constructor or later runtime overrides as global trust", async () => {
		writeGlobal({});
		const settings = await load(project, {
			overrides: {
				"bash.trustedProjectExceptions": [{ path: project, kinds: ["personal-pinned-pr"] }],
				"bash.projectExceptionLedgerPath": ledgerPath,
			},
		});
		expect(settings.getBashProjectExceptions()).toBeUndefined();
		cfgBashTrustedProjectExceptions.override(settings, [{ path: project, kinds: ["personal-pinned-pr"] }]);
		cfgBashProjectExceptionLedgerPath.override(settings, ledgerPath);
		expect(settings.getBashProjectExceptions()).toBeUndefined();
		expect(settings.grantAuthority().getBashProjectExceptions()).toBeUndefined();
	});

	it("keeps the global ledger authoritative over every higher layer", async () => {
		const replacement = tempDir.join("replacement.jsonl");
		writeProject(project, { projectExceptions: [PINNED], projectExceptionLedgerPath: replacement });
		const overlay = tempDir.join("overlay.yml");
		fs.writeFileSync(overlay, YAML.stringify({ bash: { projectExceptionLedgerPath: replacement } }));
		const settings = await load(project, { configFiles: [overlay] });
		cfgBashProjectExceptionLedgerPath.override(settings, replacement);
		expect(settings.getBashProjectExceptions()?.ledgerPath).toBe(ledgerPath);
		expect(settings.overlay({ "bash.projectExceptionLedgerPath": replacement }).getBashProjectExceptions()?.ledgerPath)
			.toBe(ledgerPath);
	});

	it("requires a global ledger even when project and runtime layers supply one", async () => {
		writeGlobal({ trustedProjectExceptions: [{ path: project, kinds: ["personal-pinned-pr"] }] });
		writeProject(project, { projectExceptions: [PINNED], projectExceptionLedgerPath: ledgerPath });
		const settings = await load(project, { overrides: { "bash.projectExceptionLedgerPath": ledgerPath } });
		expect(settings.getBashProjectExceptions()).toBeUndefined();
	});

	it("revokes last-good authority when a native or global config reload cannot be parsed", async () => {
		const settings = await load();
		for (const configPath of [path.join(agentDir, "config.yml"), path.join(getProjectAgentDir(project), "config.yml")]) {
			expect(settings.getBashProjectExceptions()).toBeDefined();
			fs.writeFileSync(configPath, "bash: [unterminated");
			await expect(settings.reloadFromDisk()).rejects.toThrow();
			expect(settings.getBashProjectExceptions()).toBeUndefined();
			writeGlobal();
			writeProject(project);
			await settings.reloadFromDisk();
			expect(settings.getBashProjectExceptions()).toBeDefined();
		}
	});

	it("does not acquire native opt-ins from global, config, runtime, or another provider", async () => {
		fs.unlinkSync(path.join(getProjectAgentDir(project), "config.yml"));
		writeGlobal({ ...authority(), projectExceptions: [PINNED] });
		fs.writeFileSync(path.join(getProjectAgentDir(project), "settings.json"), JSON.stringify({ bash: { projectExceptions: [PINNED] } }));
		const overlay = tempDir.join("overlay.yml");
		fs.writeFileSync(overlay, YAML.stringify({ bash: { projectExceptions: [PINNED] } }));
		const settings = await load(project, { configFiles: [overlay] });
		cfgBashProjectExceptions.override(settings, [PINNED]);
		expect(settings.getBashProjectExceptions()).toBeUndefined();
	});

	it("does not inherit a parent project's native opt-in even when the child itself is trusted", async () => {
		const child = path.join(project, "child");
		fs.mkdirSync(child);
		writeGlobal({ trustedProjectExceptions: [{ path: child, kinds: ["personal-pinned-pr"] }], projectExceptionLedgerPath: ledgerPath });
		expect((await load(child)).getBashProjectExceptions()).toBeUndefined();
	});

	it("requires exact trust, not nested, sibling-prefix, or parent directories", async () => {
		const nested = path.join(project, "nested");
		const sibling = `${project}-sibling`;
		for (const directory of [nested, sibling, tempDir.path()]) {
			writeProject(directory);
			expect((await load(directory)).getBashProjectExceptions()).toBeUndefined();
		}
	});

	it("matches canonical startup directories rather than symlink spelling", async () => {
		const alias = tempDir.join("project-alias");
		fs.symlinkSync(project, alias, "dir");
		const settings = await load(alias);
		expect(settings.getBashProjectExceptions()?.projectDirectory).toBe(fs.realpathSync(project));
	});

	it("requires globally permitted kinds and rejects unknown or malformed rule shapes", async () => {
		writeGlobal(authority(["literal"]));
		expect((await load()).getBashProjectExceptions()).toBeUndefined();
		writeGlobal();
		for (const rule of [
			{ kind: "unknown" },
			{ kind: "personal-pinned-pr", command: "anything" },
			{ kind: "literal" },
			{ kind: "literal", command: "" },
			{ kind: "literal", command: "git *" },
			{ kind: "literal", command: "git status?" },
			{ kind: "literal", command: "echo [abc]" },
			{ kind: "literal", command: "git status\ngit push" },
		]) {
			writeProject(project, { projectExceptions: [rule] });
			expect((await load()).getBashProjectExceptions()).toBeUndefined();
		}
	});

	it("fails closed for missing, empty, and invalid trust, ledger, or rules", async () => {
		for (const bash of [
			{},
			{ ...authority(), trustedProjectExceptions: [] },
			{ ...authority(), trustedProjectExceptions: "all" },
			{ ...authority(), trustedProjectExceptions: [{ path: "relative", kinds: ["personal-pinned-pr"] }] },
			{ ...authority(), trustedProjectExceptions: [{ path: project, kinds: [] }] },
			{ ...authority(), trustedProjectExceptions: [{ path: project, kinds: ["unknown"] }] },
			{ ...authority(), projectExceptionLedgerPath: undefined },
			{ ...authority(), projectExceptionLedgerPath: "relative.jsonl" },
			{ ...authority(), projectExceptionLedgerPath: 123 },
		]) {
			writeGlobal(bash);
			expect((await load()).getBashProjectExceptions()).toBeUndefined();
		}
		writeGlobal();
		for (const projectExceptions of [undefined, [], "personal-pinned-pr", [null]]) {
			writeProject(project, { projectExceptions });
			expect((await load()).getBashProjectExceptions()).toBeUndefined();
		}
	});

	it("delegates overlays only to their actual parent's authority", async () => {
		const settings = await load();
		for (const derived of [false, true]) {
			const overlay = settings.overlay({ "bash.projectExceptions": [] }, { derived });
			expect(overlay.getBashProjectExceptions()).toEqual(settings.getBashProjectExceptions());
			const sibling = tempDir.join(`sibling-${derived}`);
			fs.mkdirSync(sibling);
			await overlay.reloadForCwd(sibling);
			expect(overlay.getBashProjectExceptions()).toBeUndefined();
		}
		const untrusted = Settings.isolated();
		cfgBashTrustedProjectExceptions.set(untrusted, [{ path: project, kinds: ["personal-pinned-pr"] }]);
		cfgBashProjectExceptionLedgerPath.set(untrusted, ledgerPath);
		cfgBashProjectExceptions.override(untrusted, [PINNED]);
		expect(untrusted.getBashProjectExceptions()).toBeUndefined();
		expect(untrusted.overlay({}, { derived: true }).getBashProjectExceptions()).toBeUndefined();
		expect((await Settings.loadIsolated({ inMemory: true, cwd: project, agentDir })).getBashProjectExceptions()).toBeUndefined();
	});

	it("does not acquire another trusted project's authority after a move or clone", async () => {
		const sibling = tempDir.join("sibling");
		writeProject(sibling);
		writeGlobal({
			...authority(),
			trustedProjectExceptions: [
				{ path: project, kinds: ["personal-pinned-pr"] },
				{ path: sibling, kinds: ["personal-pinned-pr"] },
			],
		});
		const settings = await load();
		expect((await settings.cloneForCwd(project)).getBashProjectExceptions()).toBeDefined();
		expect((await settings.cloneForCwd(sibling)).getBashProjectExceptions()).toBeUndefined();
		await settings.reloadForCwd(sibling);
		expect(settings.getBashProjectExceptions()).toBeUndefined();
		await settings.reloadForCwd(project);
		expect(settings.getBashProjectExceptions()).toBeDefined();
	});

	it("refreshes trust, ledger, and native opt-ins on explicit config reload", async () => {
		const settings = await load();
		expect(settings.getBashProjectExceptions()).toBeDefined();
		writeGlobal({ ...authority(), trustedProjectExceptions: [] });
		await settings.reloadFromDisk();
		expect(settings.getBashProjectExceptions()).toBeUndefined();
		writeGlobal();
		writeProject(project, { projectExceptions: [{ kind: "literal", command: "git status" }] });
		await settings.reloadFromDisk();
		expect(settings.getBashProjectExceptions()?.rules).toEqual([{ kind: "literal", command: "git status" }]);
		ledgerPath = tempDir.join("new-ledger.jsonl");
		writeGlobal();
		await settings.reloadFromDisk();
		expect(settings.getBashProjectExceptions()?.ledgerPath).toBe(ledgerPath);
		fs.unlinkSync(path.join(getProjectAgentDir(project), "config.yml"));
		await settings.reloadFromDisk();
		expect(settings.getBashProjectExceptions()).toBeUndefined();
	});

	it("reuses validated authority without filesystem work on subsequent approvals", async () => {
		const settings = await load();
		const first = settings.getBashProjectExceptions();
		const read = spyOn(fs, "readFileSync");
		const realpath = spyOn(fs, "realpathSync");
		expect(settings.getBashProjectExceptions()).toBe(first);
		expect(settings.getBashProjectExceptions()).toBe(first);
		expect(read).not.toHaveBeenCalled();
		expect(realpath).not.toHaveBeenCalled();
	});
});

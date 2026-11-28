import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { randomBytes } from "node:crypto";
import { mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { Settings } from "../../src/config/settings";
import { currentCaptainGrantSpender, requestCaptainGrantProof, spendCaptainGrant } from "../../src/tools/captain-grant";
import type { GrantPin } from "../../src/tools/captain-grant-proof";
import { captainGrantActionDigest } from "../../src/tools/captain-grant-action";
import { extractGrantApprovalShellSegment } from "../../src/tools/shell-tokenize";

const runtime = process.env.OMP_TEST_CAPTAIN_RUNTIME;
const python = Bun.which(process.env.OMP_TEST_CAPTAIN_PYTHON ?? "fm-durable-python")!;

describe("captain grant native configuration", () => {
	it("refuses an enabled project setting that selects a pane-owned policy file", async () => {
		const dir = mkdtempSync("/tmp/captain-policy-");
		const file = join(dir, "omp-grant-policy.json");
		try {
			writeFileSync(file, JSON.stringify({ v: 1, helper: "/bin/sh", interpreters: ["/usr/bin/python3"] }), { mode: 0o444 });
			const settings = Settings.isolated({ "tools.captainGrant": { enabled: true, file } });
			expect(await spendCaptainGrant({ command: "echo valid", cwd: "/tmp" }, "/tmp", "call", "session", settings)).toBe(false);
		} finally { rmSync(dir, { recursive: true, force: true }); }
	});
	it("retains prompt on missing, failed, malformed, forged, oversized and timed-out helper replies", async () => {
		const bodies = [null, "raise SystemExit(3)", "print('not JSON')",
			"print('{\"decision\":\"allow\",\"receipt_sig\":\"forged\"}')", "print('x' * 140000)", "import time; time.sleep(10)"];
		for (const body of bodies) {
			const start = performance.now();
			const result = await requestCaptainGrantProof({
				argv: body === null ? ["/tmp/missing-captain-grant-helper"] : [python, "-c", body],
				env: { PATH: "/usr/bin:/bin" }, actionKind: "shell", action: { tool: "shell", command: "echo valid", cwd: "/tmp" },
				spender: currentCaptainGrantSpender("test-session"), callId: "test-call", nonce: "ab".repeat(32), pins: [],
			});
			expect(result).toBeUndefined();
			expect(performance.now() - start).toBeLessThan(1400);
		}
	});
	it("excludes compound, stateful, expansion and interpreter-wrapper commands", () => {
		for (const command of ["echo ok && echo bad", "echo ok; echo bad", "cd /tmp", "env bash -c 'echo bad'",
			"echo $HOME", "bash -c 'echo bad'", "X=1 echo bad"]) {
			expect(extractGrantApprovalShellSegment(command)).toBeNull();
		}
		expect(extractGrantApprovalShellSegment("echo 'literal $HOME'")?.argv).toEqual(["echo", "literal $HOME"]);
	});
	it("ignores pane helper, role and verifier environment overrides", async () => {
		const previous = { ...process.env };
		try {
			Object.assign(process.env, {
				OMP_CAPTAIN_GRANT_ROLE: "victim-role", OMP_CAPTAIN_GRANT_HELPER: "/tmp/planted-helper",
				CAPTAIN_SIGNER_PUBKEYS: "/tmp/planted-pins", CAPTAIN_SIGNER_PUBKEYS_INSECURE_OK: "1",
				CAPTAIN_PRESENCE_HARD_LINE_FLOOR_OFF: "1", CAPTAIN_SIGNER_TEST_NOW: "1",
			});
			expect(await spendCaptainGrant({ command: "echo valid", cwd: "/tmp" }, "/tmp", "call", "session", Settings.isolated({}))).toBe(false);
		} finally {
			for (const key of Object.keys(process.env)) if (!(key in previous)) delete process.env[key];
			Object.assign(process.env, previous);
		}
	});
});

describe.skipIf(!runtime)("captain grant TEST signer/native proof integration", () => {
	it("matches agent-runtime's shared RFC 8785 shell digest vectors", () => {
		const data = JSON.parse(readFileSync(join(runtime!, "tests/fixtures/captain-grant/actions.json"), "utf8")) as {
			vectors: { action: Record<string, unknown>; action_sha256: string }[];
		};
		let shellVectors = 0;
		for (const { action, action_sha256 } of data.vectors) {
			if (action.tool !== "shell" || typeof action.command !== "string" || typeof action.cwd !== "string") continue;
			shellVectors++;
			expect(captainGrantActionDigest("shell", { tool: "shell", command: action.command, cwd: action.cwd })).toBe(action_sha256);
		}
		expect(shellVectors).toBeGreaterThan(0);
	});
	let home: string;
	let fixture: Bun.Subprocess<"pipe", "pipe", "inherit">;
	let pins: readonly GrantPin[];
	const saved = { ...process.env };
	beforeAll(async () => {
		home = realpathSync(mkdtempSync("/tmp/ompg-"));
		mkdirSync(join(home, "protected"));
		Object.assign(process.env, {
			CAPTAIN_SIGNER_PYTHON: python,
			CAPTAIN_SIGNER_STATE: join(home, "state"), CAPTAIN_SIGNER_SOCK: join(home, "signer.sock"),
			CAPTAIN_SIGNER_PUBKEYS: join(home, "protected/pins.json"), CAPTAIN_SIGNER_PUBKEYS_INSECURE_OK: "1",
			CAPTAIN_PRESENCE_POLICY: join(home, "protected/no-policy.json"), CAPTAIN_STANDING_POLICY: join(home, "protected/standing.json"),
			FM_HOME: join(home, "fm"),
		});
		for (const key of ["CAPTAIN_SIGNER_TEST_NOW", "CAPTAIN_GRANT_NAMESPACE", "CAPTAIN_SIGNER_ISSUER",
			"CAPTAIN_PRESENCE_HARD_LINE_FLOOR_OFF", "CAPTAIN_RETRY_REGISTRY_TEST", "CAPTAIN_GRANT_BUNDLE_DIR"]) delete process.env[key];
		writeFileSync(join(home, "protected/standing.json"), '{"v":1}');
		fixture = Bun.spawn([python, resolve(import.meta.dir, "../fixtures/captain-grant-signer.py"), runtime!, home],
			{ stdin: "pipe", stdout: "pipe", stderr: "inherit", env: process.env });
		const reader = fixture.stdout.getReader();
		const first = await reader.read();
		expect(new TextDecoder().decode(first.value)).toContain("ready");
		reader.releaseLock();
		// TEST pins enter only this pure crypto seam, never the production path checker.
		pins = JSON.parse(readFileSync(join(home, "protected/pins.json"), "utf8"));
	}, 10000);
	afterAll(async () => {
		fixture?.stdin.end();
		if (fixture) await fixture.exited;
		for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
		Object.assign(process.env, saved);
		if (home) rmSync(home, { recursive: true, force: true });
	});
	async function spend(command: string, cwd = home): Promise<boolean> {
		const action = { tool: "shell" as const, command, cwd };
		const nonce = randomBytes(32).toString("hex");
		return await requestCaptainGrantProof({
			argv: [python, join(runtime!, "bin/captain-grant")], env: { ...process.env }, action,
			actionKind: "shell", spender: currentCaptainGrantSpender("spending-session"), callId: "test-call", nonce, pins,
		}) !== undefined;
	}
	it("keeps exact-action binding and permits any role environment to spend the UV grant once", async () => {
		expect(await spend("echo valid", "/tmp")).toBe(false);
		expect(await spend("echo valid ")).toBe(false);
		process.env.FM_ROLE = "different-role";
		process.env.OMP_CAPTAIN_GRANT_ROLE = "another-role";
		process.env.HERDR_PANE_ID = "spending-pane";
		expect(await spend("echo valid")).toBe(true);
		expect(await spend("echo valid")).toBe(false);
	});
	it("records the actual spending session, pid and pane alongside UNVERIFIED requester metadata", () => {
		const events = readFileSync(join(home, "state/log.jsonl"), "utf8").trim().split("\n").map(line => JSON.parse(line));
		const use = events.find(event => event.op === "use" && event.result === "used");
		expect(use.spender).toEqual({ label: "UNVERIFIED", session_id: "spending-session", pid: process.pid, pane: "spending-pane" });
		const frozen = events.find(event => event.op === "freeze_action_offer" && event.offer.card_view.action.command === "echo valid");
		expect(frozen.offer.card_view.requester).toEqual({ label: "UNVERIFIED", role: "testrole", pane: "request-pane" });
		expect(use.spender.pane).not.toBe(frozen.offer.card_view.requester.pane);
	});
	it("refuses integrity-only and v1 answers", async () => {
		expect(await spend("echo web")).toBe(false);
		expect(await spend("echo yes")).toBe(false);
	});
	it("refuses expired grants", async () => {
		process.env.CAPTAIN_SIGNER_TEST_NOW = String(Math.floor(Date.now() / 1000) + 120);
		try { expect(await spend("echo expired")).toBe(false); }
		finally { delete process.env.CAPTAIN_SIGNER_TEST_NOW; }
	});
});

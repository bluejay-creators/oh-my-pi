import { afterEach, beforeEach, describe, expect, it, spyOn, type Mock } from "bun:test";
import { Settings } from "../../src/config/settings";
import type { ToolSession } from "../../src/tools";
import { beginBashCmdcheckRefresh, getBashCmdcheckEnvironment, invalidateBashCmdcheckEnvironment, recordBashCmdcheckEnvironment, refreshBashCmdcheckEnvironment } from "../../src/tools/bash-cmdcheck";
import { logger } from "@oh-my-pi/pi-utils";

const SAFE = "set +o physical\nset +o xtrace\nshopt -s expand_aliases\n";
const seed = { env: { PATH: "/usr/bin:/bin" }, script: SAFE };
const tick = () => Bun.sleep(0);

describe("command checker bounded real-shell seed generations", () => {
	let session: ToolSession;
	let log: Mock<typeof logger.debug>;
	beforeEach(() => {
		const settings = Settings.isolated();
		spyOn(settings, "getGlobalSettings").mockReturnValue({ bash: { cmdcheck: { enabled: true, path: "/unneeded", policy: "/unneeded" } } });
		session = { settings, cwd: "/", getSessionId: () => "seed-lifecycle" } as ToolSession;
		log = spyOn(logger, "debug").mockImplementation(() => {});
	});
	afterEach(() => log.mockRestore());

	it("keeps the process/configured snapshot out of the grant path", () => {
		expect(getBashCmdcheckEnvironment(session, "/")).toMatchObject({ source: "snapshot", seedStatus: "unseeded", shellStateKnown: false });
		recordBashCmdcheckEnvironment(session, "/", seed.env, SAFE);
		expect(getBashCmdcheckEnvironment(session, "/")).toMatchObject({ source: "shell", seedStatus: "ready", shellStateKnown: true });
		invalidateBashCmdcheckEnvironment(session, "seed-lifecycle");
		expect(getBashCmdcheckEnvironment(session, "/")).toMatchObject({ source: "snapshot", seedStatus: "pending" });
	});

	it("does not wait for the refresh on the command's critical path", async () => {
		const pending = Promise.withResolvers<typeof seed>();
		const started = performance.now();
		refreshBashCmdcheckEnvironment(session, "/", "seed-lifecycle", () => pending.promise);
		const addedLatencyMs = performance.now() - started;
		expect(addedLatencyMs).toBeLessThan(20);
		expect(getBashCmdcheckEnvironment(session, "/").seedStatus).toBe("pending");
		await tick();
		pending.resolve(seed);
		await tick();
		expect(getBashCmdcheckEnvironment(session, "/").seedStatus).toBe("ready");
		console.info("CMDCHECK_REFRESH_CRITICAL_PATH_MS", addedLatencyMs);
	});

	it("never lets an older completion overwrite a newer pending/ready generation", async () => {
		const old = Promise.withResolvers<typeof seed>();
		const latest = Promise.withResolvers<typeof seed>();
		refreshBashCmdcheckEnvironment(session, "/", "seed-lifecycle", () => old.promise);
		const firstGeneration = getBashCmdcheckEnvironment(session, "/").generation!;
		refreshBashCmdcheckEnvironment(session, "/", "seed-lifecycle", () => latest.promise);
		expect(getBashCmdcheckEnvironment(session, "/").generation).toBeGreaterThan(firstGeneration);
		old.resolve(seed);
		await tick();
		expect(getBashCmdcheckEnvironment(session, "/").seedStatus).toBe("pending");
		latest.resolve({ ...seed, env: { PATH: "/bin" } });
		await tick();
		expect(getBashCmdcheckEnvironment(session, "/").path).toBe("/bin");
	});

	it("marks a failed refresh stale instead of restoring the prior grant", async () => {
		recordBashCmdcheckEnvironment(session, "/", seed.env, SAFE);
		refreshBashCmdcheckEnvironment(session, "/", "seed-lifecycle", async () => { throw new Error("private-must-not-log"); });
		await tick();
		expect(getBashCmdcheckEnvironment(session, "/")).toMatchObject({ source: "snapshot", seedStatus: "stale" });
		expect(JSON.stringify(log.mock.calls)).not.toContain("private-must-not-log");
	});

	it("aborts at 500 ms and fences a result arriving after the deadline", async () => {
		const late = Promise.withResolvers<typeof seed>();
		let signal: AbortSignal | undefined;
		const started = performance.now();
		refreshBashCmdcheckEnvironment(session, "/", "seed-lifecycle", async captured => { signal = captured; return late.promise; });
		await Bun.sleep(520);
		expect(signal?.aborted).toBe(true);
		expect(getBashCmdcheckEnvironment(session, "/").seedStatus).toBe("stale");
		late.resolve(seed);
		await tick();
		expect(getBashCmdcheckEnvironment(session, "/").seedStatus).toBe("stale");
		const latency = log.mock.calls.find(([message]) => message === "bash.cmdcheck.seed")?.[1]?.latencyMs;
		expect(latency).toBeGreaterThanOrEqual(490);
		expect(latency).toBeLessThan(550);
		console.info("CMDCHECK_REFRESH_DEADLINE_MS", latency, "elapsed", performance.now() - started);
	});

	it("rejects expired generation records even before an event-loop timer fires", () => {
		const identity = beginBashCmdcheckRefresh(session, "seed-lifecycle");
		recordBashCmdcheckEnvironment(session, "/", seed.env, SAFE, { ...identity, deadline: performance.now() - 1 });
		expect(getBashCmdcheckEnvironment(session, "/").seedStatus).toBe("stale");
	});

	for (const script of [undefined, "", "set -o xtrace\nshopt -s expand_aliases\n", "set +o xtrace\nset -o unknown-option\nshopt -s expand_aliases\n", "set +o xtrace\nshopt -s extdebug\nshopt -s expand_aliases\n", "set +o xtrace\nshopt -s future_option\nshopt -s expand_aliases\n",
		"set +o xtrace\nshopt -s expand_aliases\n", "set -o physical\n" + SAFE,
		...["preexec", "chpwd", "precmd", "TRAPDEBUG"].map(name => SAFE + `${name} ()\n{\n true;\n}\n`),
		...["preexec", "chpwd", "precmd"].map(name => SAFE + `declare -a ${name}_functions='([0]="hook")'\n`),
		...["DEBUG", "ERR", "RETURN", "EXIT", "SIGUSR1"].map(name => SAFE + `trap -- 'true' ${name}\n`)]) {
		it(`defers unsafe/private option or trap state ${JSON.stringify(script)}`, () => {
			recordBashCmdcheckEnvironment(session, "/", seed.env, script);
			expect(getBashCmdcheckEnvironment(session, "/").shellStateKnown).toBe(false);
			recordBashCmdcheckEnvironment(session, "/", seed.env, SAFE);
			expect(getBashCmdcheckEnvironment(session, "/").shellStateKnown).toBe(true);
		});
	}

	it("does not refresh when the global checker is disabled", async () => {
		spyOn(session.settings, "getGlobalSettings").mockReturnValue({});
		let reads = 0;
		refreshBashCmdcheckEnvironment(session, "/", "seed-lifecycle", async () => { reads++; return seed; });
		await tick();
		expect(reads).toBe(0);
		expect(getBashCmdcheckEnvironment(session, "/").seedStatus).toBe("unseeded");
	});
});

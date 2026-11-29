import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { executeBash, releaseShellSessions } from "@oh-my-pi/pi-coding-agent/exec/bash-executor";
import * as direnv from "@oh-my-pi/pi-coding-agent/exec/direnv";
import * as snapshots from "@oh-my-pi/pi-coding-agent/utils/shell-snapshot";
import { Shell } from "@oh-my-pi/pi-natives";

const poison = {
	LD_PRELOAD: "/never-load/controlled-executor-test.so",
	DYLD_INSERT_LIBRARIES: "/never-load/controlled-executor-test.dylib",
	DYLD_LIBRARY_PATH: "/never-load/libraries",
	DYLD_FRAMEWORK_PATH: "/never-load/frameworks",
	BASH_ENV: "/never-source/controlled-executor-test",
	ENV: "/never-source/controlled-executor-test",
	PI_SESSION_ID: "inherited-session",
};

describe("executeBash controlled environment", () => {
	let cwd: string;
	let sessionKey: string;
	let originalEnv: Record<string, string | undefined>;

	beforeEach(async () => {
		cwd = fs.mkdtempSync(path.join(os.tmpdir(), "omp-controlled-executor-"));
		sessionKey = `controlled-executor-${cwd}`;
		originalEnv = Object.fromEntries(Object.keys(poison).map(key => [key, process.env[key]]));
		resetSettingsForTest();
		await Settings.init({ inMemory: true, cwd });
	});

	afterEach(() => {
		for (const [key, value] of Object.entries(originalEnv)) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
		releaseShellSessions(sessionKey);
		vi.restoreAllMocks();
		resetSettingsForTest();
		fs.rmSync(cwd, { recursive: true, force: true });
	});

	it("passes the exact selection and excludes process, startup, and bookkeeping environment", async () => {
		const controlledEnv = Object.freeze({ SELECTED: "allowed", PATH: "/selected/bin", TERM: "selected-term" });
		vi.spyOn(Settings.prototype, "getShellConfig").mockImplementation(() => {
			throw new Error("controlled execution must not consult user shell configuration");
		});
		vi.spyOn(snapshots, "getOrCreateSnapshot").mockImplementation(async () => {
			throw new Error("controlled execution must not load a startup snapshot");
		});
		vi.spyOn(direnv, "loadDirenvEnv").mockImplementation(async () => {
			throw new Error("controlled execution must not load direnv");
		});
		const nativeRun = Shell.prototype.run;
		const run = vi.spyOn(Shell.prototype, "run").mockImplementation(function (this: Shell, options, onChunk) {
			expect(this.inheritsEnv()).toBe(false);
			expect(options.env).toBe(controlledEnv);
			for (const key of Object.keys(poison)) expect(options.env).not.toHaveProperty(key);
			return nativeRun.call(this, options, onChunk);
		});
		Object.assign(process.env, poison);
		// Only native builtins run while poisoned: never launch a loader with these values.
		const result = await executeBash(
			"printf '%s|%s|%s|%s|%s|%s|%s|%s|%s|%s|%s|%s' \"$SELECTED\" \"$PATH\" \"$TERM\" " +
				'"${LD_PRELOAD-absent}" "${DYLD_INSERT_LIBRARIES-absent}" "${DYLD_LIBRARY_PATH-absent}" ' +
				'"${DYLD_FRAMEWORK_PATH-absent}" "${BASH_ENV-absent}" "${ENV-absent}" "${PI_SESSION_ID-absent}" ' +
				'"${EXTRA-absent}" "${PI_GIT_GUARD-absent}"',
			{
				cwd, sessionKey, controlledEnv, minimize: false,
				env: { EXTRA: "must-not-merge", SELECTED: "must-not-override" },
				gitGuard: true, ovnfs: "must-not-inject",
			},
		);
		expect(result.exitCode).toBe(0);
		expect(result.output).toBe("allowed|/selected/bin|selected-term|absent|absent|absent|absent|absent|absent|absent|absent|absent");
		expect(run).toHaveBeenCalledTimes(1);
		expect(controlledEnv).toEqual({ SELECTED: "allowed", PATH: "/selected/bin", TERM: "selected-term" });
	});

	it("keeps process loader and startup variables out of an actual external child", async () => {
		const probe = path.join(cwd, "controlled-env-probe.mjs");
		fs.writeFileSync(probe, `const names = ${JSON.stringify(Object.keys(poison))};
process.stdout.write(JSON.stringify({
  leaked: names.filter(name => Object.hasOwn(process.env, name)),
  selected: process.env.SELECTED,
}));`);
		const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;
		Object.assign(process.env, poison);
		const result = await executeBash(`${quote(process.execPath)} ${quote(probe)}`, {
			cwd, sessionKey, controlledEnv: Object.freeze({ PATH: "/usr/bin:/bin", SELECTED: "selected" }),
			minimize: false, timeout: 5000,
		});
		expect(result.exitCode).toBe(0);
		expect(JSON.parse(result.output)).toEqual({ leaked: [], selected: "selected" });
	});

	it("neither imports nor changes persistent aliases, functions, traps, variables, or hashes", async () => {
		vi.spyOn(Settings.prototype, "getShellConfig").mockReturnValue({ shell: "bash", args: [], env: {}, prefix: undefined });
		vi.spyOn(snapshots, "getOrCreateSnapshot").mockResolvedValue(null);
		const persistent = { cwd, sessionKey, minimize: false, timeout: 5000 };
		const seeded = await executeBash(
			"export PERSISTED=before; alias omp_alias='printf alias'; omp_fn() { printf function; }; " +
				"trap 'printf trapped' USR1; hash -p /persistent/hash/path omp_hash",
			persistent,
		);
		expect(seeded.exitCode).toBe(0);
		const inspect = "alias omp_alias; declare -f omp_fn; trap -p USR1; hash -t omp_hash; printf '%s' \"$PERSISTED\"";
		const before = await executeBash(inspect, persistent);
		expect(before.exitCode).toBe(0);
		expect(before.output).toContain("/persistent/hash/path");
		expect(before.output).toContain("trapped");
		expect(before.output).toContain("before");
		const fork = vi.spyOn(Shell.prototype, "fork");
		const adopt = vi.spyOn(Shell.prototype, "adopt");
		const controlled = await executeBash(
			"if type omp_alias >/dev/null 2>&1; then printf alias-leaked; fi; " +
				"if type omp_fn >/dev/null 2>&1; then printf function-leaked; fi; " +
				"trap -p USR1; hash -t omp_hash 2>/dev/null; printf '%s' \"${PERSISTED-fresh}\"; " +
				"export PERSISTED=changed; alias omp_alias='printf changed'; omp_fn() { printf changed; }; " +
				"trap 'printf changed' USR1; hash -p /controlled/hash/path omp_hash",
			{ ...persistent, seedSessionKey: sessionKey, controlledEnv: Object.freeze({ PATH: "/usr/bin:/bin" }) },
		);
		expect(controlled.exitCode).toBe(0);
		expect(controlled.output).toBe("fresh");
		expect(controlled.fork).toBeUndefined();
		expect(fork).not.toHaveBeenCalled();
		expect(adopt).not.toHaveBeenCalled();
		const after = await executeBash(inspect, persistent);
		expect(after.exitCode).toBe(0);
		expect(after.output).toBe(before.output);
		const freshAgain = await executeBash('printf "%s" "${PERSISTED-fresh}"', {
			...persistent, controlledEnv: {},
		});
		expect(freshAgain.output).toBe("fresh");
	});

	it("fails closed when native environment inheritance was not disabled", async () => {
		vi.spyOn(Shell.prototype, "inheritsEnv").mockReturnValue(true);
		const run = vi.spyOn(Shell.prototype, "run");
		await expect(executeBash("printf unsafe", { cwd, controlledEnv: {} })).rejects.toThrow(
			"environment inheritance disabled",
		);
		expect(run).not.toHaveBeenCalled();
	});

	it("rejects stale native addons before startup or dispatch", async () => {
		const descriptor = Object.getOwnPropertyDescriptor(Shell.prototype, "inheritsEnv");
		if (!descriptor) throw new Error("Rebuild the native addon before running controlled executor tests");
		const run = vi.spyOn(Shell.prototype, "run");
		const config = vi.spyOn(Settings.prototype, "getShellConfig");
		try {
			Object.defineProperty(Shell.prototype, "inheritsEnv", { ...descriptor, value: undefined });
			await expect(executeBash("printf unsafe", { cwd, controlledEnv: {} })).rejects.toThrow(
				"requires native Shell.inheritsEnv support",
			);
			expect(run).not.toHaveBeenCalled();
			expect(config).not.toHaveBeenCalled();
		} finally {
			Object.defineProperty(Shell.prototype, "inheritsEnv", descriptor);
		}
	});

	it.each([
		{ useUserShell: true },
		{ pty: { cols: 80, rows: 24, onChunk: () => {} } },
	])("rejects incompatible user-shell/PTY requests before startup effects: %j", async incompatible => {
		const config = vi.spyOn(Settings.prototype, "getShellConfig");
		const run = vi.spyOn(Shell.prototype, "run");
		await expect(executeBash("printf unsafe", { ...incompatible, cwd, controlledEnv: {} })).rejects.toThrow(
			"cannot use a user shell or PTY",
		);
		expect(config).not.toHaveBeenCalled();
		expect(run).not.toHaveBeenCalled();
	});
});

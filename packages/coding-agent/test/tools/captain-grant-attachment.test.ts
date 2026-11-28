import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import type { Subprocess } from "bun";
import { chmodSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer, type Server, type Socket } from "node:net";
import { join } from "node:path";
import { attachedCaptainRole } from "../../src/tools/captain-grant-attachment";

type Status = { lease: Record<string, unknown>; sessions: Record<string, unknown>[] };

describe("captain durable native attachment", () => {
	let directory: string;
	let path: string;
	let server: Server;
	let child: Subprocess<"ignore", "ignore", "ignore">;
	let statuses: Record<string, Status>;
	let requests: { method: string; params: Record<string, unknown> }[];
	let sockets: Set<Socket>;
	let responseMode: "normal" | "error" | "wrong-id" | "malformed" | "oversized" | "silent";
	let delay: number;
	let beforeReply: ((method: string) => void) | undefined;

	beforeEach(async () => {
		directory = realpathSync(mkdtempSync("/tmp/cga-"));
		chmodSync(directory, 0o700);
		path = join(directory, "service.sock");
		child = Bun.spawn(["/bin/sleep", "60"], { stdin: "ignore", stdout: "ignore", stderr: "ignore" });
		statuses = {
			captain: {
				lease: { state: "live", holder: "holder", epoch: 7 },
				sessions: [{ session_id: "holder", state: "active", epoch: 7, pid: child.pid,
					native_attachment: { kind: "omp-session", id: "native-session" } }],
			},
		};
		requests = [];
		sockets = new Set();
		responseMode = "normal";
		delay = 0;
		beforeReply = undefined;
		server = createServer(socket => {
			sockets.add(socket);
			socket.on("error", () => {});
			socket.on("close", () => sockets.delete(socket));
			socket.setEncoding("utf8");
			let buffer = "";
			socket.on("data", chunk => {
				buffer += chunk;
				const end = buffer.indexOf("\n");
				if (end < 0) return;
				const request = JSON.parse(buffer.slice(0, end));
				buffer = buffer.slice(end + 1);
				requests.push(request);
				beforeReply?.(request.method);
				const result = request.method === "role.list"
					? { roles: Object.keys(statuses).map(role_id => ({ role_id })) }
					: statuses[request.params.role_id];
				let reply = JSON.stringify({ jsonrpc: "2.0", id: responseMode === "wrong-id" ? 99 : request.id, result });
				if (responseMode === "error") reply = JSON.stringify({ jsonrpc: "2.0", id: request.id, error: { code: -32009, message: "fenced" } });
				if (responseMode === "malformed") reply = "not JSON";
				if (responseMode === "oversized") reply = "x".repeat(262145);
				if (responseMode === "silent") return;
				// Real socket integration: exercise the shared platform-clock deadline.
				if (delay) setTimeout(() => { if (!socket.destroyed) socket.write(`${reply}\n`); }, delay);
				else socket.write(`${reply}\n`);
			});
		});
		const listening = Promise.withResolvers<void>();
		server.once("error", listening.reject);
		server.listen(path, () => listening.resolve());
		await listening.promise;
		chmodSync(path, 0o600);
	});

	afterEach(async () => {
		for (const socket of sockets) socket.destroy();
		const closed = Promise.withResolvers<void>();
		server.close(() => closed.resolve());
		await closed.promise;
		child.kill();
		await child.exited;
		rmSync(directory, { recursive: true, force: true });
	});

	it("reads the authenticated native attachment and only issues read RPCs", async () => {
		expect(await attachedCaptainRole(path, "native-session")).toBe("captain");
		expect(requests.map(request => request.method)).toEqual(["role.list", "session.status", "session.status"]);
		expect(await attachedCaptainRole(path, "native-session", "captain")).toBe("captain");
	});

	it("uses expectedRole only as a restriction", async () => {
		expect(await attachedCaptainRole(path, "native-session", "other")).toBeUndefined();
		expect(await attachedCaptainRole(path, "other-native", "captain")).toBeUndefined();
		expect(await attachedCaptainRole(path, "", "captain")).toBeUndefined();
	});

	it.each([
		["wrong native id", (status: Status) => { status.sessions[0].native_attachment = { kind: "omp-session", id: "other" }; }],
		["wrong native kind", (status: Status) => { status.sessions[0].native_attachment = { kind: "pane", id: "native-session" }; }],
		["absent attachment", (status: Status) => { delete status.sessions[0].native_attachment; }],
		["stale lease", (status: Status) => { status.lease.state = "expired"; }],
		["different holder", (status: Status) => { status.lease.holder = "other"; }],
		["fenced epoch", (status: Status) => { status.sessions[0].epoch = 6; }],
		["invalid epoch", (status: Status) => { status.lease.epoch = "7"; }],
		["inactive session", (status: Status) => { status.sessions[0].state = "released"; }],
		["non-descendant pid", (status: Status) => { status.sessions[0].pid = process.pid; }],
		["absent pid", (status: Status) => { delete status.sessions[0].pid; }],
		["duplicate attachment", (status: Status) => { status.sessions.push({ ...status.sessions[0] }); }],
	] as const)("refuses %s", async (_name, mutate) => {
		mutate(statuses.captain);
		expect(await attachedCaptainRole(path, "native-session")).toBeUndefined();
	});

	it("refuses ambiguous roles even when expectedRole names one", async () => {
		statuses.other = structuredClone(statuses.captain);
		expect(await attachedCaptainRole(path, "native-session", "captain")).toBeUndefined();
	});

	it("rechecks the holder epoch after proving process ancestry", async () => {
		let count = 0;
		beforeReply = method => {
			if (method === "session.status" && ++count === 2) {
				statuses.captain.lease.epoch = 8;
				statuses.captain.sessions[0].epoch = 8;
			}
		};
		expect(await attachedCaptainRole(path, "native-session")).toBeUndefined();
	});

	it.each(["error", "wrong-id", "malformed", "oversized"] as const)("fails closed for %s replies", async mode => {
		responseMode = mode;
		expect(await attachedCaptainRole(path, "native-session")).toBeUndefined();
	});

	it("rejects insecure socket and directory permissions before querying", async () => {
		chmodSync(path, 0o666);
		expect(await attachedCaptainRole(path, "native-session")).toBeUndefined();
		chmodSync(path, 0o600);
		chmodSync(directory, 0o755);
		expect(await attachedCaptainRole(path, "native-session")).toBeUndefined();
		expect(requests).toEqual([]);
	});

	it("rejects aliases, relative paths, absent sockets, and ordinary files", async () => {
		const alias = join(directory, "alias.sock");
		symlinkSync(path, alias);
		const file = join(directory, "file");
		writeFileSync(file, "{}", { mode: 0o600 });
		for (const candidate of [alias, "service.sock", join(directory, "missing"), file]) {
			expect(await attachedCaptainRole(candidate, "native-session")).toBeUndefined();
		}
		expect(requests).toEqual([]);
	});

	it("notices service trust changing between calls", async () => {
		beforeReply = method => { if (method === "role.list") chmodSync(path, 0o666); };
		expect(await attachedCaptainRole(path, "native-session")).toBeUndefined();
		expect(requests.map(request => request.method)).toEqual(["role.list"]);
	});

	it("stops an in-flight RPC on abort and never queries an already-aborted request", async () => {
		responseMode = "silent";
		const controller = new AbortController();
		beforeReply = () => controller.abort();
		const pending = attachedCaptainRole(path, "native-session", undefined, controller.signal);
		expect(await pending).toBeUndefined();
		const count = requests.length;
		expect(await attachedCaptainRole(path, "native-session", undefined, controller.signal)).toBeUndefined();
		expect(requests.length).toBe(count);
	});

	// These integration cases deliberately test the real one-second platform deadline.
	it("bounds an unavailable response to one second", async () => {
		responseMode = "silent";
		const start = performance.now();
		expect(await attachedCaptainRole(path, "native-session")).toBeUndefined();
		expect(performance.now() - start).toBeLessThan(1400);
	});

	it("shares one deadline across RPCs instead of restarting it per call", async () => {
		delay = 400;
		const start = performance.now();
		expect(await attachedCaptainRole(path, "native-session")).toBeUndefined();
		expect(performance.now() - start).toBeLessThan(1400);
	});
});

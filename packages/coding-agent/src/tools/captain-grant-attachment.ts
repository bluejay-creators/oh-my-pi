import { execFile } from "node:child_process";
import { lstatSync, realpathSync } from "node:fs";
import { createConnection } from "node:net";
import { dirname, isAbsolute, normalize, parse } from "node:path";

type Row = Record<string, unknown>;
const record = (value: unknown): value is Row => value !== null && typeof value === "object" && !Array.isArray(value);

// fm_durable_service.py authenticates through the filesystem, not an RPC challenge:
// a user-owned 0600 Unix socket in a user-owned 0700 directory. The caller must
// supply the socket from trusted settings; never discover it through environment
// variables, the pane, a role claim, or an MCP configuration in the working tree.
function trustedSocket(path: string): string {
	const uid = process.geteuid?.();
	if (uid === undefined || !isAbsolute(path) || normalize(path) !== path || realpathSync(dirname(path)) !== dirname(path)) throw new Error("untrusted socket path");
	const socket = lstatSync(path);
	if (!socket.isSocket() || socket.uid !== uid || (socket.mode & 0o777) !== 0o600) throw new Error("untrusted socket");
	const parent = lstatSync(dirname(path));
	if (!parent.isDirectory() || parent.uid !== uid || (parent.mode & 0o777) !== 0o700) throw new Error("untrusted socket directory");
	for (let dir = dirname(path); ; dir = dirname(dir)) {
		const entry = lstatSync(dir);
		// A root-owned sticky temporary directory cannot replace an owned child.
		const stickyRoot = entry.uid === 0 && (entry.mode & 0o1000) !== 0;
		if (!entry.isDirectory() || (entry.uid !== uid && entry.uid !== 0) || ((entry.mode & 0o022) !== 0 && !stickyRoot)) throw new Error("untrusted socket ancestor");
		if (dir === parse(dir).root) break;
	}
	return `${socket.dev}:${socket.ino}:${socket.uid}:${socket.mode}`;
}

function rpc(path: string, method: string, params: Row, signal: AbortSignal): Promise<unknown> {
	const { promise, resolve, reject } = Promise.withResolvers<unknown>();
	if (signal.aborted) return Promise.reject(new Error("aborted"));
	const socket = createConnection(path);
	let buffer = "";
	let done = false;
	const finish = (error?: Error, value?: unknown) => {
		if (done) return;
		done = true;
		signal.removeEventListener("abort", abort);
		socket.destroy();
		if (error) reject(error);
		else resolve(value);
	};
	const abort = () => finish(new Error("aborted"));
	signal.addEventListener("abort", abort, { once: true });
	socket.setEncoding("utf8");
	socket.on("connect", () => {
		if (signal.aborted) return abort();
		socket.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method, params })}\n`);
	});
	socket.on("data", chunk => {
		buffer += chunk;
		if (buffer.length > 262144) return finish(new Error("oversized reply"));
		const end = buffer.indexOf("\n");
		if (end < 0) return;
		try {
			const reply: unknown = JSON.parse(buffer.slice(0, end));
			if (!record(reply) || reply.jsonrpc !== "2.0" || reply.id !== 1 || "error" in reply || !("result" in reply)) return finish(new Error("invalid RPC reply"));
			finish(undefined, reply.result);
		} catch { finish(new Error("invalid JSON reply")); }
	});
	socket.on("error", error => finish(error));
	socket.on("close", () => finish(new Error("service closed connection")));
	return promise;
}

async function descendant(pid: unknown, signal: AbortSignal): Promise<boolean> {
	if (typeof pid !== "number" || !Number.isSafeInteger(pid) || pid <= 1) return false;
	let current = pid;
	for (let hop = 0; hop < 6 && current > 1 && !signal.aborted; hop++) {
		const { promise, resolve } = Promise.withResolvers<number>();
		execFile("/bin/ps", ["-o", "ppid=", "-p", String(current)], {
			signal, timeout: 1000, maxBuffer: 1024, env: { PATH: "/usr/bin:/bin", LC_ALL: "C" },
		}, (error, stdout) => {
			const text = stdout.trim();
			resolve(!error && /^\d+$/.test(text) ? Number(text) : 0);
		});
		const parent = await promise;
		if (parent === process.pid) return true;
		current = parent;
	}
	return false;
}

function attachment(row: Row, nativeSessionId: string): boolean {
	return record(row.native_attachment) && row.native_attachment.kind === "omp-session" && row.native_attachment.id === nativeSessionId;
}

function holder(status: unknown, nativeSessionId: string): Row | undefined {
	if (!record(status) || !record(status.lease) || !Array.isArray(status.sessions)) return;
	const lease = status.lease;
	if (lease.state !== "live" || typeof lease.holder !== "string" || !Number.isSafeInteger(lease.epoch) || (lease.epoch as number) < 1) return;
	const rows = status.sessions.filter((row): row is Row => record(row) && attachment(row, nativeSessionId));
	if (rows.length !== 1) return;
	const row = rows[0];
	if (row.state !== "active" || row.session_id !== lease.holder || row.epoch !== lease.epoch) return;
	return row;
}

/** Read-only, fail-closed binding to this native session's current durable holder. */
export async function attachedCaptainRole(socketPath: string, nativeSessionId: string, expectedRole?: string, signal?: AbortSignal): Promise<string | undefined> {
	if (!nativeSessionId || signal?.aborted || expectedRole === "") return;
	const deadline = new AbortController();
	const timer = setTimeout(() => deadline.abort(), 1000);
	const bounded = signal ? AbortSignal.any([signal, deadline.signal]) : deadline.signal;
	try {
		const identity = trustedSocket(socketPath);
		const call = async (method: string, params: Row) => {
			if (bounded.aborted || trustedSocket(socketPath) !== identity) throw new Error("socket changed");
			return rpc(socketPath, method, params, bounded);
		};
		const listing = await call("role.list", {});
		if (!record(listing) || !Array.isArray(listing.roles)) return;
		const roles = new Set<string>();
		let found: { role: string; row: Row } | undefined;
		let attachments = 0;
		for (const role of listing.roles) {
			if (!record(role) || typeof role.role_id !== "string" || !role.role_id || roles.has(role.role_id)) return;
			roles.add(role.role_id);
			const status = await call("session.status", { role_id: role.role_id });
			if (!record(status) || !Array.isArray(status.sessions)) return;
			for (const row of status.sessions) {
				if (!record(row)) return;
				if (attachment(row, nativeSessionId)) attachments++;
			}
			const row = holder(status, nativeSessionId);
			if (row) found = { role: role.role_id, row };
		}
		if (attachments !== 1 || !found || (expectedRole !== undefined && found.role !== expectedRole)) return;
		if (!(await descendant(found.row.pid, bounded))) return;
		const current = holder(await call("session.status", { role_id: found.role }), nativeSessionId);
		if (!current || current.session_id !== found.row.session_id || current.epoch !== found.row.epoch || current.pid !== found.row.pid || bounded.aborted || trustedSocket(socketPath) !== identity) return;
		return found.role;
	} catch {
		return undefined;
	} finally {
		clearTimeout(timer);
	}
}

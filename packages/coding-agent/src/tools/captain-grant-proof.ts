import { createHash, createPublicKey, type KeyObject, verify } from "node:crypto";
import { constants, type Stats } from "node:fs";
import { access, lstat, open, readdir, readFile, readlink, realpath } from "node:fs/promises";
import { hostname } from "node:os";
import { basename, dirname, isAbsolute, join } from "node:path";

export interface GrantPin {
	readonly kid: string;
	readonly alg?: "ES256" | "webauthn-es256";
	readonly presence: "none" | "user-verified";
	readonly public_key_spki_b64: string;
	readonly not_before?: string;
	readonly not_after?: string;
	readonly revoked?: boolean;
	readonly revoked_at?: string;
	readonly revoked_reason?: string;
	readonly enrolled_at?: string;
	readonly enrolled_by?: { readonly card_id: string; readonly kid: string; readonly ts: number };
	readonly webauthn?: {
		readonly rp_id: string;
		readonly origin: string;
		readonly credential_id_b64u: string;
		readonly label: string;
		readonly sign_count?: number;
	};
}

export interface CaptainShellAction {
	tool: "shell";
	command: string;
	cwd: string;
}

export interface CaptainGrantRequester {
	readonly label: "UNVERIFIED";
	readonly role: string;
	readonly pane: string | null;
}

export interface CaptainGrantSpender {
	readonly label: "UNVERIFIED";
	readonly session_id: string;
	readonly pid: number;
	readonly pane: string | null;
}

export interface VerifiedCaptainGrantProof {
	readonly receipt: { readonly grant_id: string; readonly card_id: string; readonly signer_seq: number };
	readonly bundle: { readonly card_view: { readonly requester: CaptainGrantRequester } };
}

/** The same RFC 8785 action digest as fm_captain_action.action_sha256; no command normalization. */
export function captainShellActionDigest(action: CaptainShellAction): string {
	object(action, ["tool", "command", "cwd"]);
	return hash(action);
}

type ObjectValue = Record<string, unknown>;
const HASH = /^[0-9a-f]{64}$/;
const ID = /^[A-Za-z0-9._:-]{1,120}$/;
const CALL_ID = /^[A-Za-z0-9._:-]{1,200}$/;
const PURPOSE = "captain.tool.call/v1";
const utf8 = new TextDecoder("utf-8", { fatal: true });

function need(condition: unknown): asserts condition {
	if (!condition) throw new Error("Untrusted captain grant proof");
}

function object(value: unknown, required: readonly string[], optional: readonly string[] = []): ObjectValue {
	need(value !== null && typeof value === "object" && !Array.isArray(value));
	need(Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null);
	const result = value as ObjectValue;
	need(required.every(key => Object.hasOwn(result, key)));
	need(Object.keys(result).every(key => required.includes(key) || optional.includes(key)));
	return result;
}

function unicode(value: string): boolean {
	for (let i = 0; i < value.length; i++) {
		const c = value.charCodeAt(i);
		if (c >= 0xd800 && c <= 0xdbff) {
			const next = value.charCodeAt(++i);
			if (!(next >= 0xdc00 && next <= 0xdfff)) return false;
		} else if (c >= 0xdc00 && c <= 0xdfff) return false;
	}
	return true;
}

/** RFC 8785 key ordering is UTF-16, not Unicode code-point or locale ordering. */
function jcs(value: unknown, depth = 0): string {
	need(depth < 40);
	if (value === null) return "null";
	if (typeof value === "boolean") return value ? "true" : "false";
	if (typeof value === "number") {
		need(Number.isSafeInteger(value));
		return JSON.stringify(value);
	}
	if (typeof value === "string") {
		need(unicode(value));
		return JSON.stringify(value);
	}
	need(value !== null && typeof value === "object");
	need(Object.getOwnPropertySymbols(value).length === 0);
	if (Array.isArray(value)) {
		const descriptors = Object.getOwnPropertyDescriptors(value);
		need(Object.keys(value).length === value.length && Object.getOwnPropertyNames(value).length === value.length + 1);
		const items: string[] = [];
		for (let i = 0; i < value.length; i++) {
			const descriptor = descriptors[String(i)];
			need(descriptor?.enumerable && Object.hasOwn(descriptor, "value"));
			items.push(jcs(descriptor.value, depth + 1));
		}
		return `[${items.join(",")}]`;
	}
	need(Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null);
	const descriptors = Object.getOwnPropertyDescriptors(value);
	return `{${Object.keys(descriptors).sort().map(key => {
		const descriptor = descriptors[key]!;
		need(descriptor.enumerable && Object.hasOwn(descriptor, "value") && unicode(key));
		return `${JSON.stringify(key)}:${jcs(descriptor.value, depth + 1)}`;
	}).join(",")}}`;
}

function hash(value: unknown): string {
	return createHash("sha256").update(jcs(value)).digest("hex");
}

/** JSON.parse alone loses duplicate keys, including in WebAuthn's signed clientDataJSON. */
export function parseCaptainGrantJson(text: string): unknown {
	let i = 0;
	function whitespace(): void { while (/[\t\n\r ]/.test(text[i] ?? "x")) i++; }
	function string(): string {
		const start = i++;
		need(text[start] === '"');
		while (i < text.length) {
			const c = text[i++];
			if (c === "\\") i++;
			else if (c === '"') {
				const result: unknown = JSON.parse(text.slice(start, i));
				need(typeof result === "string" && unicode(result));
				return result;
			}
		}
		throw new Error("Unterminated JSON string");
	}
	function value(depth: number): unknown {
		need(depth < 40);
		whitespace();
		if (text[i] === '"') return string();
		if (text[i] === "{") {
			i++;
			const result: ObjectValue = Object.create(null);
			whitespace();
			if (text[i] !== "}") for (;;) {
				whitespace();
				const key = string();
				need(!Object.hasOwn(result, key));
				whitespace();
				need(text[i++] === ":");
				result[key] = value(depth + 1);
				whitespace();
				if (text[i] !== ",") break;
				i++;
			}
			need(text[i++] === "}");
			return result;
		}
		if (text[i] === "[") {
			i++;
			const result: unknown[] = [];
			whitespace();
			if (text[i] !== "]") for (;;) {
				result.push(value(depth + 1));
				whitespace();
				if (text[i] !== ",") break;
				i++;
			}
			need(text[i++] === "]");
			return result;
		}
		for (const [token, result] of [["true", true], ["false", false], ["null", null]] as const) {
			if (text.startsWith(token, i)) { i += token.length; return result; }
		}
		const token = /^-?(?:0|[1-9][0-9]*)/.exec(text.slice(i))?.[0];
		need(token !== undefined);
		i += token.length;
		const result = Number(token);
		need(Number.isSafeInteger(result));
		return result;
	}
	const result = value(0);
	whitespace();
	need(i === text.length);
	return result;
}

function base64(value: unknown, url = false): Buffer {
	need(typeof value === "string");
	const encoding = url ? "base64url" : "base64";
	const bytes = Buffer.from(value, encoding);
	need(bytes.toString(encoding) === value);
	return bytes;
}

function timestamp(value: unknown): number {
	need(typeof value === "string" && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/.test(value));
	const time = Date.parse(value);
	need(Number.isFinite(time) && new Date(time).toISOString() === value.replace("Z", ".000Z"));
	return time / 1000;
}

function integer(value: unknown, minimum = 0): value is number {
	return typeof value === "number" && Number.isSafeInteger(value) && value >= minimum;
}

function pinKey(pin: GrantPin): KeyObject {
	const p = object(pin, ["kid", "presence", "public_key_spki_b64"],
		["alg", "not_before", "not_after", "revoked", "revoked_at", "revoked_reason", "enrolled_at", "enrolled_by", "webauthn"]);
	need(typeof p.kid === "string" && HASH.test(p.kid));
	need(p.alg === undefined || p.alg === "ES256" || p.alg === "webauthn-es256");
	need(p.presence === "none" || p.presence === "user-verified");
	need(p.revoked === undefined || typeof p.revoked === "boolean");
	for (const name of ["not_before", "not_after", "revoked_at", "enrolled_at"]) {
		if (p[name] !== undefined) timestamp(p[name]);
	}
	if (p.not_before !== undefined && p.not_after !== undefined) need(timestamp(p.not_before) < timestamp(p.not_after));
	if (p.revoked_reason !== undefined) need(typeof p.revoked_reason === "string");
	if (p.enrolled_by !== undefined) {
		const enrollment = object(p.enrolled_by, ["card_id", "kid", "ts"]);
		need(typeof enrollment.card_id === "string" && ID.test(enrollment.card_id) &&
			typeof enrollment.kid === "string" && HASH.test(enrollment.kid) && integer(enrollment.ts));
	}
	const der = base64(p.public_key_spki_b64);
	need(createHash("sha256").update(der).digest("hex") === p.kid);
	const key = createPublicKey({ key: der, format: "der", type: "spki" });
	need(key.asymmetricKeyType === "ec" && key.asymmetricKeyDetails?.namedCurve === "prime256v1");
	need(key.export({ format: "der", type: "spki" }).equals(der));
	if (p.alg === "webauthn-es256") {
		need(p.presence === "user-verified");
		const w = object(p.webauthn, ["rp_id", "origin", "credential_id_b64u", "label"], ["sign_count"]);
		need(typeof w.rp_id === "string" && w.rp_id.length <= 253 &&
			/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/.test(w.rp_id));
		need(typeof w.origin === "string" && /^https:\/\/[a-z0-9.-]+(?::[0-9]{1,5})?$/.test(w.origin));
		const origin = new URL(w.origin);
		need(origin.hostname === w.rp_id || origin.hostname.endsWith(`.${w.rp_id}`));
		const credential = base64(w.credential_id_b64u, true);
		need(credential.length >= 16 && credential.length <= 1023);
		need(typeof w.label === "string" && /^[A-Za-z0-9][A-Za-z0-9 ._'()-]{0,39}$/.test(w.label));
		need(w.sign_count === undefined || (integer(w.sign_count) && w.sign_count <= 0xffffffff));
	} else need(p.webauthn === undefined);
	jcs(pin);
	return key;
}

function validAt(pin: GrantPin, signed: number, now: number): boolean {
	return !pin.revoked && pin.revoked_at === undefined &&
		(pin.not_before === undefined || (signed >= timestamp(pin.not_before) && now >= timestamp(pin.not_before))) &&
		(pin.not_after === undefined || (signed <= timestamp(pin.not_after) && now < timestamp(pin.not_after)));
}

function signature(key: KeyObject, encoded: unknown, data: string | Buffer): boolean {
	const der = base64(encoded);
	// OpenSSL's parser is not the schema: require canonical short-form DER ECDSA integers ourselves.
	need(der.length >= 8 && der.length <= 72 && der[0] === 0x30 && der[1] === der.length - 2);
	let offset = 2;
	for (let n = 0; n < 2; n++) {
		need(der[offset++] === 2);
		const length = der[offset++];
		need(length !== undefined && length >= 1 && length <= 33 && offset + length <= der.length);
		const first = der[offset]!;
		need(!(first & 0x80) && (first !== 0 || (length > 1 && (der[offset + 1]! & 0x80) !== 0)));
		offset += length;
	}
	need(offset === der.length);
	return verify("sha256", typeof data === "string" ? Buffer.from(data) : data, key, der);
}

function webauthn(pin: GrantPin, key: KeyObject, item: ObjectValue, data: string): boolean {
	const w = pin.webauthn;
	need(w !== undefined);
	const wa = object(item.webauthn, ["authenticator_data_b64u", "client_data_json_b64u"]);
	const auth = base64(wa.authenticator_data_b64u, true);
	const clientBytes = base64(wa.client_data_json_b64u, true);
	const client = object(parseCaptainGrantJson(utf8.decode(clientBytes)), ["type", "challenge", "origin"], ["crossOrigin"]);
	need(client.type === "webauthn.get" && client.origin === w.origin &&
		client.challenge === createHash("sha256").update(data).digest("base64url") &&
		(client.crossOrigin === undefined || client.crossOrigin === false));
	// Extensions and attested-credential data are not part of this assertion profile.
	need(auth.length === 37 && auth.subarray(0, 32).equals(createHash("sha256").update(w.rp_id).digest()));
	const flags = auth[32]!;
	need((flags & 5) === 5 && (flags & ~0x1d) === 0 && (!(flags & 0x10) || (flags & 8)));
	const count = auth.readUInt32BE(33);
	const last = w.sign_count ?? 0;
	need((count === 0 && last === 0) || count > last);
	return signature(key, item.sig, Buffer.concat([auth, createHash("sha256").update(clientBytes).digest()]));
}

/** Pure metadata seam; ACL-aware access(W_OK) is supplied only by the production filesystem walk. */
export function isTrustedGrantPathMetadata(
	entry: { uid: number; mode: number; writableByPane: boolean },
	paneUid: number,
): boolean {
	// A read-only mode on a pane-owned /nix/store object does NOT establish immutability: its owner can chmod it.
	return entry.uid === 0 && (entry.mode & 0o022) === 0 && (paneUid === 0 || !entry.writableByPane);
}

async function writable(path: string): Promise<boolean> {
	try { await access(path, constants.W_OK); return true; } catch (error) {
		need((error as NodeJS.ErrnoException).code === "EACCES" || (error as NodeJS.ErrnoException).code === "EROFS" ||
			(error as NodeJS.ErrnoException).code === "EPERM");
		return false;
	}
}

async function trustedPath(path: string): Promise<string> {
	need(isAbsolute(path) && !path.includes("\0") && process.getuid !== undefined);
	const paneUid = process.getuid();
	let current = "/";
	let links = 0;
	const queue = path.split("/").filter(Boolean);
	async function check(candidate: string): Promise<Stats> {
		const st = await lstat(candidate);
		if (st.isSymbolicLink()) need(st.uid === 0); // Symlink mode bits do not describe write access.
		else need(isTrustedGrantPathMetadata({ uid: st.uid, mode: st.mode, writableByPane: await writable(candidate) }, paneUid));
		return st;
	}
	need((await check(current)).isDirectory());
	while (queue.length) {
		const part = queue.shift()!;
		if (part === ".") continue;
		if (part === "..") { current = dirname(current); continue; }
		const candidate = join(current, part);
		const st = await check(candidate);
		if (st.isSymbolicLink()) {
			need(++links <= 40);
			const target = await readlink(candidate);
			if (isAbsolute(target)) current = "/";
			queue.unshift(...target.split("/").filter(Boolean));
		} else {
			need(queue.length === 0 || st.isDirectory());
			current = candidate;
		}
	}
	need(await realpath(path) === current);
	return current;
}

/** Canonical regular file in a root-controlled chain, suitable for a settings-selected policy file. */
export async function trustedGrantFile(path: string): Promise<string | undefined> {
	try {
		const canonical = await trustedPath(path);
		need((await lstat(canonical)).isFile());
		return canonical;
	} catch { return undefined; }
}

async function prefix(path: string): Promise<Buffer> {
	const handle = await open(path, "r");
	try {
		const bytes = Buffer.alloc(512);
		const { bytesRead } = await handle.read(bytes, 0, bytes.length, 0);
		return bytes.subarray(0, bytesRead);
	} finally { await handle.close(); }
}

function nativeBinary(bytes: Buffer): boolean {
	if (bytes.length < 4) return false;
	return ["7f454c46", "feedface", "cefaedfe", "feedfacf", "cffaedfe", "cafebabe", "bebafeca", "cafebabf", "bfbafeca"]
		.includes(bytes.subarray(0, 4).toString("hex"));
}

async function trustedPythonImports(directory: string): Promise<void> {
	const seen = new Set<string>();
	let remaining = 4096;
	async function visit(path: string, depth: number): Promise<void> {
		need(depth < 12 && --remaining >= 0);
		const canonical = await trustedPath(path);
		const st = await lstat(canonical);
		if (!st.isDirectory() || seen.has(canonical)) return;
		seen.add(canonical);
		for (const entry of await readdir(canonical, { withFileTypes: true })) {
			if (entry.isDirectory() || entry.isSymbolicLink() || /\.(?:py|pyc|pyo|so|pyd)$/.test(entry.name)) {
				await visit(join(canonical, entry.name), depth + 1);
			}
		}
	}
	await visit(directory, 0);
}

/** The root installer pins `#!<python> -I`; execution still uses the independently validated allowlist. */
export function isCaptainGrantPythonShebang(line: string): boolean {
	return /^#![ \t]*(?:\/[^\s]+\/python(?:3(?:\.\d+)?)?|\/usr\/bin\/env[ \t]+python(?:3(?:\.\d+)?)?)(?:[ \t]+-I)?[ \t]*\r?$/.test(line);
}

/** Returns an argv prefix, never a PATH lookup or the script's env shebang. Failures retain the native prompt. */
export async function trustedGrantExecutable(helperPath: string, interpreterPath: string): Promise<string[] | undefined> {
	try {
		need(isAbsolute(helperPath) && isAbsolute(interpreterPath));
		const helper = await trustedPath(helperPath);
		const helperStat = await lstat(helper);
		need(helperStat.isFile());
		const python = await trustedPath(interpreterPath);
		const pythonStat = await lstat(python);
		need(pythonStat.isFile() && (pythonStat.mode & 0o111) !== 0);
		const bytes = await prefix(helper);
		// The installed helper is the Python captain-grant CLI, never a generic native interpreter.
		need(!nativeBinary(bytes));
		const line = bytes.toString("utf8").split("\n", 1)[0]!;
		need(isCaptainGrantPythonShebang(line));
		need(/^python(?:3(?:\.\d+)?)?$/.test(basename(python)) && nativeBinary(await prefix(python)));
		await trustedPythonImports(dirname(helper));
		return [python, "-I", "-B", helper];
	} catch { return undefined; }
}

/** Pins are loaded only from the configured absolute, root-controlled chain; never from environment overrides. */
export async function trustedGrantPins(pinsPath: string): Promise<readonly GrantPin[] | undefined> {
	try {
		const path = await trustedPath(pinsPath);
		const st = await lstat(path);
		need(st.isFile() && st.size <= 1_048_576);
		const pins = parseCaptainGrantJson(utf8.decode(await readFile(path)));
		need(Array.isArray(pins) && pins.length > 0 && pins.length <= 128);
		const kids = new Set<string>();
		const credentials = new Set<string>();
		for (const value of pins) {
			const pin = value as GrantPin;
			pinKey(pin);
			need(!kids.has(pin.kid));
			kids.add(pin.kid);
			if (pin.webauthn) {
				need(!credentials.has(pin.webauthn.credential_id_b64u));
				credentials.add(pin.webauthn.credential_id_b64u);
				Object.freeze(pin.webauthn);
			}
			Object.freeze(pin);
		}
		return Object.freeze(pins as GrantPin[]);
	} catch { return undefined; }
}

/** Native verification only: helper decision/role/presence fields are never evidence. `now` is Unix seconds. */
export function verifyCaptainGrantProof(
	result: unknown,
	pins: readonly GrantPin[],
	expected: { action: { tool: "shell"; command: string; cwd: string }; nonce: string; callId: string; now?: number },
): result is VerifiedCaptainGrantProof {
	try {
		// Also rejects accessors, non-JSON values, invalid Unicode and non-integer signed documents.
		jcs(result);
		need(result !== null && typeof result === "object" && !Array.isArray(result));
		const reply = result as ObjectValue;
		need(reply.decision === "allow");
		const now = expected.now ?? Date.now() / 1000;
		need(Number.isFinite(now) && now >= 0 && CALL_ID.test(expected.callId) &&
			/^[0-9a-f]{32,128}$/.test(expected.nonce));
		const action = object(expected.action, ["tool", "command", "cwd"]);
		need(action.tool === "shell" && typeof action.command === "string" && action.command.length > 0 &&
			action.command.length <= 1 << 20 && !action.command.includes("\0") && unicode(action.command));
		need(typeof action.cwd === "string" && action.cwd.length <= 4096 && action.cwd.startsWith("/") &&
			!action.cwd.includes("\0") && (action.cwd === "/" || action.cwd.slice(1).split("/").every(p => p && p !== "." && p !== "..")));
		const actionHash = hash(action);
		const intent = { action_sha256: actionHash, purpose: PURPOSE };
		const requestHash = hash(intent);
		need(pins.length > 0 && pins.length <= 128);
		const keys = new Map<string, { pin: GrantPin; key: KeyObject }>();
		const credentials = new Set<string>();
		for (const pin of pins) {
			need(!keys.has(pin.kid));
			keys.set(pin.kid, { pin, key: pinKey(pin) });
			if (pin.webauthn) {
				need(!credentials.has(pin.webauthn.credential_id_b64u));
				credentials.add(pin.webauthn.credential_id_b64u);
			}
		}
		const bundle = object(reply.bundle, ["bundle", "card_view"], ["grant", "envelope", "sig", "kid", "webauthn", "grants"]);
		need(bundle.bundle === "jarvis.grant.bundle/v1");
		let item: ObjectValue;
		if (Object.hasOwn(bundle, "grants")) {
			object(bundle, ["bundle", "card_view", "grants"]);
			need(Array.isArray(bundle.grants) && bundle.grants.length === 1);
			item = object(bundle.grants[0], ["grant", "envelope", "sig", "kid"], ["webauthn"]);
		} else {
			object(bundle, ["bundle", "card_view", "grant", "envelope", "sig", "kid"], ["webauthn"]);
			item = bundle;
		}
		const card = object(bundle.card_view, ["card_id", "kind", "question", "options", "action", "requester"]);
		need(card.kind === "action" && typeof card.card_id === "string" && /^act-[0-9a-f]{32}$/.test(card.card_id) &&
			card.question === null && jcs(card.options) === '[{"label":"Allow"},{"label":"Deny"}]' && jcs(card.action) === jcs(action));
		const requester = object(card.requester, ["label", "role", "pane"]);
		need(requester.label === "UNVERIFIED" && typeof requester.role === "string" && ID.test(requester.role) &&
			(requester.pane === null || (typeof requester.pane === "string" && requester.pane.length <= 200 &&
				unicode(requester.pane) && !/[\u0000-\u001f\u007f]/.test(requester.pane))));
		const cardHash = hash(card);
		const grant = object(item.grant, ["v", "grant_id", "nonce", "issued_to", "parent", "authorization_details", "limits", "presence", "kid", "tier"]);
		need(grant.v === 2 && (grant.tier === 1 || grant.tier === 2) && grant.presence === "user-verified" &&
			grant.issued_to === `Agent::"${requester.role}"` && grant.kid === item.kid &&
			typeof grant.grant_id === "string" && /^[A-Za-z0-9._-]{1,64}$/.test(grant.grant_id) &&
			typeof grant.nonce === "string" && /^[A-Za-z0-9_-]{22}$/.test(grant.nonce));
		const parent = object(grant.parent, ["card_id", "card_sha256"]);
		need(parent.card_id === card.card_id && parent.card_sha256 === cardHash);
		const limits = object(grant.limits, ["nbf", "exp", "max_uses"]);
		need(integer(limits.nbf) && integer(limits.exp) && limits.max_uses === 1 && limits.exp > limits.nbf &&
			limits.exp - limits.nbf <= 900 && limits.nbf <= now && now < limits.exp);
		need(Array.isArray(grant.authorization_details) && grant.authorization_details.length === 1);
		const detail = object(grant.authorization_details[0], ["type", "actions", "locations", "identifier", "constraints"]);
		need(typeof detail.type === "string" && /^[a-z0-9_-]{1,40}\.tool\.call$/.test(detail.type) && detail.identifier === `call/${actionHash}`);
		need(Array.isArray(detail.actions) && detail.actions[0] === "run" && detail.actions.length <= 6 &&
			detail.actions.every(a => typeof a === "string" && ["run", "spend", "send_message", "credential_read", "delete", "change_rules"].includes(a)) &&
			new Set(detail.actions).size === detail.actions.length);
		need(Array.isArray(detail.locations) && detail.locations.length === 1 && typeof detail.locations[0] === "string" &&
			/^host\/[A-Za-z0-9][A-Za-z0-9._-]{0,62}$/.test(detail.locations[0]));
		const host = hostname().split(".")[0];
		if (host) need(detail.locations[0] === `host/${host}`);
		const constraints = object(detail.constraints, ["intent", "retry"], ["gate", "cwd", "category", "call_id", "step_id"]);
		need(jcs(constraints.intent) === jcs(intent) && (constraints.gate === undefined || constraints.gate === "none") &&
			(constraints.cwd === undefined || constraints.cwd === action.cwd) &&
			(constraints.call_id === undefined || constraints.call_id === expected.callId));
		for (const name of ["category", "step_id"]) if (constraints[name] !== undefined) need(typeof constraints[name] === "string" && ID.test(constraints[name]));
		const retry = object(constraints.retry, ["class", "max", "on"]);
		need(retry.class === "side_effecting" && retry.max === 0 && Array.isArray(retry.on) && retry.on.length === 0);
		const envelope = object(item.envelope, ["kind", "grant_sha256", "card_id", "card_sha256", "offered_at", "offer_exp", "ts", "capture"]);
		need(envelope.kind === "jarvis.grant.sign/v1" && envelope.grant_sha256 === hash(grant) &&
			envelope.card_id === card.card_id && envelope.card_sha256 === cardHash &&
			integer(envelope.offered_at) && integer(envelope.offer_exp) && integer(envelope.ts) &&
			envelope.offered_at <= envelope.offer_exp && envelope.offered_at * 1000 <= envelope.ts && envelope.ts <= envelope.offer_exp * 1000 &&
			envelope.ts / 1000 <= now && limits.nbf <= envelope.ts / 1000 && envelope.ts / 1000 < limits.exp);
		need(envelope.capture !== null && typeof envelope.capture === "object" && !Array.isArray(envelope.capture));
		const capture = envelope.capture as ObjectValue;
		need(capture.answer === "Allow");
		const signing = keys.get(item.kid as string);
		need(signing !== undefined && signing.pin.presence === "user-verified" && validAt(signing.pin, envelope.ts / 1000, now));
		if (signing.pin.alg === "webauthn-es256") {
			need(capture.surface === "jarvis-web-passkey" && webauthn(signing.pin, signing.key, item, jcs(envelope)));
		} else need(!Object.hasOwn(item, "webauthn") && signature(signing.key, item.sig, jcs(envelope)));
		const receipt = object(reply.receipt, ["v", "kind", "kid", "grant_id", "card_id", "use_n", "max_uses", "request_sha256", "attempt_nonce", "attempt_n", "retry_max", "retry_on", "readback_seq", "spent_at", "not_after", "grant_state_at_spend", "signer_seq"]);
		need(receipt.v === 2 && receipt.kind === "spend" && receipt.grant_id === grant.grant_id && receipt.card_id === card.card_id &&
			receipt.use_n === 1 && receipt.max_uses === 1 && receipt.attempt_n === 1 && receipt.retry_max === 0 &&
			receipt.retry_on === null && receipt.readback_seq === null && receipt.grant_state_at_spend === "usable" &&
			integer(receipt.signer_seq, 1) && receipt.request_sha256 === requestHash && receipt.attempt_nonce === expected.nonce);
		const spent = timestamp(receipt.spent_at);
		const notAfter = timestamp(receipt.not_after);
		need(spent >= limits.nbf && spent >= Math.floor(envelope.ts / 1000) && spent <= now && spent < notAfter && now < notAfter && notAfter <= limits.exp);
		const signer = keys.get(receipt.kid as string);
		need(signer !== undefined && (signer.pin.alg === undefined || signer.pin.alg === "ES256") && validAt(signer.pin, spent, now));
		return signature(signer.key, reply.receipt_sig, jcs(receipt));
	} catch { return false; }
}

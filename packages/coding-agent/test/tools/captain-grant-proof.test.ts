import { afterEach, describe, expect, it } from "bun:test";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { chmodSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { realpath } from "node:fs/promises";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import {
	type GrantPin,
	isCaptainGrantPythonShebang,
	isTrustedGrantPathMetadata,
	trustedGrantExecutable,
	trustedGrantFile,
	trustedGrantPins,
	verifyCaptainGrantProof,
} from "../../src/tools/captain-grant-proof";
import { type CaptainGrantAction, captainBrowserFormDigest } from "../../src/tools/captain-grant-action";

// All signing keys are ephemeral TEST keys. No runtime signer, credential, env override or trust bypass is used.
const NOW = 1_900_000_000;
const iso = (seconds: number) => new Date(seconds * 1000).toISOString().replace(".000Z", "Z");
function canonical(value: unknown): string {
	if (value === null || typeof value !== "object") return JSON.stringify(value);
	if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
	const record = value as Record<string, unknown>;
	return `{${Object.keys(record).sort().map(key => `${JSON.stringify(key)}:${canonical(record[key])}`).join(",")}}`;
}
function digest(value: unknown): string {
	return createHash("sha256").update(canonical(value)).digest("hex");
}

interface AssertionOptions {
	flags?: number;
	count?: number;
	origin?: string;
	challenge?: string;
	rpId?: string;
	crossOrigin?: boolean;
	clientJson?: string;
}

function fixture(passkey = false) {
	return signedFixture({ tool: "shell", command: "git push origin review", cwd: "/srv/review" }, passkey);
}

function browserFixture() {
	return signedFixture({
		tool: "browser.submit", profile: "work",
		url: "https://captain.example.com/confirm",
		form_digest: captainBrowserFormDigest({ confirm: "yes", amount: "12" }),
		target: { selector: "button[type=submit]", frame_path: ["iframe#checkout"] },
	});
}

function signedFixture<A extends CaptainGrantAction>(action: A, passkey = false) {
	const TEST_APPROVAL = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
	const TEST_SIGNER = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
	const approvalDer = TEST_APPROVAL.publicKey.export({ format: "der", type: "spki" });
	const signerDer = TEST_SIGNER.publicKey.export({ format: "der", type: "spki" });
	const approvalKid = createHash("sha256").update(approvalDer).digest("hex");
	const signerKid = createHash("sha256").update(signerDer).digest("hex");
	const pins: GrantPin[] = [{
		kid: approvalKid,
		alg: passkey ? "webauthn-es256" : "ES256",
		presence: "user-verified",
		public_key_spki_b64: approvalDer.toString("base64"),
		not_before: iso(NOW - 3600),
		...(passkey ? { webauthn: {
			rp_id: "captain.example.com", origin: "https://captain.example.com",
			credential_id_b64u: Buffer.alloc(32, 7).toString("base64url"), label: "TEST passkey", sign_count: 0,
		} } : {}),
	}, {
		kid: signerKid, alg: "ES256", presence: "none", public_key_spki_b64: signerDer.toString("base64"), not_before: iso(NOW - 3600),
	}];
	const expected = {
		actionKind: action.tool, action,
		nonce: "ab".repeat(32), callId: "tool-123", now: NOW,
	};
	const actionHash = digest(expected.action);
	const intent = { action_sha256: actionHash, purpose: "captain.tool.call/v1" };
	const card = {
		card_id: `act-${"a".repeat(32)}`, kind: "action", question: null,
		options: [{ label: "Allow" }, { label: "Deny" }], action: { ...expected.action },
		requester: { label: "UNVERIFIED", role: "reviewer", pane: "request-pane" },
	};
	const grant = {
		v: 2, grant_id: "TEST-grant", nonce: "abcdefghijklmnopqrstuv", issued_to: 'Agent::"reviewer"',
		parent: { card_id: card.card_id, card_sha256: digest(card) },
		authorization_details: [{
			type: "omp.tool.call", actions: ["run"], locations: [`host/${hostname().split(".")[0]}`], identifier: `call/${actionHash}`,
			constraints: { intent, retry: { class: "side_effecting", max: 0, on: [] as string[] },
				...(action.tool === "shell" ? { cwd: action.cwd } : {}), call_id: expected.callId },
		}],
		limits: { nbf: NOW - 5, exp: NOW + (action.tool === "shell" ? 895 : 595), max_uses: 1 }, presence: "user-verified", kid: approvalKid, tier: 2,
	};
	const envelope = {
		kind: "jarvis.grant.sign/v1", grant_sha256: digest(grant), card_id: card.card_id, card_sha256: digest(card),
		offered_at: NOW - 5, offer_exp: grant.limits.exp, ts: (NOW - 1) * 1000 + 500,
		capture: { surface: passkey ? "jarvis-web-passkey" : "TEST-phone", answer: "Allow", free_text: null },
	};
	const bundle: {
		bundle: string; card_view: typeof card; grant: typeof grant; envelope: typeof envelope; sig: string; kid: string;
		webauthn?: { authenticator_data_b64u: string; client_data_json_b64u: string };
	} = { bundle: "jarvis.grant.bundle/v1", card_view: card, grant, envelope, sig: "", kid: approvalKid };
	const receipt = {
		v: 2, kind: "spend", kid: signerKid, grant_id: grant.grant_id, card_id: card.card_id, use_n: 1, max_uses: 1,
		request_sha256: digest(intent), attempt_nonce: expected.nonce, attempt_n: 1, retry_max: 0, retry_on: null, readback_seq: null,
		spent_at: iso(NOW - 1), not_after: iso(NOW + 30), grant_state_at_spend: "usable", signer_seq: 1,
	};
	const result = { decision: "allow", bundle, receipt, receipt_sig: "" };
	function resign(options: AssertionOptions = {}): void {
		grant.parent.card_sha256 = digest(card);
		envelope.card_sha256 = digest(card);
		envelope.grant_sha256 = digest(grant);
		if (passkey) {
			const auth = Buffer.alloc(37);
			createHash("sha256").update(options.rpId ?? "captain.example.com").digest().copy(auth);
			auth[32] = options.flags ?? 5;
			auth.writeUInt32BE(options.count ?? 0, 33);
			const client = Buffer.from(options.clientJson ?? JSON.stringify({
				type: "webauthn.get", origin: options.origin ?? "https://captain.example.com",
				challenge: options.challenge ?? createHash("sha256").update(canonical(envelope)).digest("base64url"),
				...(options.crossOrigin === undefined ? {} : { crossOrigin: options.crossOrigin }),
			}));
			bundle.webauthn = { authenticator_data_b64u: auth.toString("base64url"), client_data_json_b64u: client.toString("base64url") };
			bundle.sig = sign("sha256", Buffer.concat([auth, createHash("sha256").update(client).digest()]), TEST_APPROVAL.privateKey).toString("base64");
		} else bundle.sig = sign("sha256", Buffer.from(canonical(envelope)), TEST_APPROVAL.privateKey).toString("base64");
		result.receipt_sig = sign("sha256", Buffer.from(canonical(receipt)), TEST_SIGNER.privateKey).toString("base64");
	}
	resign();
	return { result, pins, expected, resign };
}

describe("verifyCaptainGrantProof", () => {
	it("cannot confuse shell and browser.submit grants in either direction", () => {
		const shell = fixture();
		const browser = browserFixture();
		expect(verifyCaptainGrantProof(shell.result, shell.pins, shell.expected)).toBe(true);
		expect(verifyCaptainGrantProof(browser.result, browser.pins, browser.expected)).toBe(true);
		expect(verifyCaptainGrantProof(shell.result, shell.pins, {
			...shell.expected, actionKind: "browser.submit", action: browser.expected.action,
		})).toBe(false);
		expect(verifyCaptainGrantProof(browser.result, browser.pins, {
			...browser.expected, actionKind: "shell", action: shell.expected.action,
		})).toBe(false);
		expect(verifyCaptainGrantProof(shell.result, shell.pins, { ...shell.expected, actionKind: "browser.submit" })).toBe(false);
		expect(verifyCaptainGrantProof(browser.result, browser.pins, { ...browser.expected, actionKind: "shell" })).toBe(false);
	});

	it("accepts the per-kind 900/600-second limits and refuses a signed extra second", () => {
		for (const f of [fixture(), browserFixture()]) {
			expect(verifyCaptainGrantProof(f.result, f.pins, f.expected)).toBe(true);
			f.result.bundle.grant.limits.exp++;
			f.resign();
			expect(verifyCaptainGrantProof(f.result, f.pins, f.expected)).toBe(false);
		}
	});

	it("preserves UV shell tier-one behavior while browser.submit requires tier two", () => {
		const shell = fixture();
		shell.result.bundle.grant.tier = 1;
		shell.resign();
		expect(verifyCaptainGrantProof(shell.result, shell.pins, shell.expected)).toBe(true);
		const browser = browserFixture();
		browser.result.bundle.grant.tier = 1;
		browser.resign();
		expect(verifyCaptainGrantProof(browser.result, browser.pins, browser.expected)).toBe(false);
	});

	it("accepts an independently signed phone grant and one exactly bound live spend", () => {
		const f = fixture();
		expect(verifyCaptainGrantProof(f.result, f.pins, f.expected)).toBe(true);
		// Unsigned helper role/presence claims are not the source of authority.
		expect(verifyCaptainGrantProof({ ...f.result, role: "attacker", presence: "none" }, f.pins, f.expected)).toBe(true);
	});

	it("requires UNVERIFIED role/pane metadata but never authenticates a spending role", () => {
		const f = fixture();
		f.result.bundle.card_view.requester.role = "another-role";
		f.result.bundle.grant.issued_to = 'Agent::"another-role"';
		f.resign();
		expect(verifyCaptainGrantProof(f.result, f.pins, f.expected)).toBe(true);
		f.result.bundle.card_view.requester.label = "VERIFIED";
		f.resign();
		expect(verifyCaptainGrantProof(f.result, f.pins, f.expected)).toBe(false);
		const missing = fixture();
		Reflect.deleteProperty(missing.result.bundle.card_view, "requester");
		missing.resign();
		expect(verifyCaptainGrantProof(missing.result, missing.pins, missing.expected)).toBe(false);
	});

	it("accepts the runtime's one-item grants array bundle shape", () => {
		const f = fixture();
		const { bundle, card_view, ...item } = f.result.bundle;
		expect(verifyCaptainGrantProof({ ...f.result, bundle: { bundle, card_view, grants: [item] } }, f.pins, f.expected)).toBe(true);
	});

	it("fails closed on helper JSON without native proof or a forged receipt", () => {
		const f = fixture();
		expect(verifyCaptainGrantProof({ decision: "allow", presence: "user-verified", tier: 2 }, f.pins, f.expected)).toBe(false);
		expect(verifyCaptainGrantProof({ ...f.result, receipt_sig: Buffer.alloc(70).toString("base64") }, f.pins, f.expected)).toBe(false);
		expect(verifyCaptainGrantProof({ ...f.result, bundle: undefined }, f.pins, f.expected)).toBe(false);
		f.result.bundle.sig = f.result.receipt_sig;
		expect(verifyCaptainGrantProof(f.result, f.pins, f.expected)).toBe(false);
	});

	it("binds the caller nonce, command, cwd and any signed call id", () => {
		const f = fixture();
		for (const changed of [
			{ nonce: "cd".repeat(32) }, { callId: "tool-456" },
			{ action: { ...f.expected.action, command: "git push origin main" } },
			{ action: { ...f.expected.action, cwd: "/srv/other" } },
		]) expect(verifyCaptainGrantProof(f.result, f.pins, { ...f.expected, ...changed })).toBe(false);
	});

	it("rejects altered unsigned bytes even when the helper still reports allow", () => {
		for (const field of ["role", "command", "cwd", "presence", "receipt"] as const) {
			const f = fixture();
			if (field === "role") f.result.bundle.grant.issued_to = 'Agent::"other"';
			if (field === "command") f.result.bundle.card_view.action.command = "git push origin main";
			if (field === "cwd") f.result.bundle.card_view.action.cwd = "/srv/other";
			if (field === "presence") f.result.bundle.grant.presence = "none";
			if (field === "receipt") f.result.receipt.signer_seq++;
			expect(verifyCaptainGrantProof(f.result, f.pins, f.expected)).toBe(false);
		}
	});

	it("rejects validly signed wrong scope, weak presence, retries and expanded limits", () => {
		const mutations = [
			(f: typeof first) => { f.result.bundle.grant.issued_to = 'Agent::"other"'; },
			(f: typeof first) => { f.result.bundle.grant.presence = "none"; },
			(f: typeof first) => { f.result.bundle.grant.limits.max_uses = 2; },
			(f: typeof first) => { f.result.bundle.grant.limits.exp++; },
			(f: typeof first) => { f.result.bundle.grant.authorization_details[0]!.constraints.retry.max = 1; },
			(f: typeof first) => { f.result.bundle.grant.authorization_details[0]!.locations = ["host/other-host"]; },
			(f: typeof first) => { f.result.bundle.grant.authorization_details[0]!.constraints.cwd = "/other"; },
			(f: typeof first) => { f.result.bundle.grant.authorization_details[0]!.constraints.call_id = "other-call"; },
			(f: typeof first) => { f.result.bundle.envelope.capture.answer = "Deny"; },
			(f: typeof first) => { f.result.bundle.grant.authorization_details.push(f.result.bundle.grant.authorization_details[0]!); },
			(f: typeof first) => { Object.assign(f.result.bundle.grant, { unknown_scope: true }); },
		];
		const first = fixture();
		for (const mutate of mutations) {
			const f = fixture();
			mutate(f);
			f.resign();
			expect(verifyCaptainGrantProof(f.result, f.pins, f.expected)).toBe(false);
		}
	});

	it("requires exact v2 receipt fields and a usable, first, nonretry spend", () => {
		for (const change of [
			{ v: 1 }, { kind: "grant" }, { use_n: 2 }, { max_uses: 2 }, { attempt_n: 2 }, { retry_max: 1 },
			{ retry_on: "no_commit" }, { readback_seq: 1 }, { signer_seq: 0 }, { grant_state_at_spend: "revoked" },
			{ request_sha256: "0".repeat(64) }, { grant_id: "other" }, { card_id: "other" }, { extra: true },
			{ spent_at: iso(NOW + 1) }, { spent_at: iso(NOW - 20) }, { not_after: iso(NOW) },
			{ not_after: iso(NOW + 1000) }, { not_after: "2030-02-31T00:00:00Z" },
		]) {
			const f = fixture();
			Object.assign(f.result.receipt, change);
			f.resign();
			expect(verifyCaptainGrantProof(f.result, f.pins, f.expected)).toBe(false);
		}
	});

	it("rejects expiration, future grants, revoked/expired pins and mismatched key identity", () => {
		const f = fixture();
		expect(verifyCaptainGrantProof(f.result, f.pins, { ...f.expected, now: NOW + 30 })).toBe(false);
		expect(verifyCaptainGrantProof(f.result, f.pins, { ...f.expected, now: NOW - 6 })).toBe(false);
		for (const change of [
			{ revoked: true }, { revoked_at: iso(NOW - 1) }, { not_after: iso(NOW) }, { not_before: iso(NOW + 1) },
			{ kid: "0".repeat(64) }, { presence: "none" as const }, { not_before: "invalid" },
		]) expect(verifyCaptainGrantProof(f.result, [{ ...f.pins[0]!, ...change }, f.pins[1]!], f.expected)).toBe(false);
		expect(verifyCaptainGrantProof(f.result, [f.pins[0]!, { ...f.pins[1]!, revoked: true }], f.expected)).toBe(false);
		expect(verifyCaptainGrantProof(f.result, [...f.pins, f.pins[0]!], f.expected)).toBe(false);
	});

	it("permits action-only grants while rejecting a replay under a new attempt nonce", () => {
		const f = fixture();
		Reflect.deleteProperty(f.result.bundle.grant.authorization_details[0]!.constraints, "call_id");
		f.resign();
		expect(verifyCaptainGrantProof(f.result, f.pins, { ...f.expected, callId: "later-prompt" })).toBe(true);
		expect(verifyCaptainGrantProof(f.result, f.pins, { ...f.expected, nonce: "ef".repeat(32) })).toBe(false);
	});

	it("uses exact valid Unicode and UTF-16 JCS ordering, never string normalization", () => {
		const f = fixture();
		Object.assign(f.result.bundle.envelope.capture, { "\u{1f600}": "astral", "\ue000": "bmp" });
		f.resign();
		expect(verifyCaptainGrantProof(f.result, f.pins, f.expected)).toBe(true);
		f.result.bundle.card_view.action.command += "\ud800";
		expect(verifyCaptainGrantProof(f.result, f.pins, f.expected)).toBe(false);
		const other = fixture();
		other.result.receipt.signer_seq = 1.5;
		other.resign();
		expect(verifyCaptainGrantProof(other.result, other.pins, other.expected)).toBe(false);
	});

	it("rejects ambiguous bundle shapes, extra signed fields and noncanonical signatures", () => {
		const f = fixture();
		expect(verifyCaptainGrantProof({ ...f.result, bundle: { ...f.result.bundle, grants: [f.result.bundle] } }, f.pins, f.expected)).toBe(false);
		f.result.receipt_sig += "\n";
		expect(verifyCaptainGrantProof(f.result, f.pins, f.expected)).toBe(false);
		f.resign();
		Object.assign(f.result.bundle.envelope, { extra: true });
		f.resign();
		expect(verifyCaptainGrantProof(f.result, f.pins, f.expected)).toBe(false);
	});
});

describe("WebAuthn captain proof", () => {
	it("verifies ES256 assertion over the envelope challenge with pinned RP/origin/credential", () => {
		const f = fixture(true);
		expect(verifyCaptainGrantProof(f.result, f.pins, f.expected)).toBe(true);
		f.pins[0] = { ...f.pins[0]!, enrolled_by: { card_id: "enroll-TEST", kid: "a".repeat(64), ts: 1 } };
		expect(verifyCaptainGrantProof(f.result, f.pins, f.expected)).toBe(true);
		f.resign({ flags: 0x1d }); // UP, UV, BE, BS: backed-up passkeys are supported.
		expect(verifyCaptainGrantProof(f.result, f.pins, f.expected)).toBe(true);
	});

	it("rejects missing UP/UV, wrong RP/origin/challenge, cross-origin and replayed counters", () => {
		for (const options of [
			{ flags: 1 }, { flags: 4 }, { flags: 0 }, { flags: 0x85 }, { flags: 0x15 },
			{ origin: "https://evil.example.com" }, { rpId: "evil.example.com" }, { challenge: "wrong" }, { crossOrigin: true },
		]) {
			const f = fixture(true);
			f.resign(options);
			expect(verifyCaptainGrantProof(f.result, f.pins, f.expected)).toBe(false);
		}
		const f = fixture(true);
		f.pins[0] = { ...f.pins[0]!, webauthn: { ...f.pins[0]!.webauthn!, sign_count: 3 } };
		f.resign({ count: 3 });
		expect(verifyCaptainGrantProof(f.result, f.pins, f.expected)).toBe(false);
		f.resign({ count: 4 });
		expect(verifyCaptainGrantProof(f.result, f.pins, f.expected)).toBe(true);
	});

	it("rejects duplicate clientDataJSON keys and malformed pinned credential records", () => {
		const f = fixture(true);
		const challenge = createHash("sha256").update(canonical(f.result.bundle.envelope)).digest("base64url");
		f.resign({ clientJson: `{"type":"webauthn.get","origin":"https://evil.example.com","origin":"https://captain.example.com","challenge":"${challenge}"}` });
		expect(verifyCaptainGrantProof(f.result, f.pins, f.expected)).toBe(false);
		f.resign();
		f.pins[0] = { ...f.pins[0]!, webauthn: { ...f.pins[0]!.webauthn!, credential_id_b64u: "short" } };
		expect(verifyCaptainGrantProof(f.result, f.pins, f.expected)).toBe(false);
	});

	it("cannot substitute a WebAuthn key for the separate ES256 receipt signer", () => {
		const f = fixture(true);
		f.result.receipt.kid = f.pins[0]!.kid;
		f.resign();
		expect(verifyCaptainGrantProof(f.result, f.pins, f.expected)).toBe(false);
	});
});

const temporary: string[] = [];
afterEach(() => { for (const path of temporary.splice(0)) rmSync(path, { recursive: true, force: true }); });

describe("captain grant installation trust", () => {
	it("accepts the installer's isolated Python shebang, never shell or arbitrary interpreter arguments", () => {
		expect(isCaptainGrantPythonShebang("#!/nix/store/TEST-python/bin/python3 -I")).toBe(true);
		expect(isCaptainGrantPythonShebang("#!/usr/bin/env python3")).toBe(true);
		expect(isCaptainGrantPythonShebang("#!/bin/sh")).toBe(false);
		expect(isCaptainGrantPythonShebang("#!/usr/bin/python3 -c")).toBe(false);
	});
	it("allows root-only writes, but not group/other writes, pane ownership or ACL writes", () => {
		expect(isTrustedGrantPathMetadata({ uid: 0, mode: 0o755, writableByPane: false }, 501)).toBe(true);
		expect(isTrustedGrantPathMetadata({ uid: 0, mode: 0o755, writableByPane: true }, 0)).toBe(true);
		for (const entry of [
			{ uid: 501, mode: 0o555, writableByPane: false }, // chmod-able, even if spelled /nix/store/...
			{ uid: 0, mode: 0o775, writableByPane: false },
			{ uid: 0, mode: 0o757, writableByPane: false },
			{ uid: 0, mode: 0o755, writableByPane: true }, // ACL gives the pane write access.
		]) expect(isTrustedGrantPathMetadata(entry, 501)).toBe(false);
	});

	it("requires absolute helper, interpreter, policy and pin paths", async () => {
		expect(await trustedGrantExecutable("captain-grant", "/usr/bin/python3")).toBeUndefined();
		expect(await trustedGrantExecutable("/usr/bin/env", "python3")).toBeUndefined();
		expect(await trustedGrantFile("pubkeys.json")).toBeUndefined();
		expect(await trustedGrantPins("pubkeys.json")).toBeUndefined();
	});

	it.skipIf(process.getuid === undefined)("rejects generic native helpers and canonicalizes root-owned policy files", async () => {
		expect(await trustedGrantExecutable("/usr/bin/env", "/usr/bin/python3")).toBeUndefined();
		expect(await trustedGrantExecutable("/bin/sh", "/usr/bin/python3")).toBeUndefined();
		expect(await trustedGrantFile("/etc/hosts")).toBe(await realpath("/etc/hosts"));
	});

	it.skipIf(process.getuid?.() === 0)("rejects pane-owned helpers, pins and symlinks into trusted system paths", async () => {
		const directory = mkdtempSync(join(tmpdir(), "captain-proof-"));
		temporary.push(directory);
		const helper = join(directory, "captain-grant");
		const pins = join(directory, "pubkeys.json");
		const alias = join(directory, "trusted-alias");
		writeFileSync(helper, "#!/usr/bin/env python3\nprint('forged')\n");
		chmodSync(helper, 0o555);
		writeFileSync(pins, JSON.stringify(fixture().pins));
		chmodSync(pins, 0o444);
		symlinkSync("/usr/bin/env", alias);
		expect(await trustedGrantExecutable(helper, "/usr/bin/python3")).toBeUndefined();
		expect(await trustedGrantExecutable(alias, "/usr/bin/python3")).toBeUndefined();
		expect(await trustedGrantExecutable("/usr/bin/env", helper)).toBeUndefined();
		expect(await trustedGrantPins(pins)).toBeUndefined();
		expect(await trustedGrantFile(pins)).toBeUndefined();
	});
});

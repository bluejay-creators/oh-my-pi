import { createHash } from "node:crypto";

export interface CaptainShellAction {
	tool: "shell";
	command: string;
	cwd: string;
}

export interface CaptainBrowserSubmitAction {
	tool: "browser.submit";
	profile: string;
	url: string;
	form_digest: string;
	target: { selector: string; frame_path: string[] };
}

export type CaptainGrantActionKind = "shell" | "browser.submit";
export type CaptainGrantAction = CaptainShellAction | CaptainBrowserSubmitAction;

/** Native proofs always require user verification and a tier no greater than two. */
export const CAPTAIN_GRANT_KIND_POLICY = {
	shell: { maxAgeSeconds: 900, minTier: 1 },
	"browser.submit": { maxAgeSeconds: 600, minTier: 2 },
} as const;

function need(condition: unknown): asserts condition {
	if (!condition) throw new Error("Untrusted captain grant proof");
}

export function isCaptainGrantUnicode(value: string): boolean {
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
export function captainGrantJcs(value: unknown, depth = 0): string {
	need(depth < 40);
	if (value === null) return "null";
	if (typeof value === "boolean") return value ? "true" : "false";
	if (typeof value === "number") {
		need(Number.isSafeInteger(value));
		return JSON.stringify(value);
	}
	if (typeof value === "string") {
		need(isCaptainGrantUnicode(value));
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
			items.push(captainGrantJcs(descriptor.value, depth + 1));
		}
		return `[${items.join(",")}]`;
	}
	need(Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null);
	const descriptors = Object.getOwnPropertyDescriptors(value);
	return `{${Object.keys(descriptors).sort().map(key => {
		const descriptor = descriptors[key]!;
		need(descriptor.enumerable && Object.hasOwn(descriptor, "value") && isCaptainGrantUnicode(key));
		return `${JSON.stringify(key)}:${captainGrantJcs(descriptor.value, depth + 1)}`;
	}).join(",")}}`;
}

export function captainGrantHash(value: unknown): string {
	return createHash("sha256").update(captainGrantJcs(value)).digest("hex");
}

function object(value: unknown, keys: readonly string[]): Record<string, unknown> {
	need(value !== null && typeof value === "object" && !Array.isArray(value));
	need(Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null);
	need(Object.getOwnPropertySymbols(value).length === 0);
	const descriptors = Object.getOwnPropertyDescriptors(value);
	need(Object.keys(descriptors).length === keys.length);
	for (const key of keys) {
		const descriptor = descriptors[key];
		need(descriptor?.enumerable && Object.hasOwn(descriptor, "value"));
	}
	return value as Record<string, unknown>;
}

function selector(value: unknown): value is string {
	return typeof value === "string" && value.length > 0 && value.length <= 4096 &&
		!value.includes("\0") && isCaptainGrantUnicode(value);
}

export function isCaptainGrantAction(kind: CaptainGrantActionKind, action: unknown): action is CaptainGrantAction {
	try {
		if (kind === "shell") {
			const a = object(action, ["tool", "command", "cwd"]);
			return a.tool === "shell" && typeof a.command === "string" && a.command.length > 0 &&
				a.command.length <= 1 << 20 && !a.command.includes("\0") && isCaptainGrantUnicode(a.command) &&
				typeof a.cwd === "string" && a.cwd.length <= 4096 && a.cwd.startsWith("/") &&
				!a.cwd.includes("\0") && isCaptainGrantUnicode(a.cwd) &&
				(a.cwd === "/" || a.cwd.slice(1).split("/").every(p => p && p !== "." && p !== ".."));
		}
		if (kind !== "browser.submit") return false;
		const a = object(action, ["tool", "profile", "url", "form_digest", "target"]);
		if (a.tool !== kind || typeof a.profile !== "string" || a.profile.length === 0 || a.profile.length > 128 ||
			/[\s\u0000-\u001f\u007f-\u009f]/u.test(a.profile) || !isCaptainGrantUnicode(a.profile) ||
			typeof a.url !== "string" || !isCaptainGrantUnicode(a.url) ||
			typeof a.form_digest !== "string" || !/^[0-9a-f]{64}$/.test(a.form_digest)) return false;
		const url = new URL(a.url);
		if ((url.protocol !== "http:" && url.protocol !== "https:") || url.username || url.password ||
			a.url !== `${url.origin}${url.pathname}`) return false;
		const target = object(a.target, ["selector", "frame_path"]);
		if (!selector(target.selector) || !Array.isArray(target.frame_path) || target.frame_path.length > 32) return false;
		// Reject sparse arrays, accessors, symbols and additional array properties before reading entries.
		captainGrantJcs(target.frame_path);
		return target.frame_path.every(selector);
	} catch {
		return false;
	}
}

/** Hash the full canonical action, including its tool discriminator, without normalizing signed bytes. */
export function captainGrantActionDigest(kind: CaptainGrantActionKind, action: CaptainGrantAction): string {
	need(isCaptainGrantAction(kind, action));
	return captainGrantHash(action);
}

/** Digest a plain field-to-value readback map using the same strict integer-only JCS. */
export function captainBrowserFormDigest(fields: Readonly<Record<string, unknown>>): string {
	need(fields !== null && typeof fields === "object" && !Array.isArray(fields));
	need(Object.getPrototypeOf(fields) === Object.prototype || Object.getPrototypeOf(fields) === null);
	return captainGrantHash(fields);
}

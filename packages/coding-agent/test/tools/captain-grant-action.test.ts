import { describe, expect, it } from "bun:test";
import { createHash } from "node:crypto";
import {
	CAPTAIN_GRANT_KIND_POLICY,
	type CaptainBrowserSubmitAction,
	type CaptainShellAction,
	captainBrowserFormDigest,
	captainGrantActionDigest,
	captainGrantHash,
	captainGrantJcs,
	isCaptainGrantAction,
	isCaptainGrantUnicode,
} from "../../src/tools/captain-grant-action";

const shell: CaptainShellAction = { tool: "shell", command: "printf 'café 😀\\n'\n", cwd: "/srv/project" };
const browser: CaptainBrowserSubmitAction = {
	tool: "browser.submit",
	profile: "trust-class:work",
	url: "https://example.com/submit",
	form_digest: captainBrowserFormDigest({ title: "Hello", enabled: true }),
	target: { selector: "form button[type=submit]", frame_path: [] },
};

describe("captain grant actions", () => {
	it("registers exact per-kind policy", () => {
		expect(CAPTAIN_GRANT_KIND_POLICY).toEqual({
			shell: { maxAgeSeconds: 900, minTier: 1 },
			"browser.submit": { maxAgeSeconds: 600, minTier: 2 },
		});
	});

	it("accepts canonical shell and browser actions", () => {
		expect(isCaptainGrantAction("shell", shell)).toBe(true);
		expect(isCaptainGrantAction("shell", { ...shell, cwd: "/" })).toBe(true);
		expect(isCaptainGrantAction("browser.submit", browser)).toBe(true);
		expect(isCaptainGrantAction("browser.submit", {
			...browser, url: "http://localhost:8080/", target: { selector: "#提交", frame_path: ["iframe[name=checkout]"] },
		})).toBe(true);
	});

	it("rejects kind confusion, extra keys and mixed shapes", () => {
		expect(isCaptainGrantAction("shell", browser)).toBe(false);
		expect(isCaptainGrantAction("browser.submit", shell)).toBe(false);
		expect(() => captainGrantActionDigest("shell", browser)).toThrow();
		expect(() => captainGrantActionDigest("browser.submit", shell)).toThrow();
		for (const action of [{ ...shell, profile: "work" }, { ...shell, tool: "browser.submit" }, { tool: "shell", command: "x" }]) {
			expect(isCaptainGrantAction("shell", action)).toBe(false);
		}
		for (const action of [{ ...browser, command: "x" }, { ...browser, tool: "shell" }, { ...browser, target: { ...browser.target, extra: true } }]) {
			expect(isCaptainGrantAction("browser.submit", action)).toBe(false);
		}
	});

	it("validates opaque profiles without normalization", () => {
		for (const profile of ["", "x".repeat(129), "work profile", "work\n", "\0", "\u007f", "\u0085", "\ud800"]) {
			expect(isCaptainGrantAction("browser.submit", { ...browser, profile })).toBe(false);
		}
	});

	it("requires the exact canonical HTTP origin and path only", () => {
		for (const url of [
			"https://example.com", "HTTPS://example.com/submit", "https://EXAMPLE.com/submit",
			"https://example.com:443/submit", "https://example.com/a/../submit",
			"https://example.com/submit?", "https://example.com/submit#", "https://example.com/submit?q=x",
			"https://example.com/submit#x", "https://user:pass@example.com/submit", "https://@example.com/submit",
			"file:///submit", "/submit", " https://example.com/submit", "https://example.com/has space", "https://example.com/\ud800",
		]) expect(isCaptainGrantAction("browser.submit", { ...browser, url })).toBe(false);
	});

	it("requires literal selectors, bounded frame paths and lowercase digests", () => {
		for (const selector of ["", "x".repeat(4097), "a\0b", "\ud800"]) {
			expect(isCaptainGrantAction("browser.submit", { ...browser, target: { selector, frame_path: [] } })).toBe(false);
			expect(isCaptainGrantAction("browser.submit", { ...browser, target: { selector: "button", frame_path: [selector] } })).toBe(false);
		}
		for (const frame_path of [Array(1), Array(33).fill("iframe"), "iframe", [null]]) {
			expect(isCaptainGrantAction("browser.submit", { ...browser, target: { selector: "button", frame_path } })).toBe(false);
		}
		for (const form_digest of ["", "a".repeat(63), "a".repeat(65), "A".repeat(64), "g".repeat(64), null]) {
			expect(isCaptainGrantAction("browser.submit", { ...browser, form_digest })).toBe(false);
		}
	});

	it("preserves shell bytes and Unicode without command or path normalization", () => {
		expect(captainGrantActionDigest("shell", shell)).toBe(createHash("sha256").update(captainGrantJcs(shell)).digest("hex"));
		expect(captainGrantActionDigest("shell", { ...shell, command: shell.command.trim() })).not.toBe(captainGrantActionDigest("shell", shell));
		for (const command of ["", "x".repeat((1 << 20) + 1), "a\0b", "\ud800", "\udc00"]) {
			expect(isCaptainGrantAction("shell", { ...shell, command })).toBe(false);
		}
		for (const cwd of ["relative", "/a/", "/a//b", "/a/./b", "/a/../b", "/a\0", "/\ud800", `/${"a".repeat(4096)}`]) {
			expect(isCaptainGrantAction("shell", { ...shell, cwd })).toBe(false);
		}
		expect(isCaptainGrantUnicode("😀")).toBe(true);
		expect(isCaptainGrantUnicode("\ud800")).toBe(false);
	});

	it("includes the tool discriminator in canonical action digests", () => {
		expect(captainGrantActionDigest("shell", shell)).toBe(captainGrantHash(shell));
		expect(captainGrantActionDigest("browser.submit", browser)).toBe(captainGrantHash(browser));
		expect(captainGrantHash({ ...shell, tool: "browser.submit" })).not.toBe(captainGrantHash(shell));
		expect(captainGrantHash({ ...browser, tool: "shell" })).not.toBe(captainGrantHash(browser));
	});

	it("digests plain form maps deterministically with strict JSON", () => {
		expect(captainBrowserFormDigest({ b: [1, true, null], a: "é" })).toBe(captainBrowserFormDigest({ a: "é", b: [1, true, null] }));
		expect(captainBrowserFormDigest({ a: 1 })).not.toBe(captainBrowserFormDigest({ a: 2 }));
		expect(captainBrowserFormDigest(Object.assign(Object.create(null), { a: 1 }))).toBe(captainBrowserFormDigest({ a: 1 }));
		for (const value of [[], new Date(), null, "fields"]) {
			expect(() => captainBrowserFormDigest(value as unknown as Record<string, unknown>)).toThrow();
		}
	});

	it("rejects malformed JSON values without evaluating accessors", () => {
		const accessor = Object.defineProperty({}, "x", { enumerable: true, get() { throw new Error("getter evaluated"); } });
		const hidden = Object.defineProperty({}, "x", { value: 1 });
		const symbolic = { [Symbol("x")]: 1 };
		const arrayAccessor = Object.defineProperty([1], "0", { get() { throw new Error("getter evaluated"); } });
		const extraArray = Object.assign([1], { extra: true });
		for (const value of [undefined, NaN, Infinity, 1.5, Number.MAX_SAFE_INTEGER + 1, 1n, () => 1,
			Symbol("x"), new Date(), Array(1), accessor, hidden, symbolic, arrayAccessor, extraArray, "\ud800", { "\udc00": 1 }]) {
			expect(() => captainGrantJcs(value)).toThrow();
			expect(() => captainBrowserFormDigest({ field: value })).toThrow();
		}
		const cycle: Record<string, unknown> = {};
		cycle.self = cycle;
		expect(() => captainGrantJcs(cycle)).toThrow();
		expect(isCaptainGrantAction("shell", Object.defineProperty({ ...shell }, "command", { get() { throw new Error("getter evaluated"); } }))).toBe(false);
		expect(captainGrantJcs({ "\ue000": 1, "😀": 2, z: -0 })).toBe('{"z":0,"😀":2,"":1}');
	});
});

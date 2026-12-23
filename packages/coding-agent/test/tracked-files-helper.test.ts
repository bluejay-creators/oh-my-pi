import { describe, expect, it } from "bun:test";
import * as os from "node:os";
import * as path from "node:path";
import { untrackedHomeReason } from "./helpers/tracked-files";

describe("untrackedHomeReason", () => {
	it("accepts an ordinary home, including one whose name only looks like a temp or cache directory", () => {
		for (const home of ["/home/ci", "/home/tmp", "/tmpfoo/u", "/home/u/.cached"]) {
			expect(untrackedHomeReason(home)).toBeUndefined();
		}
	});

	it("names the temp or cache directory that hides a home from change tracking", () => {
		expect(untrackedHomeReason(path.join(os.tmpdir(), "fake-home"))).toContain("temp directory");
		expect(untrackedHomeReason("/home/u/.cache/fake-home")).toContain(".cache");
	});
});

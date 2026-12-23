import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

function within(root: string, dir: string): boolean {
	return dir === root || dir.startsWith(root.endsWith(path.sep) ? root : root + path.sep);
}

function realPath(dir: string): string {
	try {
		return fs.realpathSync(dir);
	} catch {
		return path.resolve(dir);
	}
}

/** Why change tracking ignores files under `home`, or `undefined` when it reports them. */
export function untrackedHomeReason(home: string): string | undefined {
	const temps = process.platform === "win32" ? [os.tmpdir()] : [os.tmpdir(), "/tmp", "/var/tmp"];
	const spellings = [path.resolve(home), realPath(home)];
	for (const dir of spellings) {
		const temp = temps.find(root => within(path.resolve(root), dir) || within(realPath(root), dir));
		if (temp) return `it is inside the temp directory ${temp}`;
		if (dir.split(path.sep).includes(".cache")) return "it is inside a .cache directory";
	}
	return undefined;
}

/**
 * A disposable workspace prefix outside system temp, where automatic change tracking is enabled.
 * Tracking never reports files in a temp or `.cache` directory, so a test waiting for a report there
 * would only time out: a HOME in one fails here instead, with the reason.
 */
export function trackedFilesPrefix(name: string): string {
	const home = os.homedir();
	const reason = untrackedHomeReason(home);
	if (reason) {
		throw new Error(
			`Change-tracking tests need a HOME whose files are tracked, but HOME=${home} is not: ${reason}. Point HOME at an ordinary directory.`,
		);
	}
	return path.join(home, `.${name}`);
}

import * as fs from "node:fs";
import * as path from "node:path";

/** Pin execution to root-owned immutable store objects, never a mutable activation link. */
export function resolveImmutableCmdcheckFile(candidate: unknown, executable: boolean): string | undefined {
	if (typeof candidate !== "string" || !candidate.startsWith("/nix/store/") || !path.isAbsolute(candidate)) return undefined;
	try {
		const physical = fs.realpathSync(candidate);
		if (!physical.startsWith("/nix/store/")) return undefined;
		const file = fs.statSync(physical);
		if (!file.isFile() || file.uid !== 0 || (file.mode & 0o222) !== 0) return undefined;
		fs.accessSync(physical, executable ? fs.constants.R_OK | fs.constants.X_OK : fs.constants.R_OK);
		for (let directory = path.dirname(physical); ; directory = path.dirname(directory)) {
			const stat = fs.statSync(directory);
			if (!stat.isDirectory() || stat.uid !== 0) return undefined;
			try {
				fs.accessSync(directory, fs.constants.W_OK);
				return undefined;
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code !== "EACCES" &&
					(error as NodeJS.ErrnoException).code !== "EROFS") return undefined;
			}
			if (directory === path.dirname(directory)) break;
		}
		return physical;
	} catch {
		return undefined;
	}
}

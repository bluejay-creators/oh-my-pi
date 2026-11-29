import * as fsSync from "node:fs";
import * as fs from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";
import * as path from "node:path";
import { withFileLock } from "@oh-my-pi/pi-utils/file-lock";
import type { TrustedBashProjectExceptions } from "./settings";

const { constants, realpathSync } = fsSync;

export type BashProjectExceptionMatch =
	| { kind: "literal" }
	| { kind: "personal-pinned-pr"; operation: "merge" | "ready"; pr: string; repo: string; sha: string | null };

type PersonalPinnedPrMatch = Extract<BashProjectExceptionMatch, { kind: "personal-pinned-pr" }>;

const MERGE_COMMAND = /^ghx run personal -- pr merge ([1-9][0-9]*) --repo (bluejay-creators\/[A-Za-z0-9_.-]{1,100}) --merge --match-head-commit ([A-Fa-f0-9]{40})$/;
const READY_COMMAND = /^ghx run personal -- pr ready ([1-9][0-9]*) --repo (bluejay-creators\/[A-Za-z0-9_.-]{1,100})$/;
// Deliberately a small literal-word language, not shell parsing or glob matching.
const LITERAL_COMMAND = /^[A-Za-z0-9_./:@%+,-]+(?: [A-Za-z0-9_./:@%+=,-]+)*$/;
const SHELL_RESERVED_WORDS: Record<string, true> = {
	if: true, then: true, else: true, elif: true, fi: true, case: true, esac: true, for: true, select: true,
	while: true, until: true, do: true, done: true, in: true, function: true, time: true, coproc: true,
};

function matchPersonalPinnedPr(command: string): PersonalPinnedPrMatch | undefined {
	const merge = MERGE_COMMAND.exec(command);
	const ready = merge ? null : READY_COMMAND.exec(command);
	const match = merge ?? ready;
	// `$` also matches before a final newline in JavaScript; require the entire raw input.
	if (!match || match[0] !== command || /^\.+$/.test(match[2].slice("bluejay-creators/".length))) return undefined;
	return {
		kind: "personal-pinned-pr",
		operation: merge ? "merge" : "ready",
		pr: match[1],
		repo: match[2],
		sha: merge ? merge[3] : null,
	};
}

/** Classifies only: matching never writes a spend record or runs a command. */
export function matchBashProjectException(
	command: string,
	policy: TrustedBashProjectExceptions,
	sessionCwd: string,
): BashProjectExceptionMatch | undefined {
	try {
		if (realpathSync(sessionCwd) !== policy.projectDirectory) return undefined;
	} catch {
		return undefined;
	}
	const typedMatch = matchPersonalPinnedPr(command);
	if (typedMatch && policy.rules.some(rule => rule.kind === "personal-pinned-pr")) return typedMatch;
	for (const rule of policy.rules) {
		if (rule.kind === "literal" && rule.command === command) {
			const literal = LITERAL_COMMAND.exec(command);
			if (literal?.[0] === command && !Object.hasOwn(SHELL_RESERVED_WORDS, command.split(" ", 1)[0])) {
				return { kind: "literal" };
			}
		}
	}
	return undefined;
}

const LEDGER_WRITES = new Map<string, Promise<void>>();
const PRIVATE_FILE_FLAGS = constants.O_RDWR | constants.O_APPEND | constants.O_NOFOLLOW | constants.O_NONBLOCK;

function assertPrivateFile(stat: fsSync.Stats, uid: number): void {
	if (!stat.isFile() || stat.uid !== uid || stat.nlink !== 1 || (stat.mode & 0o7777) !== 0o600) {
		throw new Error("Project exception ledger requires an owned, single-link regular file with mode 0600");
	}
}

async function assertSameFile(filePath: string, file: FileHandle, uid: number): Promise<fsSync.Stats> {
	const stat = await file.stat();
	assertPrivateFile(stat, uid);
	const named = await fs.lstat(filePath);
	if (named.isSymbolicLink() || named.dev !== stat.dev || named.ino !== stat.ino) {
		throw new Error("Project exception ledger file changed while opening");
	}
	return stat;
}

async function openPrivateFile(filePath: string, uid: number): Promise<FileHandle> {
	const file = await fs.open(filePath, PRIVATE_FILE_FLAGS | constants.O_CREAT, 0o600);
	try {
		await assertSameFile(filePath, file, uid);
		return file;
	} catch (error) {
		await file.close();
		throw error;
	}
}

async function openLedgerDirectory(ledgerPath: string, uid: number): Promise<FileHandle> {
	if (!path.isAbsolute(ledgerPath) || path.normalize(ledgerPath) !== ledgerPath || /[\x00-\x1f\x7f]/.test(ledgerPath)) {
		throw new Error("Project exception ledger requires a normalized absolute path");
	}
	const directory = path.dirname(ledgerPath);
	if (await fs.realpath(directory) !== directory) {
		throw new Error("Project exception ledger directory must not contain symlinks");
	}
	// An ancestor writable by another user can replace even an owner-private child.
	for (let ancestor = directory; ; ancestor = path.dirname(ancestor)) {
		const stat = await fs.lstat(ancestor);
		const trustedStickyRoot = stat.uid === 0 && (stat.mode & 0o1000) !== 0;
		if (!stat.isDirectory() || (stat.uid !== uid && stat.uid !== 0) || ((stat.mode & 0o022) !== 0 && !trustedStickyRoot)) {
			throw new Error("Project exception ledger has an unsafe directory ancestor");
		}
		if (path.dirname(ancestor) === ancestor) break;
	}
	const parent = await fs.open(directory, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_DIRECTORY);
	try {
		const stat = await parent.stat();
		if (!stat.isDirectory() || stat.uid !== uid || (stat.mode & 0o022) !== 0) {
			throw new Error("Project exception ledger directory must be owned and not writable by other users");
		}
		return parent;
	} catch (error) {
		await parent.close();
		throw error;
	}
}

async function appendLedgerRecord(ledgerPath: string, record: Buffer): Promise<void> {
	const uid = process.getuid?.();
	if (uid === undefined || !constants.O_NOFOLLOW || !constants.O_DIRECTORY) {
		throw new Error("Project exception ledger requires POSIX file ownership and no-follow support");
	}
	const directory = await openLedgerDirectory(ledgerPath, uid);
	try {
		// Harden the shared utility's persistent sidecar before it opens it for locking.
		const lockPath = `${ledgerPath}.lock`;
		const lockFile = await openPrivateFile(lockPath, uid);
		try {
			await withFileLock(ledgerPath, async () => {
				await assertSameFile(lockPath, lockFile, uid);
				const file = await openPrivateFile(ledgerPath, uid);
				try {
					const stat = await assertSameFile(ledgerPath, file, uid);
					if (stat.size > 0) {
						const tail = Buffer.allocUnsafe(1);
						const read = await file.read(tail, 0, 1, stat.size - 1);
						if (read.bytesRead !== 1 || tail[0] !== 10) {
							throw new Error("Project exception ledger has an incomplete prior record");
						}
					}
					// A short write is a failure, never a retry that could split one record.
					const written = await file.write(record);
					if (written.bytesWritten !== record.length) throw new Error("Project exception ledger write was incomplete");
					await file.sync();
					await assertSameFile(ledgerPath, file, uid);
					await directory.sync();
				} finally {
					await file.close();
				}
			});
		} finally {
			await lockFile.close();
		}
	} finally {
		await directory.close();
	}
}

/** Must succeed immediately before spending the typed exception; failures propagate to the caller. */
export async function appendBashProjectExceptionLedger(
	policy: TrustedBashProjectExceptions,
	match: PersonalPinnedPrMatch,
	sessionId: string,
): Promise<void> {
	const ledgerPath = policy.ledgerPath;
	// Project exactly these fields, even if callers supply objects carrying additional metadata.
	const record = Buffer.from(`${JSON.stringify({
		operation: match.operation,
		pr: match.pr,
		repo: match.repo,
		sha: match.sha,
		sessionId,
		timestamp: new Date().toISOString(),
	})}\n`);
	const run = (LEDGER_WRITES.get(ledgerPath) ?? Promise.resolve()).then(() => appendLedgerRecord(ledgerPath, record));
	const guarded = run.catch(() => undefined);
	LEDGER_WRITES.set(ledgerPath, guarded);
	try {
		await run;
	} finally {
		if (LEDGER_WRITES.get(ledgerPath) === guarded) LEDGER_WRITES.delete(ledgerPath);
	}
}

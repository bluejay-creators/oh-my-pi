import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
	appendBashProjectExceptionLedger,
	type BashProjectExceptionMatch,
	matchBashProjectException,
} from "../../src/exec/project-exceptions";
import type { TrustedBashProjectExceptions } from "../../src/exec/settings";

const SHA = "0123456789abcdef0123456789abcdef01234567";
const REPO = "bluejay-creators/project_1.test-name";
const MERGE = `ghx run personal -- pr merge 123 --repo ${REPO} --merge --match-head-commit ${SHA}`;
const READY = `ghx run personal -- pr ready 123 --repo ${REPO}`;

type PersonalMatch = Extract<BashProjectExceptionMatch, { kind: "personal-pinned-pr" }>;

function personalMatch(operation: "merge" | "ready" = "merge"): PersonalMatch {
	return { kind: "personal-pinned-pr", operation, pr: "123", repo: REPO, sha: operation === "merge" ? SHA : null };
}

let root: string;
let policy: TrustedBashProjectExceptions;

beforeEach(() => {
	root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "omp-project-exceptions-")));
	const projectDirectory = path.join(root, "project");
	const ledgerDirectory = path.join(root, "ledger");
	fs.mkdirSync(projectDirectory, { mode: 0o700 });
	fs.mkdirSync(ledgerDirectory, { mode: 0o700 });
	policy = {
		projectDirectory,
		ledgerPath: path.join(ledgerDirectory, "spend.jsonl"),
		rules: [{ kind: "personal-pinned-pr" }],
	};
});

afterEach(() => {
	fs.rmSync(root, { recursive: true, force: true });
});

describe("matchBashProjectException", () => {
	it("matches only the canonical pinned merge and SHA-less ready forms", () => {
		expect(matchBashProjectException(MERGE, policy, policy.projectDirectory)).toEqual(personalMatch());
		expect(matchBashProjectException(READY, policy, policy.projectDirectory)).toEqual(personalMatch("ready"));
		expect(matchBashProjectException(MERGE.replace(SHA, SHA.toUpperCase()), policy, policy.projectDirectory)).toEqual({
			...personalMatch(), sha: SHA.toUpperCase(),
		});
		for (const pr of ["1", "9007199254740993", "99999999999999999999999999999999999999"]) {
			expect(matchBashProjectException(MERGE.replace("merge 123", `merge ${pr}`), policy, policy.projectDirectory)?.kind).toBe("personal-pinned-pr");
		}
		for (const repo of ["a", ".github", "a".repeat(100), "Repo-name_2.0"]) {
			expect(matchBashProjectException(READY.replace(REPO, `bluejay-creators/${repo}`), policy, policy.projectDirectory)?.kind).toBe("personal-pinned-pr");
		}
	});

	it("compares canonical session directories exactly, not prefixes or descendants", () => {
		const child = path.join(policy.projectDirectory, "child");
		const sibling = `${policy.projectDirectory}-other`;
		fs.mkdirSync(child);
		fs.mkdirSync(sibling);
		for (const cwd of [root, child, sibling, path.join(root, "missing")]) {
			expect(matchBashProjectException(MERGE, policy, cwd)).toBeUndefined();
		}
		expect(matchBashProjectException(MERGE, policy, `${policy.projectDirectory}/child/..`)).toEqual(personalMatch());
	});

	it.skipIf(process.platform === "win32")("accepts a session-directory alias only when its realpath is the trusted directory", () => {
		const alias = path.join(root, "alias");
		fs.symlinkSync(policy.projectDirectory, alias);
		expect(matchBashProjectException(MERGE, policy, alias)).toEqual(personalMatch());
		expect(matchBashProjectException(MERGE, { ...policy, projectDirectory: alias }, alias)).toBeUndefined();
	});

	it("does not infer typed permission from a literal rule or an empty policy", () => {
		expect(matchBashProjectException(MERGE, { ...policy, rules: [] }, policy.projectDirectory)).toBeUndefined();
		expect(matchBashProjectException(MERGE, { ...policy, rules: [{ kind: "literal", command: MERGE }] }, policy.projectDirectory)).toEqual({ kind: "literal" });
		expect(fs.existsSync(policy.ledgerPath)).toBe(false);
		expect(fs.existsSync(`${policy.ledgerPath}.lock`)).toBe(false);
	});

	const forbiddenTransforms: Array<[string, (command: string) => string]> = [
		["leading space", command => ` ${command}`],
		["trailing space", command => `${command} `],
		["double space", command => command.replace("ghx run", "ghx  run")],
		["tab", command => command.replace("ghx run", "ghx\trun")],
		["newline", command => `${command}\n`],
		["CRLF", command => `${command}\r\n`],
		["embedded newline", command => command.replace("ghx run", "ghx\nrun")],
		["nonbreaking space", command => command.replace("ghx run", "ghx\u00a0run")],
		["NUL", command => `${command}\0`],
		["assignment", command => `TOKEN=secret ${command}`],
		["env wrapper", command => `env ${command}`],
		["command wrapper", command => `command ${command}`],
		["sudo wrapper", command => `sudo ${command}`],
		["shell wrapper", command => `bash -c '${command}'`],
		["subshell", command => `(${command})`],
		["brace group", command => `{ ${command}; }`],
		["executable path", command => command.replace("ghx", "/usr/bin/ghx")],
		["quoted executable", command => command.replace("ghx", "'ghx'")],
		["quoted profile", command => command.replace("personal", '"personal"')],
		["quoted repo", command => command.replace(REPO, `'${REPO}'`)],
		["escaped executable", command => command.replace("ghx", "g\\hx")],
		["line continuation", command => command.replace("ghx run", "ghx\\\n run")],
		["semicolon", command => `${command}; true`],
		["AND chain", command => `${command} && true`],
		["OR chain", command => `${command} || true`],
		["pipeline", command => `${command} | cat`],
		["background", command => `${command} &`],
		["redirect", command => `${command} > result`],
		["stderr redirect", command => `${command} 2>/dev/null`],
		["input redirect", command => `${command} < input`],
		["here string", command => `${command} <<< input`],
		["comment", command => `${command} # approved`],
		["extra flag", command => `${command} --admin`],
		["extra argument", command => `${command} extra`],
		["different profile", command => command.replace("personal", "work")],
		["different executable", command => command.replace("ghx", "gh")],
		["missing separator", command => command.replace("personal --", "personal")],
		["repo equals flag", command => command.replace("--repo ", "--repo=")],
		["variable", command => command.replace("123", "$PR")],
		["parameter expansion", command => command.replace("123", "${PR:-123}")],
		["command substitution", command => command.replace("123", "$(printf 123)")],
		["backtick substitution", command => command.replace("123", "`printf 123`")],
		["arithmetic expansion", command => command.replace("123", "$((123))")],
		["process substitution", command => `${command} <(true)`],
		["glob", command => command.replace(REPO, "bluejay-creators/*")],
		["brace expansion", command => command.replace(REPO, "bluejay-creators/{a,b}")],
		["tilde expansion", command => command.replace(REPO, "~user/repo")],
	];

	for (const [name, transform] of forbiddenTransforms) {
		it(`rejects ${name} in both typed forms`, () => {
			for (const command of [MERGE, READY]) {
				expect(matchBashProjectException(transform(command), policy, policy.projectDirectory)).toBeUndefined();
			}
		});
	}

	it("rejects noncanonical PR numbers, owners, repository names, and SHA values", () => {
		for (const pr of ["0", "00", "01", "-1", "+1", "1.0", "1e2", "0x1", "１２３", "https://github.com/a/b/pull/123"]) {
			for (const command of [MERGE, READY]) {
				expect(matchBashProjectException(command.replace("123", pr), policy, policy.projectDirectory)).toBeUndefined();
			}
		}
		for (const repo of [
			"other/project", "Bluejay-creators/project", "bluejay-creators-evil/project", "bluejay-creators/", "bluejay-creators/.",
			"bluejay-creators/..", "bluejay-creators/...", "bluejay-creators/a/b", "bluejay-creators/a b", "bluejay-creators/a%2fb",
			"bluejay-creators/é", "bluejay-creators/[ab]", `bluejay-creators/${"a".repeat(101)}`,
		]) {
			for (const command of [MERGE, READY]) {
				expect(matchBashProjectException(command.replace(REPO, repo), policy, policy.projectDirectory)).toBeUndefined();
			}
		}
		for (const sha of ["", "a".repeat(39), "a".repeat(41), "g".repeat(40), `${SHA.slice(0, 39)}-`, "HEAD", "$SHA", `"${SHA}"`]) {
			expect(matchBashProjectException(MERGE.replace(SHA, sha), policy, policy.projectDirectory)).toBeUndefined();
		}
		for (const command of [
			MERGE.replace(` --match-head-commit ${SHA}`, ""), MERGE.replace("--merge", "--squash"), MERGE.replace("--merge", "--rebase"),
			MERGE.replace("--merge --match-head-commit", "--match-head-commit"), `${READY} --match-head-commit ${SHA}`,
			`${READY} --merge`, MERGE.replace(`--merge --match-head-commit ${SHA}`, `--match-head-commit ${SHA} --merge`),
		]) {
			expect(matchBashProjectException(command, policy, policy.projectDirectory)).toBeUndefined();
		}
	});

	it("matches literals exactly without glob semantics or shell syntax", () => {
		const literalPolicy: TrustedBashProjectExceptions = { ...policy, rules: [{ kind: "literal", command: "git status --short" }] };
		expect(matchBashProjectException("git status --short", literalPolicy, policy.projectDirectory)).toEqual({ kind: "literal" });
		for (const command of ["git status", "git status --short extra", "git  status --short", "git status --short\n"]) {
			expect(matchBashProjectException(command, literalPolicy, policy.projectDirectory)).toBeUndefined();
		}
		for (const command of [
			"git *", "git status; true", "git status && true", "git status | cat", "git status > out", "X=1 git status",
			"git 'status'", 'git "status"', "git \\status", "git $ARG", "git $(true)", "git `true`", "git ${ARG}",
			"git ~", "git {a,b}", "git [ab]", "git status # comment", "git status\n", "if true", "for x in y", "time git status", "",
		]) {
			expect(matchBashProjectException(command, { ...policy, rules: [{ kind: "literal", command }] }, policy.projectDirectory)).toBeUndefined();
		}
	});
});

describe.skipIf(process.platform === "win32")("appendBashProjectExceptionLedger", () => {
	it("writes private JSONL containing only the spend metadata for merge and ready", async () => {
		const privateMatch = { ...personalMatch(), command: "RAW_COMMAND_SECRET", env: { TOKEN: "ENV_SECRET" } };
		await appendBashProjectExceptionLedger(policy, privateMatch, "session-1");
		await appendBashProjectExceptionLedger(policy, personalMatch("ready"), "session-2\nquoted");
		const content = fs.readFileSync(policy.ledgerPath, "utf8");
		const lines = content.trimEnd().split("\n");
		expect(lines).toHaveLength(2);
		expect(content.endsWith("\n")).toBe(true);
		expect(content).not.toContain("RAW_COMMAND_SECRET");
		expect(content).not.toContain("ENV_SECRET");
		expect(content).not.toContain("ghx");
		for (const [index, line] of lines.entries()) {
			const record = JSON.parse(line) as Record<string, unknown>;
			expect(Object.keys(record).sort()).toEqual(["operation", "pr", "repo", "sessionId", "sha", "timestamp"]);
			expect(record).toMatchObject({
				operation: index === 0 ? "merge" : "ready", pr: "123", repo: REPO, sha: index === 0 ? SHA : null,
				sessionId: index === 0 ? "session-1" : "session-2\nquoted",
			});
			if (typeof record.timestamp !== "string") throw new Error("Ledger timestamp must be a string");
			expect(new Date(record.timestamp).toISOString()).toBe(record.timestamp);
		}
		for (const filePath of [policy.ledgerPath, `${policy.ledgerPath}.lock`]) {
			const stat = fs.lstatSync(filePath);
			expect(stat.isFile()).toBe(true);
			expect(stat.uid).toBe(process.getuid!());
			expect(stat.mode & 0o7777).toBe(0o600);
			expect(stat.nlink).toBe(1);
		}
	});

	it("serializes concurrent appends without lost or interleaved records", async () => {
		await Promise.all(Array.from({ length: 24 }, (_, index) => appendBashProjectExceptionLedger(policy, personalMatch(), `session-${index}`)));
		const records = fs.readFileSync(policy.ledgerPath, "utf8").trimEnd().split("\n").map(line => JSON.parse(line) as Record<string, unknown>);
		expect(records).toHaveLength(24);
		expect(records.map(record => record.sessionId).sort()).toEqual(Array.from({ length: 24 }, (_, index) => `session-${index}`).sort());
		expect(records.every(record => record.operation === "merge" && record.sha === SHA)).toBe(true);
	});

	it("appends complete records across concurrent processes", async () => {
		const modulePath = path.resolve(import.meta.dir, "../../src/exec/project-exceptions.ts");
		const workers = ["worker-a", "worker-b"].map(sessionId => Bun.spawn([
			process.execPath, "--eval",
			`import { appendBashProjectExceptionLedger } from ${JSON.stringify(modulePath)};
			const policy = ${JSON.stringify(policy)};
			const match = ${JSON.stringify(personalMatch())};
			await Promise.all(Array.from({length: 4}, (_, index) =>
				appendBashProjectExceptionLedger(policy, match, ${JSON.stringify(sessionId)} + "-" + index)));`,
		], { stdout: "pipe", stderr: "pipe" }));
		for (const worker of workers) {
			const stderr = await new Response(worker.stderr).text();
			if (await worker.exited !== 0) throw new Error(stderr);
		}
		const records = fs.readFileSync(policy.ledgerPath, "utf8").trimEnd().split("\n").map(line => JSON.parse(line) as Record<string, unknown>);
		expect(records.map(record => record.sessionId).sort()).toEqual([
			"worker-a-0", "worker-a-1", "worker-a-2", "worker-a-3",
			"worker-b-0", "worker-b-1", "worker-b-2", "worker-b-3",
		]);
	});

	it("rejects a ledger symlink and a dangling symlink without touching their targets", async () => {
		const target = path.join(root, "target");
		fs.writeFileSync(target, "untouched\n", { mode: 0o600 });
		fs.symlinkSync(target, policy.ledgerPath);
		await expect(appendBashProjectExceptionLedger(policy, personalMatch(), "session")).rejects.toThrow();
		expect(fs.readFileSync(target, "utf8")).toBe("untouched\n");
		fs.unlinkSync(policy.ledgerPath);
		fs.symlinkSync(path.join(root, "missing-target"), policy.ledgerPath);
		await expect(appendBashProjectExceptionLedger(policy, personalMatch(), "session")).rejects.toThrow();
		expect(fs.existsSync(path.join(root, "missing-target"))).toBe(false);
	});

	it("rejects symlinked parent directories and unsafe writable ancestors", async () => {
		const alias = path.join(root, "alias");
		fs.symlinkSync(path.dirname(policy.ledgerPath), alias);
		await expect(appendBashProjectExceptionLedger({ ...policy, ledgerPath: path.join(alias, "spend.jsonl") }, personalMatch(), "session")).rejects.toThrow();
		const shared = path.join(root, "shared");
		const privateChild = path.join(shared, "private");
		fs.mkdirSync(shared);
		fs.chmodSync(shared, 0o777);
		fs.mkdirSync(privateChild, { mode: 0o700 });
		await expect(appendBashProjectExceptionLedger({ ...policy, ledgerPath: path.join(privateChild, "spend.jsonl") }, personalMatch(), "session")).rejects.toThrow();
		expect(fs.existsSync(policy.ledgerPath)).toBe(false);
	});

	it("rejects hard links, nonregular files, and nonprivate file modes", async () => {
		const target = path.join(root, "target");
		fs.writeFileSync(target, "untouched\n", { mode: 0o600 });
		fs.linkSync(target, policy.ledgerPath);
		await expect(appendBashProjectExceptionLedger(policy, personalMatch(), "session")).rejects.toThrow();
		expect(fs.readFileSync(target, "utf8")).toBe("untouched\n");
		fs.unlinkSync(policy.ledgerPath);
		fs.mkdirSync(policy.ledgerPath);
		await expect(appendBashProjectExceptionLedger(policy, personalMatch(), "session")).rejects.toThrow();
		fs.rmdirSync(policy.ledgerPath);
		for (const mode of [0o644, 0o660, 0o400, 0o1600]) {
			fs.writeFileSync(policy.ledgerPath, "", { mode: 0o600 });
			fs.chmodSync(policy.ledgerPath, mode);
			await expect(appendBashProjectExceptionLedger(policy, personalMatch(), "session")).rejects.toThrow();
			expect(fs.statSync(policy.ledgerPath).size).toBe(0);
			fs.unlinkSync(policy.ledgerPath);
		}
	});

	it("rejects unsafe lock sidecars before using the shared lock utility", async () => {
		const target = path.join(root, "target");
		const lockPath = `${policy.ledgerPath}.lock`;
		fs.writeFileSync(target, "untouched\n", { mode: 0o600 });
		fs.symlinkSync(target, lockPath);
		await expect(appendBashProjectExceptionLedger(policy, personalMatch(), "session")).rejects.toThrow();
		fs.unlinkSync(lockPath);
		fs.linkSync(target, lockPath);
		await expect(appendBashProjectExceptionLedger(policy, personalMatch(), "session")).rejects.toThrow();
		fs.unlinkSync(lockPath);
		fs.writeFileSync(lockPath, "", { mode: 0o644 });
		fs.chmodSync(lockPath, 0o644);
		await expect(appendBashProjectExceptionLedger(policy, personalMatch(), "session")).rejects.toThrow();
		expect(fs.readFileSync(target, "utf8")).toBe("untouched\n");
		expect(fs.existsSync(policy.ledgerPath)).toBe(false);
	});

	it("rejects relative, nonnormalized, and missing-parent paths", async () => {
		for (const ledgerPath of ["relative.jsonl", `${root}/ledger/../spend.jsonl`, path.join(root, "missing", "spend.jsonl"), `${policy.ledgerPath}\n`]) {
			await expect(appendBashProjectExceptionLedger({ ...policy, ledgerPath }, personalMatch(), "session")).rejects.toThrow();
		}
		expect(fs.existsSync(policy.ledgerPath)).toBe(false);
	});

	it("fails closed on an incomplete record and permits a later append after explicit repair", async () => {
		fs.writeFileSync(policy.ledgerPath, '{"incomplete":', { mode: 0o600 });
		await expect(appendBashProjectExceptionLedger(policy, personalMatch(), "session")).rejects.toThrow("incomplete prior record");
		expect(fs.readFileSync(policy.ledgerPath, "utf8")).toBe('{"incomplete":');
		fs.writeFileSync(policy.ledgerPath, "");
		await appendBashProjectExceptionLedger(policy, personalMatch(), "repaired");
		expect((JSON.parse(fs.readFileSync(policy.ledgerPath, "utf8")) as Record<string, unknown>).sessionId).toBe("repaired");
	});

	it.skipIf(process.getuid?.() !== 0)("rejects a foreign-owned ledger even when running as root", async () => {
		fs.writeFileSync(policy.ledgerPath, "", { mode: 0o600 });
		fs.chownSync(policy.ledgerPath, 1, 1);
		await expect(appendBashProjectExceptionLedger(policy, personalMatch(), "session")).rejects.toThrow();
		expect(fs.statSync(policy.ledgerPath).size).toBe(0);
	});
});

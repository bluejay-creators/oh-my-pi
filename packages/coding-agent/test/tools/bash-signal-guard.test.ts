/**
 * Every command here is inert text handed to the approval function. Nothing in this file runs a shell.
 */
import { describe, expect, it, spyOn } from "bun:test";
import { type ApprovalMode, requiresApproval, resolveApproval } from "@oh-my-pi/pi-coding-agent/tools/approval";
import { BashTool } from "@oh-my-pi/pi-coding-agent/tools/bash";
import { type SignalGuardRule, signalGuardRule } from "@oh-my-pi/pi-coding-agent/tools/bash-signal-guard";
import { Settings } from "../../src/config/settings";

const DENIED: Record<SignalGuardRule, string[]> = {
	"literal-target": [
		"kill $(ps -u me -o pid=)",
		"kill -9 `pgrep node`",
		"kill $PID",
		'kill "$PID"',
		"kill ${PIDS[@]}",
		"kill 1*",
		"kill {100..200}",
		"kill 123 $PID",
		"kill -s $SIG 123",
		"kill node",
		"kill 99999999999",
		"kill %$JOB",
		'k"il"l $PID',
		"\\kill $PID",
		// Absolute paths, launchers and builtin prefixes.
		"/bin/kill $PID",
		"command kill $PID",
		"builtin kill $PID",
		"exec kill $PID",
		"env FOO=1 kill $PID",
		"sudo -u root kill $PID",
		"sudo env X=1 /usr/bin/kill $PID",
		"timeout 5 nohup kill $PID",
		"SIG=9 kill $PID",
		// Any step of a chain, pipeline, group or control structure.
		"cd /tmp && kill $PID",
		"kill 123; kill $PID",
		"false || kill $PID",
		"sleep 1 & kill $P",
		"ps | kill $(cat)",
		"echo hi\nkill $PID",
		"( kill $PID )",
		"{ kill $PID; }",
		"! kill $PID",
		"if true; then kill $PID; fi",
		"for p in 1 2; do kill $p; done",
		'stop() { kill "$1"; }; stop 5',
		'echo "$(kill $PID)"',
		"cat <(kill $PID)",
		"kill $PID 2>/dev/null",
		"kill 123 > $(kill $PID)",
		"cat <<EOF\n$(kill $PID)\nEOF",
		// Nested shells and evaluated strings.
		"bash -c 'kill $PID'",
		'bash -c "kill $(ps -o pid=)"',
		'sh -c "cd /tmp && kill $PID"',
		"bash -o pipefail -lc 'ps | kill $1' _ 5",
		"true; bash -c 'cd /tmp && kill $PID'",
		"sudo bash -c 'kill $PID'",
		"bash -c \"sh -c 'kill \\$PID'\"",
		"eval 'kill $PID'",
		'eval "kill $PID"',
		"eval kill '$PID'",
		"trap 'kill $PID' EXIT",
		"true; trap 'kill $PID' EXIT INT",
		// A command name that expands to one.
		// Newlines and comments inside a nested script still separate its commands.
		'bash -c "\nsleep 1\nkill $(pgrep x)\n"',
		"cd /x && bash -c 'sleep 1\nkill $PID'",
		"bash -c 'sleep 1\nkill $PID' &",
		"bash -c 'sleep 1\nkill $PID' > log",
		"bash -c 'sleep 1\nkill $PID'",
		"true; bash -c '# stop it\nkill $PID'",
		'bash -c "# stop it\nkill $(pgrep x)"',
		"true; sudo sh -c 'sleep 1\nkill $PID'",
		"true; eval 'sleep 1\nkill $PID'",
		'eval "# stop it\nkill $(pgrep x)"',
		"true; trap 'sleep 1\nkill $PID' EXIT INT",
		'trap "# stop it\nkill $PID" EXIT',
		"true; find . -exec sh -c 'sleep 1\nkill $PID' \\;",
		"bash -c 'cd x; kill '\"$PID\"",
		// `command -v` exempts only the name it looks up.
		"true; bash -c 'command -v lsof && kill $(lsof -ti:3000)'",
		"bash -c 'command -v lsof && kill $(lsof -ti:3000)'",
		"command -v lsof && kill $(lsof -ti:3000)",
		"true; eval 'command -v lsof; kill $PID'",
		"parallel 'kill {}' ::: 1 2",
		// Of the variables, only an exact `$!` is accepted.
		"kill $!$X",
		"kill ${!X}",
		"kill $! $PID",
		"$(which kill) 123",
		"${K:-kill} 123",
		"find /proc -maxdepth 1 -exec kill {} \\;",
	],
	"process-group": [
		"kill 0",
		"kill 00",
		"kill -9 0",
		"kill -1",
		"kill -9 -1",
		"kill -- -1",
		"kill -- -4321",
		"kill -TERM -- -4321",
		"kill -TERM -4321",
		"kill -s TERM -4321",
		"kill --signal=TERM -4321",
		"kill -4321",
		"kill -4321 99",
		"kill 123 -9",
		"kill 123 0",
		"kill -0 -s KILL -1",
		"kill -$!",
		"kill -- -$!",
		"kill -9 -$!",
		"( kill -9 -1 )",
		"{ kill 0; }",
		"bash -c 'kill -9 -1'",
		"env -i /bin/kill -KILL -- -1",
	],
	"piped-target": [
		"pgrep node | xargs kill",
		"pgrep node | xargs -r -n 1 kill -9",
		"pgrep node | xargs -I {} kill {}",
		"pgrep node | xargs sudo kill",
		"cat pids | xargs /bin/kill -TERM",
		"ls | xargs pkill -x",
		"cat pids | parallel -j 4 kill",
	],
	"broad-name": [
		"pkill node",
		"pkill -f node",
		"pkill -u me",
		"pkill -U 1000",
		"pkill -x '.*'",
		"pkill -x .",
		"pkill -x $NAME",
		"pkill -x 'node|bash'",
		"pkill -x node bash",
		"pkill -xf node",
		"pkill -v -x node",
		"pkill -9 node",
		"/usr/bin/pkill node",
		"killall node",
		"killall -9 node",
		"killall -u me",
		"sudo killall node",
		"cd /tmp && pkill node",
		"bash -c 'pkill node'",
		"pkill -0 -9 -x node",
	],
	unparsed: [
		'kill "$(ps',
		"kill 123 )",
		"{ kill 123",
		"echo $(kill 123",
		"if true; then kill 123",
		"bash -c 'kill 123 )'",
		"sudo -s kill 123",
		"env -S 'kill $PID'",
	],
};

const ORDINARY = [
	"kill 123",
	"kill -9 123",
	"kill -1 123",
	"kill -TERM 123",
	"kill -SIGTERM 123",
	"kill -s TERM 123",
	"kill -sTERM 123",
	"kill -n 15 123",
	"kill --signal KILL 123",
	"kill -- 123",
	"kill -TERM -- 123",
	"kill 123 456 789",
	"kill %1",
	"kill %+ %server",
	// The shell's last background job is one PID, or nothing.
	"sleep 1 & kill $!",
	'kill -9 "$!"',
	"kill -TERM -- ${!}",
	"bash -c 'sleep 1 &\nkill $!'",
	"kill -l",
	"kill -l 15",
	"kill -L",
	"kill --help",
	"kill 123 2>/dev/null",
	"kill 123 >/dev/null 2>&1 || true",
	"kill 123 && sleep 1",
	"( kill 123 )",
	"{ kill 123; }",
	"/bin/kill 123",
	"sudo kill 123",
	"bash -c 'kill 123'",
	"true; bash -c 'kill 123 && echo done'",
	"trap 'kill 123' EXIT",
	"bash -c 'kill 123 && echo done' > log",
	"true; bash -c 'sleep 1\nkill 123\necho done'",
	'bash -c "kill 123; echo $X" "$Y"',
	"true; trap 'echo bye\nkill 123' EXIT",
	"true; trap 'kill 123' EXIT",
	// Signal 0 only checks.
	"kill -0 123",
	"kill -0 $PID",
	"kill -s 0 $PID",
	"kill -0 $(pgrep -f server)",
	"kill -0 -4321",
	"while kill -0 $PID 2>/dev/null; do sleep 1; done",
	"pgrep node | xargs kill -0",
	"pkill -0 node",
	"killall -0 node",
	// The one accepted name selector.
	"pkill -x node",
	"pkill -TERM -x node",
	"pkill --signal KILL --exact python3.12",
];

const DATA_ONLY = [
	"echo kill",
	"echo 'kill $PID'; ls",
	'echo "kill -9 -1" | cat',
	'git commit -m "kill $(x)"',
	"git commit -m 'fix; kill $PID'; git status",
	'MSG="a kill $PID b" ls; true',
	"grep kill",
	"grep -rn 'pkill -f' src | head",
	"rg 'kill \\$\\(' docs && true",
	"ls | xargs grep kill",
	"ls | xargs -n 1 echo kill $X",
	"bash -c 'echo hi' kill $PID",
	'bash -c "echo kill $PID"',
	"command -v kill",
	"true; command -v kill $X",
	"sudo command -v pkill",
	"true; bash -c 'command -v kill'",
	"true; bash -c 'echo a\necho kill $PID'",
	"true; bash -c 'ls\n# kill $PID'",
	"which pkill; type killall",
	"man kill",
	"cat killall.md $X",
	"./kill-server.sh $X",
	"tmux kill-session -t $X",
	"find . -name kill -exec cat {} \\;",
	"cat <<'EOF'\nkill $PID\nEOF",
	"cat <<EOF > notes.md\nkill $PID\nEOF",
	"true # kill $PID",
	'echo "unterminated kill $PID',
	"for f in kill pkill; do echo $f; done",
	'case $1 in kill) echo "$1";; esac',
];

const rule = (command: string) => signalGuardRule(command, () => "bash");

describe("signal guard rules", () => {
	for (const [expected, commands] of Object.entries(DENIED)) {
		it.each(commands)(`${expected}: %s`, command => {
			expect(rule(command)).toBe(expected as SignalGuardRule);
		});
	}
	it.each(ORDINARY)("leaves to ordinary approval: %s", command => {
		expect(rule(command)).toBeUndefined();
	});
	it.each(DATA_ONLY)("ignores text that only mentions it: %s", command => {
		expect(rule(command)).toBeUndefined();
	});
	it("holds for zsh and for a shell with no parser of its own", () => {
		for (const dialect of ["zsh", null] as const) {
			expect(signalGuardRule("kill $(ps -o pid=)", () => dialect)).toBe("literal-target");
			expect(signalGuardRule("kill (pgrep node)", () => dialect)).toBeDefined();
			expect(signalGuardRule("kill 123", () => dialect)).toBeUndefined();
		}
	});
});

describe("signal guard on unparseable text", () => {
	it("stays fast on long runs of backquotes", () => {
		const started = performance.now();
		signalGuardRule(`${"`".repeat(100_001)} "kill`, () => "bash");
		expect(performance.now() - started).toBeLessThan(1000);
	});
});

describe("signal guard at bash approval", () => {
	function bash(overrides: Record<string, unknown> = {}): BashTool {
		const settings = Settings.isolated(overrides);
		spyOn(settings, "getShellConfig").mockReturnValue({
			shell: "/bin/bash",
			args: ["-c"],
			env: {},
			prefix: undefined,
		});
		return new BashTool({ settings } as unknown as ConstructorParameters<typeof BashTool>[0]);
	}
	const MODES: ApprovalMode[] = ["yolo", "write", "always-ask", "always-ask-cached"];

	it.each(MODES)("denies in %s, naming the rule and the safe form", mode => {
		for (const [name, commands] of Object.entries(DENIED)) {
			for (const command of commands) {
				const resolved = resolveApproval(bash(), { command }, mode, {});
				expect({ command, policy: resolved.policy }).toEqual({ command, policy: "deny" });
				expect(resolved.reason).toContain(`signal guard (${name})`);
				expect(resolved.reason).toContain("kill <pid>");
				expect(() => requiresApproval(bash(), { command }, mode, {})).toThrow("signal guard");
			}
		}
	});

	it("outranks an allow pattern and a user allow", () => {
		const tool = bash({ "bash.patterns": [{ match: "kill *", approval: "allow" }] });
		expect(resolveApproval(tool, { command: "kill $PID" }, "yolo", { bash: "allow" }).policy).toBe("deny");
		expect(resolveApproval(tool, { command: "kill 123" }, "always-ask", {}).policy).toBe("allow");
	});

	it("keeps ordinary approval for everything else", () => {
		for (const command of [...ORDINARY, ...DATA_ONLY]) {
			expect({ command, policy: resolveApproval(bash(), { command }, "yolo", {}).policy }).toEqual({
				command,
				policy: "allow",
			});
			expect({ command, policy: resolveApproval(bash(), { command }, "always-ask", {}).policy }).toEqual({
				command,
				policy: "prompt",
			});
		}
	});
});

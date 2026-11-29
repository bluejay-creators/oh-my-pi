import * as fs from "node:fs";
import * as path from "node:path";
import { proveCmdcheckFeaturePush, type CmdcheckFeaturePushPlan } from "./bash-git-feature-push";
import { resolveTrustedApprovalExecutable } from "./bash-executable-trust";
import { resolveImmutableCmdcheckFile } from "./bash-cmdcheck-trust";
import { extractSimpleApprovalShellSegments, lexShellCommand } from "./shell-tokenize";

const DEFAULTS: Readonly<Record<string, string>> = {
	GIT_PAGER: "cat", GIT_EDITOR: "true", GIT_SEQUENCE_EDITOR: "true", GIT_TERMINAL_PROMPT: "0",
	PAGER: "cat", GH_PAGER: "cat", LESS: "FRX",
};

/** Bind a literal request to a pinned push in the exact controlled execution environment. */
export function checkCmdcheckFeaturePush(
	command: string, cwd: string, executable: string, env: Record<string, string>, allowedOwners: readonly string[],
	protectedBranches: readonly string[], pinnedGh: unknown,
): string | undefined {
	if (resolvePinnedFeaturePushExecutable(executable, "git") !== executable) return undefined;
	for (const [key, value] of Object.entries(env)) {
		if ((key.startsWith("GIT_") || Object.hasOwn(DEFAULTS, key)) && DEFAULTS[key] !== value) return undefined;
		if (["BASH_ENV", "ENV", "CDPATH", "SHELLOPTS", "BASHOPTS"].includes(key) || key.startsWith("BASH_FUNC_")) return undefined;
	}
	// A single simple projection alone is insufficient: the tokenizer can truncate a chain.
	if (lexShellCommand(command).some(token => token.kind === "separator" && !/^[ \t]*$/u.test(token.raw))) return undefined;
	const segments = extractSimpleApprovalShellSegments(command);
	if (segments?.length !== 1) return undefined;
	const argv = segments[0]!.argv;
	if ((argv[0] !== "git" && argv[0] !== executable) || argv[1] !== "push") return undefined;
	// The strict parser tolerates /dev/null redirects for other matcher routes; this route does not.
	if (lexShellCommand(command).some(token => token.kind === "word" && /[<>]/u.test(token.raw))) return undefined;
	const plan = proveCmdcheckFeaturePush({
		argv: ["git", ...argv.slice(1)], configArgv: argv, executable, searchPath: env.PATH,
		directory: cwd, configOverride: false, repositoryOverride: false, pathUncertain: false,
		unknown: false, environment: env,
	}, allowedOwners, protectedBranches);
	if (!plan) return undefined;
	const tools = resolveFeaturePushExecutionTools(env, cwd, pinnedGh);
	return tools && buildIsolatedFeaturePushCommand(plan, tools);
}

export interface FeaturePushExecutionTools {
	mktemp: string;
	rm: string;
	credentialHelper: string;
}

/** Policy pins are literal regular files, not symlink/PATH aliases to some other Nix executable. */
export function resolvePinnedFeaturePushExecutable(candidate: unknown, program: "git" | "gh"): string | undefined {
	if (typeof candidate !== "string" || !candidate.startsWith("/nix/store/") || path.basename(candidate) !== program) return undefined;
	try {
		if (!fs.lstatSync(candidate).isFile() || fs.realpathSync(candidate) !== candidate) return undefined;
		return resolveImmutableCmdcheckFile(candidate, true) === candidate ? candidate : undefined;
	} catch { return undefined; }
}

/** Only scratch utilities use the retained PATH. Git and gh are always immutable policy pins. */
export function resolveFeaturePushExecutionTools(env: Readonly<Record<string, string>>, cwd: string, pinnedGh: unknown): FeaturePushExecutionTools | undefined {
	const trusted = (name: string): string | undefined => {
		const selected = resolveTrustedApprovalExecutable(name, env.PATH, cwd, env.HOME ?? "");
		if (!selected) return undefined;
		try { return fs.realpathSync(selected); } catch { return undefined; }
	};
	const mktemp = trusted("mktemp");
	const rm = trusted("rm");
	if (!mktemp || !rm) return undefined;
	const helper = resolvePinnedFeaturePushExecutable(pinnedGh, "gh");
	if (!helper) return undefined;
	return { mktemp, rm, credentialHelper: helper };
}

/** Dispatch in an empty Git config view; the original repo contributes objects, never configuration. */
export function buildIsolatedFeaturePushCommand(plan: CmdcheckFeaturePushPlan, tools: FeaturePushExecutionTools): string {
	const quote = (arg: string) => `'${arg.replaceAll("'", "'\\''")}'`;
	const git = quote(plan.argv[0]!);
	const isolated = "GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null";
	const credential = ` '-c' ${quote("credential.helper=")} '-c' ${quote(`credential.helper=!${quote(tools.credentialHelper)} auth git-credential`)}`;
	const initialize = `${isolated} ${git} '-C' "$cmdcheck_git_dir" 'init' '--bare' '--template=' '--quiet' '.'`;
	const push = `${isolated} GIT_OBJECT_DIRECTORY=${quote(plan.objectDirectory)} ${git} '-C' "$cmdcheck_git_dir" '--git-dir=.'${credential} ${plan.argv.slice(1).map(quote).join(" ")}`;
	const commands = [initialize, push];
	const refspec = plan.argv.at(-1)!;
	const separator = refspec.indexOf(":");
	const oid = refspec.slice(0, separator);
	const tracking = `refs/remotes/origin/${refspec.slice(separator + 1 + "refs/heads/".length)}`;
	commands.push(`${isolated} ${git} '-C' ${quote(plan.directory)} '-c' 'core.hooksPath=/dev/null' 'update-ref' ${quote(tracking)} ${quote(oid)}`);
	if (plan.upstream) {
		commands.push(`${isolated} ${git} '-C' ${quote(plan.directory)} 'config' '--local' '--replace-all' ${quote(`branch.${plan.upstream.branch}.remote`)} 'origin'`);
		commands.push(`${isolated} ${git} '-C' ${quote(plan.directory)} 'config' '--local' '--replace-all' ${quote(`branch.${plan.upstream.branch}.merge`)} ${quote(plan.upstream.destination)}`);
	}
	const cleanup = `${quote(tools.rm)} -rf -- "$cmdcheck_git_dir"`;
	return `cmdcheck_git_dir=$(${quote(tools.mktemp)} '-d' '/tmp/omp-feature-push.XXXXXXXXXX') || exit\n` +
		`trap ${quote(cleanup)} EXIT\n` +
		`printf 'cmdcheck feature-push isolated view: %s\\n' "$cmdcheck_git_dir"\n` +
		`printf 'cmdcheck feature-push executing: %s\\n' ${quote(push)} >&2\n` +
		commands.join(" && ") + "\ncmdcheck_status=$?\n" +
		`${cleanup}\ntrap - EXIT\nexit "$cmdcheck_status"`;
}

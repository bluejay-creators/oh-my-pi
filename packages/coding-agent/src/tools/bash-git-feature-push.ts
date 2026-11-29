import * as fs from "node:fs";
import { GIT_PUSH_CONFIG_PATTERN, isGitPushBranchConfigSafe, parseGitPushConfig } from "./bash-git-push-config";

export interface GitApprovalCommand {
	argv: string[];
	configArgv: string[];
	executable: string;
	searchPath: string | undefined;
	directory: string | undefined;
	configOverride: boolean;
	repositoryOverride: boolean;
	pathUncertain: boolean;
	unknown: boolean;
	/** A controlled hook probes with its retained environment, never host-process Git overrides. */
	environment?: Record<string, string>;
}
// Approval is synchronous. Port the bounded, read-only Git query used by the
// feature-push policy; never execute any text from the command being assessed.
export function approvalGitOutput(git: GitApprovalCommand, args: string[], rejectWarnings = false): string | undefined {
	if (!git.directory) return undefined;
	try {
		const result = Bun.spawnSync({
			cmd: [git.executable, "-C", git.directory, ...args],
			cwd: git.directory,
			stdin: "ignore", stdout: "pipe", stderr: rejectWarnings ? "pipe" : "ignore", timeout: 1000,
			env: git.environment ?? { ...Bun.env, PATH: git.searchPath, GIT_OPTIONAL_LOCKS: "0", GIT_NO_LAZY_FETCH: "1", GIT_TERMINAL_PROMPT: "0" },
		});
		return result.exitCode === 0 && (!rejectWarnings || !result.stderr?.length) ? result.stdout.toString().trim() : undefined;
	} catch {
		return undefined;
	}
}

function approvalGitRefAbsent(git: GitApprovalCommand, ref: string): boolean {
	if (!git.directory) return false;
	try {
		const result = Bun.spawnSync({
			cmd: [git.executable, "-C", git.directory, "show-ref", "--verify", "--quiet", ref],
			cwd: git.directory,
			stdin: "ignore", stdout: "ignore", stderr: "pipe", timeout: 1000,
			env: git.environment ?? { ...Bun.env, PATH: git.searchPath, GIT_OPTIONAL_LOCKS: "0", GIT_NO_LAZY_FETCH: "1", GIT_TERMINAL_PROMPT: "0" },
		});
		// Missing is distinct from an unreadable ref or failed Git invocation.
		return result.exitCode === 1 && result.stderr.length === 0;
	} catch {
		return false;
	}
}

function isProtectedPushRef(ref: string, protectedBranches: readonly string[]): boolean {
	const branch = ref.replace(/^refs\/heads\//u, "");
	return /^(?:main|master|trunk|staging|prod|production|pilot)$/u.test(branch) || branch.startsWith("release/") ||
		protectedBranches.some(pattern => {
			pattern = pattern.replace(/^refs\/heads\//u, "");
			return pattern === "*" || branch === pattern || pattern.endsWith("/*") && branch.startsWith(pattern.slice(0, -1));
		});
}

function isFeaturePushRef(ref: string, protectedBranches: readonly string[]): boolean {
	return ref.length > 0 && ref !== "HEAD" && !isProtectedPushRef(ref, protectedBranches) &&
		!ref.startsWith("refs/tags/") && !ref.startsWith("refs/remotes/") &&
		(!ref.startsWith("refs/") || ref.startsWith("refs/heads/")) &&
		!/[\s:$`*?[\]~^\\]|@\{|\.{2}/u.test(ref) && !ref.startsWith("+") && !ref.startsWith("-");
}

type FeaturePushAssessment = "safe" | "plain-policy" | "prompt";
interface FeaturePushDestination {
	source: string;
	destination: string;
}

export interface CmdcheckFeaturePushPlan {
	argv: readonly string[];
	objectDirectory: string;
	directory: string;
	upstream?: { branch: string; destination: string };
}


export function assessFeaturePush(git: GitApprovalCommand, destinations?: FeaturePushDestination[], trustedPushUrl = false,
	protectedBranches: readonly string[] = []): FeaturePushAssessment {
	if (git.argv.some(arg => /^(?:--tags|--follow-tags|--mirror|--all)$/u.test(arg))) return "prompt";
	if (git.configOverride || git.repositoryOverride || git.unknown || !git.directory) return "prompt";
	const currentRef = approvalGitOutput(git, [
		"rev-parse", "--verify", "--symbolic-full-name", "--end-of-options", "HEAD",
	], true);
	if (currentRef === undefined || currentRef !== "HEAD" && !currentRef.startsWith("refs/heads/")) return "prompt";
	const currentBranch = currentRef === "HEAD" ? undefined : currentRef.slice(11);
	const configOutput = approvalGitOutput(git, ["config", "--null", "--get-regexp", GIT_PUSH_CONFIG_PATTERN], true);
	const config = configOutput === undefined ? undefined : parseGitPushConfig(configOutput);
	if (!config || !isGitPushBranchConfigSafe(config, currentBranch, trustedPushUrl)) return "prompt";
	const positional: string[] = [];
	let options = true;
	let forced = false;
	let semantic = true;
	let unsupported = false;
	for (const arg of git.argv.slice(2)) {
		if (options && arg === "--") { options = false; continue; }
		if (options && arg.startsWith("-")) {
			if (/^--force-with-lease(?:=|$)/u.test(arg)) {
				forced = true;
				const lease = arg.split("=", 2)[1]?.split(":", 1)[0];
				if (lease && !isFeaturePushRef(lease, protectedBranches)) semantic = false;
			} else if (/^(?:--force|--force-if-includes|-[uqvf]*f[uqvf]*)$/u.test(arg)) {
				forced = true;
				semantic = false;
			} else if (!/^(?:-[uqv]+|--set-upstream|--quiet|--verbose|--porcelain|--dry-run|--atomic)$/u.test(arg)) {
				unsupported = true;
				semantic = false;
			}
		} else positional.push(arg);
	}
	if (unsupported) return forced || positional.some(arg => arg.startsWith("+")) ? "prompt" : "plain-policy";
	const remote = positional.shift();
	if (remote !== undefined && remote !== "origin") return "prompt";
	const sourceBranch = (source: string): string | undefined => {
		if (source === "HEAD") return currentBranch;
		const name = source.replace(/^refs\/heads\//u, "");
		if (!name || source.startsWith("refs/") && !source.startsWith("refs/heads/")) return undefined;
		if (name === currentBranch) return name;
		return approvalGitOutput(git, [
			"-c", "core.warnAmbiguousRefs=true", "rev-parse", "--verify", "--symbolic-full-name", "--end-of-options", source,
		], true) === `refs/heads/${name}` ? name : undefined;
	};
	const safeSourceBranch = (branch: string | undefined): boolean => {
		const pushRemote = branch === undefined ? undefined : config.get(`branch.${branch}.pushremote`);
		return pushRemote === undefined || pushRemote === "origin";
	};
	const hasOriginUpstream = (branch: string | undefined, destination: string): boolean =>
		branch !== undefined && config.get(`branch.${branch}.remote`) === "origin" &&
		config.get(`branch.${branch}.merge`) === `refs/heads/${destination.replace(/^refs\/heads\//u, "")}`;
	const provesRefspec = (source: string, destination: string, branch: string | undefined): boolean => {
		if (!isFeaturePushRef(destination, protectedBranches)) return false;
		const target = destination.replace(/^refs\/heads\//u, "");
		const name = source === "HEAD" ? "HEAD" : source.replace(/^refs\/heads\//u, "");
		if (source === "HEAD") {
			if (approvalGitOutput(git, ["rev-parse", "--verify", "--end-of-options", "HEAD^{commit}"], true) === undefined) return false;
		} else if (branch === undefined) return false;
		if (!approvalGitRefAbsent(git, `refs/tags/${name}`)) return false;
		if (target !== name && !approvalGitRefAbsent(git, `refs/tags/${target}`)) return false;
		if (approvalGitOutput(git, ["check-ref-format", `refs/heads/${target}`]) === undefined) return false;
		destinations?.push({ source, destination: `refs/heads/${target}` });
		return true;
	};
	if (positional.length === 0) {
		if (!currentBranch) return "prompt";
		const branchRemote = config.get(`branch.${currentBranch}.remote`);
		const effectiveRemote = remote ?? config.get(`branch.${currentBranch}.pushremote`) ??
			config.get("remote.pushdefault") ?? branchRemote ?? "origin";
		if (effectiveRemote !== "origin") return "prompt";
		const pushDefault = config.get("push.default") ?? "simple";
		const merge = config.get(`branch.${currentBranch}.merge`);
		let destination = currentBranch;
		if (pushDefault === "upstream") {
			if (branchRemote !== "origin" || !merge?.startsWith("refs/heads/")) return "prompt";
			destination = merge;
		} else if (pushDefault === "simple" && (branchRemote ?? "origin") === "origin" &&
			merge !== undefined && merge !== `refs/heads/${currentBranch}`) return "prompt";
		// Only Git's configured upstream is authoritative for implicit force.
		// An origin tracking ref can be stale or can name a remote-only tag.
		if (forced && !hasOriginUpstream(currentBranch, destination)) return "prompt";
		return semantic && provesRefspec(currentBranch, destination, currentBranch) ? "safe" : "plain-policy";
	}
	let feature = false;
	for (const refspec of positional) {
		if (refspec.startsWith(":")) return "plain-policy";
		const forceRef = refspec.startsWith("+");
		if (forceRef) semantic = false;
		const parts = (forceRef ? refspec.slice(1) : refspec).split(":");
		if (parts.length > 2) return "prompt";
		if (parts.some(part => part.startsWith("refs/tags/"))) return "prompt";
		const source = parts[0]!;
		const branch = sourceBranch(source);
		if (!safeSourceBranch(branch)) return "prompt";
		const implicit = parts.length === 1;
		const destination = parts[1] ?? (source === "HEAD" ? currentBranch : source);
		if (!destination || destination === "HEAD") return "prompt";
		// Explicit unqualified colon destinations do not consult branch.merge:
		// even a matching upstream name must not disguise a remote-only tag.
		if ((forced || forceRef) && !destination.startsWith("refs/heads/") &&
			(!implicit || !hasOriginUpstream(branch, destination))) return "prompt";
		if (!isFeaturePushRef(destination, protectedBranches)) { semantic = false; continue; }
		feature = true;
		if (semantic && !provesRefspec(source, destination, branch)) return "prompt";
	}
	return feature && semantic ? "safe" : "plain-policy";
}

/** Narrow hook admission; all destination/ref/config proof remains in the matcher above. */
export function proveCmdcheckFeaturePush(git: GitApprovalCommand, allowedOwners: readonly string[],
	protectedBranches: readonly string[]): CmdcheckFeaturePushPlan | undefined {
	if (git.argv[1] !== "push") return undefined;
	const positional: string[] = [];
	let lease: string | undefined;
	let setUpstream = false;
	for (const arg of git.argv.slice(2)) {
		if (arg === "-u" || arg === "--set-upstream") {
			if (setUpstream) return undefined;
			setUpstream = true;
		} else if (/^--force-with-lease(?:=|$)/u.test(arg)) {
			if (lease !== undefined) return undefined;
			lease = arg.slice("--force-with-lease".length);
		} else if (arg.startsWith("-")) return undefined;
		else positional.push(arg);
	}
	if (positional.length !== 0 && (positional.length !== 2 || positional[0] !== "origin")) return undefined;
	if (setUpstream && positional.length !== 2) return undefined;
	const refspec = positional[1];
	const destination = refspec?.startsWith("HEAD:") ? refspec.slice(5) : refspec;
	if (destination !== undefined && !isFeaturePushRef(destination, protectedBranches)) return undefined;
	if (setUpstream && refspec?.startsWith("HEAD:")) return undefined;
	const current = approvalGitOutput(git, ["symbolic-ref", "--quiet", "HEAD"], true);
	if (lease !== undefined || positional.length === 0) {
		if (!current?.startsWith("refs/heads/")) return undefined;
		const branch = current.slice(11);
		if (lease !== undefined) {
			if (destination !== undefined && destination.replace(/^refs\/heads\//u, "") !== branch) return undefined;
			if (lease !== "") {
				const parts = lease.slice(1).split(":");
				if (parts.length > 2 || !isFeaturePushRef(parts[0]!, protectedBranches) ||
					parts[0]!.replace(/^refs\/heads\//u, "") !== branch) return undefined;
			}
		}
		if (positional.length === 0) {
			const config = approvalGitOutput(git, ["config", "--null", "--get-regexp", GIT_PUSH_CONFIG_PATTERN], true);
			const values = config === undefined ? undefined : parseGitPushConfig(config);
			const merge = values?.get(`branch.${branch}.merge`);
			if (values?.get(`branch.${branch}.remote`) !== "origin" ||
				!merge?.startsWith("refs/heads/") || !isFeaturePushRef(merge, protectedBranches) ||
				(lease !== undefined && merge !== current)) return undefined;
		}
	}
	const url = resolveTrustedPushUrl(git, allowedOwners);
	if (!url) return undefined;
	const destinations: FeaturePushDestination[] = [];
	if (assessFeaturePush(git, destinations, true, protectedBranches) !== "safe" || destinations.length !== 1) return undefined;
	const resolved = destinations[0]!;
	const sourceOid = approvalGitOutput(git, ["rev-parse", "--verify", "--end-of-options", `${resolved.source}^{commit}`], true);
	if (!sourceOid || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u.test(sourceOid)) return undefined;
	const argv = [git.executable, "push", "--no-recurse-submodules"];
	if (lease !== undefined) {
		let expected = lease.startsWith("=") ? lease.slice(1).split(":")[1] : undefined;
		if (expected === undefined) {
			const tracking = `refs/remotes/origin/${resolved.destination.slice(11)}`;
			expected = approvalGitOutput(git, ["rev-parse", "--verify", "--end-of-options", tracking], true);
			if (expected === undefined && approvalGitRefAbsent(git, tracking)) expected = "";
		} else if (expected !== "") {
			expected = approvalGitOutput(git, ["rev-parse", "--verify", "--end-of-options", `${expected}^{commit}`], true);
		}
		if (expected === undefined || expected !== "" && !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u.test(expected)) return undefined;
		argv.push(`--force-with-lease=${resolved.destination}:${expected}`);
	}
	argv.push(url, `${sourceOid}:${resolved.destination}`);
	const objects = approvalGitOutput(git, ["rev-parse", "--path-format=absolute", "--git-path", "objects"], true);
	if (!objects || !git.directory) return undefined;
	let objectDirectory: string;
	try {
		objectDirectory = fs.realpathSync(objects);
		if (!fs.statSync(objectDirectory).isDirectory()) return undefined;
	} catch { return undefined; }
	return { argv, objectDirectory, directory: git.directory, ...(setUpstream ? {
		upstream: { branch: resolved.source.replace(/^refs\/heads\//u, ""), destination: resolved.destination },
	} : {}) };
}

/** Resolve exactly the configured push URL, then require an immutable GitHub identity. */
function resolveTrustedPushUrl(git: GitApprovalCommand, allowedOwners: readonly string[]): string | undefined {
	if (!allowedOwners.length) return undefined;
	const output = approvalGitOutput(git, ["config", "--null", "--list"], true);
	if (!output?.endsWith("\0")) return undefined;
	const urls: string[] = [];
	const pushUrls: string[] = [];
	const instead: Array<{ prefix: string; base: string }> = [];
	const pushInstead: Array<{ prefix: string; base: string }> = [];
	for (const record of output.slice(0, -1).split("\0")) {
		const separator = record.indexOf("\n");
		if (separator <= 0) return undefined;
		const key = record.slice(0, separator);
		const first = key.indexOf(".");
		const last = key.lastIndexOf(".");
		const normalized = `${key.slice(0, first).toLowerCase()}${key.slice(first, last)}.${key.slice(last + 1).toLowerCase()}`;
		const value = record.slice(separator + 1);
		if (normalized === "remote.origin.receivepack" || normalized === "push.pushoption") return undefined;
		if (normalized === "remote.origin.url") urls.push(value);
		if (normalized === "remote.origin.pushurl") pushUrls.push(value);
		if (normalized.startsWith("url.") && normalized.endsWith(".insteadof")) {
			instead.push({ prefix: value, base: key.slice(first + 1, last) });
		}
		if (normalized.startsWith("url.") && normalized.endsWith(".pushinsteadof")) {
			pushInstead.push({ prefix: value, base: key.slice(first + 1, last) });
		}
	}
	if (urls.length !== 1 || pushUrls.length > 1) return undefined;
	const rewrite = (url: string, rules: readonly { prefix: string; base: string }[]): string | undefined => {
		let length = -1;
		let result = url;
		for (const rule of rules) {
			if (!url.startsWith(rule.prefix) || rule.prefix.length < length) continue;
			const candidate = rule.base + url.slice(rule.prefix.length);
			if (rule.prefix.length === length && candidate !== result) return undefined;
			length = rule.prefix.length;
			result = candidate;
		}
		return result;
	};
	const original = pushUrls[0] ?? urls[0]!;
	let effective: string | undefined;
	if (pushUrls.length) effective = rewrite(original, instead);
	else {
		const pushed = rewrite(original, pushInstead);
		effective = pushed === original ? rewrite(original, instead) : pushed;
	}
	if (!effective) return undefined;
	if (approvalGitOutput(git, ["remote", "get-url", "--push", "--all", "origin"], true) !== effective) return undefined;
	let parsed: URL;
	try { parsed = new URL(effective); } catch { return undefined; }
	if (parsed.protocol !== "https:" || parsed.hostname !== "github.com" || parsed.port ||
		parsed.username || parsed.password || parsed.search || parsed.hash) return undefined;
	const match = /^\/([A-Za-z0-9-]+)\/([A-Za-z0-9_.-]+)$/u.exec(parsed.pathname);
	if (!match) return undefined;
	const owner = match[1]!;
	let repository = match[2]!;
	repository = repository.replace(/[.]git$/u, "");
	if (!repository || repository === "." || repository === ".." ||
		!allowedOwners.some(allowed => allowed.toLowerCase() === owner.toLowerCase())) return undefined;
	const pinned = `https://github.com/${owner}/${repository}.git`;
	// Supplying an expanded URL must not make Git apply a second, different rewrite at execution.
	if (rewrite(pinned, instead) !== pinned || rewrite(pinned, pushInstead) !== pinned) return undefined;
	return pinned;
}

/** Bash intent interceptor: blocks shell patterns (`grep`, `cat`, …) that a dedicated tool should handle. */
import {
	extractFlatShellCommandSegments,
	tokenizeShellSegments,
	withoutLeadingEnvironmentAssignments,
} from "./shell-tokenize";
import type { Settings } from "../config/settings";
import {
	type BashInterceptorRule,
	cfgBashInterceptorEnabled,
	cfgBashInterceptorPatterns,
	DEFAULT_BASH_INTERCEPTOR_RULES,
} from "../exec/settings";

export interface InterceptionResult {
	/** If true, the bash command should be blocked */
	block: boolean;
	/** Error message to return instead of executing */
	message?: string;
	/** Suggested tool to use instead */
	suggestedTool?: string;
}

function interceptionCandidates(command: string): string[] {
	const candidates = [command.trim()];
	for (const segment of extractFlatShellCommandSegments(command)) {
		// A stage reading piped stdin cannot be replaced by any dedicated tool.
		if (segment.pipedStdin) continue;
		candidates.push(segment.text);
		const withoutAssignments = withoutLeadingEnvironmentAssignments(segment.text);
		if (withoutAssignments) candidates.push(withoutAssignments);
	}
	return candidates;
}

/** Leading `INTENT="..."` env assignment on the original command text. */
const LEADING_INTENT_ASSIGNMENT = /^\s*INTENT\s*=\s*(?:"([^"]+)"|'([^']+)'|([^\s'"][^\s]*))/;
/** Trailing `# intent: ...` comment on the original command text. */
const TRAILING_INTENT_COMMENT = /#\s*intent\s*:\s*(\S[^\r\n]*?)\s*$/;

/**
 * True when the original command carries an explicit, non-empty intent marker:
 * a leading `INTENT="<reason>"` assignment or a trailing `# intent: <reason>`
 * comment. Empty reasons do not count. Only the ORIGINAL text is examined, so
 * stripping of env assignments or comments on candidates cannot interfere.
 */
function hasExplicitIntent(originalCommand: string): boolean {
	const assign = LEADING_INTENT_ASSIGNMENT.exec(originalCommand);
	if (assign) {
		const reason = assign[1] ?? assign[2] ?? assign[3] ?? "";
		if (reason.trim().length > 0) return true;
	}
	return TRAILING_INTENT_COMMENT.test(originalCommand);
}

/**
 * Check whether a bash command matches a rule whose suggested tool is available.
 */
export function checkBashInterception(
	command: string,
	availableTools: string[],
	rules: BashInterceptorRule[] = DEFAULT_BASH_INTERCEPTOR_RULES,
	originalCommand = command,
): InterceptionResult {
	const candidates = interceptionCandidates(command);
	// Compute the explicit-intent signal once, only when at least one rule opts in.
	let intent: boolean | undefined;
	const intentGranted = (): boolean => {
		if (intent === undefined) intent = hasExplicitIntent(originalCommand);
		return intent;
	};
	for (const rule of rules) {
		if (!availableTools.includes(rule.tool)) continue;
		if (rule.allowIntent === true && intentGranted()) continue;
		let regex: RegExp;
		try {
			regex = new RegExp(rule.pattern, rule.flags ?? "");
		} catch {
			continue;
		}
		for (const candidate of candidates) {
			// A configured global or sticky regex carries state across calls.
			regex.lastIndex = 0;
			if (!regex.test(candidate)) continue;
			return {
				block: true,
				message: `Blocked: ${rule.message}\n\nOriginal command: ${originalCommand}`,
				suggestedTool: rule.tool,
			};
		}
	}
	return { block: false };
}

/**
 * The interceptor's message for a shell command, or undefined when it may run. Checks both the raw
 * command and `command` (after a leading `cd … &&`); commands led by a session tool command pass,
 * and `name` (a bash service) drops rules redirecting to `bash`.
 */
export function bashInterception(
	settings: Settings,
	rawCommand: string,
	command: string,
	name: string | undefined,
	toolNames: string[],
	toolCommands: ReadonlySet<string>,
): string | undefined {
	if (!cfgBashInterceptorEnabled.get(settings)) return undefined;
	const rules = cfgBashInterceptorPatterns.get(settings).filter(rule => !name || rule.tool !== "bash");
	for (const commandToCheck of rawCommand === command ? [command] : [rawCommand, command]) {
		const first = tokenizeShellSegments(commandToCheck)[0]?.[0];
		if (first !== undefined && toolCommands.has(first)) continue;
		const interception = checkBashInterception(commandToCheck, toolNames, rules, rawCommand);
		if (interception.block) return interception.message ?? "Command blocked";
	}
	return undefined;
}

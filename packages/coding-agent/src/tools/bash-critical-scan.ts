/**
 * The critical bash patterns that a single regular expression cannot search for in linear time. Each names,
 * in its comment, the expression it answers for. As one regex they retry the rest of the line from every
 * `rm`, `dd`, `curl` or `nc`, which takes minutes on a command that repeats the word; these walk each
 * stretch of the command once.
 */
interface TextScan {
	test(text: string): boolean;
}

/** Matches a sticky `pattern` at `index`; returns the index just past it, or -1. */
function endOfMatchAt(pattern: RegExp, text: string, index: number): number {
	pattern.lastIndex = index;
	return pattern.test(text) ? pattern.lastIndex : -1;
}

/** Index of the first match of a global `pattern` at or after `index`, or `Infinity`. */
function nextMatch(pattern: RegExp, text: string, index: number): number {
	pattern.lastIndex = index;
	return pattern.exec(text)?.index ?? Infinity;
}

// Scan complete operands so a protected target can follow ordinary paths, but
// never borrow an operand from a later shell command.
const RM_WORD = /(?!#)(?:[^\s;&|()<>"'`\\]|\\[^\n]|"[^"\\]*(?:\\.[^"\\]*)*"|'[^']*')+[ \t]+/iuy;
// Include individual home roots and the macOS backing paths for /etc and /var.
const RM_PROTECTED_TARGET =
	/(?:\/+(?:\.\/+)*(?:(?:Applications|bin|boot|dev|etc|lib(?:32|64|x32)?|opt|proc|root|sbin|sys|usr|var|Library|System|(?:home|Users)(?:\/+[^/\s;&|()<>"'`\\]+)?|private(?:\/+(?:etc|var))?)(?:\/+\.)*(?:\/+\*?)?|[.*])?|(?:~|\$(?:HOME|\{HOME\}))(?:\/+\.)*(?:\/+\*?)?)/u;
const RM_QUOTED_TARGET = new RegExp(
	String.raw`(["']?)${RM_PROTECTED_TARGET.source}\1(?=["'\x60]?(?:[\s;&|()<>]|$))`,
	"iuy",
);
const RM_FLAG = /-[^\s;&|()<>"'`]+[ \t]+/iuy;
const RM_FORCE_OR_RECURSIVE = /^(?:(?=-[a-z]*$)-[^rf]*[rf]|--recursive$|--force$)/iu;

/**
 * `rm` with a recursive or force flag, then any words, then a protected target:
 * `\brm[ \t]+(FLAG[ \t]+)*(-[a-z]*[rf][a-z]*|--recursive|--force)[ \t]+(WORD[ \t]+)*?(["']?)TARGET\1(?=["'\x60]?([\s;&|()<>]|$))`.
 * How a flag or word continues does not depend on the `rm` it follows, so each position is judged once.
 */
export const RM_PROTECTED_ROOT: TextScan = {
	test(text) {
		const flagsSeen = new Set<number>();
		const wordsSeen = new Set<number>();
		for (const { 0: rm, index } of text.matchAll(/\brm[ \t]+/giu)) {
			let flag = index + rm.length;
			while (flag !== -1 && !flagsSeen.has(flag)) {
				flagsSeen.add(flag);
				const next = endOfMatchAt(RM_FLAG, text, flag);
				if (next !== -1 && RM_FORCE_OR_RECURSIVE.test(text.slice(flag, next).trimEnd())) {
					let word = next;
					while (word !== -1 && !wordsSeen.has(word)) {
						wordsSeen.add(word);
						if (endOfMatchAt(RM_QUOTED_TARGET, text, word) !== -1) return true;
						word = endOfMatchAt(RM_WORD, text, word);
					}
				}
				flag = next;
			}
		}
		return false;
	},
};

/** `/\brm\s+(?:-\S+\s+)*--no-preserve-root\b/i` */
export const RM_NO_PRESERVE_ROOT: TextScan = {
	test(text) {
		if (!/--no-preserve-root\b/i.test(text)) return false;
		const seen = new Set<number>();
		for (const { 0: rm, index } of text.matchAll(/\brm\s+/gi)) {
			let flag = index + rm.length;
			while (flag !== -1 && !seen.has(flag)) {
				seen.add(flag);
				if (endOfMatchAt(/--no-preserve-root\b/iy, text, flag) !== -1) return true;
				flag = endOfMatchAt(/-\S+\s+/y, text, flag);
			}
		}
		return false;
	},
};

/** `/\bdd\s+if=.+of=\/dev\/(?!(?:null|zero|stdout|stderr|tty|fd\/\d+)(?:[\s;&|)<>]|$))/i` */
export const DD_TO_DEVICE: TextScan = {
	test(text) {
		const device = /of=\/dev\/(?!(?:null|zero|stdout|stderr|tty|fd\/\d+)(?:[\s;&|)<>]|$))/gi;
		let nextDevice = -1;
		let lineEnd = -1;
		for (const { 0: dd, index } of text.matchAll(/\bdd\s+if=/gi)) {
			const input = index + dd.length;
			if (nextDevice <= input) nextDevice = nextMatch(device, text, input + 1);
			if (nextDevice === Infinity) return false;
			if (lineEnd < input) lineEnd = nextMatch(/[\n\r\u2028\u2029]/g, text, input);
			if (nextDevice < lineEnd) return true;
		}
		return false;
	},
};

/** `/\b(?:curl|wget|fetch)\b[^|]*\|\s*(?:bash|sh|zsh|fish)\b/i` */
export const FETCH_PIPED_TO_SHELL: TextScan = {
	test(text) {
		const fetcher = /\b(?:curl|wget|fetch)\b/gi;
		while (fetcher.test(text)) {
			const pipe = text.indexOf("|", fetcher.lastIndex);
			if (pipe === -1) return false;
			if (endOfMatchAt(/\|\s*(?:bash|sh|zsh|fish)\b/iy, text, pipe) !== -1) return true;
			fetcher.lastIndex = pipe;
		}
		return false;
	},
};

/** `/\bnc\b[^|;]*\s-[a-zA-Z]*[ec][a-zA-Z]*\s/i` */
export const NETCAT_EXEC: TextScan = {
	test(text) {
		const netcat = /\bnc\b/gi;
		while (netcat.test(text)) {
			const end = Math.min(nextMatch(/[|;]/g, text, netcat.lastIndex), text.length);
			for (const [, letters] of text.slice(netcat.lastIndex, end).matchAll(/\s-([a-z]+)(?=\s)/gi)) {
				if (/[ec]/i.test(letters!)) return true;
			}
			netcat.lastIndex = end;
		}
		return false;
	},
};

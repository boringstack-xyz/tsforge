/**
 * Repairs for tool-call argument JSON that is wrong in a way that loses
 * nothing.
 *
 * A model writing a file body into a JSON string regularly emits the newlines
 * RAW instead of as `\n`, or closes one brace too many. `JSON.parse` rejects
 * both, the call was dropped as if it had been cut off, and the model was
 * told to send a smaller call — for a call that was complete.
 *
 * Deliberately narrow. Each repair below has exactly one reading, so it cannot
 * turn a call into a different one. Anything genuinely cut short (an
 * unterminated string, an unclosed object) is left unparseable on purpose:
 * the caller's truncation handling depends on it staying that way.
 */

const CONTROL_ESCAPES: Readonly<Record<string, string>> = {
  "\n": "\\n",
  "\r": "\\r",
  "\t": "\\t",
  "\b": "\\b",
  "\f": "\\f",
};

const FIRST_PRINTABLE = 0x20;

function escapeControl(ch: string): string {
  return (
    CONTROL_ESCAPES[ch] ??
    `\\u${ch.charCodeAt(0).toString(16).padStart(4, "0")}`
  );
}

interface IScan {
  out: string;
  inString: boolean;
  escaped: boolean;
  depth: number;
}

/** One character inside a string literal: copied, with a raw control character
 *  escaped and the closing quote ending the string. */
function scanInString(scan: IScan, ch: string): void {
  if (scan.escaped) {
    scan.escaped = false;
    scan.out += ch;

    return;
  }

  if (ch === "\\") {
    scan.escaped = true;
  } else if (ch === '"') {
    scan.inString = false;
  }

  scan.out += ch.charCodeAt(0) < FIRST_PRINTABLE ? escapeControl(ch) : ch;
}

/** One character outside a string. True when it closed the top-level value. */
function scanStructure(scan: IScan, ch: string): boolean {
  scan.out += ch;

  if (ch === '"') {
    scan.inString = true;
  } else if (ch === "{" || ch === "[") {
    scan.depth += 1;
  } else if (ch === "}" || ch === "]") {
    scan.depth -= 1;

    return scan.depth === 0;
  }

  return false;
}

/**
 * `raw` with every raw control character INSIDE a string literal escaped, and
 * anything after the end of the first complete top-level value dropped (a
 * stray brace, a leaked closing tag). Returns null when the value never closes
 * — the input was cut short and no repair here applies.
 */
export function healArgsJson(raw: string): string | null {
  const scan: IScan = { out: "", inString: false, escaped: false, depth: 0 };

  for (const ch of raw) {
    if (scan.inString) {
      scanInString(scan, ch);
    } else if (scanStructure(scan, ch)) {
      return scan.out;
    }
  }

  return null;
}

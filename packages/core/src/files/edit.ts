import { join } from "node:path";
import { writeFileAtomic } from "../lib/fs";
import { EDIT_FAIL_REASON } from "./files.constants";
import type {
  EditResult,
  EditsResult,
  IEdit,
  IReplacement,
} from "./files.types";

/**
 * Apply a str_replace edit. The match must be **exact and unique** — 0 matches
 * is `not-found`, >1 is `ambiguous` (the model must add surrounding context).
 * Uniqueness is what makes blind edits safe for a strong, full-file-context model.
 */
export async function applyEdit(cwd: string, edit: IEdit): Promise<EditResult> {
  const path = join(cwd, edit.file);
  const f = Bun.file(path);

  if (!(await f.exists())) {
    return { ok: false, file: edit.file, reason: EDIT_FAIL_REASON.missingFile };
  }

  const content = await f.text();

  // Empty oldString is unsafe on non-empty files (`"".split` matches everywhere).
  // On an empty/whitespace-only file it means "write the whole file" — the escape
  // hatch when create is preferred but the model reaches for edit instead.
  if (edit.oldString === "") {
    if (content.trim().length === 0) {
      if (edit.newString === content) {
        return { ok: true, file: edit.file, changed: false };
      }

      await writeFileAtomic(path, edit.newString);

      return { ok: true, file: edit.file, changed: true };
    }

    return { ok: false, file: edit.file, reason: EDIT_FAIL_REASON.notFound };
  }

  const matches = content.split(edit.oldString).length - 1;

  if (matches === 0) {
    return { ok: false, file: edit.file, reason: EDIT_FAIL_REASON.notFound };
  }

  if (matches > 1) {
    return {
      ok: false,
      file: edit.file,
      reason: EDIT_FAIL_REASON.ambiguous,
      matches,
    };
  }

  // Unique match: split/join avoids `$`-pattern interpretation in newString.
  const next = content.split(edit.oldString).join(edit.newString);

  // A same-content replacement (oldString === newString, or it was already
  // applied) leaves the file byte-identical. Skip the write and flag it so the
  // caller doesn't count a no-op as a mutation or trigger a needless re-gate.
  if (next === content) {
    return { ok: true, file: edit.file, changed: false };
  }

  await writeFileAtomic(path, next);

  return { ok: true, file: edit.file, changed: true };
}

/**
 * Apply one str_replace against in-memory `content`. Returns the next content,
 * or a failure reason (+ optional match count for ambiguous). Empty oldString
 * only rewrites when this is a single-edit batch on an empty/whitespace file.
 */
function applyOneReplacement(
  content: string,
  replacement: IReplacement,
  editCount: number
):
  | { ok: true; content: string }
  | {
      ok: false;
      reason:
        typeof EDIT_FAIL_REASON.notFound | typeof EDIT_FAIL_REASON.ambiguous;
      matches?: number;
    } {
  if (replacement.oldString === "") {
    if (editCount === 1 && content.trim().length === 0) {
      return { ok: true, content: replacement.newString };
    }

    return { ok: false, reason: EDIT_FAIL_REASON.notFound };
  }

  const direct = matchReplacement(
    content,
    replacement.oldString,
    replacement.newString
  );

  if (direct.ok || direct.reason !== EDIT_FAIL_REASON.notFound) {
    return direct;
  }

  // Last resort: the model pasted `read` output, line numbers and all.
  const oldBare = stripEchoedLineNumbers(replacement.oldString);

  if (oldBare === null) {
    return direct;
  }

  const bare = matchReplacement(
    content,
    oldBare,
    stripEchoedLineNumbers(replacement.newString) ?? replacement.newString
  );

  return bare.ok ? bare : direct;
}

type MatchResult =
  | { ok: true; content: string }
  | {
      ok: false;
      reason:
        typeof EDIT_FAIL_REASON.notFound | typeof EDIT_FAIL_REASON.ambiguous;
      matches?: number;
    };

/** Replace `oldString` where it occurs exactly once: verbatim first, then by
 *  the whitespace-tolerant line match. Never guesses between several places. */
function matchReplacement(
  content: string,
  oldString: string,
  newString: string
): MatchResult {
  const matches = content.split(oldString).length - 1;

  if (matches === 1) {
    return { ok: true, content: content.split(oldString).join(newString) };
  }

  if (matches > 1) {
    return { ok: false, reason: EDIT_FAIL_REASON.ambiguous, matches };
  }

  // Exact match failed — try an indentation-tolerant LINE match (the common
  // LLM miss: right code, slightly-off leading whitespace). Applies ONLY on a
  // unique window; never guesses. The gate re-validates as a backstop.
  const fuzzy = fuzzyLineReplace(content, oldString, newString);

  if (fuzzy.matches === 1) {
    return { ok: true, content: fuzzy.text };
  }

  if (fuzzy.matches > 1) {
    return {
      ok: false,
      reason: EDIT_FAIL_REASON.ambiguous,
      matches: fuzzy.matches,
    };
  }

  return { ok: false, reason: EDIT_FAIL_REASON.notFound };
}

/** A `read`-style line-number prefix: `12:` or `12|`, optionally indented. */
const LINE_NUMBER_PREFIX = /^\s*(\d+)[:|]/;

/**
 * `text` with its `N:` line-number prefixes removed — the way `read` prints a
 * file — or null when it does not carry them. Every line must have one and the
 * numbers must count up by exactly one, so text that merely starts with a
 * number (`200: "ok"`) is left alone. A trailing newline is kept.
 */
export function stripEchoedLineNumbers(text: string): string | null {
  const trailing = text.endsWith("\n");
  const lines = (trailing ? text.slice(0, -1) : text).split("\n");
  const out: string[] = [];
  let expected: number | null = null;

  for (const line of lines) {
    const m = LINE_NUMBER_PREFIX.exec(line);

    if (m === null) {
      return null;
    }

    const n = Number(m[1]);

    if (expected !== null && n !== expected) {
      return null;
    }

    expected = n + 1;
    out.push(line.slice(m[0].length));
  }

  return `${out.join("\n")}${trailing ? "\n" : ""}`;
}

/**
 * Apply a SEQUENCE of str_replace edits to one file, ATOMICALLY: each match must
 * be exact and unique in the content as it stands after the prior replacements;
 * if any one fails, NOTHING is written and the failing replacement's index +
 * reason is returned. This lets the model fix the same issue at several spread-
 * out sites in a single turn (each piece still surgical) instead of a whole-file
 * rewrite — while the all-or-nothing write keeps a half-applied batch off disk.
 */
export async function applyEdits(
  cwd: string,
  file: string,
  edits: readonly IReplacement[]
): Promise<EditsResult> {
  const path = join(cwd, file);
  const f = Bun.file(path);

  if (!(await f.exists())) {
    return { ok: false, file, index: 0, reason: EDIT_FAIL_REASON.missingFile };
  }

  if (edits.length === 0) {
    return { ok: false, file, index: 0, reason: EDIT_FAIL_REASON.notFound };
  }

  const original = await f.text();
  let content = original;

  for (let i = 0; i < edits.length; i += 1) {
    const replacement = edits[i];

    if (replacement === undefined) {
      return { ok: false, file, index: i, reason: EDIT_FAIL_REASON.notFound };
    }

    const step = applyOneReplacement(content, replacement, edits.length);

    if (!step.ok) {
      return {
        ok: false,
        file,
        index: i,
        reason: step.reason,
        ...(step.matches === undefined ? {} : { matches: step.matches }),
      };
    }

    content = step.content;
  }

  // A batch that resolves to byte-identical content (all replacements were no-ops
  // or already applied) must not be counted as a mutation — skip the write and
  // flag it so the caller neither re-gates nor tallies a phantom edit.
  if (content === original) {
    return { ok: true, file, count: edits.length, changed: false };
  }

  await writeFileAtomic(path, content);

  return { ok: true, file, count: edits.length, changed: true };
}

/**
 * Indentation-tolerant line match: compare `oldString` to `content` line-by-line
 * ignoring each line's leading/trailing whitespace. Returns the new content with
 * the matched window replaced by `newString` — but ONLY when exactly one window
 * matches (`matches === 1`); 0 or >1 leaves content untouched so the caller can
 * report not-found/ambiguous rather than guess. Line-granular (not char-offset),
 * which keeps it simple and safe.
 */
function fuzzyLineReplace(
  content: string,
  oldString: string,
  newString: string
): { text: string; matches: number } {
  // Normalize a line for COMPARISON only (the matched window is replaced verbatim
  // with newString, and the gate/formatter re-validate). Beyond leading/trailing
  // whitespace we also (a) collapse internal whitespace runs and (b) unify quote
  // styles — the two cosmetic drifts a local model reliably gets wrong: it writes
  // `'@/x'` against a prettier-formatted `"@/x"`, or `foo( a, b )` vs `foo(a, b)`.
  // Exact match is tried FIRST (caller), so this only widens genuine misses; the
  // unique-window guard below still blocks any ambiguous match.
  const norm = (s: string): string =>
    s
      // Unicode fold FIRST (LLM/paste output emits these): NFKC, then curly quotes
      // → straight, Unicode dashes → `-`, exotic spaces (NBSP, ideographic) → space.
      .normalize("NFKC")
      .replace(/[‘’‚‛]/gu, "'")
      .replace(/[“”„‟]/gu, '"')
      .replace(/[‐-―−]/gu, "-")
      .replace(/[\u00A0\u2002-\u200A\u202F\u205F\u3000]/gu, " ")
      .trim()
      .replace(/['"`]/gu, '"') // unify quote style (straight + the folded curly)
      .replace(/\s+/gu, " ") // collapse internal whitespace runs
      .replace(/\s*([^\w\s])\s*/gu, "$1") // drop whitespace AROUND punctuation
      .replace(/[;,]+$/u, ""); // drop a line-trailing `,`/`;` (prettier adds trailing
  //   commas in multiline literals/args and normalizes semicolons — the model
  //   writes `b` where the formatted file has `b,`, or `foo()` vs `foo();`). The
  //   unique-window guard still blocks any ambiguous match this might widen into.
  // ^ `foo( a, b )`, `foo(a,b)`, and `foo(a, b)` all normalize equal, but two
  //   identifiers keep their separating space (`const x` never becomes `constx`),
  //   so the match stays meaningful. Unique-window guard still blocks ambiguity.
  // Preserve the file's native line ending. Splitting on /\r?\n/ strips any \r
  // from existing lines, and rebuilding with the detected EOL gives uniform
  // endings — otherwise a CRLF file gets `\n`-only new lines spliced into
  // `\r\n` surroundings (mixed endings). See issue #24.
  const eol = content.includes("\r\n") ? "\r\n" : "\n";
  const contentLines = content.split(/\r?\n/);
  const oldLines = oldString.split(/\r?\n/);

  // Drop blank leading/trailing lines (the model often adds a stray newline).
  while (oldLines.length > 0 && norm(oldLines[0] ?? "") === "") {
    oldLines.shift();
  }

  while (
    oldLines.length > 0 &&
    norm(oldLines[oldLines.length - 1] ?? "") === ""
  ) {
    oldLines.pop();
  }

  if (oldLines.length === 0) {
    return { text: content, matches: 0 };
  }

  const needle = oldLines.map(norm);
  const starts: number[] = [];

  for (let i = 0; i + needle.length <= contentLines.length; i += 1) {
    let hit = true;

    for (let j = 0; j < needle.length; j += 1) {
      if (norm(contentLines[i + j] ?? "") !== needle[j]) {
        hit = false;
        break;
      }
    }

    if (hit) {
      starts.push(i);
    }
  }

  if (starts.length !== 1) {
    return { text: content, matches: starts.length };
  }

  const start = starts[0] ?? 0;
  const rebuilt = [
    ...contentLines.slice(0, start),
    // An empty newString DELETES the matched window — `"".split()` yields `[""]`,
    // which would leave a stray blank line, so insert nothing instead.
    ...(newString === "" ? [] : newString.split(/\r?\n/)),
    ...contentLines.slice(start + needle.length),
  ];

  return { text: rebuilt.join(eol), matches: 1 };
}

import { isAbsolute, relative } from "node:path";

/**
 * Turn raw ripgrep output into something worth a model's context.
 *
 * The old path was `stdout.slice(0, 4000)`: one minified line could eat the
 * whole budget, one noisy file could crowd out every other file, and the cut
 * was silent — the model had no way to know there was more. Here each line is
 * windowed around its match, each file gets a fair share, and anything left
 * out is counted and said.
 */

/** Longest text shown for one matching line. */
export const SEARCH_LINE_CHARS = 240;

/** Matches shown per file when several files match / when only one does. */
export const SEARCH_PER_FILE = 10;
export const SEARCH_SINGLE_FILE = 50;

interface IMatch {
  readonly line: number;
  readonly col: number;
  readonly text: string;
}

/** `path:line:col:text`, as `rg --line-number --column --no-heading` prints. */
const RG_LINE = /^(.*?):(\d+):(\d+):(.*)$/;

/** `text` cut to SEARCH_LINE_CHARS, keeping the match (at 1-based `col`) in
 *  view, with `…` marking each side that was cut. */
export function windowLine(text: string, col: number): string {
  if (text.length <= SEARCH_LINE_CHARS) {
    return text;
  }

  const lead = Math.floor(SEARCH_LINE_CHARS / 4);
  const start = Math.max(
    0,
    Math.min(col - 1 - lead, text.length - SEARCH_LINE_CHARS)
  );
  const end = start + SEARCH_LINE_CHARS;

  return `${start > 0 ? "…" : ""}${text.slice(start, end)}${end < text.length ? "…" : ""}`;
}

/** A match's path as shown: workspace-relative when it is inside the workspace. */
function displayPath(path: string, cwd: string): string {
  if (!isAbsolute(path)) {
    return path;
  }

  const rel = relative(cwd, path);

  return rel.length > 0 ? rel : path;
}

function parse(raw: string, cwd: string): Map<string, IMatch[]> {
  const files = new Map<string, IMatch[]>();

  for (const row of raw.split("\n")) {
    const m = RG_LINE.exec(row);

    if (m === null) {
      continue;
    }

    const [, path = "", line = "0", col = "1", text = ""] = m;
    const shown = displayPath(path, cwd);
    const list = files.get(shown) ?? [];

    list.push({ line: Number(line), col: Number(col), text });
    files.set(shown, list);
  }

  return files;
}

/**
 * Group matches by file, window long lines, cap matches per file, and stop at
 * `budget` characters — ending with one line that says exactly what was left
 * out. Returns "" when `raw` holds no match lines.
 */
export function shapeSearchOutput(
  raw: string,
  cwd: string,
  budget: number
): string {
  const files = parse(raw, cwd);

  if (files.size === 0) {
    return "";
  }

  const perFile = files.size === 1 ? SEARCH_SINGLE_FILE : SEARCH_PER_FILE;
  const total = [...files.values()].reduce((n, ms) => n + ms.length, 0);
  const blocks: string[] = [];
  let used = 0;
  let shown = 0;

  for (const [path, matches] of files) {
    const rows = matches
      .slice(0, perFile)
      .map((m) => `  ${String(m.line)}: ${windowLine(m.text, m.col)}`);
    const more =
      matches.length > perFile
        ? [
            `  … ${String(matches.length - perFile)} more match(es) in this file`,
          ]
        : [];
    const block = [path, ...rows, ...more].join("\n");

    if (blocks.length > 0 && used + block.length > budget) {
      break;
    }

    blocks.push(block);
    used += block.length + 1;
    shown += rows.length;
  }

  if (shown === total) {
    return blocks.join("\n");
  }

  return (
    `${blocks.join("\n")}\n` +
    `[showing ${String(shown)} of ${String(total)} matches, ` +
    `${String(blocks.length)} of ${String(files.size)} files — ` +
    "narrow the pattern or add a glob to see the rest]"
  );
}

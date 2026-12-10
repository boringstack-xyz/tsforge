import { STYLE, paint } from "../style";
import { displayWidth } from "../width";
import { stripSgr } from "./ansi-plain";

/**
 * Box-drawn tables that FIT a width.
 *
 * A table used to be drawn once, as wide as its widest cells, and handed to
 * the transcript as finished rows. Wider than the pane, those rows were then
 * word-wrapped like prose: borders landed mid-row and the rules turned into
 * stray dashes. Here the columns share the width that is actually there and a
 * long cell wraps inside its own column.
 *
 * The pane wraps its transcript at paint time, so there a table travels as ONE
 * logical line holding its cells ({@link encodeTable}) and is drawn fresh at
 * every width — it re-flows on a resize like a paragraph does.
 */

/** Starts an encoded table (ASCII group separator — never typed, never drawn). */
export const TABLE_MARK = "\u001d";
const ROW_SEP = "\u001e";
const CELL_SEP = "\u001f";

/** Narrowest a squeezed column may get before the table stacks instead. */
const MIN_COLUMN = 8;

/** Wraps one (possibly styled) cell to `width` columns. */
export type CellWrap = (cell: string, width: number) => string[];

/** A cell may not contain the separators the encoding is built from. */
function plainCell(cell: string): string {
  return cell
    .replaceAll(TABLE_MARK, " ")
    .replaceAll(ROW_SEP, " ")
    .replaceAll(CELL_SEP, " ");
}

/** One line carrying every cell of `rows`; {@link decodeTable} reverses it. */
export function encodeTable(rows: readonly (readonly string[])[]): string {
  const body = rows
    .map((cells) => cells.map(plainCell).join(CELL_SEP))
    .join(ROW_SEP);

  return `${TABLE_MARK}${body}`;
}

/** The rows of an encoded table found in `text`, or null when it has none. */
export function decodeTable(text: string): string[][] | null {
  const at = text.indexOf(TABLE_MARK);

  if (at === -1) {
    return null;
  }

  return text
    .slice(at + TABLE_MARK.length)
    .split(ROW_SEP)
    .map((row) => row.split(CELL_SEP).map((cell) => cell.trim()));
}

function cellWidth(cell: string): number {
  return displayWidth(stripSgr(cell));
}

function sum(values: readonly number[]): number {
  return values.reduce((total, value) => total + value, 0);
}

/**
 * Column widths that fit `avail` columns of cell text. Narrow columns keep
 * their natural width; the wide ones share what is left evenly. Null when even
 * the minimum does not fit.
 */
export function fitColumns(
  natural: readonly number[],
  avail: number
): number[] | null {
  if (sum(natural) <= avail) {
    return [...natural];
  }

  const widths = natural.map((n) => Math.min(n, MIN_COLUMN));
  let spare = avail - sum(widths);

  if (spare < 0) {
    return null;
  }

  while (spare > 0) {
    // Grow the narrowest column that is still short of its natural width.
    let pick = -1;

    for (const [i, width] of widths.entries()) {
      const short = width < (natural[i] ?? 0);

      if (short && (pick === -1 || width < (widths[pick] ?? 0))) {
        pick = i;
      }
    }

    if (pick === -1) {
      break;
    }

    widths[pick] = (widths[pick] ?? 0) + 1;
    spare -= 1;
  }

  return widths;
}

function padCell(cell: string, width: number): string {
  return `${cell}${" ".repeat(Math.max(0, width - cellWidth(cell)))}`;
}

/** Too narrow for columns: each record as `Header` / indented value lines. */
function stackTable(
  rows: readonly (readonly string[])[],
  color: boolean,
  maxWidth: number,
  wrapCell: CellWrap
): string[] {
  const [header, ...body] = rows;
  const width = Math.max(1, maxWidth);
  const out: string[] = [];

  for (const [r, cells] of body.entries()) {
    if (r > 0) {
      out.push("");
    }

    for (const [c, cell] of cells.entries()) {
      const label = stripSgr(header?.[c] ?? "");

      if (label.length > 0) {
        for (const line of wrapCell(label, width)) {
          out.push(paint(stripSgr(line), `${STYLE.brand}${STYLE.bold}`, color));
        }
      }

      for (const line of wrapCell(cell, Math.max(1, width - 2))) {
        out.push(`  ${line}`);
      }
    }
  }

  return out;
}

/**
 * Draw `rows` (`rows[0]` is the header) as a box table no wider than
 * `maxWidth`. Cells may carry SGR styling. Returns the rows of the drawing.
 */
export function drawTable(
  rows: readonly (readonly string[])[],
  color: boolean,
  maxWidth: number,
  wrapCell: CellWrap
): string[] {
  if (rows.length === 0) {
    return [];
  }

  const cols = Math.max(...rows.map((r) => r.length));
  const natural = Array.from({ length: cols }, (_, c) =>
    Math.max(1, ...rows.map((r) => cellWidth(r[c] ?? "")))
  );
  // Each column costs its text plus a space either side and one border.
  const widths = fitColumns(natural, maxWidth - (cols * 3 + 1));

  if (widths === null) {
    return stackTable(rows, color, maxWidth, wrapCell);
  }

  const bar = paint("│", STYLE.dim, color);
  const rule = (left: string, mid: string, right: string): string =>
    paint(
      `${left}${widths.map((w) => "─".repeat(w + 2)).join(mid)}${right}`,
      STYLE.dim,
      color
    );
  const drawn = rows.map((cells, r) => {
    const wrapped = widths.map((w, c) => {
      const cell = cells[c] ?? "";

      return cellWidth(cell) <= w ? [cell] : wrapCell(cell, w);
    });
    const height = Math.max(1, ...wrapped.map((lines) => lines.length));

    return Array.from({ length: height }, (_, k) => {
      const inner = widths
        .map((w, c) => {
          const text = wrapped[c]?.[k] ?? "";
          const cell =
            r === 0
              ? paint(
                  padCell(stripSgr(text), w),
                  `${STYLE.brand}${STYLE.bold}`,
                  color
                )
              : padCell(text, w);

          return ` ${cell} `;
        })
        .join(bar);

      return `${bar}${inner}${bar}`;
    });
  });
  const [header, ...body] = drawn;
  // Once a cell wraps, rows are no longer one line each: rule them apart.
  const ruled = drawn.some((lines) => lines.length > 1);
  const out = [rule("┌", "┬", "┐"), ...(header ?? []), rule("├", "┼", "┤")];

  for (const [i, lines] of body.entries()) {
    if (ruled && i > 0) {
      out.push(rule("├", "┼", "┤"));
    }

    out.push(...lines);
  }

  out.push(rule("└", "┴", "┘"));

  return out;
}

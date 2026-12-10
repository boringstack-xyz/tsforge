import { graphemes } from "./segments";
import { paint, STYLE } from "../render/style";
import { displayWidth } from "../render/width";

/** Columns a hard tab advances to (next multiple of 8) — terminals expand a
 *  literal `\t` to the next tab stop, and `displayWidth` can't know the column,
 *  so the editor's wrap math computes the advance here from the row position. */
const TAB_STOP = 8;

/** Display columns a grapheme occupies on the current visual row. A tab advances
 *  to the next tab stop from `col`; everything else is its intrinsic width. */
function cellWidth(g: string, col: number): number {
  return g === "\t" ? TAB_STOP - (col % TAB_STOP) : displayWidth(g);
}

export interface IEditorInput {
  lines: string[];
  cursorLine: number;
  cursorCol: number;
}

export interface IEditorOptions {
  columns: number;
  maxRows: number;
  color: boolean;
}

export interface IEditorFrame {
  frame: string;
  rows: number;
  cursorRow: number;
  cursorCol: number;
}

interface IWrappedRow {
  text: string;
  cursorRow?: number;
  cursorCol?: number;
}

interface IVisibleWindow {
  startLine: number;
  endLine: number;
  clippedAbove: boolean;
  clippedBelow: boolean;
}

/** Display width of `cells` laid out from column 0 (tabs depend on position). */
function widthOf(cells: readonly string[]): number {
  let width = 0;

  for (const g of cells) {
    width += cellWidth(g, width);
  }

  return width;
}

/**
 * Split a logical line into visual rows as `[start, end)` grapheme ranges.
 *
 * Breaks at the last space that fits, so a word moves to the next row whole;
 * the space stays at the end of the row it closes. A single word wider than
 * the row is still split at the edge — there is nowhere else to break it.
 * (Breaking at the edge always is what cut "width" into "wid" / "th".)
 */
function wrapRanges(
  cells: readonly string[],
  columns: number
): { start: number; end: number }[] {
  const ranges: { start: number; end: number }[] = [];
  let start = 0;
  let width = 0;
  // Index just past the last space on the current row (0 = no break yet).
  let breakAt = 0;

  for (let i = 0; i < cells.length; i += 1) {
    const g = cells[i] ?? "";

    // A space never starts a row: it hangs past the edge of the row it ends
    // (wrapLine clips it), or the next row would open with a stray indent.
    // `while`: after moving a word down, a wide cell can still overflow.
    while (g !== " " && width + cellWidth(g, width) > columns && width > 0) {
      const end = breakAt > start ? breakAt : i;

      ranges.push({ start, end });
      start = end;
      breakAt = 0;
      width = widthOf(cells.slice(start, i));
    }

    width += cellWidth(g, width);

    if (g === " ") {
      breakAt = i + 1;
    }
  }

  ranges.push({ start, end: cells.length });

  return ranges;
}

/** Row text with the spaces that hang past `columns` removed. */
function clipHangingSpaces(row: readonly string[], columns: number): string {
  let end = row.length;

  while (
    end > 0 &&
    row[end - 1] === " " &&
    widthOf(row.slice(0, end)) > columns
  ) {
    end -= 1;
  }

  return row.slice(0, end).join("");
}

/**
 * Wrap a single logical line into visual rows, accounting for grapheme width.
 * Returns array of { text, cursorRow, cursorCol } for rows containing the cursor,
 * or undefined cursor position if the cursor isn't in this line.
 */
function wrapLine(
  line: string,
  cursorCol: number,
  columns: number
): IWrappedRow[] {
  if (columns <= 0) {
    return [];
  }

  const cells = graphemes(line);
  const ranges = wrapRanges(cells, columns);
  const last = ranges.length - 1;

  return ranges.map((range, rowIdx) => {
    // The cursor sits ON a grapheme of this row, or after the final grapheme
    // of the line (which is the end of the last row).
    const holdsCursor =
      (cursorCol >= range.start && cursorCol < range.end) ||
      (rowIdx === last && cursorCol === cells.length);

    return {
      text: clipHangingSpaces(cells.slice(range.start, range.end), columns),
      cursorRow: holdsCursor ? rowIdx : undefined,
      // A cursor on a hanging space parks at the row's edge.
      cursorCol: holdsCursor
        ? Math.min(columns, widthOf(cells.slice(range.start, cursorCol)))
        : undefined,
    };
  });
}

/**
 * Compute the number of visual rows needed to render each logical line.
 */
function computeLineVisualRows(lines: string[], columns: number): number[] {
  return lines.map((line) => {
    const wrapped = wrapLine(line, graphemes(line).length, columns);

    return wrapped.length;
  });
}

/**
 * Try to fit lines into maxRows, ensuring cursor line is visible.
 * Returns { startLine, endLine } of the visible window.
 * The window tries to leave room for scroll indicators.
 */
function fitLinesInWindow(
  lineVisualRows: number[],
  cursorLine: number,
  maxRows: number
): { startLine: number; endLine: number } {
  // Reserve rows for indicators if needed
  const indicatorReserve = 1; // one row for above/below indicator

  let startLine = 0;
  let endLine = 0;
  let totalRows = 0;
  const availRows = maxRows - indicatorReserve;

  // Greedy: fit as many lines as possible starting from cursor line
  for (let i = cursorLine; i < lineVisualRows.length; i += 1) {
    const rows = lineVisualRows[i];

    if (rows !== undefined && totalRows + rows <= availRows) {
      totalRows += rows;
      endLine = i + 1;
    } else {
      break;
    }
  }

  // If cursor line not yet visible, back up
  if (endLine <= cursorLine) {
    endLine = cursorLine + 1;
    totalRows = 0;

    for (let i = cursorLine; i < endLine; i += 1) {
      const rows = lineVisualRows[i];

      if (rows !== undefined) {
        totalRows += rows;
      }
    }
  }

  // Fill remaining space backwards from cursor
  for (let i = cursorLine - 1; i >= 0 && totalRows < availRows; i -= 1) {
    const rows = lineVisualRows[i];

    if (rows !== undefined && totalRows + rows <= availRows) {
      totalRows += rows;
      startLine = i;
    } else {
      break;
    }
  }

  return { startLine, endLine };
}

/**
 * Compute which logical line range to display given the cursor position
 * and maxRows constraint.
 */
function computeVisibleWindow(
  lines: string[],
  cursorLine: number,
  maxRows: number,
  columns: number
): IVisibleWindow {
  if (maxRows <= 0 || lines.length === 0) {
    return {
      startLine: 0,
      endLine: 0,
      clippedAbove: false,
      clippedBelow: false,
    };
  }

  const lineVisualRows = computeLineVisualRows(lines, columns);
  const { startLine, endLine } = fitLinesInWindow(
    lineVisualRows,
    cursorLine,
    maxRows
  );

  return {
    startLine,
    endLine,
    clippedAbove: startLine > 0,
    clippedBelow: endLine < lines.length,
  };
}

/**
 * Render a single logical line and track cursor position if present.
 */
function renderLineToFrame(
  line: string,
  isCurrentLine: boolean,
  cursorCol: number,
  columns: number,
  currentTotalRows: number
): {
  frameStr: string;
  visualRowCount: number;
  cursorRow?: number;
  cursorCol?: number;
} {
  const wrapped = wrapLine(line, isCurrentLine ? cursorCol : -1, columns);
  let frameStr = "";
  let foundCursor: { row: number; col: number } | undefined;

  for (let rowIdx = 0; rowIdx < wrapped.length; rowIdx += 1) {
    const wrappedRow = wrapped[rowIdx];

    if (wrappedRow === undefined) {
      continue;
    }

    frameStr += wrappedRow.text;

    if (isCurrentLine && wrappedRow.cursorRow !== undefined) {
      foundCursor = {
        row: currentTotalRows + wrappedRow.cursorRow,
        col: wrappedRow.cursorCol ?? 0,
      };
    }

    // Add newline between visual rows (but not after last row)
    if (rowIdx < wrapped.length - 1) {
      frameStr += "\n";
    }
  }

  return {
    frameStr,
    visualRowCount: wrapped.length,
    cursorRow: foundCursor?.row,
    cursorCol: foundCursor?.col,
  };
}

/**
 * Split the main renderEditor function logic into smaller parts to reduce complexity.
 * This helper builds the output frame string from visible window lines.
 */
function buildFrameString(
  lines: string[],
  window: IVisibleWindow,
  cursorLine: number,
  cursorCol: number,
  columns: number,
  color: boolean
): {
  frame: string;
  cursorRow: number;
  cursorCol: number;
  totalRows: number;
} {
  let frame = "";
  let totalVisualRows = 0;
  let cursorRowResult = 0;
  let cursorColResult = 0;

  // Add "↑ N more" indicator if clipped above
  if (window.clippedAbove) {
    const moreCount = window.startLine;
    const indicator = paint(`↑ ${moreCount} more`, STYLE.dim, color);

    frame += indicator + "\n";
    totalVisualRows += 1;
  }

  // Render visible lines
  for (let lineIdx = window.startLine; lineIdx < window.endLine; lineIdx += 1) {
    const line = lines[lineIdx];

    if (line === undefined) {
      continue;
    }

    const isCurrentLine = lineIdx === cursorLine;
    const {
      frameStr,
      visualRowCount,
      cursorRow,
      cursorCol: cursorColRendered,
    } = renderLineToFrame(
      line,
      isCurrentLine,
      cursorCol,
      columns,
      totalVisualRows
    );

    frame += frameStr;
    totalVisualRows += visualRowCount;

    if (cursorRow !== undefined && cursorColRendered !== undefined) {
      cursorRowResult = cursorRow;
      cursorColResult = cursorColRendered;
    }

    // Add newline between logical lines (but not after last line)
    if (lineIdx < window.endLine - 1) {
      frame += "\n";
    }
  }

  // Add "↓ N more" indicator if clipped below
  if (window.clippedBelow) {
    frame += "\n";
    totalVisualRows += 1;

    const moreCount = lines.length - window.endLine;
    const indicator = paint(`↓ ${moreCount} more`, STYLE.dim, color);

    frame += indicator;
  }

  return {
    frame,
    cursorRow: cursorRowResult,
    cursorCol: cursorColResult,
    totalRows: totalVisualRows,
  };
}

/**
 * Clamp the frame's VISUAL rows to `maxRows`, keeping the cursor's row visible.
 * The logical-line windowing (fitLinesInWindow) can't sub-window WITHIN a single
 * line, so one long unwrapped line (a pasted URL/path) produces more visual rows
 * than fit; without this the caller top-slices and the cursor — and the text
 * being edited — scroll off the bottom (the cursor lands on the status bar).
 */
function windowVisualRows(
  visualRows: string[],
  cursorRow: number,
  maxRows: number
): { rows: string[]; cursorRow: number } {
  if (maxRows <= 0 || visualRows.length <= maxRows) {
    return { rows: visualRows, cursorRow };
  }

  // Center the cursor's row in the window (clamped to the ends), so scrolling a
  // long line keeps context on both sides instead of pinning the cursor to the
  // top row and dropping the preceding lines the moment it moves.
  const maxStart = visualRows.length - maxRows;
  const start = Math.max(
    0,
    Math.min(cursorRow - Math.floor(maxRows / 2), maxStart)
  );

  return {
    rows: visualRows.slice(start, start + maxRows),
    cursorRow: cursorRow - start,
  };
}

/**
 * Render the editor buffer as an ANSI-escaped frame positioned at a given
 * terminal row. Returns the frame (escape sequences + text), total rows used,
 * and the on-screen cursor position.
 */
export function renderEditor(
  input: IEditorInput,
  opts: IEditorOptions
): IEditorFrame {
  const { lines, cursorLine, cursorCol } = input;
  const { columns, maxRows, color } = opts;

  // Handle empty buffer
  if (lines.length === 0 || columns <= 0 || maxRows <= 0) {
    return { frame: "", rows: 0, cursorRow: 0, cursorCol: 0 };
  }

  // Compute visible window
  const window = computeVisibleWindow(lines, cursorLine, maxRows, columns);

  // Build the frame string and get cursor position
  const {
    frame,
    cursorRow,
    cursorCol: cursorColResult,
  } = buildFrameString(lines, window, cursorLine, cursorCol, columns, color);

  // Clamp visual rows so the cursor line is always shown, even when a single
  // logical line wraps past the window (logical-line windowing can't split it).
  const windowed = windowVisualRows(frame.split("\n"), cursorRow, maxRows);

  return {
    frame: windowed.rows.join("\n"),
    rows: windowed.rows.length,
    cursorRow: windowed.cursorRow,
    cursorCol: cursorColResult,
  };
}

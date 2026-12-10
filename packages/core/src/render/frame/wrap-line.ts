import { RESET, STYLE, paint } from "../style";
import { displayWidth, sliceToWidth } from "../width";
import { ZERO_WIDTH_SOURCE, stripSgr } from "./ansi-plain";
import { TABLE_MARK, decodeTable, drawTable } from "./table-layout";

const ESC = String.fromCharCode(27);
/** Sticky: match one zero-width code (SGR or an OSC 8 hyperlink marker) AT an
 *  index (no slicing per character). */
const CODE_AT = new RegExp(ZERO_WIDTH_SOURCE, "uy");
const SGR_RESETS: ReadonlySet<string> = new Set([`${ESC}[0m`, `${ESC}[m`]);
const LINK_PREFIX = `${ESC}]8;`;
/** Closes whatever hyperlink is open (an OSC 8 marker with an empty URL). */
const LINK_CLOSE = `${ESC}]8;;${ESC}\\`;

/** The zero-width code starting at `index`, or null when a visible char is
 *  there. */
function sgrAt(text: string, index: number): string | null {
  if (text[index] !== ESC) {
    return null;
  }

  CODE_AT.lastIndex = index;

  return CODE_AT.exec(text)?.[0] ?? null;
}

function isLinkMarker(code: string): boolean {
  return code.startsWith(LINK_PREFIX);
}

/** An OSC 8 marker with an empty URL (`ESC ] 8 ; ; ST`) closes the link. */
function isLinkClose(code: string): boolean {
  return /^.\]8;[^;]*;.{1,2}$/su.test(code);
}

/**
 * Codes still in effect after `code` joins `active`. Colour and hyperlinks are
 * separate channels: an SGR reset clears colours but leaves a link open, and a
 * link marker replaces the open link without touching colours.
 */
function nextActive(active: readonly string[], code: string): string[] {
  if (SGR_RESETS.has(code)) {
    return active.filter(isLinkMarker);
  }

  if (!isLinkMarker(code)) {
    return [...active, code];
  }

  const colours = active.filter((c) => !isLinkMarker(c));

  return isLinkClose(code) ? colours : [...colours, code];
}

/** What a row must emit to leave nothing open: reset colours, close a link. */
function closeCodes(active: readonly string[]): string {
  const colour = active.some((c) => !isLinkMarker(c)) ? RESET : "";
  const link = active.some(isLinkMarker) ? LINK_CLOSE : "";

  return `${colour}${link}`;
}

/** Left rail of an agent / user card row: the glyph plus its two-space pad. */
const OPEN_CARD_RAIL = "│  ";

/** Left-rail prefixes that must repeat on every soft-wrapped continuation row. */
const HANG_PREFIX = /^(│ {2}|│ |▌ {2}|▌ |\| {2}|\| )/;

/**
 * Wrap a (possibly ANSI) line to `cols` columns.
 * Prefers word boundaries; when the line starts with a card rail (`│  ` / `▌  `),
 * every continuation row re-emits that prefix so scrollback reflow cannot break
 * the left gutter. Closed agent rows (`│ … │`) keep both rails on each wrap.
 */
/** Chrome / cyan / plan — whichever the source line used on its rails. */
function boxedRailCode(line: string): string {
  if (line.includes(STYLE.cyan)) {
    return STYLE.cyan;
  }

  if (line.includes(STYLE.plan)) {
    return STYLE.plan;
  }

  return STYLE.chrome;
}

/** Empty closed row as one SGR span (avoids a dark/bright right-rail fleck). */
function atomicBoxedPad(cols: number, railCode: string): string {
  return paint(`│${" ".repeat(Math.max(0, cols - 2))}│`, railCode, true);
}

export function wrapAnsiLine(line: string, cols: number): string[] {
  if (cols <= 0) {
    return [""];
  }

  const plain = stripSgr(line);

  if (plain.length === 0) {
    return [""];
  }

  // Card top / bottom rules are one elastic run of `─`: resize it rather than
  // wrap it. Wrapped, a rule drawn for a wider pane became two or three ragged
  // rows of dashes; left alone on a wider pane it stopped short of the card.
  const rule = refitCardRule(line, plain, cols);

  if (rule !== null) {
    return [rule];
  }

  // An OPEN card row (`│  text`, no right rail yet) is the paragraph still
  // being streamed. Draw it closed like every finished row, so the card's
  // right edge does not vanish for the paragraph in progress.
  const open =
    parseBoxedRow(plain) === null && plain.startsWith(OPEN_CARD_RAIL);
  const railCode = boxedRailCode(line);
  const boxedLine = open ? `${line}${paint("│", railCode, true)}` : line;
  const boxedPlain = open ? `${plain}│` : plain;
  const boxed = parseBoxedRow(boxedPlain);

  // A table travels as one line of cells and is drawn here, at this width.
  if (plain.includes(TABLE_MARK)) {
    return drawTableRow(boxedLine, boxed, cols, railCode);
  }

  // Fits: still re-seal empty boxed rows. A mid-line RESET between `│…│`
  // left the right rail on the default/dark FG in iTerm on blank card rows.
  if (fitsOneRow(boxedPlain, boxed, cols)) {
    if (boxed !== null && boxed.body.trim().length === 0) {
      return [atomicBoxedPad(cols, railCode)];
    }

    if (boxed !== null) {
      return [resealBoxedRails(boxedLine, boxed, cols, railCode)];
    }

    return [line];
  }

  if (boxed !== null) {
    return wrapBoxedRow(boxedLine, boxed, cols, railCode);
  }

  return wrapHangingRow(line, plain, cols);
}

/**
 * True when the row needs no wrapping. A card row must also leave its left
 * pad free on the right: text that merely "fits" up to the right rail reads
 * as a clipped line, and unwrapped paragraphs land on that width all the time.
 */
function fitsOneRow(
  plain: string,
  boxed: IBoxedRow | null,
  cols: number
): boolean {
  if (boxed === null) {
    return displayWidth(plain) <= cols;
  }

  const rightPad = boxed.left.length - 1;

  return (
    displayWidth(boxed.body) <=
    cols - boxed.leftCols - boxed.rightCols - rightPad
  );
}

/** Word-wrap styled text to `width`; every row opens and closes its own codes. */
export function wrapStyledWords(ansi: string, width: number): string[] {
  const rows = wrapPlainWords(stripSgr(ansi), width);

  return projectSgr(ansi, rows, [], true) ?? rows;
}

/** An encoded table (see table-layout): draw it to fit, inside the card's
 *  rails when it sits in one. */
function drawTableRow(
  line: string,
  boxed: IBoxedRow | null,
  cols: number,
  railCode: string
): string[] {
  if (boxed === null) {
    return drawTable(decodeTable(line) ?? [], true, cols, wrapStyledWords);
  }

  const inner = Math.max(1, cols - boxed.leftCols - boxed.rightCols);
  const leftPad = boxed.left.slice(1);
  const left = paint("│", railCode, true) + leftPad;
  const right = paint("│", railCode, true);
  const rows = decodeTable(extractBoxedBodyAnsi(line, boxed.left.length)) ?? [];

  return drawTable(
    rows,
    true,
    Math.max(1, inner - leftPad.length),
    wrapStyledWords
  ).map((row) => {
    if (row.length === 0) {
      return atomicBoxedPad(cols, railCode);
    }

    const pad = Math.max(0, inner - displayWidth(stripSgr(row)));

    return `${left}${row}${" ".repeat(pad)}${right}`;
  });
}

/** A closed card row too wide for `cols`: wrap the body, keep both rails. */
function wrapBoxedRow(
  line: string,
  boxed: IBoxedRow,
  cols: number,
  railCode: string
): string[] {
  const inner = Math.max(1, cols - boxed.leftCols - boxed.rightCols);
  const bodyAnsi = extractBoxedBodyAnsi(line, boxed.left.length);
  const leftPad = boxed.left.slice(1); // spaces after the glyph
  const left = paint("│", railCode, true) + leftPad;
  const right = paint("│", railCode, true);
  // A rule nested in the card (a tool box, a table edge) shrinks to the inner
  // width instead of hard-breaking into rows of dashes.
  const nestedRule = shrinkRuleTail(bodyAnsi, boxed.body, inner);
  // Mirror the left pad on the right, as the card renderer does, so wrapped
  // text never runs flush against the right rail.
  const textCols = Math.max(1, inner - leftPad.length);
  const plainRows =
    nestedRule === null
      ? wrapPlainWords(boxed.body, textCols)
      : [stripSgr(nestedRule)];
  // Codes opened before the body (a card painted as one span) must reopen on
  // every row: each row's left rail ends in a RESET.
  const bodyOpen = splitAtVisible(line, boxed.left.length).active;
  const ansiRows =
    nestedRule === null
      ? (projectSgr(bodyAnsi, plainRows, bodyOpen, true) ?? plainRows)
      : [nestedRule];

  return plainRows.map((row, i) => {
    if (row.length === 0) {
      return atomicBoxedPad(cols, railCode);
    }

    const pad = Math.max(0, inner - displayWidth(row));

    return `${left}${ansiRows[i] ?? row}${" ".repeat(pad)}${right}`;
  });
}

/** An open row too wide for `cols`: wrap, repeating a card rail if it has one. */
function wrapHangingRow(line: string, plain: string, cols: number): string[] {
  const hang = HANG_PREFIX.exec(plain);

  if (hang === null) {
    return wrapIndentedRow(line, plain, cols);
  }

  const prefix = hang[1] ?? "";
  const inner = Math.max(1, cols - displayWidth(prefix));
  const bodyRows = wrapPlainWords(plain.slice(prefix.length), inner);
  const split = splitAtVisible(line, prefix.length);
  const styled = projectSgr(split.tail, bodyRows, split.active, false);

  if (styled === null) {
    return bodyRows.map((row) => `${prefix}${row}`);
  }

  return styled.map((row) => `${split.head}${row}`);
}

/** Leading spaces, then an optional one-glyph bullet (`● `, `⚠ `, `- `). */
const INDENT_AND_BULLET = /^( *)([^\sA-Za-z0-9] )?/u;

/**
 * A plain (rail-less) row too wide for `cols`. The first row keeps its own
 * indent; continuation rows hang under the text — past the bullet when there
 * is one. The word wrap alone swallowed leading spaces, so a wrapped notice
 * jumped out to column 0 and its second line started under the bullet's margin.
 */
function wrapIndentedRow(line: string, plain: string, cols: number): string[] {
  const match = INDENT_AND_BULLET.exec(plain);
  const indent = (match?.[1] ?? "").length;
  const hangCols = indent + displayWidth(match?.[2] ?? "");
  // An indent that eats most of the row would leave no room to wrap into.
  const usable = hangCols * 2 <= cols;
  const first = usable ? indent : 0;
  const rest = usable ? hangCols : 0;
  const bodyRows = wrapPlainWords(plain.slice(first), Math.max(1, cols - rest));
  const split = splitAtVisible(line, first);
  const styled =
    projectSgr(split.tail, bodyRows, split.active, false) ?? bodyRows;

  return styled.map((row, i) =>
    i === 0 ? `${split.head}${row}` : `${" ".repeat(rest)}${row}`
  );
}

/**
 * Split `line` after its first `visible` printable characters. `active` is the
 * SGR state the head leaves behind, so the tail can be wrapped on its own.
 */
function splitAtVisible(
  line: string,
  visible: number
): { head: string; tail: string; active: string[] } {
  let active: string[] = [];
  let seen = 0;
  let i = 0;

  while (i < line.length && seen < visible) {
    const code = sgrAt(line, i);

    if (code === null) {
      seen += 1;
      i += 1;
    } else {
      active = nextActive(active, code);
      i += code.length;
    }
  }

  return { head: line.slice(0, i), tail: line.slice(i), active };
}

/**
 * Put the SGR codes of `ansi` back onto `plainRows` — the rows a plain-text
 * wrap produced from `stripSgr(ansi)`. Every row is self-contained: it reopens
 * the codes in effect where it starts and resets what it leaves open, so a
 * colour never bleeds into the pane chrome and never dies at the first wrap.
 *
 * The wrap only ever drops spaces (at a break), so the two are aligned by
 * walking them together. Returns null if they do not line up — the caller then
 * falls back to the plain rows, which is the old behaviour.
 *
 * `inherited` is the SGR state in effect just before `ansi`.
 */
function projectSgr(
  ansi: string,
  plainRows: readonly string[],
  inherited: readonly string[],
  selfContained: boolean
): string[] | null {
  const out: string[] = [];

  // selfContained: nothing is in effect when a row starts (the caller puts a
  // reset rail in front), so every row — the first too — opens its own codes.
  // Otherwise the first row inherits the state and later rows restore it.
  const open = (active: readonly string[]): string => {
    if (selfContained) {
      return active.join("");
    }

    return out.length === 0
      ? ""
      : `${inherited.length > 0 ? RESET : ""}${active.join("")}`;
  };

  let active: string[] = [...inherited];
  let row = 0;
  let pos = 0;
  let cur = open(active);

  const closeRow = (): void => {
    out.push(`${cur}${closeCodes(active)}`);
    row += 1;
    pos = 0;
    cur = open(active);
  };

  for (let i = 0; i < ansi.length;) {
    const code = sgrAt(ansi, i);

    if (code !== null) {
      cur += code;
      active = nextActive(active, code);
      i += code.length;
      continue;
    }

    const ch = ansi[i] ?? "";

    i += 1;

    // Current row is used up: the char either starts the next non-empty row
    // or is a space the wrap dropped at the break.
    while (
      pos >= (plainRows[row]?.length ?? 0) &&
      plainRows[nextFilledRow(plainRows, row)]?.[0] === ch
    ) {
      closeRow();
    }

    if (plainRows[row]?.[pos] === ch) {
      cur += ch;
      pos += 1;
    } else if (ch !== " ") {
      return null;
    }
  }

  while (row < plainRows.length) {
    if (pos < (plainRows[row]?.length ?? 0)) {
      return null;
    }

    closeRow();
  }

  return out;
}

/** Index of the first non-empty row after `row` (or one past the end). */
function nextFilledRow(rows: readonly string[], row: number): number {
  let next = row + 1;

  while (next < rows.length && (rows[next]?.length ?? 0) === 0) {
    next += 1;
  }

  return next;
}

/** Closing card rule: `└────┘` (or open `└────`). */
const CARD_BOTTOM = /^[└╰]─+[┘╯]?$/u;
/** Card top rule: a role badge, then the hairline, then `┐`. */
const CARD_TOP = /^[^─│┌┬┼├└╰]+─+[┐╮]$/u;
/** Title-tabbed box top: `┌─ title ─────`. */
const BOX_TOP = /^┌─ .*? ─+$/u;
/** Any text that ends in a run of `─`, optionally closed by a corner. */
const RULE_TAIL = /^(.*?)(─{3,})([┐┘╮╯┤]?)$/u;

/**
 * Resize the trailing `─` run of a card rule so the row is exactly `cols`
 * wide. Null when the line is not a card rule (or its fixed part cannot fit).
 */
function refitCardRule(
  line: string,
  plain: string,
  cols: number
): string | null {
  if (
    !CARD_BOTTOM.test(plain) &&
    !CARD_TOP.test(plain) &&
    !BOX_TOP.test(plain)
  ) {
    return null;
  }

  return resizeRuleTail(line, plain, cols);
}

/** Shrink (never grow) a rule that is wider than `cols`; null if not a rule. */
function shrinkRuleTail(
  line: string,
  plain: string,
  cols: number
): string | null {
  if (displayWidth(plain) <= cols) {
    return null;
  }

  return resizeRuleTail(line, plain, cols);
}

/** Rewrite the last `─` run of `line` so its visible width becomes `cols`. */
function resizeRuleTail(
  line: string,
  plain: string,
  cols: number
): string | null {
  const match = RULE_TAIL.exec(plain);

  if (match === null) {
    return null;
  }

  const fixed = displayWidth(match[1] ?? "") + displayWidth(match[3] ?? "");
  const dashes = cols - fixed;
  const end = line.lastIndexOf("─") + 1;
  let start = end;

  while (start > 0 && line[start - 1] === "─") {
    start -= 1;
  }

  // The run must be one unbroken span in the styled line too, or the slice
  // below would leave part of it behind.
  if (dashes < 1 || end - start !== (match[2] ?? "").length) {
    return null;
  }

  return `${line.slice(0, start)}${"─".repeat(dashes)}${line.slice(end)}`;
}

/**
 * Keep content SGR, but force both rails to `railCode` and pad to `cols`
 * so the right │ cannot inherit a stale/default foreground.
 */
function resealBoxedRails(
  line: string,
  boxed: {
    left: string;
    leftCols: number;
    rightCols: number;
    body: string;
  },
  cols: number,
  railCode: string
): string {
  const inner = Math.max(1, cols - boxed.leftCols - boxed.rightCols);
  const bodyAnsi = extractBoxedBodyAnsi(line, boxed.left.length);
  const pad = Math.max(0, inner - displayWidth(boxed.body));
  const leftPad = boxed.left.slice(1);
  const left = paint("│", railCode, true) + leftPad;
  const right = paint("│", railCode, true);
  // A card painted as one span opens its colour before the left rail; the
  // re-painted rail resets it, so the body has to open it again.
  const bodyOpen = splitAtVisible(line, boxed.left.length).active.join("");
  const body =
    bodyOpen.length > 0 ? `${bodyOpen}${bodyAnsi}${RESET}` : bodyAnsi;

  return `${left}${body}${" ".repeat(pad)}${right}`;
}

/** Visible body between the leading `│…` rail and the trailing `│`. */
function extractBoxedBodyAnsi(line: string, leftPlainLen: number): string {
  const start = splitAtVisible(line, leftPlainLen).head.length;

  const lastPipe = line.lastIndexOf("│");

  if (lastPipe <= start) {
    return "";
  }

  // Drop the trailing rail and any SGR that paints it (…chrome│reset).
  let end = lastPipe;

  while (end > start && line[end - 1] === "m") {
    const esc = line.lastIndexOf("\x1b", end - 1);

    if (esc < start || line[esc + 1] !== "[") {
      break;
    }

    end = esc;
  }

  return line.slice(start, end).trimEnd();
}

interface IBoxedRow {
  left: string;
  right: string;
  leftCols: number;
  rightCols: number;
  body: string;
}

/** Detect a closed card row: `│ … │`. */
function parseBoxedRow(plain: string): IBoxedRow | null {
  if (!plain.startsWith("│") || !plain.endsWith("│") || plain.length < 2) {
    return null;
  }

  // `│  content… │` / `│ content… │` / `│content…│` — keep the left pad intact.
  const left = plain.startsWith("│  ")
    ? "│  "
    : plain.startsWith("│ ")
      ? "│ "
      : "│";
  const right = "│";
  const body = plain.slice(left.length, plain.length - right.length).trimEnd();

  return {
    left,
    right,
    leftCols: displayWidth(left),
    rightCols: displayWidth(right),
    body,
  };
}

/** Hard-break one token wider than `width` into `out`; return the leftover. */
function breakWideToken(word: string, width: number, out: string[]): string {
  let rest = word;

  while (displayWidth(rest) > width) {
    const head = sliceToWidth(rest, width);

    if (head.text.length === 0) {
      out.push(rest.slice(0, 1));
      rest = rest.slice(1);
      continue;
    }

    out.push(head.text);
    rest = rest.slice(head.text.length);
  }

  return rest;
}

/** Word-wrap plain text; hard-break a single token wider than `width`. */
function wrapPlainWords(text: string, width: number): string[] {
  if (width <= 0) {
    return [text];
  }

  const out: string[] = [];

  for (const rawLine of text.split("\n")) {
    // Keep the line's own indent on its first row (code in a card); an indent
    // that eats most of the row would leave nothing to wrap into.
    const indent = /^ */u.exec(rawLine)?.[0] ?? "";
    const keep = indent.length * 2 <= width ? indent : "";
    let cur = keep;
    let fresh = true;

    for (const word of rawLine.slice(indent.length).split(" ")) {
      const candidate =
        fresh || cur.length === 0 ? `${cur}${word}` : `${cur} ${word}`;

      fresh = false;

      if (displayWidth(candidate) <= width) {
        cur = candidate;
        continue;
      }

      // A word wider than the whole row (a long path, a URL) is going to be
      // split anyway — start it on the current row instead of stranding what
      // came before it (a list bullet, "see") on a row of its own.
      if (displayWidth(word) > width) {
        cur = breakWideToken(candidate, width, out);
        continue;
      }

      if (cur.trim().length > 0) {
        out.push(cur);
      }

      cur = breakWideToken(word, width, out);
    }

    out.push(cur);
  }

  return out.length > 0 ? out : [""];
}

/** Wrap every logical line; empty input → one empty row. */
export function wrapAnsiLines(
  lines: readonly string[],
  cols: number
): string[] {
  if (lines.length === 0) {
    return [""];
  }

  const out: string[] = [];

  for (const line of lines) {
    out.push(...wrapAnsiLine(line, cols));
  }

  return out;
}

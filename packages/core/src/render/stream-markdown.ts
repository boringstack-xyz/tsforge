import { formatTables, highlightCode, styleInline } from "./markdown";
import type { ITableLayout } from "./render.types";

/** A GFM table's second row: `|---|:--:|`. Needs a pipe, so a `---` rule in
 *  prose is not mistaken for one. */
const TABLE_SEPARATOR = /^\s*\|?\s*:?-+:?\s*(?:\|\s*:?-+:?\s*)*\|?\s*$/;

function isTableSeparator(line: string): boolean {
  return line.includes("|") && TABLE_SEPARATOR.test(line);
}

/**
 * Incremental markdown renderer for the live-streamed answer (token channel
 * `content`). Append-only — no cursor tricks, so scrollback is never corrupted:
 * prose and fenced ```code``` flush as each line completes; a GFM `|` table is
 * held and emitted fully formatted the moment it closes, producing the same
 * box table the settled renderMarkdown pass would. Pure string→string (no
 * I/O), so it is unit-testable and reusable by any front end.
 *
 * Code is highlighted a LINE at a time. A construct spanning lines (a block
 * comment, a template string) can be coloured differently from the settled
 * render — the price of seeing a long code block as it is written instead of
 * a blank screen until its closing fence.
 */
export class StreamingMarkdown {
  /** Trailing text of the current, not-yet-complete line. */
  private partial = "";
  /** Completed lines held while inside a table block. */
  private held: string[] = [];
  private fenceLang = "";
  /** `table?` = one line with a pipe is held: it is a table header only if
   *  the NEXT line is a separator row. */
  private mode: "prose" | "fence" | "table" | "table?" = "prose";
  private streamed = false;

  /** True once any content streamed since the last reset() — the settled
   *  `message` event uses this to skip its (duplicate) full render. */
  get sawContent(): boolean {
    return this.streamed;
  }

  /** Feed a streamed chunk; returns whatever is ready to print NOW. */
  push(text: string, color: boolean, layout?: ITableLayout): string {
    // First content of a turn opens with a blank separator, matching the
    // leading "\n" the settled message render used to add.
    let out = this.streamed ? "" : "\n";

    this.streamed = true;
    this.partial += text;

    let nl = this.partial.indexOf("\n");

    while (nl !== -1) {
      const line = this.partial.slice(0, nl);

      this.partial = this.partial.slice(nl + 1);
      out += this.takeLine(line, color, layout);
      nl = this.partial.indexOf("\n");
    }

    return out;
  }

  /** Emit anything still held — the closing table of an answer, or the
   *  partial last line on abort — and clear the buffers (not the latch). */
  flush(color: boolean, layout?: ITableLayout): string {
    let out = "";

    if (this.mode === "table") {
      out += `${formatTables(this.held.join("\n"), color, layout)}\n`;
    } else if (this.mode === "table?") {
      out += this.heldAsProse(color);
    }

    if (this.partial.length > 0) {
      // An open fence holds no lines (they were printed as they completed);
      // its unfinished last line is code, not prose.
      out +=
        this.mode === "fence"
          ? `${highlightCode(this.partial, this.fenceLang, color)}\n`
          : `${styleInline(this.partial, color)}\n`;
    }

    this.mode = "prose";
    this.held = [];
    this.partial = "";

    return out;
  }

  /** Forget everything, including the streamed latch (turn fully consumed). */
  reset(): void {
    this.flush(false);
    this.streamed = false;
  }

  /** The held lines as ordinary prose (they turned out not to be a table). */
  private heldAsProse(color: boolean): string {
    return this.held.map((l) => `${styleInline(l, color)}\n`).join("");
  }

  /** Consume one completed line according to the current block mode. */
  private takeLine(
    line: string,
    color: boolean,
    layout?: ITableLayout
  ): string {
    if (this.mode === "fence") {
      if (/^\s*```\s*$/.test(line)) {
        this.mode = "prose";

        return "";
      }

      return `${highlightCode(line, this.fenceLang, color)}\n`;
    }

    if (this.mode === "table?") {
      if (isTableSeparator(line)) {
        this.mode = "table";
        this.held.push(line);

        return "";
      }

      // Not a table after all: the held line was prose with a pipe in it.
      const prose = this.heldAsProse(color);

      this.mode = "prose";
      this.held = [];

      return prose + this.takeLine(line, color, layout);
    }

    if (this.mode === "table") {
      if (line.includes("|")) {
        this.held.push(line);

        return "";
      }

      const block = `${formatTables(this.held.join("\n"), color, layout)}\n`;

      this.mode = "prose";
      this.held = [];

      // The line that ended the table is a fresh prose/fence-opener line.
      return block + this.takeLine(line, color, layout);
    }

    const fence = /^\s*```([\w-]*)\s*$/.exec(line);

    if (fence !== null) {
      this.mode = "fence";
      this.fenceLang =
        fence[1] !== undefined && fence[1].length > 0 ? fence[1] : "typescript";

      return "";
    }

    if (line.includes("|")) {
      this.mode = "table?";
      this.held = [line];

      return "";
    }

    return `${styleInline(line, color)}\n`;
  }
}

/**
 * Markdown tables that fit the width they are shown in.
 *
 * A table was drawn once at the width of its widest cells and then treated as
 * finished text. In a pane narrower than the table, the transcript word-wrapped
 * those rows like prose — borders mid-row, rules broken into stray dashes. The
 * card rail also collapsed every run of spaces, so columns never lined up (and
 * code lost its indentation).
 */
import { describe, expect, test } from "bun:test";
import { makeAgentRail } from "../src/render/agent-rail";
import { agentCardBody, renderEvent, tableLayoutFor } from "../src/render/ansi";
import { table } from "../src/render/box";
import { stripSgr } from "../src/render/frame/ansi-plain";
import {
  TABLE_MARK,
  decodeTable,
  drawTable,
  encodeTable,
  fitColumns,
} from "../src/render/frame/table-layout";
import { wrapAnsiLines, wrapStyledWords } from "../src/render/frame/wrap-line";
import { renderMarkdown } from "../src/render/markdown";
import { displayWidth } from "../src/render/width";

const LONG =
  "~460 (209 GET / 148 POST / 58 PUT / 46 DELETE) across ~100 router modules";
const MD = [
  "| Surface | Scale | Migration cost |",
  "|---|---|---|",
  `| Routes | ${LONG} | Mechanical but wide |`,
  "| Tests | 73 e2e | **Your biggest asset** |",
].join("\n");
const ROWS = [
  ["Surface", "Scale", "Migration cost"],
  ["Routes", LONG, "Mechanical but wide"],
  ["Tests", "73 e2e", "ok"],
];

function widths(rows: readonly string[]): number[] {
  return rows.map((row) => displayWidth(stripSgr(row)));
}

/** Text of one column, top to bottom, with the wrap undone. */
function columnText(rows: readonly string[], column: number): string {
  return rows
    .map((row) => stripSgr(row))
    .filter((row) => row.startsWith("│"))
    .map((row) => (row.split("│")[column + 1] ?? "").trim())
    .filter((cell) => cell.length > 0)
    .join(" ");
}

describe("fitColumns", () => {
  test("columns that fit keep their natural width", () => {
    expect(fitColumns([6, 20, 9], 40)).toEqual([6, 20, 9]);
  });

  test("too wide: short columns stay whole, the wide one takes the rest", () => {
    const fitted = fitColumns([6, 73, 19], 60);

    expect(fitted).toEqual([6, 35, 19]);
  });

  test("no room even for minimum columns → null (caller stacks)", () => {
    expect(fitColumns([30, 30, 30], 20)).toBeNull();
  });
});

describe("drawTable", () => {
  test("never exceeds the width, and every row is the same width", () => {
    for (const max of [120, 80, 61, 44]) {
      const rows = drawTable(ROWS, true, max, wrapStyledWords);
      const w = widths(rows);

      expect(Math.max(...w)).toBeLessThanOrEqual(max);
      expect(new Set(w).size).toBe(1);
    }
  });

  test("a long cell wraps inside its own column, losing no text", () => {
    const rows = drawTable(ROWS, false, 60, wrapStyledWords);

    expect(rows.length).toBeGreaterThan(7);
    expect(columnText(rows, 1)).toBe(`Scale ${LONG} 73 e2e`);
    expect(columnText(rows, 0)).toBe("Surface Routes Tests");

    // Borders are intact on every row: same number of column bars.
    for (const row of rows.filter((r) => r.startsWith("│"))) {
      expect(row.split("│").length).toBe(5);
    }
  });

  test("wrapped rows are ruled apart; one-line rows are not", () => {
    const tight = drawTable(ROWS, false, 60, wrapStyledWords);
    const roomy = drawTable(ROWS, false, 200, wrapStyledWords);

    expect(tight.filter((r) => r.startsWith("├")).length).toBe(2);
    expect(roomy.filter((r) => r.startsWith("├")).length).toBe(1);
    expect(roomy.length).toBe(6);
  });

  test("too narrow for columns: stacked as header / value, within the width", () => {
    const rows = drawTable(ROWS, false, 24, wrapStyledWords);

    expect(Math.max(...widths(rows))).toBeLessThanOrEqual(24);
    expect(rows.join("\n")).not.toContain("│");
    expect(rows[0]).toBe("Surface");
    expect(rows[1]).toBe("  Routes");
    expect(rows.join(" ").replace(/\s+/gu, " ")).toContain(LONG);
  });

  test("table() with no width keeps the natural, one-line-per-row drawing", () => {
    expect(table(ROWS, false).split("\n").length).toBe(6);
  });
});

describe("encode / decode", () => {
  test("round-trips cells, and a line without a table decodes to null", () => {
    expect(decodeTable(`│  ${encodeTable(ROWS)}`)).toEqual(ROWS);
    expect(decodeTable("plain text")).toBeNull();
  });
});

describe("markdown tables", () => {
  test("fixed layout: drawn to the given width, inline markdown styled not literal", () => {
    const out = renderMarkdown(MD, true, { width: 60, reflow: false });
    const rows = out.split("\n");

    expect(Math.max(...widths(rows))).toBeLessThanOrEqual(60);
    expect(stripSgr(out)).not.toContain("**");
    expect(stripSgr(out)).toContain("Your biggest");
  });

  test("reflow layout: one encoded line, drawn by the wrap at each width", () => {
    const out = renderMarkdown(MD, true, { width: Infinity, reflow: true });

    expect(out.split("\n").length).toBe(1);
    expect(out.startsWith(TABLE_MARK)).toBe(true);

    const card = agentCardBody(out, true, 80, true).split("\n");

    for (const cols of [120, 72, 50, 30]) {
      const rows = wrapAnsiLines(card, cols);
      const plain = rows.map((r) => stripSgr(r));

      // Every row is a full-width closed card row — nothing spills or wraps.
      expect(new Set(widths(rows))).toEqual(new Set([cols]));

      for (const row of plain) {
        expect(row.startsWith("│")).toBe(true);
        expect(row.endsWith("│")).toBe(true);
        expect(row).not.toContain(TABLE_MARK);
      }

      expect(plain.join(" ").replace(/[│\s]+/gu, " ")).toContain(
        "router modules"
      );
    }

    // Wide enough → a real box table; the narrowest → stacked, no table bars.
    expect(stripSgr(wrapAnsiLines(card, 120).join("\n"))).toContain("┌");
    expect(stripSgr(wrapAnsiLines(card, 30).join("\n"))).not.toContain("┌");
  });

  test("tableLayoutFor: pane → reflow; terminal → inside the card; plain log → natural", () => {
    expect(tableLayoutFor({ reflow: true, columns: 80 }).reflow).toBe(true);

    const card = tableLayoutFor({ columns: 80 });

    expect(card.reflow).toBe(false);
    expect(card.width).toBeLessThan(80);
    expect(card.width).toBeGreaterThan(60);
    expect(tableLayoutFor({ color: false }).width).toBe(Infinity);
  });

  test("a streamed table honours the layout passed to renderEvent", () => {
    const token = (message: string) =>
      renderEvent(
        { kind: "token", task: "t", channel: "content", message },
        { color: true, columns: 70 }
      );
    const end = (): string =>
      renderEvent(
        { kind: "message", task: "t", message: "" },
        { color: true, columns: 70 }
      );
    const max = tableLayoutFor({ columns: 70 }).width;
    const tableRows = (out: string): string[] =>
      out.split("\n").filter((r) => stripSgr(r).includes("│"));

    // Closed by the prose line after it — drawn while still streaming.
    const midStream = tableRows(token(`${MD}\nafter\n`));

    end();

    // Still open when the answer ends — drawn by the closing flush.
    const atEnd = tableRows(token(`${MD}\n`) + end());

    for (const rows of [midStream, atEnd]) {
      expect(rows.length).toBeGreaterThan(4);
      expect(Math.max(...widths(rows))).toBeLessThanOrEqual(max);
    }
  });
});

describe("the card rail keeps spaces as written", () => {
  const railed = (text: string, width: number): string[] => {
    const rail = makeAgentRail("│  ", () => width, "│");

    return `${rail.feed(text)}${rail.flush()}`.replace(/\n$/u, "").split("\n");
  };

  test("code keeps its indentation and inner runs of spaces", () => {
    expect(railed("if (x) {\n    return  1;\n}\n", 20)).toEqual([
      "│  if (x) {            │",
      "│      return  1;      │",
      "│  }                   │",
    ]);
  });

  test("unbounded (pane) rail keeps them too", () => {
    expect(railed("a\n    b   c\n", Infinity)).toEqual([
      "│  a│",
      "│      b   c│",
    ]);
  });

  test("the spaces a soft wrap lands on are dropped, not carried down", () => {
    const rows = railed("aaaaaaaaaaaaaaaa   bbbbbbbbbbbb\n", 20);

    expect(rows).toEqual([
      "│  aaaaaaaaaaaaaaaa    │",
      "│  bbbbbbbbbbbb        │",
    ]);
  });

  test("a wrapped card row keeps the indent of its first row", () => {
    const row = `│      ${"word ".repeat(12).trim()}│`;
    const rows = wrapAnsiLines([row], 40);

    expect(rows.length).toBeGreaterThan(1);
    expect(stripSgr(rows[0] ?? "").startsWith("│      word")).toBe(true);
    expect(stripSgr(rows[1] ?? "").startsWith("│  word")).toBe(true);
    expect(new Set(widths(rows))).toEqual(new Set([40]));
  });
});

import { test, expect } from "bun:test";
import { renderEditor } from "../src/editor/view";

test("two unwrapped lines return exact row count", () => {
  const r = renderEditor(
    { lines: ["hello", "world"], cursorLine: 0, cursorCol: 0 },
    { columns: 40, maxRows: 6, color: false }
  );

  expect(r.rows).toBe(2);
  expect(r.frame).toContain("hello");
  expect(r.frame).toContain("world");
});

test("cursor on second unwrapped line has correct coordinates", () => {
  const r = renderEditor(
    { lines: ["hello", "world"], cursorLine: 1, cursorCol: 3 },
    { columns: 40, maxRows: 6, color: false }
  );

  expect(r.rows).toBe(2);
  expect(r.cursorRow).toBe(1);
  expect(r.cursorCol).toBe(3);
});

test("wrapped line computes rows and cursor position correctly", () => {
  const long = "x".repeat(50);
  const r = renderEditor(
    { lines: [long], cursorLine: 0, cursorCol: 50 },
    { columns: 20, maxRows: 6, color: false }
  );

  expect(r.rows).toBe(3);
  expect(r.cursorRow).toBe(2);
  expect(r.cursorCol).toBe(10);
});

test("one long line wrapping past maxRows keeps the cursor visible (regression)", () => {
  // 200 chars at width 20 = 10 visual rows, but only 4 rows of space. The window
  // must scroll so the cursor (at the tail) stays inside the block — otherwise
  // the caller top-slices and the cursor lands off the block (on the status bar).
  const long = "Z".repeat(200);
  const r = renderEditor(
    { lines: [long], cursorLine: 0, cursorCol: 200 },
    { columns: 20, maxRows: 4, color: false }
  );

  const visualRows = r.frame.split("\n");

  expect(r.rows).toBe(4);
  expect(visualRows.length).toBe(4);
  expect(r.cursorRow).toBeGreaterThanOrEqual(0);
  expect(r.cursorRow).toBeLessThan(r.rows);
  // The cursor's visual row must actually contain the line's text.
  expect(visualRows[r.cursorRow]).toContain("Z");
});

test("empty buffer returns zero rows", () => {
  const r = renderEditor(
    { lines: [], cursorLine: 0, cursorCol: 0 },
    { columns: 40, maxRows: 6, color: false }
  );

  expect(r.rows).toBe(0);
  expect(r.cursorRow).toBe(0);
  expect(r.cursorCol).toBe(0);
  expect(r.frame).toBe("");
});

test("tall buffer clips with indicator and cursor in valid range", () => {
  const lines = Array.from({ length: 20 }, (_, i) => `line ${i}`);
  const r = renderEditor(
    { lines, cursorLine: 19, cursorCol: 0 },
    { columns: 40, maxRows: 6, color: false }
  );

  expect(r.rows).toBeLessThanOrEqual(6);
  expect(r.frame).toContain("more");
  expect(r.cursorRow).toBeGreaterThanOrEqual(0);
  expect(r.cursorRow).toBeLessThan(r.rows);
});

test("single line renders one row", () => {
  const r = renderEditor(
    { lines: ["hello"], cursorLine: 0, cursorCol: 5 },
    { columns: 40, maxRows: 6, color: false }
  );

  expect(r.rows).toBe(1);
  expect(r.frame).toContain("hello");
  expect(r.cursorRow).toBe(0);
});

// region: Gemini PR #52 regression tests

test("a hard tab advances the cursor to the next tab stop", () => {
  // "\tab": the tab expands to column 8 (a terminal's default tab stop), then
  // "a","b" → the cursor sits at display column 10, not 2.
  const r = renderEditor(
    { lines: ["\tab"], cursorLine: 0, cursorCol: 3 },
    { columns: 40, maxRows: 6, color: false }
  );

  expect(r.cursorCol).toBe(10);
});

test("emoji wrap and cursor positioning is display-width-correct", () => {
  // 👍 is one grapheme (multiple UTF-16 units) that occupies TWO columns.
  // Line: "hello_" (6 cols) + 👍 (2 cols) = 8 cols → fills an 8-column row exactly,
  // so "world" wraps to the second row. Cursor at grapheme 7 = start of "world".
  // (No space in the line, so this is the edge break, not a word break.)
  const line = "hello_👍world";
  const r = renderEditor(
    { lines: [line], cursorLine: 0, cursorCol: 7 },
    { columns: 8, maxRows: 6, color: false }
  );

  // The line wraps into 2 rows, and the emoji is NOT crowded past the edge.
  expect(r.rows).toBe(2);
  expect(r.frame.split("\n")[0]).toBe("hello_👍");
  expect(r.cursorRow).toBe(1); // cursor is on the second visual row
  expect(r.cursorCol).toBe(0); // at column 0 of the second row ("world")
});

test("a long draft wraps at word boundaries, not mid-word", () => {
  const line = "the quick brown fox jumps";
  const r = renderEditor(
    { lines: [line], cursorLine: 0, cursorCol: line.length },
    { columns: 12, maxRows: 6, color: false }
  );

  // 12 columns: "the quick br|own" at the edge used to be the break.
  expect(r.frame.split("\n")).toEqual(["the quick ", "brown fox ", "jumps"]);
  expect(r.cursorRow).toBe(2);
  expect(r.cursorCol).toBe(5);
});

test("the cursor follows a word that moved to the next row", () => {
  const line = "the quick brown";
  // Grapheme 12 is the "o" of "brown", which word-wrap puts on row 1, col 2.
  const r = renderEditor(
    { lines: [line], cursorLine: 0, cursorCol: 12 },
    { columns: 12, maxRows: 6, color: false }
  );

  expect(r.frame.split("\n")).toEqual(["the quick ", "brown"]);
  expect(r.cursorRow).toBe(1);
  expect(r.cursorCol).toBe(2);
});

test("a word wider than the row still breaks at the edge", () => {
  const r = renderEditor(
    { lines: ["ab abcdefghijkl"], cursorLine: 0, cursorCol: 0 },
    { columns: 6, maxRows: 6, color: false }
  );

  expect(r.frame.split("\n")).toEqual(["ab ", "abcdef", "ghijkl"]);
});

test("a wide cell after a moved word wraps again instead of overflowing", () => {
  // " abcd" fills all 5 columns; 👍 needs 2. Moving "abcd" down leaves 4 used,
  // so the emoji still does not fit and must take a third row — one wrap per
  // cell would have left a 6-column row in a 5-column box.
  const r = renderEditor(
    { lines: [" abcd👍"], cursorLine: 0, cursorCol: 0 },
    { columns: 5, maxRows: 6, color: false }
  );

  expect(r.frame.split("\n")).toEqual([" ", "abcd", "👍"]);
});

test("a space at the edge hangs instead of indenting the next row", () => {
  // "ab cd" fills all 5 columns; the space after it must not open row 1.
  const r = renderEditor(
    { lines: ["ab cd ef"], cursorLine: 0, cursorCol: 5 },
    { columns: 5, maxRows: 6, color: false }
  );

  expect(r.frame.split("\n")).toEqual(["ab cd", "ef"]);
  // The cursor is on that hanging space: parked at the edge of row 0.
  expect(r.cursorRow).toBe(0);
  expect(r.cursorCol).toBe(5);
});

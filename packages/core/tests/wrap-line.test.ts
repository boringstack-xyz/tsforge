import { test, expect, describe } from "bun:test";
import { wrapAnsiLine, wrapAnsiLines } from "../src/render/frame/wrap-line";
import { stripSgr } from "../src/render/frame/ansi-plain";

describe("wrapAnsiLine", () => {
  test("short line stays one row and keeps SGR", () => {
    const red = "\x1b[31mhi\x1b[0m";

    expect(wrapAnsiLine(red, 10)).toEqual([red]);
  });

  test("long plain line hard-splits when there are no spaces", () => {
    expect(wrapAnsiLine("abcdefghij", 4)).toEqual(["abcd", "efgh", "ij"]);
  });

  test("overflow keeps SGR on every wrapped row, each row self-contained", () => {
    const red = "\x1b[31mabcdefgh\x1b[0m";

    expect(wrapAnsiLine(red, 3)).toEqual([
      "\x1b[31mabc\x1b[0m",
      "\x1b[31mdef\x1b[0m",
      "\x1b[31mgh\x1b[0m",
    ]);
  });

  test("a style that starts mid-line carries onto the rows it spans, and stops", () => {
    const line = "plain \x1b[1mbold words here\x1b[0m then plain again";
    const rows = wrapAnsiLine(line, 11);

    expect(rows.map(stripSgr)).toEqual([
      "plain bold",
      "words here",
      "then plain",
      "again",
    ]);
    // Row 0 opens bold itself; row 1 must reopen it; rows after the reset must
    // carry no code at all.
    expect(rows[0]).toBe("plain \x1b[1mbold\x1b[0m");
    expect(rows[1]).toBe("\x1b[1mwords here\x1b[0m");
    expect(rows[2]).toBe("then plain");
    expect(rows[3]).toBe("again");
  });

  test("wrapped rows inside a closed card keep the body colour", () => {
    const chrome = "\x1b[38;2;82;82;91m";
    const reset = "\x1b[0m";
    const green = "\x1b[32m";
    const row = `${chrome}│${reset}  ${green}hello wonderful world${reset}   ${chrome}│${reset}`;
    const rows = wrapAnsiLine(row, 16);

    expect(rows.map(stripSgr)).toEqual([
      "│  hello       │",
      "│  wonderful   │",
      "│  world       │",
    ]);

    for (const r of rows) {
      expect(r).toContain(green);
    }
  });

  test("a wrapped notice keeps its indent, its style, and hangs under the text", () => {
    const bold = "\x1b[1m";
    const reset = "\x1b[0m";
    // The shape renderToolEvent emits: two-space indent, bullet, bold text.
    const notice = `  ${bold}● MCP server 'linear' failed to connect: connect timed out after 8000ms${reset}`;
    const rows = wrapAnsiLine(notice, 40);

    expect(rows.map(stripSgr)).toEqual([
      "  ● MCP server 'linear' failed to",
      "    connect: connect timed out after",
      "    8000ms",
    ]);

    for (const row of rows) {
      expect(row).toContain(bold);
    }
  });

  test("an indented continuation line keeps its indent when it wraps again", () => {
    expect(wrapAnsiLine("        explore, research, review-lens", 24)).toEqual([
      "        explore,",
      "        research,",
      "        review-lens",
    ]);
  });

  test("an indent too deep for the width is dropped rather than squeezing text", () => {
    expect(wrapAnsiLine("            ab cd ef", 14)).toEqual(["ab cd ef"]);
  });

  test("an open card row (paragraph still streaming) is drawn closed", () => {
    // Fits: padded and closed like a finished row.
    expect(wrapAnsiLine("│  hello", 14).map(stripSgr)).toEqual([
      "│  hello     │",
    ]);
    // Too wide: every wrapped row gets both rails.
    expect(wrapAnsiLine("│  hello wonderful world", 16).map(stripSgr)).toEqual([
      "│  hello       │",
      "│  wonderful   │",
      "│  world       │",
    ]);
  });

  test("an unwrapped paragraph wraps to exactly the pane width at any width", () => {
    const paragraph = `│  ${Array.from({ length: 40 }, (_, i) => `w${String(i)}`).join(" ")}│`;

    for (const cols of [24, 37, 58, 90]) {
      const rows = wrapAnsiLine(paragraph, cols).map(stripSgr);

      for (const row of rows) {
        expect(row.length).toBe(cols);
        expect(row.startsWith("│  ")).toBe(true);
        // Two-column pad before the right rail, matching the left.
        expect(row.endsWith("  │")).toBe(true);
      }

      // Nothing lost, nothing reordered.
      expect(rows.map((r) => r.slice(3, -1).trim()).join(" ")).toBe(
        stripSgr(paragraph).slice(3, -1)
      );
    }
  });

  test("card text that only fits by touching the right rail wraps instead", () => {
    // 16 columns: interior is 14, minus the 2-col left pad and its mirror = 10.
    // "abcde fghij" is 11 wide: it would fit the interior, but only by
    // running into the right rail.
    expect(wrapAnsiLine("│  abcde fghij│", 16).map(stripSgr)).toEqual([
      "│  abcde       │",
      "│  fghij       │",
    ]);
    // One column shorter leaves the pad free, so it stays on one row.
    expect(wrapAnsiLine("│  abcde fghi│", 16).map(stripSgr)).toEqual([
      "│  abcde fghi  │",
    ]);
  });

  test("a card painted as one span keeps its colour on every row", () => {
    const cyan = "\x1b[36m\x1b[1m";
    const reset = "\x1b[0m";
    // The USER card: rails and text inside a single SGR span.
    const row = `${cyan}│  hello wonderful world│${reset}`;

    // Wrapped.
    for (const r of wrapAnsiLine(row, 16)) {
      expect(r).toContain(cyan);
      expect(r.endsWith(reset)).toBe(true);
    }

    expect(wrapAnsiLine(row, 16)[1]).toContain(`${cyan}wonderful${reset}`);
    // Fits on one row: the body still opens the colour after the rail's reset.
    expect(wrapAnsiLine(row, 40)[0]).toContain(
      `${cyan}hello wonderful world${reset}`
    );
  });

  test("a card bottom rule is resized to the pane, never wrapped", () => {
    const chrome = "\x1b[38;2;82;82;91m";
    const reset = "\x1b[0m";
    const bottom = `${chrome}└${"─".repeat(38)}┘${reset}`;

    // Narrower pane: one row, exactly as wide as the pane.
    expect(wrapAnsiLine(bottom, 20)).toEqual([
      `${chrome}└${"─".repeat(18)}┘${reset}`,
    ]);
    // Wider pane: it grows with the card instead of stopping short.
    expect(wrapAnsiLine(bottom, 50)).toEqual([
      `${chrome}└${"─".repeat(48)}┘${reset}`,
    ]);
  });

  test("a card top rule keeps its badge and resizes the hairline", () => {
    const badge = "\x1b[7m AGENT \x1b[0m";
    const chrome = "\x1b[38;2;82;82;91m";
    const reset = "\x1b[0m";
    const top = `${badge}${chrome}${"─".repeat(30)}${reset}${chrome}┐${reset}`;
    const rows = wrapAnsiLine(top, 20);

    expect(rows).toHaveLength(1);
    expect(stripSgr(rows[0] ?? "")).toBe(` AGENT ${"─".repeat(12)}┐`);
    expect(rows[0]).toContain(badge);
  });

  test("a table edge is not mistaken for a card rule", () => {
    // Fits: left exactly as drawn (stretching one column would break the grid).
    expect(wrapAnsiLine("┌───┬───┐", 20)).toEqual(["┌───┬───┐"]);
    expect(wrapAnsiLine("└───┴───┘", 20)).toEqual(["└───┴───┘"]);
  });

  test("a short plain divider is not stretched", () => {
    expect(wrapAnsiLine("─────", 20)).toEqual(["─────"]);
  });

  test("a rule nested in a card row shrinks to the inner width", () => {
    const rows = wrapAnsiLine(`│  ┌─ run ${"─".repeat(40)}  │`, 24);

    expect(rows).toHaveLength(1);
    expect(stripSgr(rows[0] ?? "")).toBe(`│  ┌─ run ${"─".repeat(13)}│`);
  });

  test("prefers wrapping at spaces", () => {
    expect(wrapAnsiLine("hello wonderful world", 12)).toEqual([
      "hello",
      "wonderful",
      "world",
    ]);
  });

  test("re-emits │ rail on every continuation row", () => {
    const rows = wrapAnsiLine("│ hello wonderful world", 14);

    expect(rows.length).toBeGreaterThan(1);

    for (const row of rows) {
      expect(row.startsWith("│ ")).toBe(true);
    }

    expect(rows.join("\n")).not.toContain("wond\n│ erful");
  });

  test("closed agent rows keep both rails when reflowing", () => {
    const row = `│ hello wonderful world${" ".repeat(3)}│`;
    const rows = wrapAnsiLine(row, 16);

    expect(rows.length).toBeGreaterThan(1);

    for (const r of rows) {
      const plain = stripSgr(r);

      expect(plain.startsWith("│")).toBe(true);
      expect(plain.endsWith("│")).toBe(true);
    }
  });

  test("reflowed boxed rails keep chrome SGR (right │ matches card color)", () => {
    const chrome = "\x1b[38;2;82;82;91m";
    const reset = "\x1b[0m";
    const left = `${chrome}│${reset}  `;
    const right = `${chrome}│${reset}`;
    const body = "hello wonderful world that wraps";
    const row = `${left}${body}${" ".repeat(2)}${right}`;
    const rows = wrapAnsiLine(row, 20);

    expect(rows.length).toBeGreaterThan(1);

    for (const r of rows) {
      expect(r.endsWith(`${chrome}│${reset}`)).toBe(true);
      expect(r.startsWith(`${chrome}│${reset}`)).toBe(true);
    }
  });

  test("reflowed cyan boxed rails keep cyan SGR", () => {
    const cyan = "\x1b[38;2;34;211;238m";
    const reset = "\x1b[0m";
    const left = `${cyan}│${reset}  `;
    const right = `${cyan}│${reset}`;
    const row = `${left}hello wonderful world${" ".repeat(2)}${right}`;
    const rows = wrapAnsiLine(row, 18);

    expect(rows.length).toBeGreaterThan(1);

    for (const r of rows) {
      expect(r).toContain(cyan);
      expect(r.endsWith(`${cyan}│${reset}`)).toBe(true);
    }
  });

  test("empty boxed rows that fit are resealed into one SGR span", () => {
    const chrome = "\x1b[38;2;82;82;91m";
    const reset = "\x1b[0m";
    // Split-rail blank (the iTerm dark-right-rail shape).
    const split = `${chrome}│${reset}` + " ".repeat(18) + `${chrome}│${reset}`;
    const [row] = wrapAnsiLine(split, 20);
    const first = row!.indexOf("│");
    const last = row!.lastIndexOf("│");

    expect(stripSgr(row!).length).toBe(20);
    expect(row!.slice(first + 1, last).includes(reset)).toBe(false);
    expect(row!.startsWith(chrome)).toBe(true);
  });

  test("fitting content rows reseal rails but keep body SGR", () => {
    const chrome = "\x1b[38;2;82;82;91m";
    const dim = "\x1b[2m";
    const reset = "\x1b[0m";
    const row = `${chrome}│${reset}  ${dim}hi${reset}              ${chrome}│${reset}`;
    const [out] = wrapAnsiLine(row, 20);

    expect(out).toContain(`${dim}hi`);
    expect(out!.startsWith(chrome)).toBe(true);
    expect(out!.endsWith(`${chrome}│${reset}`)).toBe(true);
    expect(stripSgr(out!).length).toBe(20);
  });
});

describe("wrapAnsiLines", () => {
  test("wraps each logical line independently", () => {
    expect(wrapAnsiLines(["abcd", "xy"], 2)).toEqual(["ab", "cd", "xy"]);
  });
});

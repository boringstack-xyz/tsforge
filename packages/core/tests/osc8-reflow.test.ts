/**
 * Clickable `file:line` links (OSC 8) inside the pane's re-flowed transcript.
 *
 * A link is `ESC ] 8 ; ; URL ST` + text + `ESC ] 8 ; ; ST`. Only the text takes
 * screen cells. Every width routine used to strip SGR only, so the hidden URL
 * was measured, wrapped and truncated as if it were visible: rows came out the
 * wrong width, the URL spilled onto the screen, and a colour code cut in half
 * showed up as literal `38;2;82;82;91m`.
 */
import { describe, expect, test } from "bun:test";
import { stripSgr } from "../src/render/frame/ansi-plain";
import { fitAnsiLine } from "../src/render/frame/fit-line";
import { PaneScreen } from "../src/render/frame/pane-screen";
import { wrapAnsiLine } from "../src/render/frame/wrap-line";
import { linkFileLines, osc8Link } from "../src/render/osc8-link";
import { displayWidth } from "../src/render/width";
import { VirtualScreen } from "./helpers/virtual-screen";

const ESC = "\x1b";
const OPEN = `${ESC}]8;;`;
const ST = `${ESC}\\`;
const CLOSE = `${OPEN}${ST}`;
const CHROME = `${ESC}[38;2;82;82;91m`;
const RESET = `${ESC}[0m`;
const PATH = "src/API/AudienceNotifications/AudienceNotifications.router.ts:2";
const URL = `file:///repo/${PATH}`;

const BEL = String.fromCharCode(7);
const LINK_MARKER = new RegExp(
  `${ESC}\\]8;;([^${ESC}${BEL}]*)(?:${ESC}\\\\|${BEL})`,
  "gu"
);

/** Each row, for every link it opens, closes it before the row ends. */
function linksBalanced(row: string): boolean {
  let open = false;

  for (const marker of row.matchAll(LINK_MARKER)) {
    open = (marker[1] ?? "").length > 0;
  }

  return !open;
}

describe("a link takes no screen cells", () => {
  test("stripSgr removes the markers and keeps the text (both terminators)", () => {
    expect(stripSgr(osc8Link("a.ts:1", "file:///x/a.ts:1"))).toBe("a.ts:1");
    expect(stripSgr(`${OPEN}file:///x/a.ts:1\x07a.ts:1${OPEN}\x07`)).toBe(
      "a.ts:1"
    );
  });

  test("a linked line that fits is padded by its TEXT width, not its byte length", () => {
    const fitted = fitAnsiLine(osc8Link("a.ts:1", URL), 10);

    expect(displayWidth(stripSgr(fitted))).toBe(10);
    // Still a link, and the URL is intact.
    expect(fitted).toContain(`${OPEN}${URL}${ST}`);
  });
});

describe("wrapping a card row that contains a link", () => {
  const row = `${CHROME}│${RESET}  - ${osc8Link(PATH, URL)}${CHROME}│${RESET}`;

  test("every row is exactly the pane width and shows no URL", () => {
    for (const cols of [30, 44, 58]) {
      const rows = wrapAnsiLine(row, cols);

      expect(rows.length).toBeGreaterThan(1);

      for (const r of rows) {
        const plain = stripSgr(r);

        expect(displayWidth(plain)).toBe(cols);
        expect(plain).not.toContain("file://");
        expect(plain).not.toContain("]8;;");
        expect(plain.startsWith("│")).toBe(true);
        expect(plain.endsWith("│")).toBe(true);
      }
    }
  });

  test("the path is not lost or reordered, and starts on the bullet's row", () => {
    const rows = wrapAnsiLine(row, 44).map(stripSgr);
    const text = rows.map((r) => r.slice(3, -1).trim()).join("");

    expect(text).toBe(`- ${PATH}`);
    // The bullet is not stranded on a row of its own.
    expect(rows[0]?.slice(3).startsWith("- src/API/")).toBe(true);
  });

  test("a link split over rows stays a link on each: closed at row end, reopened on the next", () => {
    const rows = wrapAnsiLine(row, 44);

    expect(rows.length).toBe(2);

    for (const r of rows) {
      expect(r).toContain(`${OPEN}${URL}${ST}`);
      expect(linksBalanced(r)).toBe(true);
    }
  });

  test("no escape sequence is ever cut in half", () => {
    for (const cols of [20, 31, 44, 58, 70]) {
      for (const r of wrapAnsiLine(row, cols)) {
        // After removing every COMPLETE code, no escape byte may remain.
        expect(stripSgr(r)).not.toContain(ESC);
      }
    }
  });
});

describe("linkFileLines", () => {
  test("a path right after a colour code is linked without swallowing the code", () => {
    const out = linkFileLines(`${CHROME}src/a.ts:3${RESET} ok`, "/repo");

    // The URL is exactly the file — no escape byte inside the link marker.
    expect(out).toContain(`${OPEN}file:///repo/src/a.ts:3${ST}`);
    expect(out.startsWith(`${CHROME}${OPEN}`)).toBe(true);
    expect(stripSgr(out)).toBe("src/a.ts:3 ok");
  });

  test("plain text and a bare path still link as before", () => {
    expect(linkFileLines("see src/foo.ts:12 ok", "/repo")).toBe(
      `see ${OPEN}file:///repo/src/foo.ts:12${ST}src/foo.ts:12${CLOSE} ok`
    );
  });
});

describe("the pane with linked transcript lines", () => {
  class FakeTerm {
    writes: string[] = [];
    isTTY = true;
    rows = 24;
    columns = 100;

    write(data: string): boolean {
      this.writes.push(data);

      return true;
    }
  }

  test("frame stays intact: full-width rows, no URL, no stray escape text — also after scrolling", async () => {
    const term = new FakeTerm();
    const panes = new PaneScreen(term, 24, 100);
    const lines = Array.from(
      { length: 30 },
      (_, i) =>
        `${CHROME}│${RESET}  - ${osc8Link(`${PATH}${String(i)}`, `${URL}${String(i)}`)}${CHROME}│${RESET}`
    );

    panes.enter();
    panes.appendMain(`${lines.join("\n")}\n`);
    panes.flushPendingPaint();
    panes.scrollMain(7);
    panes.scrollMain(-3);
    await Bun.sleep(30);

    const screen = new VirtualScreen(24, 100);

    screen.feed(term.writes.join(""));

    const text = screen.text();

    expect(text).not.toContain("file://");
    expect(text).not.toContain("]8;;");
    expect(text).not.toContain(";82;82;91m");
    // The path wraps in the narrow main pane; its tail is on screen intact.
    expect(text).toContain("ienceNotifications.router.ts:22");

    // Every row inside the frame is closed by the frame's right border.
    const body = text.split("\n").slice(2, -1);

    for (const row of body) {
      expect(row.endsWith("│") || row.endsWith("┤")).toBe(true);
    }
  });
});

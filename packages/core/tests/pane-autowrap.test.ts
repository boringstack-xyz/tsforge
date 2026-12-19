/**
 * Autowrap is off for as long as the pane UI owns the screen.
 *
 * Every row is placed with an absolute cursor move, so a wrap is never wanted.
 * With autowrap on, one row the terminal measures wider than we did (an emoji,
 * an ambiguous-width glyph) spills onto the row below and corrupts it until
 * the next full repaint; with it off, the extra cell is simply clipped.
 */
import { expect, test } from "bun:test";
import { RESTORE_TERMINAL } from "../src/render/frame/codes";
import { PaneScreen } from "../src/render/frame/pane-screen";

class FakeTerm {
  writes: string[] = [];
  isTTY = true;
  rows = 24;
  columns = 80;

  write(data: string): boolean {
    this.writes.push(data);

    return true;
  }
}

const OFF = "\x1b[?7l";
const ON = "\x1b[?7h";

test("enter turns autowrap off, leave turns it back on", () => {
  const term = new FakeTerm();
  const panes = new PaneScreen(term, 24, 80);

  panes.enter();
  expect(term.writes.join("")).toContain(OFF);
  expect(term.writes.join("")).not.toContain(ON);

  panes.leave();
  expect(term.writes.join("")).toContain(ON);
});

test("the crash-path restore sequence turns autowrap back on", () => {
  expect(RESTORE_TERMINAL).toContain(ON);
});

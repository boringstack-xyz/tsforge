import { test, expect } from "bun:test";
import { Scrollback } from "../src/render/frame/scrollback";
import {
  agentCardBody,
  agentCardBottom,
  agentCardTop,
  userBubble,
} from "../src/render/ansi";
import { stripSgr } from "../src/render/frame/ansi-plain";

/** The wrapped rows a fresh Scrollback would produce for the same content —
 *  the from-scratch truth the incremental cache must always equal. */
function freshVisible(
  feed: (sb: Scrollback) => void,
  cols: number,
  rows: number,
  offset: number
): string[] {
  const sb = new Scrollback(5_000, rows);

  sb.setWrapCols(cols);
  feed(sb);
  sb.scroll(offset);

  return sb.visible();
}

test("incremental wrap cache equals from-scratch wrap while scrolled up", () => {
  const sb = new Scrollback(5_000, 10);

  sb.setWrapCols(20);

  const feedInitial = (target: Scrollback): void => {
    for (let i = 0; i < 80; i += 1) {
      target.append(`line ${String(i)} with some words that wrap wider\n`);
    }
  };

  feedInitial(sb);
  sb.scroll(15); // scrolled up — the old code re-wrapped everything per append

  // Stream more while scrolled up: partial chunks + completed lines.
  const streamed: string[] = [];

  for (let i = 0; i < 60; i += 1) {
    const chunk = i % 3 === 2 ? ` tail-${String(i)}\n` : ` tok-${String(i)}`;

    streamed.push(chunk);
    sb.append(chunk);
  }

  const expected = freshVisible(
    (target) => {
      feedInitial(target);

      for (const chunk of streamed) {
        target.append(chunk);
      }
    },
    20,
    10,
    sb.following ? 0 : 15
  );

  // The incremental path must render exactly what a cold wrap would.
  expect(sb.visible()).toEqual(expected);
});

test("resize invalidates the incremental cache (no stale wraps)", () => {
  const sb = new Scrollback(5_000, 6);

  sb.setWrapCols(30);

  for (let i = 0; i < 30; i += 1) {
    sb.append(`row ${String(i)} `.repeat(4) + "\n");
  }

  sb.scroll(5);
  sb.append("streamed after scroll ");
  sb.reflow(18); // width change → full re-wrap

  const cold = new Scrollback(5_000, 6);

  cold.setWrapCols(18);

  for (let i = 0; i < 30; i += 1) {
    cold.append(`row ${String(i)} `.repeat(4) + "\n");
  }

  cold.append("streamed after scroll ");

  // Reflow re-pins by anchor; compare full wrapped content via dump + a
  // bottom view (follow) so anchor policy differences don't confound.
  sb.follow();
  cold.follow();
  expect(sb.visible()).toEqual(cold.visible());
});

test("trim at capacity invalidates and stays consistent", () => {
  const sb = new Scrollback(50, 5);

  sb.setWrapCols(40);

  for (let i = 0; i < 400; i += 1) {
    sb.append(`cap line ${String(i)}\n`);
  }

  // Content is bounded (capacity + slack) and the newest lines are visible.
  expect(sb.length).toBeLessThanOrEqual(50 + 256 + 1);

  const view = sb.visible();

  expect(view.at(-1) ?? "").toContain("cap line 399");
});

test("streaming a partial line updates the tail without duplicating rows", () => {
  const sb = new Scrollback(5_000, 5);

  sb.setWrapCols(10);
  sb.append("start\n");
  sb.scroll(1); // force the scrolled-up (cached) path
  sb.follow();

  // Grow one long partial across appends: rows must reflect the FULL partial
  // exactly once (no stale/duplicate tail rows from earlier partial states).
  sb.append("aaaa");
  sb.append("bbbb");
  sb.append("cccc"); // 12 chars → wraps to 2 rows at width 10
  sb.scroll(0);

  const cold = new Scrollback(5_000, 5);

  cold.setWrapCols(10);
  cold.append("start\n");
  cold.append("aaaabbbbcccc");

  expect(sb.visible()).toEqual(cold.visible());
});

test("the scrollbar is proportional while following, not a full track", () => {
  const sb = new Scrollback(5_000, 10);

  sb.setWrapCols(80);

  for (let i = 0; i < 100; i += 1) {
    sb.append(`line ${String(i)}\n`);
  }

  const live = sb.metrics();

  expect(live.following).toBe(true);
  expect(live.total).toBe(100);
  expect(live.viewport).toBe(10);
  // Pinned to the bottom: offset is the last possible one.
  expect(live.offset).toBe(90);

  // Scrolling by one row must not change the size of the content — the thumb
  // only moves. (It used to jump from "viewport + 1" to the real total.)
  sb.scroll(1);
  expect(sb.metrics().total).toBe(live.total);
});

test("a head trim keeps the wrap cache equal to a from-scratch wrap", () => {
  const capacity = 20;
  const sb = new Scrollback(capacity, 5);

  sb.setWrapCols(12);
  // Build the cache, then push far past capacity + slack so a trim batch runs
  // with the cache warm.
  sb.append("first line that is long enough to wrap twice\n");
  sb.scroll(1);
  sb.visible();

  const feed = (target: Scrollback): void => {
    for (let i = 0; i < capacity + 300; i += 1) {
      target.append(`row ${String(i)} wraps onto a second line\n`);
    }
  };

  feed(sb);

  const reference = new Scrollback(capacity, 5);

  reference.setWrapCols(12);
  reference.append("first line that is long enough to wrap twice\n");
  feed(reference);
  // The reference never built a cache before the trim, so its rows come from a
  // single from-scratch wrap of the surviving lines.
  reference.scroll(3);
  sb.follow();
  sb.scroll(3);

  expect(sb.length).toBe(reference.length);
  expect(sb.metrics().total).toBe(reference.metrics().total);
  expect(sb.visible()).toEqual(reference.visible());
});

test("a card written for the pane re-flows: narrow then wide equals wide from the start", () => {
  const question =
    "please answer this fairly long question that I am typing so the card wraps when narrow";
  const answer =
    "Here is an answer that is long enough to need several rows at a narrow width.\n\nAnd a second paragraph that also runs on for a while.";
  const writtenAt = (cols: number): string =>
    [
      userBubble(question, true, cols, true),
      agentCardTop(true, cols),
      agentCardBody(answer, true, cols, true),
      agentCardBottom(true, cols),
    ].join("\n");
  const transcript = writtenAt(80);

  const rowsAt = (sb: Scrollback, cols: number): string[] => {
    sb.reflow(cols);
    sb.setViewportRows(200);

    return sb
      .visible()
      .map(stripSgr)
      .filter((r) => r.length > 0);
  };

  const resized = new Scrollback(5_000, 200);

  resized.append(`${transcript}\n`);

  const narrow = rowsAt(resized, 34);

  // Every row is a full-width card row at the narrow width.
  for (const row of narrow) {
    expect(row.length).toBe(34);
  }

  const fresh = new Scrollback(5_000, 200);

  fresh.append(`${transcript}\n`);

  // Widening again gives exactly what a pane that was always wide shows —
  // paragraphs rejoin instead of keeping the narrow line breaks.
  const wideAgain = rowsAt(resized, 70);

  expect(wideAgain).toEqual(rowsAt(fresh, 70));

  // And the width the card was WRITTEN at leaves no trace: a card first
  // rendered in a narrow pane shows the same rows as one rendered in a wide
  // pane. (Pre-wrapped text kept the line breaks of the width it was born at.)
  const bornNarrow = new Scrollback(5_000, 200);

  bornNarrow.append(`${writtenAt(40)}\n`);
  expect(rowsAt(bornNarrow, 70)).toEqual(wideAgain);
  expect(wideAgain.length).toBeLessThan(narrow.length);
  expect(wideAgain.join("\n")).toContain(
    "please answer this fairly long question that I am typing so the"
  );
});

test("without re-flow mode the same card keeps its original line breaks (the old behaviour)", () => {
  const answer =
    "Here is an answer that is long enough to need several rows at a narrow width.";

  // Pre-wrapped at 40: several lines go into the scrollback…
  expect(agentCardBody(answer, false, 40).split("\n").length).toBeGreaterThan(
    1
  );
  // …while re-flow mode stores the paragraph as one.
  expect(stripSgr(agentCardBody(answer, true, 40, true)).split("\n")).toEqual([
    `│  ${answer}│`,
  ]);
});

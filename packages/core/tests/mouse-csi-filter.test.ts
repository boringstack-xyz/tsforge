import { test, expect, describe } from "bun:test";
import {
  createMouseCsiFilter,
  stripMouseReports,
} from "../src/render/frame/ansi-plain";

const ESC = String.fromCharCode(27);

describe("createMouseCsiFilter", () => {
  test("complete wheel report is extracted and never reaches cleaned", () => {
    const f = createMouseCsiFilter();
    const report = `${ESC}[<65;96;52M`;
    const out = f.feed(report);

    expect(out.reports).toEqual([report]);
    expect(out.cleaned).toBe("");
    expect(out.holding).toBe(false);
  });

  test("ESC then orphan tail across chunks reassembles (no prompt garbage)", () => {
    const f = createMouseCsiFilter();
    const first = f.feed(ESC);

    expect(first.cleaned).toBe("");
    expect(first.holding).toBe(true);
    expect(first.reports).toEqual([]);

    const second = f.feed("[<65;96;52M");

    expect(second.reports).toEqual([`${ESC}[<65;96;52M`]);
    expect(second.cleaned).toBe("");
    expect(second.holding).toBe(false);
  });

  test("orphan tail alone (ESC already eaten) is stripped and reconstructed", () => {
    const f = createMouseCsiFilter();
    const out = f.feed("[<65;96;52M[<64;102;46M");

    expect(out.reports).toEqual([`${ESC}[<65;96;52M`, `${ESC}[<64;102;46M`]);
    expect(out.cleaned).toBe("");
  });

  test("split mid-report holds until final byte", () => {
    const f = createMouseCsiFilter();

    expect(f.feed(`${ESC}[<65;96;5`).holding).toBe(true);
    const done = f.feed("2M");

    expect(done.reports).toEqual([`${ESC}[<65;96;52M`]);
    expect(done.cleaned).toBe("");
  });

  test("arrow CSI split after ESC still reaches cleaned intact", () => {
    const f = createMouseCsiFilter();

    expect(f.feed(ESC).holding).toBe(true);
    const out = f.feed("[A");

    expect(out.reports).toEqual([]);
    expect(out.cleaned).toBe(`${ESC}[A`);
    expect(out.holding).toBe(false);
  });

  test("flush emits a held bare ESC so real Escape is not lost", () => {
    const f = createMouseCsiFilter();

    f.feed(ESC);
    const out = f.flush();

    expect(out.cleaned).toBe(ESC);
    expect(out.holding).toBe(false);
  });

  test("printable text passes through; mouse in the middle is cut out", () => {
    const f = createMouseCsiFilter();
    const out = f.feed(`hi${ESC}[<0;1;2Mthere`);

    expect(out.reports).toEqual([`${ESC}[<0;1;2M`]);
    expect(out.cleaned).toBe("hithere");
  });
});

describe("stripMouseReports", () => {
  test("strips orphan tails without ESC (defense in depth)", () => {
    expect(stripMouseReports("[<65;96;52M")).toBe("");
    expect(stripMouseReports(`x${ESC}[<0;1;2My`)).toBe("xy");
  });
});

describe("any escape sequence split across chunks is reassembled", () => {
  test("a CSI-u key split before its final byte arrives whole", () => {
    const f = createMouseCsiFilter();
    const first = f.feed(`${ESC}[13;2`);

    expect(first.cleaned).toBe("");
    expect(first.holding).toBe(true);

    const second = f.feed("u");

    expect(second.cleaned).toBe(`${ESC}[13;2u`);
    expect(second.holding).toBe(false);
  });

  test("an SS3 key split after ESC O arrives whole", () => {
    const f = createMouseCsiFilter();

    expect(f.feed(`${ESC}O`).holding).toBe(true);
    expect(f.feed("A").cleaned).toBe(`${ESC}OA`);
  });

  test("a half sequence that never completes is dropped, not typed", () => {
    const f = createMouseCsiFilter();

    f.feed(`${ESC}[13;2`);

    expect(f.flush().cleaned).toBe("");
  });

  test("a held ESC [ with nothing after it is still Alt+[", () => {
    const f = createMouseCsiFilter();

    f.feed(`${ESC}[`);

    expect(f.flush().cleaned).toBe(`${ESC}[`);
  });

  test("text before a split sequence is delivered at once", () => {
    const f = createMouseCsiFilter();
    const out = f.feed(`abc${ESC}[1;5`);

    expect(out.cleaned).toBe("abc");
    expect(out.holding).toBe(true);
  });
});

import { test, expect } from "bun:test";
import { StreamingMarkdown, renderMarkdown } from "../src/render";
import { highlightCode } from "../src/render/markdown";

test("prose flushes per completed line; the partial tail is held", () => {
  const s = new StreamingMarkdown();

  expect(s.push("hello ", false)).toBe("\n"); // opening separator only
  expect(s.push("world\nnext", false)).toBe("hello world\n");
  expect(s.flush(false)).toBe("next\n");
});

test("first push opens with a blank separator once per turn", () => {
  const s = new StreamingMarkdown();

  expect(s.push("a\n", false)).toBe("\na\n");
  expect(s.push("b\n", false)).toBe("b\n");
  s.reset();
  expect(s.push("c\n", false)).toBe("\nc\n");
});

test("a fenced code block streams line by line; the fence markers print nothing", () => {
  const s = new StreamingMarkdown();

  expect(s.push("```ts\nconst x", false)).toBe("\n");
  // Each code line appears as soon as it is complete — a long block used to
  // stay invisible until its closing fence arrived.
  expect(s.push(" = 1;\n", false)).toBe("const x = 1;\n");
  expect(s.push("const y = 2;\n", false)).toBe("const y = 2;\n");
  expect(s.push("```\n", false)).toBe("");
  expect(s.push("after\n", false)).toBe("after\n");
});

test("a streamed code line is highlighted exactly as the highlighter renders it", () => {
  const s = new StreamingMarkdown();

  s.push("```ts\n", true);

  expect(s.push("const x = 1;\n", true)).toBe(
    `${highlightCode("const x = 1;", "ts", true)}\n`
  );
});

test("a prose line containing a pipe is prose, not a table", () => {
  const s = new StreamingMarkdown();

  s.push("intro\n", false);
  // Held for one line: it could be a table header.
  expect(s.push("run `a | b` to pipe\n", false)).toBe("");
  // The next line is not a separator row, so both come out as prose.
  expect(s.push("then continue\n", false)).toBe(
    "run `a | b` to pipe\nthen continue\n"
  );
});

test("a lone pipe line at the end of an answer is flushed as prose", () => {
  const s = new StreamingMarkdown();

  s.push("use a | b\n", false);

  expect(s.flush(false)).toBe("use a | b\n");
});

test("two pipe lines in a row are both prose when neither is a separator", () => {
  const s = new StreamingMarkdown();

  s.push("x\n", false);
  s.push("a | b\n", false);

  expect(s.push("c | d\n", false)).toBe("a | b\n");
  expect(s.push("end\n", false)).toBe("c | d\nend\n");
});

test("a GFM table is held and rendered as the same box table as the full render", () => {
  const md = "| a | b |\n|---|---|\n| 1 | 2 |";
  const s = new StreamingMarkdown();

  let out = s.push(`${md}\n`, true);

  expect(out).toBe("\n"); // still held — could be more rows coming
  out = s.push("done\n", true);

  // The streamed table block must equal what the settled renderer produces.
  expect(out).toContain(renderMarkdown(md, true).trim());
  expect(out).toContain("done");
  expect(out).toContain("┌"); // a real box table, not pipe soup
});

test("flush emits a trailing held table (answer ends with a table)", () => {
  const s = new StreamingMarkdown();

  s.push("| a | b |\n|---|---|\n| 1 | 2 |\n", true);

  const out = s.flush(true);

  expect(out).toContain("┌");
  expect(out).toContain("1");
});

test("sawContent latches on push and clears on reset", () => {
  const s = new StreamingMarkdown();

  expect(s.sawContent).toBe(false);
  s.push("x", false);
  expect(s.sawContent).toBe(true);
  s.reset();
  expect(s.sawContent).toBe(false);
});

test("abort mid-line: flush emits the partial line and an unclosed fence raw", () => {
  const s = new StreamingMarkdown();

  // The complete code line is printed by the push; the cut-off one by flush.
  const pushed = s.push("```\ncode line\npart", false);

  expect(pushed).toContain("code line");
  expect(s.flush(false)).toBe("part\n");
});

test("color:false passes prose through unstyled", () => {
  const s = new StreamingMarkdown();

  expect(s.push("**bold** and `code`\n", false)).toBe(
    "\n**bold** and `code`\n"
  );
});

test("inline code uses zinc, never sky-blue brand", () => {
  const s = new StreamingMarkdown();
  const out = s.push("move to the `updatedAt` task.\n", true);

  expect(out).toContain("updatedAt");
  // brandLight #60a5fa — the blue the user keeps spotting in agent prose.
  expect(out).not.toContain("38;2;96;165;250");
  expect(out).not.toContain("38;2;59;130;246");
  // chromeLight #f4f4f5 — quiet zinc on the dark canvas.
  expect(out).toContain("38;2;244;244;245");
});

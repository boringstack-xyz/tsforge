/**
 * The eval auto-fix command actually fixes files.
 *
 * `buildCoreFix` is what eval sweeps and the self-harness run before every
 * gate check, so mechanical lint (blank lines, `const`) is fixed without
 * spending model turns. It invoked eslint through `node`, where the bundled
 * config's TypeScript imports do not resolve: eslint printed "Oops! Something
 * went wrong", fixed nothing, and the command still exited 0 because prettier
 * ran after it. One eval seed lost half its runs to ~90 blank-line errors the
 * model was fixing by hand. The old test only checked the command's text.
 */
import { expect, test } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildCoreFix } from "../src/gate";
import { runAccept } from "../src/validate";

test("running the command fixes auto-fixable lint in the workspace", async () => {
  const dir = await mkdtemp(join(tmpdir(), "tsforge-core-fix-"));

  try {
    // prefer-const (`let` never reassigned) and a missing blank line before
    // `return` — both auto-fixable under the strict config.
    await writeFile(
      join(dir, "a.ts"),
      "export function f(): number {\n  let n = 1;\n  return n;\n}\n"
    );

    const result = await runAccept(
      { id: "fix", accept: buildCoreFix(), files: ["a.ts"] },
      dir
    );
    const fixed = await readFile(join(dir, "a.ts"), "utf8");

    expect(result.output).not.toContain("Something went wrong");
    expect(fixed).toContain("const n = 1;");
    expect(fixed).toContain("const n = 1;\n\n  return n;");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

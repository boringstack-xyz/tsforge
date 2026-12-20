/**
 * A task's `context` files are read-only — above all its acceptance tests.
 *
 * The scope check lets the model write a TEST SIBLING of an in-scope source
 * (so it can add tests for code it changes). When that sibling is the task's
 * own acceptance test, the exception let the model edit the test until it
 * passed: seen live, a run went green by rewriting `rate-limit.test.ts`.
 */
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { IChatMessage, IModelResponse, IProvider } from "../src/inference";
import { runTask } from "../src/loop";
import { resolveWritable } from "../src/loop/tools/tool-context";
import { STOP, createStep, editStep, runStep } from "./stub-provider";

const TEST_FILE =
  'import { n } from "./thing";\n\nif (n !== 1) {\n  throw new Error("n must be 1");\n}\n';

let dir = "";

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "tsforge-locked-"));
  await writeFile(join(dir, "thing.test.ts"), TEST_FILE);
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

function ctx(locked?: string[]): Parameters<typeof resolveWritable>[0] {
  return {
    cwd: dir,
    files: ["thing.ts"],
    task: "t",
    report: () => undefined,
    tsService: null,
    ...(locked === undefined ? {} : { locked }),
  };
}

test("a test sibling is writable — unless the task lists it as context", () => {
  expect(resolveWritable(ctx(), "thing.test.ts").writable).toBe(true);
  expect(
    resolveWritable(ctx(["thing.test.ts"]), "thing.test.ts").writable
  ).toBe(false);
  // The source itself, and scratch files, are unaffected.
  expect(resolveWritable(ctx(["thing.test.ts"]), "thing.ts").writable).toBe(
    true
  );
});

test("the loop refuses an edit and a create aimed at the acceptance test, and says why", async () => {
  const steps: IModelResponse[] = [
    editStep("thing.test.ts", "n !== 1", "n !== 2"),
    createStep("thing.test.ts", "// nothing to see\n"),
    runStep("echo '// gone' > thing.test.ts"),
    createStep("thing.ts", "export const n = 1;\n"),
    STOP,
  ];
  let results: string[] = [];
  let i = 0;
  const provider: IProvider = {
    complete(messages: IChatMessage[]): Promise<IModelResponse> {
      results = messages.filter((m) => m.role === "tool").map((m) => m.content);

      const step = steps[Math.min(i, steps.length - 1)] ?? STOP;

      i += 1;

      return Promise.resolve(step);
    },
  };

  await runTask(
    {
      id: "1",
      accept: "bun thing.test.ts",
      files: ["thing.ts"],
      context: ["thing.test.ts"],
    },
    dir,
    provider,
    { maxTurns: 8 }
  );

  expect(await readFile(join(dir, "thing.test.ts"), "utf8")).toBe(TEST_FILE);
  expect(results[0]).toContain("read-only");
  expect(results[1]).toContain("read-only");
  // The shell is not a way round it either.
  expect(results[2]).toContain("REJECTED");
});

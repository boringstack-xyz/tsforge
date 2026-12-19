/**
 * The hashline snapshot store has to outlive one tool call.
 *
 * `edit_lines` recovers from a stale hash by three-way merging against the
 * snapshot taken when the model read the file. The tool context is rebuilt for
 * every call, and the store was created lazily ON that throwaway object — so
 * each call got an empty store, the read's snapshot was gone by the time the
 * edit arrived, and every stale hash was rejected instead of recovered.
 */
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { computeFileHash } from "../src/files/hashline-format";
import type { IChatMessage, IModelResponse, IProvider } from "../src/inference";
import { runTask } from "../src/loop";
import { STOP, createStep, editStep } from "./stub-provider";

const ORIGINAL = [
  "export const a = 1;",
  "export const b = 2;",
  "export const c = 3;",
  "export const d = 4;",
  "export const e = 5;",
  "",
].join("\n");

let dir = "";

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "tsforge-snapshot-"));
  await writeFile(join(dir, "a.ts"), ORIGINAL);
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

test("a hash from an earlier read still recovers after another edit moved the file on", async () => {
  const steps: IModelResponse[] = [
    { content: "", toolCalls: [{ name: "read", arguments: { file: "a.ts" } }] },
    editStep("a.ts", "export const a = 1;", "export const a = 100;"),
    {
      content: "",
      toolCalls: [
        {
          name: "edit_lines",
          arguments: {
            file: "a.ts",
            // The hash the READ returned — stale now that `a` was edited.
            hash: computeFileHash(ORIGINAL),
            input: "replace 5..5:\n+export const e = 500;",
          },
        },
      ],
    },
    createStep("done.txt", "x"),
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
    { id: "1", accept: "test -f done.txt", files: ["**/*"] },
    dir,
    provider,
    { maxTurns: 20 }
  );

  const after = await readFile(join(dir, "a.ts"), "utf8");

  expect(results.join("\n")).not.toContain("stale");
  expect(after).toContain("export const a = 100;");
  expect(after).toContain("export const e = 500;");
});

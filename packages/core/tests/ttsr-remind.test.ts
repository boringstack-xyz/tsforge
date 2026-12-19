/**
 * A remind-mode stream rule lets the model finish. The file it was writing is
 * kept, the tool call runs, and the rule's guidance arrives as a note before
 * the next model call — instead of throwing the whole write away to say it.
 */
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  IChatMessage,
  ICompleteOptions,
  IModelResponse,
  IProvider,
} from "../src/inference";
import { runTask } from "../src/loop";
import { STOP, createStep } from "./stub-provider";

let dir = "";

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "tsforge-remind-"));
  await mkdir(join(dir, ".tsforge"));
  await writeFile(
    join(dir, ".tsforge", "rules.json"),
    JSON.stringify([
      {
        name: "no-placeholder",
        condition: ["PLACEHOLDER"],
        scope: "tool-args",
        guidance: "Do not leave PLACEHOLDER text in a file.",
        repeatMode: "once",
        interrupt: "remind",
      },
    ])
  );
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

test("the write lands, and the guidance reaches the next request", async () => {
  const requests: IChatMessage[][] = [];
  let i = 0;
  const provider: IProvider = {
    complete(
      messages: IChatMessage[],
      opts?: ICompleteOptions
    ): Promise<IModelResponse> {
      requests.push([...messages]);
      i += 1;

      if (i === 1) {
        // What the real streaming client does with each tool-argument delta.
        const fired = opts?.ttsrManager?.checkDelta(
          '{"file":"a.txt","content":"PLACEHOLDER"}',
          { source: "tool-args", currentFile: "a.txt" }
        );

        expect(fired ?? null).toBeNull();

        return Promise.resolve(createStep("a.txt", "PLACEHOLDER"));
      }

      return Promise.resolve(i === 2 ? createStep("done.txt", "x") : STOP);
    },
  };

  await runTask(
    { id: "1", accept: "test -f done.txt", files: ["**/*"] },
    dir,
    provider,
    { maxTurns: 6 }
  );

  // Not interrupted: the tool call ran.
  expect(await readFile(join(dir, "a.txt"), "utf8")).toBe("PLACEHOLDER");

  const second = requests[1] ?? [];
  const note = second.find(
    (m) => m.role === "user" && m.content.includes("Do not leave PLACEHOLDER")
  );

  expect(note).toBeDefined();
  // It comes AFTER the tool result, never between a call and its result.
  expect(second.at(-1)).toBe(note);

  const lastAssistant = second.map((m) => m.role).lastIndexOf("assistant");
  const between = second.slice(lastAssistant + 1, -1);

  expect(between.some((m) => m.role === "tool")).toBe(true);
  expect(between.every((m) => m.role === "tool" || m.role === "user")).toBe(
    true
  );
});

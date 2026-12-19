/**
 * The same call, the same result, again — and the harness says so.
 *
 * Seen live: a model ran one `ls` about forty times in a row. Every result
 * was identical and nothing ever told it "you already ran this and got
 * exactly this". The loop test drives a real task and reads the tool results
 * the model was actually sent.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  IChatMessage,
  IModelResponse,
  IProvider,
  IToolCall,
} from "../src/inference";
import { runTask } from "../src/loop";
import {
  REPEAT_NOTICE_AT,
  callFingerprint,
  recordCall,
  repeatNotice,
  type RepeatLog,
} from "../src/loop/repeat-call";
import { STOP, createStep, runStep } from "./stub-provider";

function call(
  name: string,
  args: Record<string, unknown>,
  id = "c"
): IToolCall {
  return { id, name, arguments: args };
}

const LS = call("run", { command: "ls a.ts b.ts" });

describe("counting", () => {
  test("the same call with the same result counts up", () => {
    const log: RepeatLog = new Map();

    expect(recordCall(log, LS, "a.ts\nb.ts")).toBe(1);
    expect(recordCall(log, LS, "a.ts\nb.ts")).toBe(2);
    expect(recordCall(log, LS, "a.ts\nb.ts")).toBe(3);
  });

  test("a different RESULT starts over: the world changed, the call was worth making", () => {
    const log: RepeatLog = new Map();

    recordCall(log, LS, "a.ts");
    recordCall(log, LS, "a.ts");

    expect(recordCall(log, LS, "a.ts\nb.ts")).toBe(1);
    expect(recordCall(log, LS, "a.ts\nb.ts")).toBe(2);
  });

  test("different arguments are a different call; the id is not part of it", () => {
    const log: RepeatLog = new Map();

    recordCall(log, LS, "x");

    expect(recordCall(log, call("run", { command: "ls c.ts" }), "x")).toBe(1);
    expect(
      recordCall(log, call("run", { command: "ls a.ts b.ts" }, "other-id"), "x")
    ).toBe(2);
    expect(callFingerprint(LS)).toBe(
      callFingerprint(call("run", { command: "ls a.ts b.ts" }, "z"))
    );
  });

  test("argument key order does not make a call new", () => {
    const a = call("edit", {
      file: "a.ts",
      opts: { x: 1, y: [2, { p: 1, q: 2 }] },
    });
    const b = call("edit", {
      opts: { y: [2, { q: 2, p: 1 }], x: 1 },
      file: "a.ts",
    });

    expect(callFingerprint(a)).toBe(callFingerprint(b));
    expect(callFingerprint(a)).not.toBe(
      callFingerprint(
        call("edit", { file: "a.ts", opts: { x: 1, y: [{ p: 1, q: 2 }, 2] } })
      )
    );
  });

  test("other calls in between do not reset it", () => {
    const log: RepeatLog = new Map();

    recordCall(log, LS, "x");
    recordCall(log, call("read", { file: "a.ts" }), "contents");

    expect(recordCall(log, LS, "x")).toBe(2);
  });

  test("the log stays bounded", () => {
    const log: RepeatLog = new Map();

    for (let i = 0; i < 500; i += 1) {
      recordCall(log, call("run", { command: `echo ${String(i)}` }), "ok");
    }

    expect(log.size).toBe(200);
    // The most recent are the ones kept.
    expect(recordCall(log, call("run", { command: "echo 499" }), "ok")).toBe(2);
    expect(recordCall(log, call("run", { command: "echo 0" }), "ok")).toBe(1);
  });
});

describe("eviction", () => {
  test("a call made again recently outlives older ones", () => {
    const log: RepeatLog = new Map();
    const early = call("run", { command: "ls early" });

    recordCall(log, early, "ok");

    for (let i = 0; i < 150; i += 1) {
      recordCall(log, call("run", { command: `echo ${String(i)}` }), "ok");
    }

    // Used again: it is now among the newest, not the oldest.
    expect(recordCall(log, early, "ok")).toBe(2);

    for (let i = 150; i < 300; i += 1) {
      recordCall(log, call("run", { command: `echo ${String(i)}` }), "ok");
    }

    expect(recordCall(log, early, "ok")).toBe(3);
  });
});

describe("the note", () => {
  test("nothing below the threshold, a plain statement from it on", () => {
    expect(repeatNotice(REPEAT_NOTICE_AT - 1)).toBe("");

    const note = repeatNotice(REPEAT_NOTICE_AT);

    expect(note).toContain(`[repeat ×${String(REPEAT_NOTICE_AT)}]`);
    expect(note).toContain("this exact output every time");
    expect(repeatNotice(7)).toContain("this exact call 7 times");
  });
});

describe("in a running task", () => {
  let dir = "";

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "tsforge-repeat-"));
    await writeFile(join(dir, "a.ts"), "export const a = 1;\n");
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  /** Tool results the model had been sent by the time of each request. */
  async function toolResults(steps: IModelResponse[]): Promise<string[]> {
    let last: string[] = [];
    let i = 0;
    const provider: IProvider = {
      complete(messages: IChatMessage[]): Promise<IModelResponse> {
        last = messages.filter((m) => m.role === "tool").map((m) => m.content);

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

    return last;
  }

  test("the third identical `ls` carries the note; the first two do not", async () => {
    const ls = runStep("ls a.ts");
    const results = await toolResults([
      ls,
      ls,
      ls,
      ls,
      createStep("done.txt", "x"),
      STOP,
    ]);
    const listings = results.filter((r) => r.includes("a.ts"));

    expect(listings.length).toBeGreaterThanOrEqual(4);
    expect(listings[0]).not.toContain("[repeat");
    expect(listings[1]).not.toContain("[repeat");
    expect(listings[2]).toContain("[repeat ×3]");
    expect(listings[3]).toContain("[repeat ×4]");
    // The real output is still there, in full, before the note.
    expect(listings[2]?.indexOf("a.ts")).toBeLessThan(
      listings[2]?.indexOf("[repeat") ?? -1
    );
  });

  test("the same command is not a repeat once its output changes", async () => {
    const ls = runStep("ls");
    const results = await toolResults([
      ls,
      ls,
      createStep("b.ts", "export const b = 2;\n"),
      ls,
      createStep("done.txt", "x"),
      STOP,
    ]);

    expect(results.some((r) => r.includes("[repeat"))).toBe(false);
  });
});

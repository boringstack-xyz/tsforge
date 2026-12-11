/**
 * The identical-write spin: one failed write call, sent again and again.
 *
 * Found by the release baseline: a run at temperature 0 sent the same `edit`
 * for 960 turns (24 minutes) until the 1,000-turn crash guard, because no
 * progress guard could see it. The loop test below reproduces that shape with
 * a scripted model and shows the task now stops at the limit, by name.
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
  IDENTICAL_WRITE_LIMIT,
  NO_IDENTICAL_STREAK,
  identicalWriteResteer,
  identicalWriteResteerDue,
  identicalWriteSpun,
  nextIdenticalStreak,
  turnFingerprint,
  type IIdenticalStreak,
} from "../src/loop/identical-spin";
import { STUCK_REASON } from "../src/loop/loop.constants";
import type { ILoopEvent } from "../src/loop/loop.types";
import { STOP, createStep, editStep, runStep, scripted } from "./stub-provider";

function call(
  name: string,
  args: Record<string, unknown>,
  id = "c"
): IToolCall {
  return { id, name, arguments: args };
}

const EDIT = [call("edit", { file: "a.ts", oldString: "x", newString: "y" })];

function after(
  turns: readonly {
    calls: readonly IToolCall[];
    attemptedWrite?: boolean;
    successfulWrite?: boolean;
  }[]
): IIdenticalStreak {
  let streak = NO_IDENTICAL_STREAK;

  for (const turn of turns) {
    streak = nextIdenticalStreak({
      previous: streak,
      calls: turn.calls,
      attemptedWrite: turn.attemptedWrite ?? true,
      successfulWrite: turn.successfulWrite ?? false,
    });
  }

  return streak;
}

describe("the re-steer", () => {
  test("is due on the second identical failed write only", () => {
    expect(identicalWriteResteerDue({ fingerprint: "x", count: 1 })).toBe(
      false
    );
    expect(identicalWriteResteerDue({ fingerprint: "x", count: 2 })).toBe(true);
    expect(identicalWriteResteerDue({ fingerprint: "x", count: 3 })).toBe(
      false
    );
  });

  test("names what is still failing — up to three errors, then a count", () => {
    const text = identicalWriteResteer([
      "e1 at a.ts:3",
      "e2",
      "e3",
      "e4",
      "e5",
    ]);

    expect(text).toContain("- e1 at a.ts:3");
    expect(text).toContain("- e3");
    expect(text).not.toContain("- e4");
    expect(text).toContain("…and 2 more");
    expect(text).toContain("already in the file");
  });

  test("with no recorded error it still says the gate has not passed", () => {
    expect(identicalWriteResteer([])).toContain("The gate has not passed.");
  });
});

describe("the streak", () => {
  test("counts consecutive identical failed writes", () => {
    expect(
      after([{ calls: EDIT }, { calls: EDIT }, { calls: EDIT }]).count
    ).toBe(3);
  });

  test("the call id does not matter — it differs every turn", () => {
    const a = [call("edit", { file: "a.ts" }, "call_1")];
    const b = [call("edit", { file: "a.ts" }, "call_2")];

    expect(turnFingerprint(a)).toBe(turnFingerprint(b));
    expect(after([{ calls: a }, { calls: b }]).count).toBe(2);
  });

  test("a different call starts over at one", () => {
    const other = [
      call("edit", { file: "a.ts", oldString: "x", newString: "z" }),
    ];

    expect(
      after([{ calls: EDIT }, { calls: EDIT }, { calls: other }]).count
    ).toBe(1);
  });

  test("a write that landed, or a turn that did not try to write, clears it", () => {
    expect(
      after([
        { calls: EDIT },
        { calls: EDIT },
        { calls: EDIT, successfulWrite: true },
      ])
    ).toEqual(NO_IDENTICAL_STREAK);
    expect(
      after([
        { calls: EDIT },
        { calls: EDIT },
        { calls: EDIT, attemptedWrite: false },
      ])
    ).toEqual(NO_IDENTICAL_STREAK);
  });

  test("spun at the limit, not before", () => {
    const turns = Array.from({ length: IDENTICAL_WRITE_LIMIT }, () => ({
      calls: EDIT,
    }));

    expect(identicalWriteSpun(after(turns.slice(1)))).toBe(false);
    expect(identicalWriteSpun(after(turns))).toBe(true);
  });
});

describe("the headless loop", () => {
  let dir = "";

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "tsforge-identical-"));
    await writeFile(join(dir, "a.ts"), "export const a = 1;\n");
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  test("a model repeating one failed edit is stopped at the limit, by name", async () => {
    const events: ILoopEvent[] = [];
    // The anchor does not exist in a.ts, so the edit is rejected every time —
    // and a deterministic model sends it again.
    const spin = Array.from({ length: 60 }, () =>
      editStep("a.ts", "this text is not in the file", "anything")
    );
    const result = await runTask(
      { id: "1", accept: "test -f never.txt", files: ["**/*"] },
      dir,
      scripted(spin),
      { maxTurns: 50, onEvent: (e) => events.push(e) }
    );

    expect(result.status).toBe("stuck");
    expect(result.reason).toBe(STUCK_REASON.identicalWriteSpin);
    expect(result.cycles).toBe(IDENTICAL_WRITE_LIMIT);
    expect(
      events.some(
        (e) => e.kind === "stuck" && e.message.includes("same write call")
      )
    ).toBe(true);
  });

  test("on the second identical no-change write the model is told, once, what is still failing", async () => {
    const seen: string[][] = [];
    // An edit that is "already applied": old and new text are the same.
    const noop = editStep("a.ts", "export const a = 1;", "export const a = 1;");
    const provider: IProvider = {
      complete(messages: IChatMessage[]): Promise<IModelResponse> {
        seen.push(
          messages.filter((m) => m.role === "user").map((m) => m.content)
        );

        return Promise.resolve(noop);
      },
    };
    const result = await runTask(
      { id: "1", accept: "test -f never.txt", files: ["**/*"] },
      dir,
      provider,
      { maxTurns: 50 }
    );
    const steers = (turn: number): number =>
      (seen[turn] ?? []).filter((c) => c.includes("Do NOT send it again"))
        .length;

    // Not before the repeat; from the third request on, exactly one copy.
    expect(steers(0)).toBe(0);
    expect(steers(1)).toBe(0);
    expect(steers(2)).toBe(1);
    expect(steers(seen.length - 1)).toBe(1);
    // The real open error, not a generic line.
    expect((seen[2] ?? []).join("\n")).toMatch(
      /The gate still reports:\n- \S/u
    );
    // It still repeats, so the stop still comes.
    expect(result.reason).toBe(STUCK_REASON.identicalWriteSpin);
  });

  test("a model that changes course after being told goes on to finish", async () => {
    const noop = editStep("a.ts", "export const a = 1;", "export const a = 1;");
    const result = await runTask(
      { id: "1", accept: "test -f fixed.txt", files: ["**/*"] },
      dir,
      scripted([noop, noop, createStep("fixed.txt", "x"), STOP]),
      { maxTurns: 30 }
    );

    expect(result.status).toBe("done");
  });

  test("failed edits that DIFFER are not a spin, and neither are repeated reads", async () => {
    const varied = Array.from({ length: 10 }, (_, i) =>
      editStep("a.ts", `missing anchor ${String(i)}`, "anything")
    );
    const a = await runTask(
      { id: "1", accept: "test -f never.txt", files: ["**/*"] },
      dir,
      scripted([...varied, createStep("never.txt", "x")]),
      { maxTurns: 30 }
    );

    expect(a.reason).not.toBe(STUCK_REASON.identicalWriteSpin);

    const reads = Array.from({ length: 10 }, () => runStep("cat a.ts"));
    const b = await runTask(
      { id: "2", accept: "test -f also-never.txt", files: ["**/*"] },
      dir,
      scripted([...reads, createStep("also-never.txt", "x")]),
      { maxTurns: 30 }
    );

    expect(b.reason).not.toBe(STUCK_REASON.identicalWriteSpin);
  });
});

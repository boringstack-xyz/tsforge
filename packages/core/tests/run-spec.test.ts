import { test, expect } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runSpec } from "../src/loop";
import type { ISpec } from "../src/spec";
import { scripted, runStep, STOP } from "./stub-provider";

function twoTaskSpec(verify: string): ISpec {
  return {
    id: "s",
    title: "t",
    verify,
    tasks: [
      { id: "1", accept: "test -f 1.txt", files: [] },
      { id: "2", accept: "test -f 2.txt", files: [] },
    ],
  };
}

test("runs tasks in order to done, then the whole-spec verify", async () => {
  const dir = await mkdtemp(join(tmpdir(), "tsforge-spec-"));

  try {
    // task 1: create 1.txt then stop; task 2: create 2.txt then stop.
    const provider = scripted([
      runStep("touch 1.txt"),
      STOP,
      runStep("touch 2.txt"),
      STOP,
    ]);
    const r = await runSpec(twoTaskSpec("true"), dir, provider);

    expect(r.status).toBe("done");
    expect(r.results).toHaveLength(2);
    expect(r.results.every((x) => x.status === "done")).toBe(true);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("blocks on the first task that does not reach done", async () => {
  const dir = await mkdtemp(join(tmpdir(), "tsforge-spec-"));

  try {
    const r = await runSpec(twoTaskSpec("true"), dir, scripted([STOP]));

    expect(r.status).toBe("blocked");
    expect(r.results).toHaveLength(1);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("blocks when all tasks pass but the whole-spec verify fails", async () => {
  const dir = await mkdtemp(join(tmpdir(), "tsforge-spec-"));

  try {
    const spec: ISpec = {
      id: "s",
      title: "t",
      verify: "false",
      tasks: [{ id: "1", accept: "test -f 1.txt", files: [] }],
    };
    const r = await runSpec(
      spec,
      dir,
      scripted([runStep("touch 1.txt"), STOP])
    );

    expect(r.status).toBe("blocked");
    expect(r.results[0]?.status).toBe("done");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("suppressReview keeps the post-green review from running for any task", async () => {
  const dir = await mkdtemp(join(tmpdir(), "tsforge-spec-"));

  try {
    const steps = [runStep("touch 1.txt"), STOP, runStep("touch 2.txt"), STOP];

    const reviewEvents = async (suppressReview?: boolean): Promise<number> => {
      await rm(join(dir, "1.txt"), { force: true });
      await rm(join(dir, "2.txt"), { force: true });

      let seen = 0;

      await runSpec(twoTaskSpec("true"), dir, scripted(steps), {
        onEvent: (event) => {
          if (/review/i.test(event.message)) {
            seen += 1;
          }
        },
        ...(suppressReview === undefined ? {} : { suppressReview }),
      });

      return seen;
    };

    // By default each green task is followed by the review step (here it has
    // nothing to review, and says so).
    expect(await reviewEvents()).toBeGreaterThan(0);
    expect(await reviewEvents(true)).toBe(0);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

// Seen live: a task's own check ran one test file, the model had also written
// sibling tests, and two of THOSE failed. The task went green, the whole-spec
// check (`bun test`, every file) went red, and the run was blocked — with the
// model never shown the failures or given a turn to fix them.
test("a red whole-spec verify gets a repair pass before the spec is blocked", async () => {
  const dir = await mkdtemp(join(tmpdir(), "tsforge-spec-"));

  try {
    const spec: ISpec = {
      id: "s",
      title: "t",
      verify: "test -f verified.txt",
      tasks: [{ id: "1", accept: "test -f 1.txt", files: [] }],
    };
    const tasksSeen: string[] = [];
    const r = await runSpec(
      spec,
      dir,
      scripted([
        runStep("touch 1.txt"),
        STOP,
        // The repair pass: the model is shown the failing verify and fixes it.
        runStep("touch verified.txt"),
        STOP,
      ]),
      {
        onEvent: (event) => {
          tasksSeen.push(event.task);
        },
      }
    );

    expect(r.status).toBe("done");
    expect(tasksSeen).toContain("verify-repair");
    expect(r.results.map((x) => x.task)).toEqual(["1", "verify-repair"]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

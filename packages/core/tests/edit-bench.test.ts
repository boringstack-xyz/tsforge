/**
 * The controlled edit benchmark: one planted single-token bug, one right
 * answer, compared with the original file.
 */
import { describe, expect, test } from "bun:test";
import {
  mutate,
  normalizeForCompare,
  planTasks,
  rejectionTag,
  renderSummary,
  runEditTask,
  sameContent,
  seededRandom,
  summarize,
  tallyRejections,
  taskPrompt,
} from "../src/eval/edit-bench";
import type { IModelResponse, IProvider } from "../src/inference";
import { STOP, editStep } from "./stub-provider";

const SOURCE = [
  'import { x } from "./x";',
  "",
  "export function clamp(n: number, max: number): number {",
  "  if (n > max) {",
  "    return max;",
  "  }",
  "",
  "  const ok = n >= 0 && max !== 0;",
  "",
  "  return ok ? n + x : 0;",
  "}",
  "",
].join("\n");

describe("mutate", () => {
  test("each mutation changes exactly one line, and names it", () => {
    const mutations = mutate("clamp.ts", SOURCE, 5, seededRandom(1));

    expect(mutations.length).toBeGreaterThanOrEqual(3);

    for (const m of mutations) {
      const before = SOURCE.split("\n");
      const after = m.mutated.split("\n");
      const changed = before.flatMap((l, i) => (l === after[i] ? [] : [i + 1]));

      expect(changed).toEqual([m.line]);
      expect(before[m.line - 1]).toBe(m.before);
      expect(after[m.line - 1]).toBe(m.after);
      expect(after).toHaveLength(before.length);
    }
  });

  test("no two mutations share a line, and imports and types are left alone", () => {
    const mutations = mutate("clamp.ts", SOURCE, 20, seededRandom(7));
    const lines = mutations.map((m) => m.line);

    expect(new Set(lines).size).toBe(lines.length);
    expect(lines).not.toContain(1);
    // Line 3 is the signature: only type annotations, nothing to mutate.
    expect(lines).not.toContain(3);
  });

  test("a literal in a type annotation is never the mutation", () => {
    const source = "const limit: 5 = 5;\n";

    for (let seed = 0; seed < 12; seed += 1) {
      const [m] = mutate("t.ts", source, 1, seededRandom(seed));

      expect(m?.after).toBe("const limit: 5 = 6;");
    }
  });

  test("the same seed picks the same mutations", () => {
    const a = mutate("clamp.ts", SOURCE, 3, seededRandom(42));
    const b = mutate("clamp.ts", SOURCE, 3, seededRandom(42));

    expect(a).toEqual(b);
    expect(a).not.toEqual(mutate("clamp.ts", SOURCE, 3, seededRandom(43)));
  });

  test("a line that occurs twice is never the task: the snippet would be ambiguous", () => {
    const twice = "const a = 1 + 2;\nconst a = 1 + 2;\nconst b = 3 > 2;\n";
    const mutations = mutate("t.ts", twice, 10, seededRandom(3));

    expect(mutations.map((m) => m.line)).toEqual([3]);
  });
});

describe("compare", () => {
  test("trailing whitespace and blank-line runs are not differences", () => {
    expect(sameContent("a  \n\n\n\nb\n", "a\n\nb")).toBe(true);
    expect(normalizeForCompare("a \r\nb")).toBe("a\nb");
  });

  test("a changed token is a difference", () => {
    expect(sameContent("a > b", "a >= b")).toBe(false);
  });
});

test("the prompt shows the broken line and the fixed line", () => {
  const [m] = mutate("clamp.ts", SOURCE, 1, seededRandom(1));

  expect(m).toBeDefined();

  if (m !== undefined) {
    const prompt = taskPrompt("clamp.ts", m);

    expect(prompt).toContain(m.after);
    expect(prompt).toContain(m.before);
    expect(prompt.indexOf(m.after)).toBeLessThan(prompt.indexOf(m.before));
  }
});

describe("runEditTask", () => {
  const [mutation] = mutate("clamp.ts", SOURCE, 1, seededRandom(1));

  function scripted(steps: IModelResponse[]): {
    provider: IProvider;
    offered: string[][];
  } {
    const offered: string[][] = [];
    let i = 0;

    return {
      offered,
      provider: {
        complete(_messages, opts): Promise<IModelResponse> {
          offered.push(
            (opts?.tools ?? []).flatMap((t) => {
              const text = JSON.stringify(t);
              const name = /"name":"([^"]+)"/.exec(text)?.[1];

              return name === undefined ? [] : [name];
            })
          );

          const step = steps[Math.min(i, steps.length - 1)] ?? STOP;

          i += 1;

          return Promise.resolve(step);
        },
      },
    };
  }

  test("a model that makes the fix passes, under the mode's own tool", async () => {
    expect(mutation).toBeDefined();

    if (mutation === undefined) {
      return;
    }

    const { provider, offered } = scripted([
      editStep("clamp.ts", mutation.after, mutation.before),
      STOP,
    ]);
    const result = await runEditTask({
      provider,
      file: "clamp.ts",
      original: SOURCE,
      mutation,
      mode: "replace",
    });

    expect(result.passed).toBe(true);
    // The run ENDS on the fix. A gate that stays red after a correct edit
    // keeps the model editing for the remaining turns, and what it does then
    // is charged to the edit tool.
    expect(result.turns).toBe(1);
    expect(result.mode).toBe("replace");
    expect(result.editCalls).toBe(1);
    expect(result.rejected).toBe(0);
    expect(offered[0]).toContain("edit");
    expect(offered[0]).not.toContain("edit_lines");
  });

  test("a model that edits the wrong text fails and the rejection is counted", async () => {
    if (mutation === undefined) {
      return;
    }

    const { provider } = scripted([
      editStep("clamp.ts", "this text is not in the file", "x"),
      STOP,
    ]);
    const result = await runEditTask({
      provider,
      file: "clamp.ts",
      original: SOURCE,
      mutation,
      mode: "both",
    });

    expect(result.passed).toBe(false);
    expect(result.rejected).toBeGreaterThanOrEqual(1);
    expect(result.rejections[0]).toBe("edit:not-found");
  });
});

test("summarize folds results per mode", () => {
  const r = (mode: "replace" | "lines", passed: boolean, turns: number) => ({
    file: "a.ts",
    kind: "comparison" as const,
    mode,
    passed,
    turns,
    rejected: passed ? 0 : 2,
    rejections: passed ? [] : ["edit:not-found", "edit:not-found"],
    editCalls: 1,
    editLinesCalls: 0,
  });

  expect(
    summarize([
      r("replace", true, 2),
      r("replace", false, 6),
      r("lines", true, 3),
    ])
  ).toEqual([
    {
      mode: "replace",
      tasks: 2,
      passed: 1,
      passRate: 0.5,
      meanTurns: 4,
      rejected: 2,
    },
    {
      mode: "lines",
      tasks: 1,
      passed: 1,
      passRate: 1,
      meanTurns: 3,
      rejected: 0,
    },
  ]);
});

test("planTasks is reproducible from its seed and keeps each file's original", () => {
  const sources = [
    { file: "a.ts", content: SOURCE },
    { file: "b.ts", content: "export const on = true;\nexport const n = 3;\n" },
  ];
  const plan = planTasks(sources, 2, 9);

  expect(plan).toEqual(planTasks(sources, 2, 9));
  expect(plan.filter((t) => t.file === "a.ts")).toHaveLength(2);
  expect(plan.every((t) => t.original !== t.mutation.mutated)).toBe(true);
  expect(plan.find((t) => t.file === "b.ts")?.original).toBe(
    sources[1]?.content
  );
});

test("renderSummary prints one row per mode", () => {
  expect(
    renderSummary([
      {
        mode: "replace",
        tasks: 8,
        passed: 6,
        passRate: 0.75,
        meanTurns: 2.5,
        rejected: 3,
      },
    ])
  ).toBe(
    [
      "| editTools | passed | pass rate | mean turns | rejected edit calls |",
      "| --- | --- | --- | --- | --- |",
      "| replace | 6/8 | 75.0% | 2.50 | 3 |",
    ].join("\n")
  );
});

test("tallyRejections counts reasons across results, most frequent first", () => {
  const base = {
    file: "a.ts",
    kind: "comparison" as const,
    mode: "lines" as const,
    passed: false,
    turns: 6,
    editCalls: 0,
    editLinesCalls: 2,
  };

  expect(
    tallyRejections([
      {
        ...base,
        rejected: 2,
        rejections: ["edit_lines:parse-error", "edit_lines:stale-anchor"],
      },
      { ...base, rejected: 1, rejections: ["edit_lines:stale-anchor"] },
    ])
  ).toEqual([
    ["edit_lines:stale-anchor", 2],
    ["edit_lines:parse-error", 1],
  ]);
});

test("rejectionTag takes the tag and leaves a message without the prefix alone", () => {
  expect(
    rejectionTag("tool_rejected:edit_lines:stale-anchor (the file changed)")
  ).toBe("edit_lines:stale-anchor");
  expect(rejectionTag("something else entirely")).toBe("something");
});

test("ties in the tally come out in code-point order", () => {
  const one = (tag: string) => ({
    file: "a.ts",
    kind: "comparison" as const,
    mode: "both" as const,
    passed: false,
    turns: 6,
    rejected: 1,
    rejections: [tag],
    editCalls: 0,
    editLinesCalls: 0,
  });

  expect(
    tallyRejections([one("edit_lines:no-anchor"), one("edit:not-found")]).map(
      ([tag]) => tag
    )
  ).toEqual(["edit:not-found", "edit_lines:no-anchor"]);
});

/**
 * What survives a compaction without the model's help: the previous summary,
 * whole, and the list of files the tool calls touched.
 */
import { describe, expect, test } from "bun:test";
import type { IChatMessage, IProvider } from "../src/inference";
import {
  FILES_MARKER,
  MAX_LISTED_FILES,
  SUMMARY_MARKER,
  composeSummary,
  fileOperations,
  mergeFileOperations,
  splitPriorSummary,
} from "../src/loop/compaction-brief";
import { compactConversation } from "../src/loop/context-hygiene";
import { COMPACT_SYSTEM, COMPACT_UPDATE_SYSTEM } from "../src/loop/prompt";

function step(name: string, file: string, id: string): IChatMessage[] {
  return [
    {
      role: "assistant",
      content: "",
      toolCalls: [{ id, name, arguments: { file } }],
    },
    { role: "tool", content: "ok", toolCallId: id },
  ];
}

describe("fileOperations", () => {
  test("splits changed from read, and a changed file is not also listed as read", () => {
    const ops = fileOperations([
      ...step("read", "a.ts", "1"),
      ...step("read", "b.ts", "2"),
      ...step("edit", "a.ts", "3"),
      ...step("create", "c.ts", "4"),
      ...step("edit_lines", "a.ts", "5"),
      ...step("search", "ignored.ts", "6"),
    ]);

    expect(ops.changed).toEqual(["c.ts", "a.ts"]);
    expect(ops.read).toEqual(["b.ts"]);
  });

  test("keeps the newest paths when over the cap", () => {
    const many = Array.from({ length: MAX_LISTED_FILES + 5 }, (_, i) =>
      step("read", `f${String(i)}.ts`, String(i))
    ).flat();
    const ops = fileOperations(many);

    expect(ops.read).toHaveLength(MAX_LISTED_FILES);
    expect(ops.read[0]).toBe("f5.ts");
    expect(ops.read.at(-1)).toBe(`f${String(MAX_LISTED_FILES + 4)}.ts`);
  });
});

describe("summary round trip", () => {
  test("splitPriorSummary recovers the prose and the file list composeSummary wrote", () => {
    const content = composeSummary("## Goal\nship it\n", {
      changed: ["a.ts"],
      read: ["b.ts", "c.ts"],
    });
    const prior = splitPriorSummary([
      { role: "user", content },
      { role: "user", content: "next ask" },
    ]);

    expect(content.startsWith(SUMMARY_MARKER)).toBe(true);
    expect(prior.previous).toBe("## Goal\nship it");
    expect(prior.files).toEqual({ changed: ["a.ts"], read: ["b.ts", "c.ts"] });
    expect(prior.rest.map((m) => m.content)).toEqual(["next ask"]);
  });

  test("no file list is written when nothing was touched", () => {
    expect(composeSummary("brief", { changed: [], read: [] })).not.toContain(
      FILES_MARKER
    );
  });

  test("a file read before and changed after ends up only under changed", () => {
    expect(
      mergeFileOperations(
        { changed: [], read: ["a.ts", "b.ts"] },
        { changed: ["a.ts"], read: [] }
      )
    ).toEqual({ changed: ["a.ts"], read: ["b.ts"] });
  });
});

/** A history whose older region is far too large to retain. */
function bulky(prefix: readonly IChatMessage[]): IChatMessage[] {
  return [
    { role: "system", content: "sys" },
    ...prefix,
    { role: "user", content: "A".repeat(100_000) },
    ...step("read", "late.ts", "z1"),
    { role: "user", content: "newest ask" },
  ];
}

describe("compaction carries the previous summary and the file list", () => {
  test("a second compaction hands the first summary to the model whole", async () => {
    // Longer than the per-message cap that used to truncate it.
    const first = `## Goal\n${"detail ".repeat(900)}END-OF-FIRST-SUMMARY`;
    const seen: IChatMessage[][] = [];
    const provider: IProvider = {
      async complete(messages) {
        seen.push(messages);

        return { content: "updated brief", toolCalls: [] };
      },
    };

    const result = await compactConversation(
      bulky([
        {
          role: "user",
          content: composeSummary(first, { changed: ["old.ts"], read: [] }),
        },
        ...step("edit", "new.ts", "e1"),
      ]),
      provider,
      process.cwd()
    );

    expect(seen[0]?.[0]?.content).toBe(COMPACT_UPDATE_SYSTEM);
    expect(seen[0]?.[1]?.content).toContain("END-OF-FIRST-SUMMARY");
    expect(seen[0]?.[1]?.content).toContain("<previous-summary>");

    const summary = result.messages.find((m) =>
      m.content.startsWith(SUMMARY_MARKER)
    );

    expect(summary?.content).toContain("updated brief");
    expect(summary?.content).toContain("Changed: old.ts, new.ts");
    // Exactly one summary message: the old one was folded in, not kept beside it.
    expect(
      result.messages.filter((m) => m.content.startsWith(SUMMARY_MARKER))
    ).toHaveLength(1);
  });

  test("a first compaction uses the plain prompt and lists touched files", async () => {
    let system = "";
    const provider: IProvider = {
      async complete(messages) {
        system = messages[0]?.content ?? "";

        return { content: "brief", toolCalls: [] };
      },
    };

    const result = await compactConversation(
      bulky([...step("read", "r.ts", "r1"), ...step("create", "w.ts", "w1")]),
      provider,
      process.cwd()
    );
    const summary = result.messages.find((m) =>
      m.content.startsWith(SUMMARY_MARKER)
    );

    expect(system).toBe(COMPACT_SYSTEM);
    expect(summary?.content).toContain("Changed: w.ts");
    expect(summary?.content).toContain("Read: r.ts");
  });

  test("a failed summary call keeps the previous summary whole", async () => {
    const first = `${"detail ".repeat(900)}END-OF-FIRST-SUMMARY`;
    const provider: IProvider = {
      async complete() {
        throw new Error("down");
      },
    };

    const result = await compactConversation(
      bulky([
        {
          role: "user",
          content: composeSummary(first, { changed: [], read: [] }),
        },
      ]),
      provider,
      process.cwd()
    );
    const summary = result.messages.find((m) =>
      m.content.startsWith(SUMMARY_MARKER)
    );

    expect(summary?.content).toContain("END-OF-FIRST-SUMMARY");
  });
});

/**
 * The prompts must not contradict each other, and must not send the model
 * after a tool it was never given.
 *
 * Every assertion here is a contradiction that was live: the build prompt
 * banned running `tsc` while the `run` tool's own description told the model to
 * run it; the plan-mode instructions asked for vertical slices while the
 * `present_plan` description asked for layers; nudges named `search` and
 * `check` in sessions that offered neither. A small model does not arbitrate
 * between two instructions — it follows whichever it read last.
 */
import { describe, expect, test } from "bun:test";
import {
  ASK_USER_TOOL,
  CREATE_TOOL,
  PRESENT_PLAN_TOOL,
  READ_TOOL,
  RUN_TOOL,
  TOOL_NAME,
} from "../src/agent/agent.constants";
import { DEFAULT_CONVENTIONS } from "../src/infer-rules/conventions";
import { EXPERT_SYSTEM } from "../src/loop/expert-handoff";
import { buildSteerMessage } from "../src/loop/feedback/steer";
import {
  buildChatSystem,
  buildDriveToGreenSystem,
  buildSystem,
  seedPrompt,
} from "../src/loop/prompt/prompt";
import { PLAN_APPROVED_NOTE, readonlyResteerBuild } from "../src/loop/session";
import { BUILD_NUDGE, NO_TOOL_CALL_NUDGE } from "../src/loop/turn";

/** Tool names a text mentions in backticks — `read`, `task_add`, … */
function toolsNamedIn(text: string): string[] {
  const known = new Set<string>(Object.values(TOOL_NAME));

  return [...text.matchAll(/`([a-z_]+)`/gu)]
    .map((m) => m[1] ?? "")
    .filter((name) => known.has(name));
}

/** The four tools every build session has, whatever else is offered. */
const CORE = new Set<string>([
  TOOL_NAME.read,
  TOOL_NAME.edit,
  TOOL_NAME.create,
  TOOL_NAME.run,
]);

describe("texts sent to EVERY session name only tools every session has", () => {
  const steer = [1, 2, 3].map((level) =>
    buildSteerMessage(level, [{ message: "boom", rule: "x" }], "stuck", false)
  );
  const cases: [string, string][] = [
    ["chat system", buildChatSystem(DEFAULT_CONVENTIONS)],
    ["headless implement system", buildSystem(DEFAULT_CONVENTIONS)],
    [
      "drive-to-green system (no optional tools)",
      buildDriveToGreenSystem(DEFAULT_CONVENTIONS, false, false),
    ],
    ["steer 1", steer[0] ?? ""],
    ["steer 2", steer[1] ?? ""],
    ["steer 3", steer[2] ?? ""],
    ["no-tool-call nudge", NO_TOOL_CALL_NUDGE],
    ["build nudge", BUILD_NUDGE],
    ["read-only re-steer (check not offered)", readonlyResteerBuild(false)],
    ["plan approved note", PLAN_APPROVED_NOTE],
    ["expert system", EXPERT_SYSTEM],
  ];

  for (const [label, text] of cases) {
    test(label, () => {
      // Web / package tools are named behind their own flag in these prompts;
      // everything else must be core.
      const optionalByFlag = new Set<string>([
        TOOL_NAME.packageInfo,
        TOOL_NAME.packageDocs,
        TOOL_NAME.webSearch,
        TOOL_NAME.webFetch,
        TOOL_NAME.webBrowse,
        TOOL_NAME.script,
      ]);
      const stray = toolsNamedIn(text).filter(
        (name) => !CORE.has(name) && !optionalByFlag.has(name)
      );

      expect(stray).toEqual([]);
      // Bare-word mentions of the two tools that used to leak.
      expect(text).not.toMatch(/\bread\/search\b/u);
    });
  }

  test("`check` is named only when the session offers it", () => {
    expect(readonlyResteerBuild(false)).not.toContain("check");
    expect(readonlyResteerBuild(true)).toContain("`check`");
    expect(
      buildDriveToGreenSystem(DEFAULT_CONVENTIONS, false, false)
    ).not.toContain("`check`");
    expect(buildDriveToGreenSystem(DEFAULT_CONVENTIONS, true, false)).toContain(
      "`check`"
    );
  });

  test("no system prompt claims to list the whole toolset", () => {
    for (const text of [
      buildChatSystem(DEFAULT_CONVENTIONS),
      buildSystem(DEFAULT_CONVENTIONS),
      buildDriveToGreenSystem(DEFAULT_CONVENTIONS, true, true),
    ]) {
      // "Tools: `read` …, `create` …" read as the complete set, and hid the
      // other twenty-odd tools from a model that takes the prompt literally.
      expect(text).not.toMatch(/^Tools: `read`/mu);
    }

    expect(buildChatSystem(DEFAULT_CONVENTIONS)).toContain(
      "offered with this request"
    );
    expect(
      buildDriveToGreenSystem(DEFAULT_CONVENTIONS, false, false)
    ).toContain("offered with this request");
  });
});

describe("who runs the gate is said one way", () => {
  test("the `run` description does not tell the model to run the gate", () => {
    const text = RUN_TOOL.function.description;

    // The build prompt forbids exactly these; the tool must not invite them.
    expect(text).not.toContain("acceptance command");
    expect(text).not.toContain("`tsc`");
    expect(text).not.toContain("`eslint`");
  });

  test("the build prompt still forbids self-running the gate", () => {
    expect(
      buildDriveToGreenSystem(DEFAULT_CONVENTIONS, false, false)
    ).toContain("Do NOT run `tsc`");
  });

  test("the task seed says the harness runs the acceptance command", () => {
    const seed = seedPrompt(
      { id: "t1", files: ["src/a.ts"], accept: "bun test" },
      [],
      []
    );

    expect(seed).not.toContain("run this to verify");
    expect(seed).toContain("the harness runs it after every edit");
  });
});

describe("plan shape is said one way", () => {
  const text = PRESENT_PLAN_TOOL.function.description;
  const schema = JSON.stringify(PRESENT_PLAN_TOOL.function.parameters);

  test("`present_plan` asks for vertical slices, as plan mode does", () => {
    expect(text).toContain("VERTICAL");
    expect(text).not.toContain("contracts/types before implementation");
    expect(schema).not.toContain("contracts → impl → tests");
  });

  test("nothing tells the model to split an item to keep its file list short", () => {
    expect(text).not.toContain("1–3");
    expect(schema).not.toContain("split if more");
  });
});

describe("checklist rules are stated once", () => {
  test("the approval note points at the system block instead of repeating it", () => {
    expect(PLAN_APPROVED_NOTE).toContain("## Active plan rules");
    // The rule sentences themselves live in SYSTEM only.
    expect(PLAN_APPROVED_NOTE).not.toContain("task_add");
    expect(PLAN_APPROVED_NOTE).not.toContain("never invent done");
    expect(PLAN_APPROVED_NOTE.length).toBeLessThan(420);
  });
});

describe("generic paths carry no single stack's details", () => {
  test("the expert prompt names no starter layout or framework rule", () => {
    for (const stackWord of [
      "apps/api",
      "apps/ui",
      "vitest",
      "bun:test",
      "JSX",
    ]) {
      expect(EXPERT_SYSTEM).not.toContain(stackWord);
    }

    expect(EXPERT_SYSTEM).toContain("test runner exactly");
  });
});

describe("tool descriptions say what the model needs to act", () => {
  test("`create` says an existing file is rejected and what to use instead", () => {
    expect(CREATE_TOOL.function.description).toContain("already exists");
    expect(CREATE_TOOL.function.description).toContain("`edit`");
  });

  test("`read` explains the hash header `edit_lines` depends on", () => {
    expect(READ_TOOL.function.description).toContain("¶path#HASH");
  });

  test("`ask_user` does not name a tool the session may lack", () => {
    expect(toolsNamedIn(ASK_USER_TOOL.function.description)).toEqual([]);
  });
});

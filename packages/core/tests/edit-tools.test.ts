/**
 * models.json `editTools`: which in-place edit tool a model is offered.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { IModelResponse, IProvider } from "../src/inference";
import { isRecord } from "../src/lib/guards";
import { Session, runTask } from "../src/loop";
import { selectEditTools, withheldEditTools } from "../src/loop/edit-tools";
import { parseModelsConfig } from "../src/models-config";
import { STOP, createStep } from "./stub-provider";

const tool = (name: string): { function: { name: string } } => ({
  function: { name },
});
const names = (ts: readonly { function: { name: string } }[]): string[] =>
  ts.map((t) => t.function.name);

describe("selectEditTools", () => {
  const all = [tool("read"), tool("edit"), tool("edit_lines"), tool("create")];

  test("both / unset offers everything", () => {
    expect(names(selectEditTools(all, undefined))).toEqual(names(all));
    expect(names(selectEditTools(all, "both"))).toEqual(names(all));
    expect(withheldEditTools("both").size).toBe(0);
  });

  test("replace withholds edit_lines; lines withholds edit", () => {
    expect(names(selectEditTools(all, "replace"))).toEqual([
      "read",
      "edit",
      "create",
    ]);
    expect(names(selectEditTools(all, "lines"))).toEqual([
      "read",
      "edit_lines",
      "create",
    ]);
  });
});

describe("models.json editTools", () => {
  const config = (editTools: unknown): unknown => ({
    active: "m",
    models: { m: { baseUrl: "http://x/v1", model: "m", editTools } },
  });

  test("a valid value is kept", () => {
    expect(parseModelsConfig(config("replace")).models.m?.editTools).toBe(
      "replace"
    );
  });

  test("an unknown value is rejected by name, not silently ignored", () => {
    expect(() => parseModelsConfig(config("hashline"))).toThrow(/editTools/);
  });
});

describe("the build loop honours the provider's editTools", () => {
  let dir = "";

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "tsforge-edit-tools-"));
    await writeFile(join(dir, "a.ts"), "export const a = 1;\n");
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  async function offered(editTools?: "replace" | "lines"): Promise<string[]> {
    let seen: string[] = [];
    let i = 0;
    const provider: IProvider = {
      ...(editTools === undefined ? {} : { editTools }),
      complete(_messages, opts): Promise<IModelResponse> {
        if (i === 0) {
          seen = (opts?.tools ?? []).flatMap((t) =>
            typeof t === "object" &&
            t !== null &&
            "function" in t &&
            typeof t.function === "object" &&
            t.function !== null &&
            "name" in t.function &&
            typeof t.function.name === "string"
              ? [t.function.name]
              : []
          );
        }

        i += 1;

        return Promise.resolve(i === 1 ? createStep("done.txt", "x") : STOP);
      },
    };

    await runTask(
      { id: "1", accept: "test -f done.txt", files: ["**/*"] },
      dir,
      provider,
      { maxTurns: 5 }
    );

    return seen;
  }

  test("replace: edit is offered, edit_lines is not", async () => {
    const seen = await offered("replace");

    expect(seen).toContain("edit");
    expect(seen).not.toContain("edit_lines");
  });

  test("unset: both are offered", async () => {
    const seen = await offered();

    expect(seen).toContain("edit");
    expect(seen).toContain("edit_lines");
  });
});

test("the interactive session honours the provider's editTools", async () => {
  const dir = await mkdtemp(join(tmpdir(), "tsforge-edit-tools-session-"));
  let seen: string[] = [];
  const provider: IProvider = {
    editTools: "lines",
    complete(_messages, opts): Promise<IModelResponse> {
      seen = (opts?.tools ?? []).flatMap((t) =>
        isRecord(t) &&
        isRecord(t.function) &&
        typeof t.function.name === "string"
          ? [t.function.name]
          : []
      );

      return Promise.resolve({ content: "4", toolCalls: [] });
    },
  };
  const session = await Session.create({ provider, cwd: dir, files: ["**/*"] });

  await session.send("what is 2 + 2?");
  await rm(dir, { recursive: true, force: true });

  expect(seen).toContain("edit_lines");
  expect(seen).toContain("read");
  expect(seen).not.toContain("edit");
});

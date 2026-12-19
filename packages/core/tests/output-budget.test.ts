/**
 * max_tokens sized to the room left in the context window, so a prompt that
 * fits is not refused for the size of a reply it was never going to write.
 */
import { describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { IChatMessage, IModelResponse, IProvider } from "../src/inference";
import { runTask } from "../src/loop";
import { STOP, createStep, runStep } from "./stub-provider";
import {
  MIN_OUTPUT_TOKENS,
  OUTPUT_HEADWAY_TOKENS,
  charsSinceLastReply,
  fitOutputTokens,
  outputRoom,
} from "../src/inference/output-budget";
import { buildRequestBody } from "../src/inference/request";

const usage = {
  promptTokens: 60_000,
  completionTokens: 1000,
  totalTokens: 61_000,
};

describe("outputRoom", () => {
  test("window minus what the context holds, minus headway", () => {
    const messages: IChatMessage[] = [
      { role: "user", content: "x".repeat(9000) },
      { role: "assistant", content: "reply" },
      { role: "tool", content: "y".repeat(300) },
      { role: "user", content: "z".repeat(300) },
    ];

    expect(charsSinceLastReply(messages)).toBe(600);
    expect(
      outputRoom({ contextWindow: 65_536, lastUsage: usage, messages })
    ).toBe(65_536 - 61_000 - 200 - OUTPUT_HEADWAY_TOKENS);
  });

  test("unknown without a window or without a usage report", () => {
    expect(
      outputRoom({ contextWindow: undefined, lastUsage: usage, messages: [] })
    ).toBeUndefined();
    expect(
      outputRoom({ contextWindow: 65_536, lastUsage: undefined, messages: [] })
    ).toBeUndefined();
    expect(
      outputRoom({ contextWindow: 0, lastUsage: usage, messages: [] })
    ).toBeUndefined();
  });
});

describe("fitOutputTokens", () => {
  test("lowers the cap to the room, never raises it, never below the floor", () => {
    expect(fitOutputTokens(16_000, 4000)).toBe(4000);
    expect(fitOutputTokens(2000, 4000)).toBe(2000);
    expect(fitOutputTokens(16_000, undefined)).toBe(16_000);
    expect(fitOutputTokens(16_000, 10)).toBe(MIN_OUTPUT_TOKENS);
    expect(fitOutputTokens(16_000, -5000)).toBe(MIN_OUTPUT_TOKENS);
  });
});

test("the request body carries the fitted cap", () => {
  const cfg = { baseUrl: "http://x/v1", model: "m", maxTokens: 16_000 };
  const body = buildRequestBody(
    cfg,
    [{ role: "user", content: "hi" }],
    { outputRoom: 3000 },
    false
  );

  expect(body.max_tokens).toBe(3000);
  expect(
    buildRequestBody(cfg, [{ role: "user", content: "hi" }], {}, false)
      .max_tokens
  ).toBe(16_000);
});

test("the build loop sends the room once it has a usage report", async () => {
  const dir = await mkdtemp(join(tmpdir(), "tsforge-room-"));
  const rooms: (number | undefined)[] = [];
  let i = 0;
  const provider: IProvider = {
    complete(_messages, opts): Promise<IModelResponse> {
      rooms.push(opts?.outputRoom);
      i += 1;

      return Promise.resolve(
        i === 1
          ? {
              ...runStep("ls"),
              usage: {
                promptTokens: 10_000,
                completionTokens: 100,
                totalTokens: 10_100,
              },
            }
          : i === 2
            ? createStep("done.txt", "x")
            : STOP
      );
    },
  };

  await runTask(
    { id: "1", accept: "test -f done.txt", files: ["**/*"] },
    dir,
    provider,
    { maxTurns: 5, contextWindow: 32_000 }
  );
  await rm(dir, { recursive: true, force: true });

  expect(rooms[0]).toBeUndefined();
  expect(rooms[1]).toBeGreaterThan(20_000);
  expect(rooms[1]).toBeLessThan(32_000 - 10_100);
});

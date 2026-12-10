/**
 * The boot warm-up: a LOCAL model server reads the tools and system prompt
 * while the user is still typing, so the first reply does not wait on them.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  IChatMessage,
  ICompleteOptions,
  IModelResponse,
  IProvider,
} from "../src/inference";
import { Session } from "../src/loop";
import { shouldWarmPrompt } from "../src/loop/warm-prompt";

const LOCAL = "http://192.168.20.108:8888/v1";

describe("which endpoints are warmed", () => {
  test("this machine and this network", () => {
    for (const url of [
      "http://localhost:8000/v1",
      "http://127.0.0.1:1234/v1",
      LOCAL,
      "http://10.0.0.5/v1",
      "http://spark.lan:8888/v1",
      "http://gpu-box.local/v1",
    ]) {
      expect(shouldWarmPrompt(url)).toBe(true);
    }
  });

  test("never a remote API — the same request would be billed", () => {
    for (const url of [
      "https://api.deepseek.com/v1",
      "https://openrouter.ai/api/v1",
      "https://localhost.example.com/v1",
      "not a url",
      undefined,
    ]) {
      expect(shouldWarmPrompt(url)).toBe(false);
    }
  });
});

interface ICall {
  readonly messages: IChatMessage[];
  readonly tools: string;
  readonly signal: AbortSignal | undefined;
}

/** Records each call; streams one token (when asked to) before replying. */
function recording(calls: ICall[]): IProvider {
  return {
    complete(
      messages: IChatMessage[],
      opts?: ICompleteOptions
    ): Promise<IModelResponse> {
      calls.push({
        messages: messages.map((m) => ({ ...m })),
        tools: JSON.stringify(opts?.tools ?? []),
        signal: opts?.signal,
      });
      opts?.onToken?.("x", "content");

      return Promise.resolve({ content: "ok", toolCalls: [] });
    },
  };
}

const ENV_KEYS = ["TSFORGE_NO_WARM_PROMPT", "TSFORGE_HOME"] as const;
const saved = new Map<string, string | undefined>();
let dir = "";

beforeEach(async () => {
  for (const key of ENV_KEYS) {
    saved.set(key, process.env[key]);
  }

  delete process.env.TSFORGE_NO_WARM_PROMPT;
  dir = await mkdtemp(join(tmpdir(), "tsforge-warm-"));
  process.env.TSFORGE_HOME = dir;
});

afterEach(async () => {
  for (const key of ENV_KEYS) {
    const value = saved.get(key);

    if (value === undefined) {
      Reflect.deleteProperty(process.env, key);
    } else {
      process.env[key] = value;
    }
  }

  await rm(dir, { recursive: true, force: true });
});

async function start(calls: ICall[]): Promise<Session> {
  return Session.create({
    provider: recording(calls),
    cwd: dir,
    files: ["**/*"],
  });
}

describe("Session.warmPrompt", () => {
  test("sends the exact tools and system prompt the first request will send", async () => {
    const calls: ICall[] = [];
    const session = await start(calls);

    expect(await session.warmPrompt(LOCAL)).toBe(true);
    await session.send("hello");

    const [warm, real] = calls;

    expect(calls.length).toBe(2);
    expect(warm?.tools.length).toBeGreaterThan(1000);
    // Byte-identical prefix: that is the whole point.
    expect(warm?.tools).toBe(real?.tools ?? "");
    expect(warm?.messages[0]).toEqual(
      real?.messages[0] ?? { role: "user", content: "" }
    );
    expect(warm?.messages.length).toBe(2);
  });

  test("stops at the first generated token, and leaves the transcript alone", async () => {
    const calls: ICall[] = [];
    const session = await start(calls);

    await session.warmPrompt(LOCAL);

    expect(calls[0]?.signal?.aborted).toBe(true);
    expect(session.messages.length).toBe(1);
  });

  test("not for a remote API, not when switched off, not once the chat has started", async () => {
    const calls: ICall[] = [];
    const session = await start(calls);

    expect(await session.warmPrompt("https://api.deepseek.com/v1")).toBe(false);

    process.env.TSFORGE_NO_WARM_PROMPT = "1";
    expect(await session.warmPrompt(LOCAL)).toBe(false);
    delete process.env.TSFORGE_NO_WARM_PROMPT;

    await session.send("hello");
    expect(await session.warmPrompt(LOCAL)).toBe(false);
    // Only the real request ever went out.
    expect(calls.length).toBe(1);
  });

  test("a server that is down costs nothing but the attempt", async () => {
    const session = await Session.create({
      provider: {
        complete: () => Promise.reject(new Error("ECONNREFUSED")),
      },
      cwd: dir,
      files: ["**/*"],
    });

    expect(await session.warmPrompt(LOCAL)).toBe(true);
    expect(session.messages.length).toBe(1);
  });
});

/**
 * The two thinking switches of a models.json entry.
 *
 * `planThinking`: plan mode turns thinking on by default, and this is the
 * per-model switch for it. `thinking`: whether ordinary turns think — a field
 * that sat in the file, the docs and the default registry for months without
 * anything reading it.
 *
 * Follows the setting the whole way — the file, the provider config, the live
 * provider, and the request a planning Session actually sends — because each
 * hop is a place it could be dropped.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { providerConfig } from "../src/cli/model-setup";
import {
  OpenAICompatibleProvider,
  type IChatMessage,
  type ICompleteOptions,
  type IModelResponse,
  type IProvider,
} from "../src/inference";
import { Session } from "../src/loop";
import { defaultModelsConfig, parseModelsConfig } from "../src/models-config";

const ENTRY = { baseUrl: "http://127.0.0.1:1/v1", model: "m" };

describe("models.json", () => {
  test("accepts a boolean and keeps it", () => {
    const config = parseModelsConfig({
      active: "a",
      models: { a: { ...ENTRY, planThinking: false } },
    });

    expect(config.models.a?.planThinking).toBe(false);
  });

  test('rejects "false" — a string would silently leave the switch on', () => {
    expect(() =>
      parseModelsConfig({
        active: "a",
        models: { a: { ...ENTRY, planThinking: "false" } },
      })
    ).toThrow(/planThinking must be true or false/);
    expect(() =>
      parseModelsConfig({
        active: "a",
        models: { a: { ...ENTRY, thinking: "true" } },
      })
    ).toThrow(/thinking must be true or false/);
  });

  test("the built-in default entry has no opinion on thinking", () => {
    // It used to say `thinking: true` while nothing read the field. Now that
    // something does, leaving it would turn thinking on for every interactive
    // turn of a user with no models.json.
    expect(defaultModelsConfig().models.local?.thinking).toBeUndefined();
  });
});

describe("the provider", () => {
  test("carries the entry's setting, and follows a model switch", () => {
    const provider = new OpenAICompatibleProvider(
      providerConfig({ ...ENTRY, planThinking: false })
    );

    expect(provider.planThinking).toBe(false);

    provider.reconfigure(providerConfig(ENTRY));
    expect(provider.planThinking).toBeUndefined();
  });

  test("carries `thinking` the same way", () => {
    const provider = new OpenAICompatibleProvider(
      providerConfig({ ...ENTRY, thinking: true })
    );

    expect(provider.thinking).toBe(true);

    provider.reconfigure(providerConfig({ ...ENTRY, thinking: false }));
    expect(provider.thinking).toBe(false);

    provider.reconfigure(providerConfig(ENTRY));
    expect(provider.thinking).toBeUndefined();
  });
});

describe("a planning session", () => {
  let dir = "";

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "tsforge-plan-thinking-"));
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  /** What `enableThinking` the first planning request carried. */
  async function planningRequest(
    planThinking: boolean | undefined
  ): Promise<boolean | undefined> {
    const seen: (boolean | undefined)[] = [];
    const provider: IProvider = {
      complete(
        _messages: IChatMessage[],
        opts?: ICompleteOptions
      ): Promise<IModelResponse> {
        seen.push(opts?.enableThinking);

        return Promise.resolve({ content: "a plan", toolCalls: [] });
      },
      ...(planThinking === undefined ? {} : { planThinking }),
    };
    const session = await Session.create({
      provider,
      cwd: dir,
      files: ["**/*"],
      enableThinking: false,
    });

    session.setPlanMode(true);
    await session.send("plan the change");

    expect(seen.length).toBe(1);

    return seen[0];
  }

  test("thinks by default, and when the model says so", async () => {
    expect(await planningRequest(undefined)).toBe(true);
    expect(await planningRequest(true)).toBe(true);
  });

  test("planThinking: false keeps the planning turn thinking-off", async () => {
    expect(await planningRequest(false)).toBe(false);
  });

  /** What `enableThinking` an ORDINARY (non-planning) request carried. */
  async function ordinaryRequest(
    modelThinking: boolean | undefined,
    sessionDefault: boolean
  ): Promise<boolean | undefined> {
    const seen: (boolean | undefined)[] = [];
    const provider: IProvider = {
      complete(
        _messages: IChatMessage[],
        opts?: ICompleteOptions
      ): Promise<IModelResponse> {
        seen.push(opts?.enableThinking);

        return Promise.resolve({ content: "hi", toolCalls: [] });
      },
      ...(modelThinking === undefined ? {} : { thinking: modelThinking }),
    };
    const session = await Session.create({
      provider,
      cwd: dir,
      files: ["**/*"],
      enableThinking: sessionDefault,
    });

    await session.send("hello");

    expect(seen.length).toBe(1);

    return seen[0];
  }

  test("ordinary turns: the model's `thinking` wins over the session default", async () => {
    expect(await ordinaryRequest(true, false)).toBe(true);
    expect(await ordinaryRequest(false, true)).toBe(false);
  });

  test("ordinary turns: with no `thinking` on the model, the session default stands", async () => {
    expect(await ordinaryRequest(undefined, false)).toBe(false);
    expect(await ordinaryRequest(undefined, true)).toBe(true);
  });
});

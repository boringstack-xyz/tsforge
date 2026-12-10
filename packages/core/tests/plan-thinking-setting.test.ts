/**
 * `planThinking` in a models.json entry: plan mode turns thinking on by
 * default, and this is the per-model switch for it.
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
import { parseModelsConfig } from "../src/models-config";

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
});

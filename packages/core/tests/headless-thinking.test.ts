/**
 * The headless build loop honours the model entry's `thinking` setting.
 *
 * Interactive sessions have since 0.59.3; the headless loop (one-shot tasks,
 * eval sweeps) passed nothing, so the server's default applied. On a server
 * that defaults to thinking ON, a model whose entry said `thinking: false`
 * still thought on every build turn.
 */
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  IChatMessage,
  ICompleteOptions,
  IModelResponse,
  IProvider,
} from "../src/inference";
import { runTask } from "../src/loop";
import { createStep, STOP } from "./stub-provider";

let dir = "";

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "tsforge-headless-thinking-"));
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

/** The `enableThinking` of every build-turn request one task sent. */
async function sent(
  modelThinking: boolean | undefined,
  callerThinking?: boolean
): Promise<(boolean | undefined)[]> {
  const steps = [createStep("done.txt", "x"), STOP];
  const seen: (boolean | undefined)[] = [];
  let i = 0;
  const provider: IProvider = {
    complete(
      _messages: IChatMessage[],
      opts?: ICompleteOptions
    ): Promise<IModelResponse> {
      // Only the build turns: they are the calls that advertise tools.
      if ((opts?.tools ?? []).length > 0) {
        seen.push(opts?.enableThinking);
      }

      const step = steps[Math.min(i, steps.length - 1)] ?? STOP;

      i += 1;

      return Promise.resolve(step);
    },
    ...(modelThinking === undefined ? {} : { thinking: modelThinking }),
  };
  // A fresh workspace per task: the gate must start red.
  const workspace = await mkdtemp(join(dir, "ws-"));
  const result = await runTask(
    { id: "1", accept: "test -f done.txt", files: ["**/*"] },
    workspace,
    provider,
    callerThinking === undefined ? {} : { enableThinking: callerThinking }
  );

  expect(result.status).toBe("done");
  expect(seen.length).toBeGreaterThan(0);

  return seen;
}

test("thinking: false on the model → every build turn is sent thinking-off", async () => {
  expect(new Set(await sent(false))).toEqual(new Set([false]));
});

test("thinking: true on the model → every build turn thinks", async () => {
  expect(new Set(await sent(true))).toEqual(new Set([true]));
});

test("no setting on the model → nothing is sent, the server decides", async () => {
  expect(new Set(await sent(undefined))).toEqual(new Set([undefined]));
});

test("an explicit caller choice wins over the model's setting", async () => {
  expect(new Set(await sent(false, true))).toEqual(new Set([true]));
  expect(new Set(await sent(true, false))).toEqual(new Set([false]));
});

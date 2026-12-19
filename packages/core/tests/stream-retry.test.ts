/**
 * A stream that dies before it has produced anything worth keeping is sent
 * again, instead of ending the turn.
 *
 * The connect retry only covers failures BEFORE the body is read. A socket
 * reset one second into the stream — a proxy hiccup, a server restarting under
 * load — used to surface as a failed send even though nothing had been said yet.
 */
import { expect, test } from "bun:test";
import { OpenAICompatibleProvider } from "../src/inference";
import { StreamInterruptedError } from "../src/inference/inference.types";

const enc = new TextEncoder();

function sse(lines: readonly string[], failWith?: Error): Response {
  let i = 0;
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      const line = lines[i];

      i += 1;

      if (line !== undefined) {
        controller.enqueue(enc.encode(`data: ${line}\n`));

        return;
      }

      if (failWith === undefined) {
        controller.close();
      } else {
        controller.error(failWith);
      }
    },
  });

  return new Response(stream, { status: 200 });
}

const delta = (d: Record<string, unknown>): string =>
  JSON.stringify({ choices: [{ delta: d }] });

function provider(responses: (() => Response)[]): {
  p: OpenAICompatibleProvider;
  calls: () => number;
} {
  let n = 0;

  const impl = async (): Promise<Response> => {
    const make = responses[Math.min(n, responses.length - 1)];

    n += 1;

    if (make === undefined) {
      throw new Error("no response scripted");
    }

    return make();
  };

  return {
    p: new OpenAICompatibleProvider({
      baseUrl: "http://x/v1",
      model: "m",
      fetch: Object.assign(impl, { preconnect: globalThis.fetch.preconnect }),
    }),
    calls: () => n,
  };
}

test("a stream that died with only reasoning is retried and the retry's answer returned", async () => {
  const { p, calls } = provider([
    () => sse([delta({ reasoning: "thinking…" })], new Error("socket reset")),
    () => sse([delta({ content: "ok" }), "[DONE]"]),
  ]);
  const res = await p.complete([{ role: "user", content: "hi" }], {
    onToken: () => undefined,
  });

  expect(res.content).toBe("ok");
  expect(calls()).toBe(2);
});

test("a stream that died after real content is NOT retried: the partial is surfaced", async () => {
  const { p, calls } = provider([
    () => sse([delta({ content: "half an ans" })], new Error("socket reset")),
    () => sse([delta({ content: "ok" }), "[DONE]"]),
  ]);

  await expect(
    p.complete([{ role: "user", content: "hi" }], { onToken: () => undefined })
  ).rejects.toBeInstanceOf(StreamInterruptedError);
  expect(calls()).toBe(1);
});

test("a timeout is not retried here: the loop's own recovery owns it", async () => {
  const timeout = new Error("timed out");

  timeout.name = "TimeoutError";

  const { p, calls } = provider([
    () => sse([delta({ reasoning: "…" })], timeout),
    () => sse([delta({ content: "ok" }), "[DONE]"]),
  ]);

  await expect(
    p.complete([{ role: "user", content: "hi" }], { onToken: () => undefined })
  ).rejects.toBeInstanceOf(StreamInterruptedError);
  expect(calls()).toBe(1);
});

test("it gives up after the retry budget", async () => {
  const { p, calls } = provider([
    () => sse([delta({ reasoning: "…" })], new Error("socket reset")),
  ]);

  await expect(
    p.complete([{ role: "user", content: "hi" }], { onToken: () => undefined })
  ).rejects.toBeInstanceOf(StreamInterruptedError);
  expect(calls()).toBe(3);
});

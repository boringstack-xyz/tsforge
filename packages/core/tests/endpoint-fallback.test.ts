/**
 * models.json `fallbackBaseUrls`: a second box serving the same model takes
 * over when the first cannot be reached, instead of the send failing.
 */
import { describe, expect, test } from "bun:test";
import { OpenAICompatibleProvider } from "../src/inference";
import { parseModelsConfig } from "../src/models-config";

const OK = (text: string): Response =>
  new Response(JSON.stringify({ choices: [{ message: { content: text } }] }), {
    status: 200,
    headers: { "content-type": "application/json" },
  });

function refused(): never {
  const err = new Error("connect ECONNREFUSED");

  Object.assign(err, { code: "ECONNREFUSED" });

  throw err;
}

function provider(
  handler: (url: string) => Response,
  fallbackBaseUrls?: string[]
): { p: OpenAICompatibleProvider; hits: string[] } {
  const hits: string[] = [];

  const impl = async (input: unknown): Promise<Response> => {
    const url = String(input);

    hits.push(url);

    return handler(url);
  };

  return {
    hits,
    p: new OpenAICompatibleProvider({
      baseUrl: "http://a/v1",
      model: "m",
      connectRetryMs: 0,
      ...(fallbackBaseUrls === undefined ? {} : { fallbackBaseUrls }),
      fetch: Object.assign(impl, { preconnect: globalThis.fetch.preconnect }),
    }),
  };
}

const ask = [{ role: "user" as const, content: "hi" }];

describe("endpoint fallback", () => {
  test("an unreachable primary fails over to the fallback", async () => {
    const { p, hits } = provider(
      (url) => (url.startsWith("http://a/") ? refused() : OK("from b")),
      ["http://b/v1"]
    );

    expect((await p.complete(ask)).content).toBe("from b");
    expect(hits).toEqual([
      "http://a/v1/chat/completions",
      "http://b/v1/chat/completions",
    ]);
  });

  test("the endpoint that answered is tried first on the next call", async () => {
    const { p, hits } = provider(
      (url) => (url.startsWith("http://a/") ? refused() : OK("from b")),
      ["http://b/v1"]
    );

    await p.complete(ask);
    hits.length = 0;
    await p.complete(ask);

    expect(hits).toEqual(["http://b/v1/chat/completions"]);
  });

  test("a gateway error (503) also fails over", async () => {
    const { p } = provider(
      (url) =>
        url.startsWith("http://a/")
          ? new Response("down", { status: 503 })
          : OK("from b"),
      ["http://b/v1"]
    );

    expect((await p.complete(ask)).content).toBe("from b");
  });

  test("a request the server REJECTS (400) does not fail over", async () => {
    const { p, hits } = provider(
      (url) =>
        url.startsWith("http://a/")
          ? new Response("bad request", { status: 400 })
          : OK("from b"),
      ["http://b/v1"]
    );

    await expect(p.complete(ask)).rejects.toThrow("400");
    expect(hits).toHaveLength(1);
  });

  test("with every endpoint down, the error is the primary's", async () => {
    const { p, hits } = provider(() => refused(), ["http://b/v1"]);

    await expect(p.complete(ask)).rejects.toThrow("ECONNREFUSED");
    expect(hits.length).toBeGreaterThanOrEqual(2);
  });

  test("without fallbacks nothing changes", async () => {
    const { p, hits } = provider(() => refused());

    await expect(p.complete(ask)).rejects.toThrow("ECONNREFUSED");
    expect(hits).toHaveLength(1);
  });
});

describe("models.json fallbackBaseUrls", () => {
  const config = (fallbackBaseUrls: unknown): unknown => ({
    active: "m",
    models: { m: { baseUrl: "http://a/v1", model: "m", fallbackBaseUrls } },
  });

  test("a list of URLs is kept", () => {
    expect(
      parseModelsConfig(config(["http://b/v1"])).models.m?.fallbackBaseUrls
    ).toEqual(["http://b/v1"]);
  });

  test("anything else is rejected by name", () => {
    expect(() => parseModelsConfig(config("http://b/v1"))).toThrow(
      /fallbackBaseUrls/
    );
    expect(() => parseModelsConfig(config([1]))).toThrow(/fallbackBaseUrls/);
  });
});

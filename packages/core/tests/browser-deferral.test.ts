/**
 * The Chrome bridge's tools ride a request only when they can do something.
 *
 * With the bridge enabled in settings, every session used to carry the nine
 * browser_* tools, the Reddit readers and five sections of research playbook
 * — paired or not, researching or not (about 4.5k tokens a request). Now:
 *   - not paired: none of it, one line saying how to pair;
 *   - paired: the browser_* tools and how to drive them;
 *   - researching: the site readers and the playbook as well.
 *
 * Drives a real Session over the real bridge; a WebSocket stands in for the
 * extension.
 */
import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SOURCES_MARKER, TOOL_NAME } from "../src/agent/agent.constants";
import { ensureBrowserBridge } from "../src/chrome-bridge/bridge-server";
import {
  EXTENSION_ID,
  PROTOCOL_VERSION,
} from "../src/chrome-bridge/chrome-bridge.constants";
import { loadOrCreateBridgeToken } from "../src/chrome-bridge/bridge-token";
import type {
  IChatMessage,
  ICompleteOptions,
  IModelResponse,
  IProvider,
} from "../src/inference";
import { isRecord } from "../src/lib/guards";
import { Session } from "../src/loop";
import { BROWSER_UNPAIRED_MARKER } from "../src/loop/session";

interface IRequest {
  readonly tools: string[];
  readonly system: string;
}

function toolName(tool: unknown): string {
  if (!isRecord(tool) || !isRecord(tool.function)) {
    return "";
  }

  return typeof tool.function.name === "string" ? tool.function.name : "";
}

function scripted(
  replies: readonly IModelResponse[],
  seen: IRequest[]
): IProvider {
  let turn = 0;

  return {
    complete(
      messages: IChatMessage[],
      opts?: ICompleteOptions
    ): Promise<IModelResponse> {
      const sys = messages.find((m) => m.role === "system");

      seen.push({
        tools: (opts?.tools ?? []).map(toolName),
        system: typeof sys?.content === "string" ? sys.content : "",
      });

      const reply = replies[turn] ?? { content: "done", toolCalls: [] };

      turn += 1;

      return Promise.resolve(reply);
    },
  };
}

const ENV_KEYS = [
  "TSFORGE_HOME",
  "TSFORGE_WEB",
  "TSFORGE_BROWSER_PORT",
  "TSFORGE_NO_DEFER_TOOLS",
] as const;
const saved = new Map<string, string | undefined>();
let dir = "";
let extension: WebSocket | null = null;

beforeAll(async () => {
  for (const key of ENV_KEYS) {
    saved.set(key, process.env[key]);
  }

  dir = await mkdtemp(join(tmpdir(), "tsforge-browser-defer-"));
  process.env.TSFORGE_HOME = dir;
  process.env.TSFORGE_WEB = "1";
  process.env.TSFORGE_BROWSER_PORT = String(
    39_000 + Math.floor(Math.random() * 9000)
  );
  delete process.env.TSFORGE_NO_DEFER_TOOLS;
});

afterAll(async () => {
  extension?.close();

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

async function start(
  replies: readonly IModelResponse[],
  seen: IRequest[]
): Promise<Session> {
  const session = await Session.create({
    provider: scripted(replies, seen),
    cwd: dir,
    files: ["**/*"],
  });

  expect(await session.enableBrowser()).not.toBe("in-use");

  return session;
}

/** Pair a stand-in extension with the process's bridge. */
async function pair(): Promise<void> {
  const bridge = await ensureBrowserBridge(0);
  const token = await loadOrCreateBridgeToken();
  // Bun's WebSocket takes request headers; the DOM typing does not know it
  // (same cast as chrome-bridge-server.test.ts).
  const ws = new WebSocket(`ws://127.0.0.1:${String(bridge.port)}/bridge`, {
    headers: { Origin: `chrome-extension://${EXTENSION_ID}` },
  } as any);

  await new Promise<void>((resolve, reject) => {
    ws.onopen = () => {
      resolve();
    };

    ws.onerror = () => {
      reject(new Error("the bridge refused the stand-in extension"));
    };
  });

  const welcomed = new Promise<void>((resolve) => {
    ws.onmessage = () => {
      resolve();
    };
  });

  ws.send(
    JSON.stringify({
      type: "hello",
      protocol: PROTOCOL_VERSION,
      token,
      extVersion: "test",
    })
  );
  await welcomed;

  // From here on, answer every request the way an extension with no such tab
  // would, so a browser_* call returns instead of waiting out its timeout.
  ws.onmessage = (event) => {
    const frame: unknown = JSON.parse(String(event.data));

    if (isRecord(frame) && typeof frame.id === "number") {
      ws.send(
        JSON.stringify({
          type: "res",
          id: frame.id,
          ok: false,
          error: { code: "no_tab", message: "no such tab" },
        })
      );
    }
  };

  extension = ws;
  expect(bridge.status()).toBe("connected");
}

test("enabled but not paired: no browser tools, no readers, one line on how to pair", async () => {
  const seen: IRequest[] = [];
  const session = await start([], seen);

  expect(session.browserStatus()).toBe("listening");
  await session.send("what is 2 + 2?");

  const first = seen[0];

  expect(first?.tools.length).toBeGreaterThan(5);
  expect(first?.tools.filter((t) => t.startsWith("browser_"))).toEqual([]);
  expect(first?.tools.filter((t) => t.startsWith("reddit_"))).toEqual([]);
  expect(first?.tools).not.toContain(TOOL_NAME.hnSearch);
  expect(first?.system).toContain(BROWSER_UNPAIRED_MARKER);
  expect(first?.system).not.toContain(SOURCES_MARKER);
  expect(first?.system).not.toContain("## Researching Reddit");
});

test("not paired, TSFORGE_NO_DEFER_TOOLS=1: tools and playbook from the first turn, as before", async () => {
  process.env.TSFORGE_NO_DEFER_TOOLS = "1";

  try {
    const seen: IRequest[] = [];
    const session = await start([], seen);

    expect(session.browserStatus()).toBe("listening");
    await session.send("hello");

    expect(seen[0]?.tools).toContain("browser_read");
    expect(seen[0]?.tools).toContain("reddit_thread");
    expect(seen[0]?.system).toContain("## Researching in the user's browser");
    expect(seen[0]?.system).toContain("## Researching Reddit");
  } finally {
    delete process.env.TSFORGE_NO_DEFER_TOOLS;
  }
});

test("paired: the browser tools and their guidance — the research playbook still waits", async () => {
  await pair();

  const seen: IRequest[] = [];
  const session = await start([], seen);

  await session.send("what is 2 + 2?");

  const first = seen[0];

  expect(first?.tools).toContain("browser_read");
  expect(first?.tools).toContain("browser_tabs");
  expect(first?.system).toContain("## Researching in the user's browser");
  expect(first?.system).not.toContain(BROWSER_UNPAIRED_MARKER);
  // Not researching yet.
  expect(first?.tools.filter((t) => t.startsWith("reddit_"))).toEqual([]);
  expect(first?.tools).not.toContain(TOOL_NAME.hnSearch);
  expect(first?.system).not.toContain(SOURCES_MARKER);
});

test("paired, then a web call: the readers that ride the bridge arrive with their playbook", async () => {
  const seen: IRequest[] = [];
  const session = await start(
    [
      {
        content: "",
        toolCalls: [
          { id: "c1", name: TOOL_NAME.webFetch, arguments: { url: "nope" } },
        ],
      },
    ],
    seen
  );

  await session.send("research what people say about bun");

  const after = seen[1];

  expect(after?.tools).toContain("reddit_thread");
  expect(after?.tools).toContain(TOOL_NAME.hnSearch);
  expect(after?.system).toContain(SOURCES_MARKER);
  expect(after?.system).toContain("## Researching Reddit");
});

test("paired, then a browser call: that is research too", async () => {
  const seen: IRequest[] = [];
  const session = await start(
    [
      {
        content: "",
        // Closing a tab that was never opened is answered locally.
        toolCalls: [
          { id: "c1", name: "browser_close", arguments: { tab: 999_999 } },
        ],
      },
    ],
    seen
  );

  await session.send("close that tab and read the thread");

  expect(seen[0]?.tools).not.toContain("reddit_thread");
  expect(seen[1]?.tools).toContain("reddit_thread");
  expect(seen[1]?.system).toContain("## Researching Reddit");
});

test("TSFORGE_NO_DEFER_TOOLS=1: everything from the first turn, as before", async () => {
  process.env.TSFORGE_NO_DEFER_TOOLS = "1";

  try {
    const seen: IRequest[] = [];
    const session = await start([], seen);

    await session.send("hello");

    expect(seen[0]?.tools).toContain("browser_read");
    expect(seen[0]?.tools).toContain("reddit_thread");
    expect(seen[0]?.system).toContain("## Researching Reddit");
  } finally {
    delete process.env.TSFORGE_NO_DEFER_TOOLS;
  }
});

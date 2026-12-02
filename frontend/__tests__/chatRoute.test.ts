// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import personFixture from "./fixtures/structured/person.json";
import badVersionFixture from "./fixtures/structured/bad_version.json";

const getUser = vi.fn();
const serverFetch = vi.fn();

/** Callbacks scheduled with next/server `after()`; started immediately, awaited by tests. */
let afterTasks: Promise<unknown>[] = [];
vi.mock("next/server", async (importOriginal) => ({
  ...(await importOriginal<typeof import("next/server")>()),
  after: (cb: () => unknown) => {
    afterTasks.push(Promise.resolve().then(cb));
  },
}));

vi.mock("@/lib/auth/session", () => ({ getUser: () => getUser() }));
vi.mock("@/lib/api/server", () => ({
  BACKEND_INTERNAL_URL: "http://backend.test",
  edgeHeadersFrom: () => ({}),
  serverFetch: (...args: unknown[]) => serverFetch(...args),
}));

const USER_ID = "11111111-2222-4333-8444-555555555555";
const SESSION_ID = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";

type FetchCall = { url: string; init: RequestInit };
let calls: FetchCall[];
/** Per-URL-suffix handlers; the first matching suffix wins. */
let handlers: Array<[string, (init: RequestInit) => Promise<Response>]>;

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

/** Never resolves unless the request signal aborts. */
function hang(init: RequestInit): Promise<Response> {
  return new Promise((_, reject) => {
    init.signal?.addEventListener("abort", () =>
      reject(Object.assign(new Error("aborted"), { name: "AbortError" })),
    );
  });
}

async function loadRoute() {
  vi.resetModules();
  return import("@/app/api/chat/route");
}

function makeRequest(body: Record<string, unknown>, signal?: AbortSignal) {
  return new NextRequest("http://localhost/api/chat", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
    signal,
  });
}

async function readChunks(res: Response): Promise<Array<Record<string, unknown>>> {
  const text = await res.text();
  return text
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

const callsTo = (suffix: string) => calls.filter((c) => c.url.endsWith(suffix));
/** Persistence runs in `after()` once the stream has closed; wait for those callbacks. */
const flushAfter = () => Promise.all(afterTasks);
const bodyOf = (c: FetchCall) => JSON.parse(String(c.init.body)) as Record<string, unknown>;
const headersOf = (c: FetchCall) => (c.init.headers ?? {}) as Record<string, string>;

beforeEach(() => {
  calls = [];
  handlers = [];
  afterTasks = [];
  getUser.mockResolvedValue({ id: USER_ID, role: "member", user_metadata: {} });
  serverFetch.mockResolvedValue({ grant: "grant-token", expiresAt: "2099-01-01T00:00:00Z" });
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init: RequestInit = {}) => {
      const url = String(input);
      calls.push({ url, init });
      const handler = handlers.find(([suffix]) => url.endsWith(suffix));
      if (!handler) throw new Error(`unexpected fetch ${url}`);
      return handler[1](init);
    }),
  );
  vi.stubEnv("AI_USER_HASH_SALT", "test-salt");
  vi.stubEnv("AI_UPSTREAM_TIMEOUT_MS", "");
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

const serverTurn = { message: "Ông Thứ là ai?", session_id: SESSION_ID, session_source: "server" };

describe("POST /api/chat", () => {
  it("returns 401 when there is no user", async () => {
    getUser.mockResolvedValue(null);
    const { POST } = await loadRoute();
    const res = await POST(makeRequest(serverTurn));
    expect(res.status).toBe(401);
    expect(calls).toHaveLength(0);
  });

  it("forwards role/mode/selected_person_id and emits agent_step, text, structured, done", async () => {
    handlers.push(["/chat", async () => json({ answer: "Cụ Thứ", structured: personFixture })]);
    handlers.push(["/internal/chat-sessions/append", async () => json({ id: SESSION_ID })]);
    const { POST } = await loadRoute();

    const res = await POST(
      makeRequest({ ...serverTurn, mode: "genealogy", selected_person_id: USER_ID, regenerate: false }),
    );
    const chunks = await readChunks(res);
    const types = chunks.map((c) => c.type);
    expect(types[0]).toBe("agent_step");
    expect(types.slice(-3)).toEqual(["text", "structured", "done"]);
    expect(chunks.find((c) => c.type === "structured")?.payload).toMatchObject({
      schema_version: 1,
      type: personFixture.type,
    });

    const upstream = bodyOf(callsTo("/chat")[0]);
    expect(upstream).toMatchObject({
      question: serverTurn.message,
      role: "member",
      mode: "genealogy",
      selected_person_id: USER_ID,
    });
    expect(upstream).not.toHaveProperty("regenerate");

    await flushAfter();
    const append = bodyOf(callsTo("/internal/chat-sessions/append")[0]);
    expect(append.op).toBe("append");
    expect(append.id).toBe(SESSION_ID);
    const msgs = append.messages as Array<Record<string, unknown>>;
    expect(msgs).toHaveLength(2);
    expect(msgs[0]).toMatchObject({ role: "user", content: serverTurn.message, mode: "genealogy" });
    expect(msgs[1]).toMatchObject({ role: "assistant", content: "Cụ Thứ" });
    expect(msgs[1].structured).toBeTruthy();
  });

  it("emits no structured chunk when upstream has none", async () => {
    handlers.push(["/chat", async () => json({ answer: "Xin chào", sources: [] })]);
    handlers.push(["/internal/chat-sessions/append", async () => json({ id: SESSION_ID })]);
    const { POST } = await loadRoute();
    const chunks = await readChunks(await POST(makeRequest(serverTurn)));
    expect(chunks.some((c) => c.type === "structured")).toBe(false);
    expect(chunks.at(-1)).toMatchObject({ type: "done", sessionId: SESSION_ID });
  });

  it("does not forward or persist an invalid structured payload", async () => {
    handlers.push(["/chat", async () => json({ answer: "Xin chào", structured: badVersionFixture })]);
    handlers.push(["/internal/chat-sessions/append", async () => json({ id: SESSION_ID })]);
    const { POST } = await loadRoute();
    const chunks = await readChunks(await POST(makeRequest(serverTurn)));
    expect(chunks.some((c) => c.type === "structured")).toBe(false);
    await flushAfter();
    const msgs = bodyOf(callsTo("/internal/chat-sessions/append")[0]).messages as Array<
      Record<string, unknown>
    >;
    expect(msgs[1]).not.toHaveProperty("structured");
  });

  it("aborts upstream and skips persistence when the client aborts", async () => {
    handlers.push(["/chat", hang]);
    handlers.push(["/internal/chat-sessions/append", async () => json({ id: SESSION_ID })]);
    const { POST } = await loadRoute();
    const client = new AbortController();
    const res = await POST(makeRequest(serverTurn, client.signal));
    const reading = readChunks(res);
    await vi.waitFor(() => expect(callsTo("/chat")).toHaveLength(1));
    client.abort();
    const chunks = await reading;

    expect(callsTo("/chat")[0].init.signal?.aborted).toBe(true);
    await flushAfter();
    expect(callsTo("/internal/chat-sessions/append")).toHaveLength(0);
    expect(callsTo("/internal/chat-sessions")).toHaveLength(0);
    expect(chunks.some((c) => c.type === "done" || c.type === "text")).toBe(false);
  });

  it("aborts upstream when the response stream is cancelled", async () => {
    handlers.push(["/chat", hang]);
    const { POST } = await loadRoute();
    const res = await POST(makeRequest({ message: "hi" }));
    await vi.waitFor(() => expect(callsTo("/chat")).toHaveLength(1));
    await res.body!.cancel();
    await vi.waitFor(() => expect(callsTo("/chat")[0].init.signal?.aborted).toBe(true));
  });

  it("emits an error chunk when upstream exceeds the timeout", async () => {
    vi.stubEnv("AI_UPSTREAM_TIMEOUT_MS", "30");
    handlers.push(["/chat", hang]);
    const { POST } = await loadRoute();
    const chunks = await readChunks(await POST(makeRequest(serverTurn)));
    expect(chunks.at(-1)).toMatchObject({ type: "error", code: "UPSTREAM_TIMEOUT" });
    await flushAfter();
    expect(callsTo("/internal/chat-sessions/append")).toHaveLength(0);
  });

  it("emits an error chunk on upstream HTTP failure", async () => {
    handlers.push(["/chat", async () => json({ error: "boom" }, 500)]);
    const { POST } = await loadRoute();
    const chunks = await readChunks(await POST(makeRequest(serverTurn)));
    expect(chunks.at(-1)).toMatchObject({ type: "error", code: "BACKEND_ERROR" });
  });

  it("falls back to the legacy upsert once when append returns 404", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    handlers.push(["/chat", async () => json({ answer: "Cụ Thứ", structured: personFixture })]);
    handlers.push(["/internal/chat-sessions/append", async () => json({ message: "Not Found" }, 404)]);
    handlers.push(["/internal/chat-sessions", async () => json({ id: SESSION_ID })]);
    const { POST } = await loadRoute();
    const chunks = await readChunks(
      await POST(makeRequest({ ...serverTurn, messages: [{ role: "user", content: "trước" }] })),
    );

    await flushAfter();
    expect(callsTo("/internal/chat-sessions/append")).toHaveLength(1);
    expect(callsTo("/internal/chat-sessions")).toHaveLength(1);
    const legacy = bodyOf(callsTo("/internal/chat-sessions")[0]);
    expect((legacy.messages as unknown[]).length).toBe(3);
    expect(legacy.session_source).toBe("server");
    expect(chunks.at(-1)).toMatchObject({ type: "done", sessionId: SESSION_ID });
    expect(warn).toHaveBeenCalledWith(expect.anything(), "POST /api/chat append fallback");
  });

  it("regenerate uses op replace_last and retries with append on 409", async () => {
    handlers.push(["/chat", async () => json({ answer: "Mới" })]);
    let n = 0;
    handlers.push([
      "/internal/chat-sessions/append",
      async () => (n++ === 0 ? json({ message: "Conflict" }, 409) : json({ id: SESSION_ID })),
    ]);
    const { POST } = await loadRoute();
    await readChunks(await POST(makeRequest({ ...serverTurn, regenerate: true })));

    await flushAfter();
    const appendCalls = callsTo("/internal/chat-sessions/append");
    expect(appendCalls.map((c) => bodyOf(c).op)).toEqual(["replace_last", "append"]);
    expect(bodyOf(callsTo("/chat")[0]).regenerate).toBe(true);
    expect(callsTo("/internal/chat-sessions")).toHaveLength(0);
  });

  it("does not persist an oversized structured payload but keeps the text", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    // Valid per schema (100 related persons with long names) but > 64 KB serialized.
    const person = {
      id: "p1",
      full_name: "Phạm Phú ".repeat(20),
      other_names: "n".repeat(300),
      than_chu: "t".repeat(300),
      mo_phan: "m".repeat(200),
    };
    const big = {
      ...personFixture,
      data: {
        related_persons: Array.from({ length: 100 }, (_, i) => ({ ...person, id: `p${i}` })),
      },
    };
    handlers.push(["/chat", async () => json({ answer: "Cụ Thứ", structured: big })]);
    handlers.push(["/internal/chat-sessions/append", async () => json({ id: SESSION_ID })]);
    const { POST } = await loadRoute();
    const chunks = await readChunks(await POST(makeRequest(serverTurn)));
    await flushAfter();
    const msgs = bodyOf(callsTo("/internal/chat-sessions/append")[0]).messages as Array<
      Record<string, unknown>
    >;
    expect(JSON.stringify(big).length).toBeGreaterThan(64 * 1024);
    expect(chunks.some((c) => c.type === "structured")).toBe(true);
    expect(msgs[1].content).toBe("Cụ Thứ");
    expect(msgs[1]).not.toHaveProperty("structured");
    expect(chunks.at(-1)).toMatchObject({ type: "done" });
  });

  it("mints a session id for a new server session and uses it for done and the save", async () => {
    handlers.push(["/chat", async () => json({ answer: "Xin chào" })]);
    handlers.push(["/internal/chat-sessions/append", async () => json({ id: "ignored" })]);
    const { POST } = await loadRoute();
    const chunks = await readChunks(
      await POST(makeRequest({ message: "hi", session_source: "server" })),
    );
    const done = chunks.at(-1) as { type: string; sessionId: string };
    expect(done.type).toBe("done");
    expect(done.sessionId).toMatch(/^[0-9a-f-]{36}$/);
    await flushAfter();
    expect(bodyOf(callsTo("/internal/chat-sessions/append")[0]).id).toBe(done.sessionId);
  });

  it("emits done before the append call resolves", async () => {
    handlers.push(["/chat", async () => json({ answer: "Xin chào" })]);
    let resolveAppend!: (r: Response) => void;
    let appendResolved = false;
    handlers.push([
      "/internal/chat-sessions/append",
      () =>
        new Promise<Response>((resolve) => {
          resolveAppend = (r) => {
            appendResolved = true;
            resolve(r);
          };
        }),
    ]);
    const { POST } = await loadRoute();
    const chunks = await readChunks(await POST(makeRequest(serverTurn)));

    expect(chunks.at(-1)).toMatchObject({ type: "done", sessionId: SESSION_ID });
    expect(appendResolved).toBe(false);
    await vi.waitFor(() => expect(callsTo("/internal/chat-sessions/append")).toHaveLength(1));
    resolveAppend(json({ id: SESSION_ID }));
    await flushAfter();
    expect(appendResolved).toBe(true);
  });

  it("sends done quickly when the backend hangs and aborts persistence at the timeout", async () => {
    vi.stubEnv("AI_PERSIST_TIMEOUT_MS", "40");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    handlers.push(["/chat", async () => json({ answer: "Xin chào" })]);
    handlers.push(["/internal/chat-sessions/append", hang]);
    const { POST } = await loadRoute();

    const started = Date.now();
    const chunks = await readChunks(await POST(makeRequest(serverTurn)));
    expect(Date.now() - started).toBeLessThan(1000);
    expect(chunks.at(-1)).toMatchObject({ type: "done", sessionId: SESSION_ID });
    expect(chunks.some((c) => c.type === "error")).toBe(false);

    expect(afterTasks).toHaveLength(1);
    await flushAfter();
    expect(callsTo("/internal/chat-sessions/append")).toHaveLength(1);
    expect(callsTo("/internal/chat-sessions/append")[0].init.signal?.aborted).toBe(true);
    expect(warn).toHaveBeenCalledWith(expect.anything(), "POST /api/chat persist failed");
  });

  it("does not persist local sessions", async () => {
    handlers.push(["/chat", async () => json({ answer: "Xin chào" })]);
    const { POST } = await loadRoute();
    const chunks = await readChunks(await POST(makeRequest({ message: "hi" })));
    expect(serverFetch).not.toHaveBeenCalled();
    expect(afterTasks).toHaveLength(0);
    expect(calls.filter((c) => c.url.includes("/internal/"))).toHaveLength(0);
    expect(chunks.at(-1)).toMatchObject({ type: "done", sessionId: "unknown" });
  });

  it("sends a 64-hex X-AI-User (never the raw id) when the salt is set", async () => {
    handlers.push(["/chat", async () => json({ answer: "ok" })]);
    const { POST } = await loadRoute();
    await readChunks(await POST(makeRequest({ message: "hi" })));
    const header = headersOf(callsTo("/chat")[0])["X-AI-User"];
    expect(header).toMatch(/^[0-9a-f]{64}$/);
    expect(header).not.toContain(USER_ID);
    const { createHash } = await import("node:crypto");
    expect(header).toBe(createHash("sha256").update(`test-salt:${USER_ID}`).digest("hex"));
  });

  it("omits X-AI-User and warns once when the salt is unset", async () => {
    vi.stubEnv("AI_USER_HASH_SALT", "");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    handlers.push(["/chat", async () => json({ answer: "ok" })]);
    const { POST } = await loadRoute();
    await readChunks(await POST(makeRequest({ message: "hi" })));
    await readChunks(await POST(makeRequest({ message: "hi again" })));

    for (const c of callsTo("/chat")) {
      expect(headersOf(c)).not.toHaveProperty("X-AI-User");
    }
    const saltWarnings = warn.mock.calls.filter(
      (args) => args[0] === "AI_USER_HASH_SALT unset; X-AI-User omitted",
    );
    expect(saltWarnings).toHaveLength(1);
  });
});

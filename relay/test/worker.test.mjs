import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import worker, { MisskeyStream } from "../worker.js";

const env = {
  DEVIN_WEBHOOK_URL: "https://devin.example.com/hook",
  MISSKEY_ORIGIN: "https://misskey.example.com",
  BOT_USERNAME: "examplebot",
  ADMIN_TOKEN: "admin-token",
};

let calls;
let devinStatus;
const realFetch = globalThis.fetch;

beforeEach(() => {
  calls = [];
  devinStatus = 200;
  globalThis.fetch = async (url, init) => {
    calls.push({ url: String(url), init });
    return new Response("ok", { status: devinStatus });
  };
});
afterEach(() => {
  globalThis.fetch = realFetch;
});

const hook = (init) => worker.fetch(new Request("https://relay.example.com/", init), env);

test("rejects non-POST", async () => {
  assert.equal((await hook({ method: "GET" })).status, 405);
});

test("rejects missing secret", async () => {
  assert.equal((await hook({ method: "POST", body: "{}" })).status, 401);
});

test("rejects invalid json", async () => {
  const res = await hook({ method: "POST", headers: { "X-Misskey-Hook-Secret": "s" }, body: "{" });
  assert.equal(res.status, 400);
});

test("rejects other servers", async () => {
  const body = JSON.stringify({ server: "https://evil.example.com" });
  const res = await hook({ method: "POST", headers: { "X-Misskey-Hook-Secret": "s" }, body });
  assert.equal(res.status, 403);
  assert.equal(calls.length, 0);
});

test("forwards with the secret moved to X-Webhook-Secret", async () => {
  const body = JSON.stringify({ server: env.MISSKEY_ORIGIN, type: "mention" });
  const res = await hook({ method: "POST", headers: { "X-Misskey-Hook-Secret": "s3cret" }, body });
  assert.equal(res.status, 200);
  assert.equal(calls[0].url, env.DEVIN_WEBHOOK_URL);
  assert.equal(calls[0].init.headers["X-Webhook-Secret"], "s3cret");
  assert.equal(calls[0].init.body, body);
});

test("passes Devin's error status through", async () => {
  devinStatus = 401;
  const body = JSON.stringify({ server: env.MISSKEY_ORIGIN, type: "mention" });
  const res = await hook({ method: "POST", headers: { "X-Misskey-Hook-Secret": "bad" }, body });
  assert.equal(res.status, 401);
});

test("fails loudly when a var is missing", async () => {
  await assert.rejects(worker.fetch(new Request("https://relay.example.com/"), {}), /missing var/);
});

function fakeState(initial) {
  const data = new Map(Object.entries(initial));
  return {
    data,
    storage: {
      async get(k) {
        return Array.isArray(k) ? new Map(k.map((x) => [x, data.get(x)])) : data.get(k);
      },
      async put(k, v) {
        if (typeof k === "object") for (const [a, b] of Object.entries(k)) data.set(a, b);
        else data.set(k, v);
      },
      async getAlarm() {
        return data.get("alarm") ?? null;
      },
      async setAlarm(at) {
        data.set("alarm", at);
      },
    },
    waitUntil() {},
    abort() {},
  };
}

const reaction = (id) => ({
  id,
  type: "reaction",
  createdAt: "2026-01-01T00:00:00.000Z",
  reaction: ":star:",
  user: { id: "u1", username: "alice", host: null, name: "Alice", isBot: false },
  note: { id: "n1", text: "hi", cw: null, userId: "me", createdAt: "2026-01-01T00:00:00.000Z" },
});

test("stream forwards a new reaction and advances the cursor", async () => {
  const state = fakeState({ hookSecret: "hs", userId: "me", lastId: "a" });
  await new MisskeyStream(state, env).handle(reaction("b"));
  const sent = JSON.parse(calls[0].init.body);
  assert.equal(calls[0].init.headers["X-Webhook-Secret"], "hs");
  assert.equal(sent.type, "reaction");
  assert.equal(sent.hookId, "stream");
  assert.equal(sent.body.user.isBot, false);
  assert.equal(state.data.get("lastId"), "b");
});

test("stream skips old ids and other types", async () => {
  const stream = new MisskeyStream(fakeState({ hookSecret: "hs", lastId: "m" }), env);
  await stream.handle(reaction("a"));
  await stream.handle({ ...reaction("z"), type: "follow" });
  assert.equal(calls.length, 0);
});

test("stream keeps the cursor when Devin rejects", async () => {
  devinStatus = 500;
  const state = fakeState({ hookSecret: "hs", lastId: "a" });
  await assert.rejects(new MisskeyStream(state, env).handle(reaction("b")), /devin 500/);
  assert.equal(state.data.get("lastId"), "a");
});

test("rejects oversized streamed hook bodies without a length header", async () => {
  const body = new ReadableStream({
    start(controller) {
      controller.enqueue(new Uint8Array(64 * 1024 + 1));
      controller.close();
    },
  });
  const res = await worker.fetch(new Request("https://relay.example.com/", {
    method: "POST",
    headers: { "X-Misskey-Hook-Secret": "secret" },
    body,
    duplex: "half",
  }), env);
  assert.equal(res.status, 413);
});

test("rejects unsupported hook types without forwarding", async () => {
  const body = JSON.stringify({ server: env.MISSKEY_ORIGIN, type: "note" });
  const res = await hook({ method: "POST", headers: { "X-Misskey-Hook-Secret": "s" }, body });
  assert.equal(res.status, 400);
  assert.equal(calls.length, 0);
});

test("rejects oversized hook bodies without forwarding", async () => {
  const body = JSON.stringify({ server: env.MISSKEY_ORIGIN, type: "mention", pad: "x".repeat(70 * 1024) });
  const res = await hook({ method: "POST", headers: { "X-Misskey-Hook-Secret": "s" }, body });
  assert.equal(res.status, 413);
  assert.equal(calls.length, 0);
});


test("webhook relay does not depend on the admin token", async () => {
  const relayEnv = { ...env };
  delete relayEnv.ADMIN_TOKEN;
  const body = JSON.stringify({ server: env.MISSKEY_ORIGIN, type: "mention" });
  const res = await worker.fetch(new Request("https://relay.example.com/", {
    method: "POST", headers: { "X-Misskey-Hook-Secret": "s" }, body,
  }), relayEnv);
  assert.equal(res.status, 200);
});

function envWithStreamStub() {
  const seen = [];
  const relayEnv = {
    ...env,
    STREAM: {
      idFromName: (name) => ({ name }),
      get: () => ({
        fetch: async (request) => {
          seen.push(request.url);
          return new Response("stub ok");
        },
      }),
    },
  };
  return { relayEnv, seen };
}

test("stream endpoints require the admin bearer token", async () => {
  const { relayEnv, seen } = envWithStreamStub();
  for (const headers of [{}, { Authorization: "Bearer wrong" }]) {
    const res = await worker.fetch(new Request("https://relay.example.com/stream/status", { headers }), relayEnv);
    assert.equal(res.status, 401);
  }
  const res = await worker.fetch(
    new Request("https://relay.example.com/stream/status", { headers: { Authorization: `Bearer ${env.ADMIN_TOKEN}` } }),
    relayEnv,
  );
  assert.equal(res.status, 200);
  assert.deepEqual(seen, ["https://relay.example.com/stream/status"]);
});


test("setup resets the cursor behind already queued notifications", async () => {
  const state = fakeState({ hookSecret: "old-secret", userId: "me", lastId: "z" });
  const stream = new MisskeyStream(state, env);
  const originalEnqueue = stream.enqueue.bind(stream);
  let enqueueCount = 0;
  let setupEnqueued;
  const setupIsQueued = new Promise((resolve) => {
    setupEnqueued = resolve;
  });
  stream.enqueue = (task) => {
    enqueueCount += 1;
    if (enqueueCount === 2) setupEnqueued();
    return originalEnqueue(task);
  };

  let releasePending;
  const blocker = new Promise((resolve) => {
    releasePending = resolve;
  });
  const pending = stream.enqueue(async () => {
    await blocker;
    await stream.advanceCursor("m");
  });

  let resolveI;
  const iResponse = new Promise((resolve) => {
    resolveI = resolve;
  });
  const ws = {
    accept() {},
    send() {},
    close() {},
    addEventListener() {},
  };
  globalThis.fetch = async (url) => {
    if (String(url).endsWith("/api/i")) {
      await iResponse;
      return Response.json({ id: "me", username: env.BOT_USERNAME, host: null });
    }
    if (String(url).endsWith("/streaming")) return { webSocket: ws };
    if (String(url).endsWith("/api/i/notifications")) return Response.json([]);
    return new Response("ok", { status: 200 });
  };

  const setup = stream.fetch(new Request("https://relay.example.com/stream/setup", {
    method: "POST",
    body: JSON.stringify({ token: "token", hookSecret: "new-secret", sinceId: "a" }),
  }));
  resolveI();
  await setupIsQueued;
  releasePending();
  const res = await setup;
  await pending;

  assert.equal(res.status, 200);
  assert.equal(state.data.get("lastId"), "a");
});

test("stream cursor never moves backwards", async () => {
  const state = fakeState({ lastId: "m" });
  const stream = new MisskeyStream(state, env);
  await stream.advanceCursor("z");
  await stream.advanceCursor("a");
  assert.equal(state.data.get("lastId"), "z");
});

test("stream queue serializes asynchronous work", async () => {
  const stream = new MisskeyStream(fakeState({}), env);
  let active = 0;
  let maxActive = 0;
  await Promise.all(
    [1, 2, 3].map(() =>
      stream.enqueue(async () => {
        active += 1;
        maxActive = Math.max(maxActive, active);
        await new Promise((resolve) => setTimeout(resolve, 1));
        active -= 1;
      }),
    ),
  );
  assert.equal(maxActive, 1);
});

test("catch-up paginates large backlogs and forwards oldest first", async () => {
  const notifications = Array.from({ length: 102 }, (_, i) => reaction(`b${String(i + 1).padStart(3, "0")}`)).reverse();
  globalThis.fetch = async (url, init) => {
    calls.push({ url: String(url), init });
    if (String(url).endsWith("/api/i/notifications")) {
      const params = JSON.parse(init.body);
      const rows = notifications.filter((n) => n.id > params.sinceId).sort((a, b) => (a.id < b.id ? -1 : 1));
      return Response.json(rows.slice(0, params.limit));
    }
    return new Response("ok", { status: 200 });
  };

  const state = fakeState({ hookSecret: "hs", userId: "me", lastId: "b000" });
  await new MisskeyStream(state, env).catchUp("token");
  const apiCalls = calls.filter((c) => c.url.endsWith("/api/i/notifications"));
  const forwards = calls.filter((c) => c.url === env.DEVIN_WEBHOOK_URL);
  assert.equal(apiCalls.length, 2);
  assert.equal(forwards.length, 102);
  assert.equal(JSON.parse(forwards[0].init.body).eventId, "b001");
  assert.equal(JSON.parse(forwards.at(-1).init.body).eventId, "b102");
  assert.equal(state.data.get("lastId"), "b102");
});

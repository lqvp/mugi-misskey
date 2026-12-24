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
  const body = JSON.stringify({ server: env.MISSKEY_ORIGIN, type: "followed" });
  const res = await hook({ method: "POST", headers: { "X-Misskey-Hook-Secret": "s3cret" }, body });
  assert.equal(res.status, 200);
  assert.equal(calls[0].url, env.DEVIN_WEBHOOK_URL);
  assert.equal(calls[0].init.headers["X-Webhook-Secret"], "s3cret");
  assert.equal(calls[0].init.body, body);
});

test("passes Devin's error status through", async () => {
  devinStatus = 401;
  const body = JSON.stringify({ server: env.MISSKEY_ORIGIN, type: "followed" });
  const res = await hook({ method: "POST", headers: { "X-Misskey-Hook-Secret": "bad" }, body });
  assert.equal(res.status, 401);
});

test("fails loudly when a var is missing", async () => {
  await assert.rejects(worker.fetch(new Request("https://relay.example.com/"), {}), /missing var/);
});

function fakeState(initial) {
  const data = new Map(Object.entries(initial));
  let transactions = Promise.resolve();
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
      transaction(fn) {
        const run = transactions.then(() => fn(this));
        transactions = run.catch(() => {});
        return run;
      },
      async list({ prefix, end, limit }) {
        return new Map([...data].filter(([k]) => k.startsWith(prefix) && k < end).sort().slice(0, limit));
      },
      async delete(keys) {
        for (const key of keys) data.delete(key);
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
  const { relayEnv, send } = noteRelay();
  delete relayEnv.ADMIN_TOKEN;
  const res = await send();
  assert.equal(res.status, 200);
  assert.equal(calls.length, 3);
});

const defaultActor = { id: "alice", username: "alice", host: null };
const mutual = [{ isFollowing: true, isFollowed: true }];

function noteRelay({ relation = mutual, relationStatus = 200, ackStatus = 204, configured = true, extraEnv = {} } = {}) {
  const relayEnv = {
    ...env,
    MISSKEY_PRIVILEGED_USERS: JSON.stringify({ owner: null, delegated: "remote.example.com" }),
    MISSKEY_RATE_LIMIT_EXEMPT_USERS: JSON.stringify({ exempt: "exempt.example.com" }),
    ...extraEnv,
    STREAM: { idFromName: (name) => name, get: () => stream },
  };
  const state = fakeState(configured ? { hookSecret: "hs", token: "ms", userId: "me" } : {});
  let stream = new MisskeyStream(state, relayEnv);
  globalThis.fetch = async (url, init) => {
    calls.push({ url: String(url), init });
    if (url.endsWith("/users/relation")) return Response.json(relation, { status: relationStatus });
    if (url.endsWith("/notes/reactions/create")) return new Response(null, { status: ackStatus });
    if (url.endsWith("/streaming")) return new Response(null, { status: 503 });
    assert.equal(url, env.DEVIN_WEBHOOK_URL);
    return new Response(null, { status: devinStatus });
  };
  const send = ({ type = "mention", user = defaultActor, id = "n1", secret = "hs", ...note } = {}) => {
    const payload = { server: env.MISSKEY_ORIGIN, type, body: { note: { id, user, ...note } } };
    return worker.fetch(new Request("https://relay.example.com/", {
      method: "POST", headers: { "X-Misskey-Hook-Secret": secret }, body: JSON.stringify(payload),
    }), relayEnv);
  };
  return { relayEnv, state, send, restart: () => { stream = new MisskeyStream(state, relayEnv); } };
}

test("checks mutual follow and ACKs an eligible note after forwarding its original payload", async () => {
  const { send } = noteRelay();
  devinStatus = 204;
  assert.equal((await send()).status, 204);
  assert.deepEqual(calls.map(({ url }) => url), [
    `${env.MISSKEY_ORIGIN}/api/users/relation`, env.DEVIN_WEBHOOK_URL,
    `${env.MISSKEY_ORIGIN}/api/notes/reactions/create`,
  ]);
  assert.deepEqual(JSON.parse(calls[0].init.body), { userId: "alice" });
  assert.equal(calls[0].init.headers.Authorization, "Bearer ms");
  assert.equal(calls[1].init.headers["X-Webhook-Secret"], "hs");
  assert.deepEqual(JSON.parse(calls[1].init.body).body.note, { id: "n1", user: defaultActor });
  assert.equal(calls[2].init.headers.Authorization, "Bearer ms");
  assert.deepEqual(JSON.parse(calls[2].init.body), { noteId: "n1", reaction: "👀" });
});

test("drops either direction of non-mutual follow without forwarding or reacting", async () => {
  for (const relation of [{ isFollowing: true, isFollowed: false }, [{ isFollowing: false, isFollowed: true }]]) {
    calls = [];
    const { send } = noteRelay({ relation });
    const res = await send();
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { dropped: "not-mutual" });
    assert.equal(calls.length, 1);
  }
});

test("does not process unauthenticated, malformed, bot or self note events", async () => {
  const { send } = noteRelay();
  assert.equal((await send({ secret: "wrong" })).status, 401);
  for (const opts of [{ user: null }, { id: "" }, { user: { ...defaultActor, isBot: true } }, { user: { id: "me" } },
    { user: { id: "else", username: env.BOT_USERNAME, host: null } }]) {
    const res = await send(opts);
    assert.equal(res.status, 200);
    assert.ok((await res.json()).dropped);
  }
  assert.equal(calls.length, 0);
});

test("does not forward or ACK if settings or relation lookup are unavailable", async () => {
  assert.equal((await noteRelay({ configured: false }).send()).status, 503);
  assert.equal((await noteRelay({ relationStatus: 502 }).send()).status, 503);
  assert.equal(calls.length, 1);
  assert.ok(calls[0].url.endsWith("/users/relation"));
});

test("a Devin failure does not ACK and an ACK failure preserves the Devin response", async () => {
  const { send } = noteRelay({ ackStatus: 500 });
  devinStatus = 502;
  assert.equal((await send()).status, 502);
  assert.equal(calls.length, 2);
  devinStatus = 202;
  assert.equal((await send()).status, 202);
  assert.ok(calls[4].url.endsWith("/notes/reactions/create"));
});

test("privileged accounts bypass quota and relation checks only with the registered host", async () => {
  const { send } = noteRelay({ relation: [] });
  for (const user of [{ id: "owner", host: null }, { id: "delegated", host: "remote.example.com" }]) {
    for (let i = 0; i < 11; i++) assert.equal((await send({ user })).status, 200);
  }
  assert.equal(calls.filter(({ url }) => url === env.DEVIN_WEBHOOK_URL).length, 22);
  assert.equal(calls.filter(({ url }) => url.endsWith("/notes/reactions/create")).length, 22);
  assert.equal(calls.filter(({ url }) => url.endsWith("/users/relation")).length, 0);
  for (const user of [{ id: "owner", host: "remote.example.com" }, { id: "delegated", host: null }]) {
    assert.deepEqual(await (await send({ user })).json(), { dropped: "not-mutual" });
  }
});

test("rate-limit-exempt accounts bypass daily quota only with the registered host and still require mutual follow", async () => {
  const { state, send } = noteRelay();
  const exemptUser = { id: "exempt", host: "exempt.example.com" };
  for (let i = 0; i < 11; i++) {
    assert.equal((await send({ user: exemptUser, id: `e${i}` })).status, 200);
  }
  assert.equal(calls.filter(({ url }) => url === env.DEVIN_WEBHOOK_URL).length, 11);
  assert.equal(calls.filter(({ url }) => url.endsWith("/notes/reactions/create")).length, 11);
  assert.equal(calls.filter(({ url }) => url.endsWith("/users/relation")).length, 11);
  assert.equal([...state.data.keys()].some((k) => k.startsWith("daily-rate:")), false);

  const wrongHost = { id: "exempt", host: "other.example.com" };
  for (let i = 0; i < 10; i++) {
    assert.equal((await send({ user: wrongHost, id: `w${i}` })).status, 200);
  }
  assert.deepEqual(await (await send({ user: wrongHost, id: "w10" })).json(), { dropped: "rate-limited" });

  calls = [];
  const nonMutual = noteRelay({ relation: [{ isFollowing: true, isFollowed: false }] });
  assert.deepEqual(await (await nonMutual.send({ user: exemptUser })).json(), { dropped: "not-mutual" });
  assert.equal(calls.length, 1);
  assert.ok(calls[0].url.endsWith("/users/relation"));
});

test("shares ten slots across note event types, persists across restart and resets at JST midnight", async (t) => {
  const midnight = Date.parse("2026-12-20T15:00:00.000Z");
  const now = t.mock.method(Date, "now", () => midnight - 1);
  const { relayEnv, state, send, restart } = noteRelay();
  const kinds = [{ type: "mention" }, { type: "reply" }, { type: "quote" },
    { type: "renote", renoteId: "original", fileIds: ["file"] }];
  const results = await Promise.all(Array.from({ length: 11 }, (_, i) => send({ ...kinds[i % kinds.length], id: `n${i}` })));
  for (const res of results) assert.equal(res.status, 200);
  assert.equal(calls.filter(({ url }) => url === env.DEVIN_WEBHOOK_URL).length, 10);
  assert.equal(calls.filter(({ url }) => url.endsWith("/notes/reactions/create")).length, 10);
  const dropped = results.filter((res) => res.headers.get("Content-Type") === "application/json");
  assert.equal(dropped.length, 1);
  assert.deepEqual(await dropped[0].json(), { dropped: "rate-limited" });
  restart();
  assert.deepEqual(await (await send()).json(), { dropped: "rate-limited" });
  for (const note of [{ type: "followed" }, { type: "reaction" }, { type: "renote", renoteId: "original" }]) {
    assert.equal((await send(note)).status, 200);
    assert.equal(calls.at(-1).url, env.DEVIN_WEBHOOK_URL);
  }
  assert.equal((await send({ user: { id: "bob" } })).status, 200);
  assert.equal(state.data.get("daily-rate:2026-12-20:alice"), 10);
  assert.equal(state.data.get("daily-rate:2026-12-20:bob"), 1);
  now.mock.mockImplementation(() => midnight);
  assert.equal((await send()).status, 200);
  assert.equal(calls.at(-1).url, `${env.MISSKEY_ORIGIN}/api/notes/reactions/create`);
  let tick;
  await worker.scheduled(null, relayEnv, { waitUntil: (work) => { tick = work; } });
  assert.equal((await tick).status, 200);
  assert.equal(state.data.has("daily-rate:2026-12-20:alice"), false);
  assert.equal(state.data.has("daily-rate:2026-12-20:bob"), false);
  assert.equal(state.data.get("daily-rate:2026-12-21:alice"), 1);
  assert.equal(state.data.get("token"), "ms");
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

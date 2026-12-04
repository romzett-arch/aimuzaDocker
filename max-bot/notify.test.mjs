import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import { test } from "node:test";
import { createMaxClient } from "./max-api.mjs";
import { createChatStore } from "./chat-store.mjs";
import { createNotifyService } from "./notify.mjs";
import { createWebhookServer } from "./webhook.mjs";

const internalSecret = "test-internal-secret-32-characters";

async function listen(t, server) {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise(resolve => server.close(resolve)));
  return `http://127.0.0.1:${server.address().port}`;
}

test("notify checks the recipient and the text before anything reaches MAX", async () => {
  const sent = [];
  const notify = createNotifyService({ max: { send: async (target, body) => { sent.push({ target, body }); } } });
  const invalid = [
    null, {}, { userId: 0, text: "Код" }, { userId: -5, text: "Код" }, { userId: 7.5, text: "Код" },
    { userId: Number.MAX_SAFE_INTEGER + 1, text: "Код" }, { userId: 5 }, { userId: 5, text: "" },
    { userId: 5, text: "x".repeat(1001) }, { userId: 5, text: { text: "Код" } },
  ];
  for (const input of invalid) assert.deepEqual(await notify(input), [400, { code: "BAD_INPUT" }], JSON.stringify(input));
  assert.deepEqual(sent, []);
  assert.deepEqual(await notify({ userId: "5", text: "Код подтверждения: 048291" }), [200, { ok: true }]);
  assert.deepEqual(sent, [{ target: { userId: 5 }, body: { text: "Код подтверждения: 048291" } }]);
});

test("notify separates a recipient MAX refused from a MAX outage", async () => {
  let failure = new Error("MAX API HTTP 403");
  const notify = createNotifyService({ max: { send: async () => { throw failure; } } });
  for (const status of [400, 403, 429]) {
    failure = Object.assign(new Error(`MAX API HTTP ${status}`), { status });
    assert.deepEqual(await notify({ userId: 5, text: "Код" }), [422, { code: "MAX_REJECTED" }]);
  }
  for (const error of [Object.assign(new Error("MAX API HTTP 503"), { status: 503 }), new Error("fetch failed")]) {
    failure = error;
    assert.deepEqual(await notify({ userId: 5, text: "Код" }), [503, { code: "MAX_UNAVAILABLE" }]);
  }
});

test("the code goes to MAX as a text in the administrator's own dialog", async t => {
  const calls = [];
  const origin = await listen(t, createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    calls.push({ url: req.url, method: req.method, authorization: req.headers.authorization, body: JSON.parse(Buffer.concat(chunks)) });
    res.writeHead(200, { "Content-Type": "application/json" }).end('{"message":{"body":{"mid":"code-message"}}}');
  }));
  const notify = createNotifyService({ max: createMaxClient("fake-token", origin) });
  assert.deepEqual(await notify({ userId: 5, text: "Код подтверждения AIMUZA: 048291" }), [200, { ok: true }]);
  assert.deepEqual(calls, [{
    url: "/messages?user_id=5", method: "POST", authorization: "fake-token", body: { text: "Код подтверждения AIMUZA: 048291" },
  }]);
});

test("the server's command needs the internal secret and leaves the chat queue alone", async t => {
  const store = createChatStore(":memory:");
  t.after(store.close);
  const sent = [];
  const notify = createNotifyService({ max: { send: async (target, body) => { sent.push({ target, body }); } } });
  const origin = await listen(t, createWebhookServer({
    secret: "webhook-secret", internalSecret, enqueue: store.enqueue, admin: async () => [200, {}], notify,
  }));
  const command = (headers, body = { userId: 5, text: "Код" }) => fetch(`${origin}/internal/admin/notify`, {
    method: "POST", headers, body: JSON.stringify(body),
  });
  assert.equal((await command({ "X-Aimuza-Max-Secret": "invalid" })).status, 403);
  // Секрет вебхука не открывает внутренние адреса, и наоборот.
  assert.equal((await command({ "X-Max-Bot-Api-Secret": internalSecret })).status, 403);
  assert.equal((await command({ "X-Aimuza-Max-Secret": "webhook-secret" })).status, 403);
  const bad = await command({ "X-Aimuza-Max-Secret": internalSecret }, { userId: 0, text: "Код" });
  assert.equal(bad.status, 400);
  assert.equal((await bad.json()).code, "BAD_INPUT");
  const ok = await command({ "X-Aimuza-Max-Secret": internalSecret });
  assert.equal(ok.status, 200);
  assert.equal(ok.headers.get("cache-control"), "no-store");
  assert.deepEqual(await ok.json(), { ok: true });
  assert.deepEqual(sent, [{ target: { userId: 5 }, body: { text: "Код" } }]);
  assert.equal(store.nextEvent(), undefined);
});

test("without the notify service the address stays closed", async t => {
  const origin = await listen(t, createWebhookServer({
    secret: "webhook-secret", internalSecret, enqueue: () => {}, admin: async () => [200, {}],
  }));
  const response = await fetch(`${origin}/internal/admin/notify`, {
    method: "POST", headers: { "X-Aimuza-Max-Secret": internalSecret }, body: JSON.stringify({ userId: 5, text: "Код" }),
  });
  assert.equal(response.status, 404);
});

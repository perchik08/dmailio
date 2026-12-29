import test from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { createServer } from "node:http";
import { setImmediate } from "node:timers/promises";
import { Store } from "../store.mjs";
import { createApp } from "../server.mjs";
import { Notifications } from "../notifications.mjs";

const events = { newReply: true, warmLead: true, mailboxAlert: true };
const config = {
  telegramEnabled: true,
  telegramChatId: "-123",
  telegramBotToken: "12345:token-value",
  webhookEnabled: true,
  webhookUrl: "https://example.org/hook",
  webhookSecret: " signature-secret ",
  events,
};
const origin = "http://localhost:9100",
  password = "test-password-long";
const path = "/api/notifications",
  chats = "/api/mailbox/conversations";
async function listen(t, app) {
  await new Promise((resolve) => app.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => app.close(resolve)));
  return "http://127.0.0.1:" + app.address().port;
}
async function setup(t, real = false) {
  const store = new Store(":memory:", "a".repeat(64)),
    requests = [];
  if (!real)
    store.notifications = new Notifications({
      store,
      fetchImpl: async (url, options) => {
        requests.push({ url, ...options, json: JSON.parse(options.body) });
        return Response.json({ ok: true });
      },
    });
  const base = await listen(
    t,
    createApp({ store, password, publicURL: origin, gateway: {}, worker: {} }),
  );
  t.after(() => store.close());
  for (const route of [path, chats, "/api/snippets"])
    assert.equal((await fetch(base + route)).status, 401);
  const login = await fetch(base + "/api/login", {
    method: "POST",
    headers: { origin },
    body: JSON.stringify({ password }),
  });
  const cookie = login.headers.get("set-cookie").split(";")[0];
  async function api(route, method = "GET", input, status = 200) {
    const response = await fetch(base + route, {
      method,
      headers: { origin, cookie },
      body: JSON.stringify(input),
    });
    const out = await response.json();
    assert.equal(response.status, status, JSON.stringify(out));
    if (status >= 400) assert.equal(typeof out.error, "string");
    return out;
  }
  return { store, api, requests };
}
function campaign(store) {
  const email = "sender@example.com",
    auth = { user: email, password: "secret", secure: true };
  const m = store.saveMailbox({
    email,
    name: "Sender",
    limit: 100,
    smtp: { ...auth, host: "smtp.example.com", port: 465 },
    imap: { ...auth, host: "imap.example.com", port: 993 },
  });
  store.markMailbox(m.id, true);
  const c = store.saveCampaign({
    name: "Campaign",
    mailboxIds: [m.id],
    steps: [{ subject: "Test", body: "Body", delay: 0 }],
  });
  store.importContacts(c.id, [{ email: "lead@example.com", fields: {} }]);
  const lead = store.campaign(c.id).leads[0];
  const sent = store.insertMessage(
    {
      mailbox_id: m.id,
      campaign_id: c.id,
      lead_id: lead.id,
      kind: "campaign",
      recipient: lead.email,
      subject: "Test",
      body: "Body",
    },
    Date.now(),
  );
  store.finish(sent.id, "sent");
  function reply(uid, extra = {}) {
    return store.ingestAll(m.id, {
      uid,
      validity: "1",
      folder: "INBOX",
      remoteId: "INBOX:1:" + uid,
      identity: "reply" + uid,
      messageId: "<reply" + uid + "@test>",
      references: [sent.message_id],
      from: lead.email,
      text: "Да",
      subject: "Re: Test",
      internalDate: Date.now() + uid,
      type: "reply",
      attachments: [],
      ...extra,
    });
  }
  return { m, lead, reply };
}
test("conversation aliases, sales filters, lead labels and notes follow subsequent replies", async (t) => {
  const { store, api } = await setup(t);
  const { lead, reply } = campaign(store);
  const { id } = reply(1),
    card = chats + "/" + id,
    note = card + "/note",
    legacy = "/api/mailbox/messages/" + id + "/conversation";
  assert.equal((await api(card)).note, "");
  assert.equal((await api(card)).noteUpdated, null);
  assert.equal((await api(chats)).items[0].hasNote, false);
  for (const status of ["call", "later"]) {
    assert.deepEqual(await api(legacy, "POST", { action: "status", status }), {
      status,
    });
    assert.equal(
      (await api(chats + "?status=" + status)).items[0].status,
      status,
    );
    assert.equal((await api(chats + "?status=new")).total, 0);
    assert.equal(
      store.db
        .prepare("SELECT status FROM thread_status WHERE lead_id=?")
        .get(lead.id).status,
      status,
    );
  }
  await api(note, "PUT", { note: "x".repeat(4001) }, 400);
  await api(note, "PUT", { note: 5 }, 400);
  await api(chats + "/missing/note", "PUT", { note: "abc" }, 404);
  const saved = await api(note, "PUT", { note: "  завтра " });
  assert.deepEqual(saved, {
    ok: true,
    note: "завтра",
    updated: assertNumber(saved.updated),
  });
  assert.equal((await api(legacy)).noteUpdated, saved.updated);
  const next = chats + "/" + reply(2).id;
  assert.equal((await api(next)).note, "завтра");
  assert.equal((await api("/api/mailbox/chats")).items[0].hasNote, true);
  await api(next + "/note", "PUT", { note: "позже" });
  assert.equal((await api(card)).note, "позже");
  assert.deepEqual(await api(note, "PUT", { note: "  " }), {
    ok: true,
    note: "",
    updated: null,
  });
  assert.equal((await api(next)).noteUpdated, null);
  assert.equal((await api(chats)).items[0].hasNote, false);
});
function assertNumber(value) {
  assert.ok(Number.isSafeInteger(value));
  return value;
}
test("snippets CRUD, length and type checks, ordering and missing IDs", async (t) => {
  const { api } = await setup(t),
    route = "/api/snippets",
    input = { title: "ABC", body: "Hello" };
  for (const fields of [
    { title: " " },
    { title: "x".repeat(121) },
    { body: "" },
    { body: "x".repeat(10001) },
    { shortcut: "x".repeat(41) },
    { shortcut: null },
    { body: 1 },
  ])
    await api(route, "POST", { ...input, ...fields }, 400);
  const { ok, item } = await api(route, "POST", input);
  assert.equal(ok, true);
  assert.deepEqual(item, {
    ...input,
    id: item.id,
    created: assertNumber(item.created),
    updated: item.created,
    shortcut: "",
  });
  const uri = route + "/" + item.id;
  await api(route, "POST", { ...input, title: "ZZZ" });
  const updated = await api(uri, "PUT", {
    ...input,
    shortcut: "/a",
    body: "Updated",
  });
  assert.deepEqual(updated, {
    ok: true,
    item: {
      ...item,
      body: "Updated",
      shortcut: "/a",
      updated: assertNumber(updated.item.updated),
    },
  });
  assert.deepEqual((await api(route)).items[0], updated.item);
  for (const removed of [true, false])
    assert.deepEqual(await api(uri, "DELETE"), { ok: true, removed });
  await api(uri, "PUT", input, 404);
  assert.equal((await api(route)).items.length, 1);
});
function signed(request) {
  assert.equal(request.method, "POST");
  assert.equal(request.headers["Content-Type"], "application/json");
  assert.equal(request.headers["X-Dmailio-Event"], request.json.event);
  assert.equal(
    request.headers["X-Dmailio-Signature"],
    "sha256=" +
      createHmac("sha256", config.webhookSecret)
        .update(request.body)
        .digest("hex"),
  );
}
test("notification settings seal, retain and clear secrets, test channels and redact errors", async (t) => {
  const { api, store, requests } = await setup(t);
  assert.deepEqual(await api(path), {
    config: {
      telegramEnabled: false,
      hasTelegramToken: false,
      telegramChatId: "",
      webhookEnabled: false,
      webhookUrl: "",
      hasWebhookSecret: false,
      telegram: store.notifications.config().telegram,
      events,
    },
    log: [],
  });
  for (const channel of ["telegram", "webhook", "other"])
    await api(path + "/test", "POST", { channel }, 400);
  for (const input of [
    { telegramEnabled: true, telegramChatId: "123" },
    { ...config, telegramChatId: " " },
    { webhookEnabled: true, webhookUrl: "ftp://example.com" },
  ])
    await api(path, "PUT", input, 400);
  const saved = await api(path, "PUT", config);
  const raw = () =>
    store.db.prepare("SELECT config FROM notification_settings").get().config;
  const before = raw();
  assert.equal(saved.config.hasTelegramToken, true);
  assert.equal(saved.config.hasWebhookSecret, true);
  for (const key of ["telegramBotToken", "webhookSecret"]) {
    assert.ok(!before.includes(config[key]));
    assert.equal(store.unseal(JSON.parse(before)[key]), config[key]);
    assert.ok(!(key in saved.config));
  }
  assert.deepEqual(
    await api(path, "PUT", {
      ...config,
      telegramBotToken: "",
      webhookSecret: "",
    }),
    saved,
  );
  assert.equal(raw(), before);
  for (const channel of ["telegram", "webhook"]) {
    const result = await api(path + "/test", "POST", { channel });
    assert.equal(result.ok, true);
    assert.deepEqual(result.log[0], {
      channel,
      event: "test",
      ok: true,
      detail: result.detail,
      id: assertNumber(result.log[0].id),
      created: assertNumber(result.log[0].created),
    });
  }
  assert.equal(
    requests[0].url,
    "https://api.telegram.org/bot" + config.telegramBotToken + "/sendMessage",
  );
  assert.equal(requests[0].json.chat_id, config.telegramChatId);
  assert.equal(requests[0].json.disable_web_page_preview, true);
  signed(requests[1]);
  store.notifications.fetchImpl = async () => {
    throw Error(config.telegramBotToken + config.webhookSecret);
  };
  assert.equal(
    (await api(path + "/test", "POST", { channel: "telegram" })).ok,
    false,
  );
  const out = await api(path);
  assert.ok(out.config.telegram.lastOutboundAt > 0);
  assert.deepEqual(out.config, {
    ...saved.config,
    telegram: {
      ...saved.config.telegram,
      lastError: "Ошибка отправки",
      lastOutboundAt: out.config.telegram.lastOutboundAt,
    },
  });
  for (const key of ["telegramBotToken", "webhookSecret"])
    assert.ok(!JSON.stringify(out).includes(config[key]));
  const cleared = await api(path, "PUT", {
    telegramEnabled: false,
    clearTelegramToken: true,
    clearWebhookSecret: true,
  });
  assert.equal(cleared.config.hasWebhookSecret, false);
  assert.equal(cleared.config.hasTelegramToken, false);
});
test("committed events only, duplicate suppression, alert cooldown by reason and event preferences", async (t) => {
  const { store, api, requests } = await setup(t);
  const { m, reply } = campaign(store);
  await api(path, "PUT", config);
  reply(1, { backfill: true });
  reply(2, { references: [] });
  const { id } = reply(3);
  reply(3);
  reply(4, { messageId: "<reply3@test>" });
  for (const status of ["interested", "interested", "call", "later"])
    await api(chats + "/" + id, "POST", { action: "status", status });
  const now = Date.now(),
    fail = (time) => store.dispatch.fail(m.id, { code: "EAUTH" }, time);
  assert.throws(
    () =>
      store.transaction(() => {
        fail(now);
        throw Error("rollback");
      }),
    /rollback/,
  );
  fail(now);
  fail(now + 1);
  fail(now + 1800000);
  store.dispatch.checked(m.id);
  store.dispatch.recordAsyncPolicyEvent(
    m.id,
    { pauseMailbox: "block" },
    now + 1800001,
  );
  store.dispatch.clearDiagnosticBlock(m.id);
  store.dispatch.recordAsyncPolicyEvent(
    m.id,
    { pauseMailbox: "block", policyReason: "POLICY_BLOCK" },
    now + 1800002,
  );
  await api(path, "PUT", {
    telegram: {
      events: { newReply: false, warmLead: false, authRequired: false },
    },
    events: { newReply: false, mailboxAlert: false, warmLead: false },
  });
  reply(5);
  store.fullInbox.changeChat(id, "status", "call");
  fail(now + 3600000);
  await setImmediate();
  const hooks = requests.filter((r) => r.url === config.webhookUrl);
  assert.deepEqual(
    hooks.map((r) => r.json.event),
    ["new_reply", "warm_lead", "warm_lead", ...Array(4).fill("mailbox_alert")],
  );
  hooks.forEach(signed);
  assert.equal(hooks[0].json.payload.email, "lead@example.com");
  assert.match(requests[0].json.text, /lead@example.com/);
  assert.equal(store.notifications.log().length, 14);
});
test("a timeout is recorded without blocking the status change", async (t) => {
  const { store, api } = await setup(t);
  const { reply } = campaign(store);
  const { id } = reply(1);
  let signal;
  store.notifications = new Notifications({
    store,
    timeoutMs: 20,
    fetchImpl: async (url, options) => {
      signal = options.signal;
      return new Promise((resolve, reject) =>
        signal.addEventListener("abort", () => reject(signal.reason), {
          once: true,
        }),
      );
    },
  });
  await api(path, "PUT", {
    webhookEnabled: true,
    webhookUrl: config.webhookUrl,
  });
  assert.deepEqual(store.fullInbox.changeChat(id, "status", "call"), {
    status: "call",
  });
  assert.equal(signal.aborted, false);
  await new Promise((resolve) =>
    signal.addEventListener("abort", resolve, { once: true }),
  );
  await setImmediate();
  const { log } = await api(path);
  assert.equal(log[0].ok, false);
  assert.match(log[0].detail, /время ожидания/);
});

test("real local webhook delivery through API, failure status and bounded history", async (t) => {
  const { store, api } = await setup(t, true);
  let received;
  const url = await listen(
    t,
    createServer(async (req, res) => {
      let body = "";
      for await (const chunk of req) body += chunk;
      received = JSON.parse(body);
      res.writeHead(204).end();
    }),
  );
  await api(path, "PUT", { webhookEnabled: true, webhookUrl: url });
  assert.equal(
    (await api(path + "/test", "POST", { channel: "webhook" })).ok,
    true,
  );
  assert.equal(received.event, "test");
  assertNumber(received.timestamp);
  assert.deepEqual(received.payload, {});
  store.notifications.fetchImpl = async () =>
    new Response("private", { status: 503 });
  for (let i = 0; i < 101; i++) await store.notifications.test("webhook");
  assert.equal(
    store.db.prepare("SELECT count(*) n FROM notification_log").get().n,
    100,
  );
  const { log } = await api(path);
  assert.equal(log.length, 30);
  assert.equal(log[0].id, 102);
  assert.ok(log.every((row) => !row.ok && !row.detail.includes("private")));
});

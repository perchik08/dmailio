import test from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { setImmediate } from "node:timers/promises";
import { MailGateway } from "../mail.mjs";
import { Store } from "../store.mjs";
import { createApp } from "../server.mjs";
import { extractCleanReplyExcerpt } from "../telegram-bot.mjs";
import { overviewRange } from "../analytics-overview.mjs";

const origin = "http://localhost:9100",
  password = "abcdefghijklmnop",
  settings = "/api/notifications",
  connection = "/api/telegram/connection",
  webhook = "/api/telegram/webhook";
const credentials = {
  telegramEnabled: true,
  telegramChatId: "42",
  telegramBotToken: "123:token",
};
async function setup(t) {
  const store = new Store(":memory:", "a".repeat(64));
  const remote = { url: "", calls: [] };
  store.notifications.fetchImpl = async (url, options) => {
    const method = url.split("/").pop(),
      body = JSON.parse(options.body);
    remote.calls.push({ method, body, options });
    if (remote.failure === method)
      return Response.json({ ok: false, description: url });
    if (method === "setWebhook") remote.url = body.url;
    if (method === "deleteWebhook") remote.url = "";
    const results = {
      getMe: { username: "DemoBot" },
      getChat: { id: 42, title: "Sales" },
      getWebhookInfo: { url: remote.url, pending_update_count: 3 },
      sendMessage: { message_id: remote.calls.length },
    };
    return Response.json({ ok: true, result: results[method] ?? true });
  };
  const server = createApp({
    store,
    publicURL: origin,
    password,
    worker: { health: () => ({ running: true, lastTickAt: 1000 }) },
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    store.close();
  });
  const base = "http://127.0.0.1:" + server.address().port;
  const login = await fetch(base + "/api/login", {
    method: "POST",
    headers: { origin },
    body: JSON.stringify({ password }),
  });
  const cookie = login.headers.get("set-cookie").split(";")[0];
  async function api(path, body, status = 200, headers = { cookie, origin }) {
    const res = await fetch(base + path, {
      method: body === undefined ? "GET" : path === settings ? "PUT" : "POST",
      headers,
      body: typeof body === "string" ? body : JSON.stringify(body),
    });
    const data = await res.json();
    assert.equal(res.status, status, JSON.stringify(data));
    return data;
  }
  async function register() {
    await api(settings, credentials);
    await api(connection, { action: "register" });
    return remote.calls.at(-1).body.secret_token;
  }
  return { api, register, remote, store };
}
test("legacy settings inherit flags, preserve sealed secrets and keep HTTP signatures independent", async (t) => {
  const { store, api, register, remote } = await setup(t);
  for (const name of [
    "telegram_cards",
    "telegram_updates",
    "telegram_cards_entity",
  ])
    assert.ok(
      store.db.prepare("SELECT 1 FROM sqlite_master WHERE name=?").get(name),
    );
  store.db.prepare("INSERT INTO notification_settings VALUES(1,?,0)").run(
    JSON.stringify({
      telegramEnabled: false,
      telegramChatId: "",
      webhookEnabled: false,
      webhookUrl: "",
      events: { newReply: false, warmLead: true, mailboxAlert: false },
    }),
  );
  const initial = (await api(settings)).config.telegram;
  assert.deepEqual(
    Object.keys(initial.events).filter((k) => initial.events[k]),
    ["warmLead"],
  );
  assert.deepEqual(initial.digest, {
    weekday: 1,
    time: "09:00",
    timezone: "Europe/Moscow",
    empty: "skip",
  });
  const secret = await register();
  const sealed = store.notifications.settings().telegramWebhookSecret;
  assert.notEqual(sealed, secret);
  assert.equal(store.unseal(sealed), secret);
  const { config } = await api(settings, {
    telegram: {
      hideBody: true,
      digest: { time: "12:34" },
      events: { inboxIncoming: true },
    },
  });
  const saved = await api(settings, {
    events: { newReply: true },
    webhookEnabled: true,
    webhookUrl: "https://example.org/hook",
    webhookSecret: "sign",
  });
  assert.deepEqual(saved.config.telegram, config.telegram);
  assert.equal(store.notifications.settings().telegramWebhookSecret, sealed);
  await store.notifications.emit("new_reply", {
    mailboxId: "box",
    email: "a@b.test",
    snippet: "private",
  });
  const { method, options } = remote.calls.at(-1);
  assert.equal(method, "hook");
  assert.equal(
    options.headers["X-Dmailio-Signature"],
    "sha256=" + createHmac("sha256", "sign").update(options.body).digest("hex"),
  );
  assert.equal(JSON.parse(options.body).payload.snippet, "private");
  assert.equal(
    remote.calls.filter((r) => r.method === "sendMessage").length,
    0,
  );
  for (const value of [saved, await api(settings)])
    for (const key of [
      secret,
      sealed,
      credentials.telegramBotToken,
      "telegramWebhookSecret",
    ])
      assert.ok(!JSON.stringify(value).includes(key));
});
test("reject invalid schedules, event names, flags and insecure URLs", async (t) => {
  const { api } = await setup(t);
  for (const telegram of [
    { events: { unknown: true } },
    { events: { newReply: 1 } },
    { publicUrl: "http://example.com" },
    { hideBody: 0 },
    ...[
      { weekday: 8 },
      { time: "24:00" },
      { time: "9:00" },
      { empty: "send" },
      { timezone: "Unknown/Zone" },
    ].map((digest) => ({ digest })),
  ])
    await api(settings, { telegram }, 400);
  await api(settings, { events: { oops: true } }, 400);
});
test("plain and HTML excerpts remove quotes and signatures, respect privacy", () => {
  for (const tail of [
    "On Wed Pat wrote:",
    "--- Исходное сообщение ---",
    "От: Анна\nДата: 01.01\nКому: Оля",
    "-----Original Message-----",
    "-- ",
  ])
    assert.equal(
      extractCleanReplyExcerpt("Спасибо\r\n> old\n" + tail + "\nold"),
      "Спасибо",
    );
  assert.equal(
    extractCleanReplyExcerpt(
      "<p>Да &amp; нет</p><blockquote>old</blockquote><script>bad</script>",
    ),
    "Да & нет",
  );
  assert.equal(
    extractCleanReplyExcerpt("secret", { hideBody: true }),
    "Текст скрыт настройками приватности",
  );
  assert.equal(extractCleanReplyExcerpt("a".repeat(500)).length, 400);
});
test("connection check includes current activity and requires a local secret and interactive mode", async (t) => {
  const { api, register } = await setup(t);
  const secret = await register();
  await api(
    webhook,
    { update_id: 1, message: { chat: { id: 42 }, text: "/help" } },
    200,
    { "X-Telegram-Bot-Api-Secret-Token": secret },
  );
  const active = await api(connection, { action: "check" });
  assert.ok(active.config.telegram.lastInboundAt);
  assert.ok(active.config.telegram.lastOutboundAt);
  assert.deepEqual(active.config, (await api(settings)).config);
  for (const patch of [
    { telegram: { interactiveEnabled: false } },
    { telegramChatId: "43" },
    { telegram: { interactiveEnabled: true } },
  ]) {
    await api(settings, patch);
    const check = await api(connection, { action: "check" });
    assert.equal(check.webhookState, "inactive");
    assert.match(check.detail, /Подключить Webhook/);
    assert.equal(check.config.telegram.webhookState, "inactive");
    assert.deepEqual(check.config, (await api(settings)).config);
  }
  await api(webhook, {}, 403, { "X-Telegram-Bot-Api-Secret-Token": secret });
});
test("session, origin, webhook conflict, force, own removal and provider failure", async (t) => {
  const { api, remote } = await setup(t);
  await api(connection, { action: "check" }, 401, { origin });
  await api(connection, { action: "check" }, 403, {});
  await api(settings, {
    ...credentials,
    telegram: { publicUrl: "https://app.example.org/" },
  });
  const check = await api(connection, { action: "check" });
  assert.equal(check.webhookState, "inactive");
  assert.equal(check.pendingCount, 3);
  assert.equal(check.chatTitle, "Sales");
  assert.equal(check.botUsername, "DemoBot");
  assert.equal(check.chatAccessible, true);
  remote.url = "https://foreign.example.org/private";
  await api(connection, { action: "register" }, 409);
  assert.equal((await api(settings)).config.telegram.webhookState, "conflict");
  await api(connection, { action: "remove" });
  const conflict = await api(connection, { action: "check" });
  assert.equal(conflict.webhookState, "conflict");
  assert.equal((await api(settings)).config.telegram.webhookState, "conflict");
  assert.ok(!JSON.stringify(conflict).includes(remote.url));
  assert.equal(
    (await api(connection, { action: "register" }, 409)).code,
    "WEBHOOK_CONFLICT",
  );
  await api(connection, { action: "remove" });
  assert.equal(remote.url, "https://foreign.example.org/private");
  const result = await api(connection, { action: "register", force: true });
  assert.equal(result.config.telegram.interactiveEnabled, true);
  const { body } = remote.calls.at(-1);
  assert.match(body.secret_token, /^[\w-]{43}$/);
  assert.deepEqual(body, {
    url: "https://app.example.org" + webhook,
    secret_token: body.secret_token,
    allowed_updates: ["message", "callback_query"],
    max_connections: 4,
    drop_pending_updates: false,
  });
  assert.equal(
    (await api(connection, { action: "check" })).webhookState,
    "active",
  );
  assert.equal(
    (await api(connection, { action: "remove" })).config.telegram
      .interactiveEnabled,
    false,
  );
  assert.equal(remote.calls.at(-1).method, "deleteWebhook");
  assert.equal(remote.url, "");
  await api(webhook, {}, 403, {
    "x-telegram-bot-api-secret-token": body.secret_token,
  });
  remote.failure = "getMe";
  assert.ok(
    !JSON.stringify(await api(connection, { action: "check" }, 502)).includes(
      credentials.telegramBotToken,
    ),
  );
});
test("public webhook authenticates, bounds input, filters chats, deduplicates and routes commands", async (t) => {
  const { api, register, remote, store } = await setup(t);
  await api(webhook, {}, 403, {});
  const secret = await register();
  const headers = { "X-Telegram-Bot-Api-Secret-Token": secret };
  const post = (body, status) => api(webhook, body, status, headers);
  await api(webhook, {}, 403, {
    "x-telegram-bot-api-secret-token": "a".repeat(43),
  });
  await post("{", 400);
  await post({ x: "a".repeat(256 * 1024) }, 413);
  const command = (id, text, chat = 42) =>
    post({ update_id: id, message: { chat: { id: chat }, text } });
  await command(1, "/status", 43);
  assert.equal(store.notifications.config().telegram.lastInboundAt, null);
  store.db.exec("INSERT INTO telegram_updates VALUES(99,'42','message',0)");
  for (const [i, cmd] of [
    "status@DemoBot",
    "mailboxes",
    "campaigns",
    "help",
    "start",
  ].entries()) {
    await command(i + 1, "/" + cmd);
    await command(i + 1, "/" + cmd);
  }
  const texts = remote.calls
    .filter((r) => r.method === "sendMessage")
    .map((r) => r.body.text);
  assert.equal(texts.length, 5);
  for (const [i, re] of [
    /Воркер: работает/,
    /Ящики/,
    /Кампании/,
    /\/status/,
    /Кабинет/,
  ].entries())
    assert.match(texts[i], re);
  assert.equal(
    store.db.prepare("SELECT count(*) n FROM telegram_updates").get().n,
    5,
  );
  await post({
    update_id: 6,
    callback_query: { id: "cb", message: { chat: { id: 42 } } },
  });
  assert.equal(remote.calls.at(-1).method, "answerCallbackQuery");
  assert.ok(store.notifications.config().telegram.lastInboundAt);
});
test("IMAP sync filters initial scans, lists, auto replies and UIDVALIDITY resets", async (t) => {
  const { store, api, remote } = await setup(t);
  const { m } = fixture(store);
  await api(settings, {
    ...credentials,
    telegram: { events: { inboxIncoming: true } },
  });
  const gateway = new MailGateway({}, origin);
  let validity = 1,
    headers = [""];
  gateway.imap = () => ({
    connect: async () => {},
    close() {},
    list: async () => [{ path: "INBOX" }],
    getMailboxLock: async () => ({ release() {} }),
    mailbox: { uidNext: headers.length + 1, uidValidity: validity },
    async *fetch(range) {
      const [start, end] = range.split(":").map(Number);
      for (let uid = start; uid <= (end || start); uid++)
        yield {
          uid,
          internalDate: new Date(),
          source: Buffer.from(
            "From: Lead <lead@example.org>\r\nTo: sender@example.com\r\nMessage-ID: <" +
              validity +
              "-" +
              uid +
              "@example.org>\r\nSubject: Hello\r\n" +
              headers[uid - 1] +
              "\r\nBody",
          ),
        };
    },
  });
  let cursor = { since: Date.now() - 10000, folders: {} };
  async function sync() {
    cursor = await gateway.sync({ ...m, cursor }, (item) =>
      store.ingestAll(m.id, item),
    );
    assert.deepEqual(cursor.errors, []);
    await setImmediate();
  }
  await sync();
  assert.equal(remote.calls.length, 0);
  headers.push(
    "List-Id: <list.example.org>\r\n",
    "Auto-Submitted: auto-replied\r\n",
    "Precedence: bulk\r\n",
    "",
  );
  await sync();
  assert.equal(remote.calls.length, 1);
  validity++;
  await sync();
  assert.equal(remote.calls.length, 1);
  headers.push("");
  await sync();
  assert.equal(remote.calls.length, 2);
});
function fixture(store) {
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
    name: "Sales",
    mailboxIds: [m.id],
    steps: [{ subject: "Test", body: "Body", delay: 0 }],
  });
  store.importContacts(c.id, [
    { email: "lead@example.com", fields: { name: "Анна", company: "Example" } },
  ]);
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
  return { m, c, sent, lead };
}
test("one card per fresh human message with full ID, no fallback or historical noise", async (t) => {
  const { store, api, remote } = await setup(t);
  const { m, sent, lead } = fixture(store);
  await api(settings, {
    ...credentials,
    telegram: { events: { inboxIncoming: true } },
  });
  const receive = (uid, extra = {}) =>
    store.ingestAll(m.id, {
      uid,
      folder: "INBOX",
      validity: "1",
      identity: "msg" + uid,
      remoteId: "in:" + uid,
      messageId: "<msg" + uid + "@example.org>",
      from: lead.email,
      subject: "Re: Test",
      text: "Да\n> old",
      type: "reply",
      ...extra,
    });
  const refs = { references: [sent.message_id] };
  const reply = receive(1, refs),
    incoming = receive(2);
  receive(2);
  receive(3, { messageId: "<msg1@example.org>" });
  for (const [i, extra] of [
    { backfill: true },
    { telegramBackfill: true },
    { type: "auto" },
    { type: "bounce" },
    { type: "warmup" },
    { folder: "Spam" },
    { ignoreTelegram: true },
    { from: m.email },
  ].entries())
    receive(i + 4, extra);
  await setImmediate();
  const cards = store.db
    .prepare("SELECT * FROM telegram_cards ORDER BY message_id")
    .all();
  assert.deepEqual(
    cards.map((r) => [r.kind, r.entity_id]),
    [
      ["new_reply", reply.id],
      ["inbox_incoming", incoming.id],
    ],
  );
  assert.equal(remote.calls.length, 2);
  for (const [i, r] of cards.entries()) {
    const { body } = remote.calls[i];
    assert.equal(
      body.reply_markup.inline_keyboard[0][0].url,
      "https://lk.dmailio.ru/#inbox?thread=" + r.entity_id,
    );
    assert.match(body.text, /Да/);
    assert.doesNotMatch(body.text, /old/);
  }
  assert.match(remote.calls[0].body.text, /Sales/);
  assert.ok(store.notifications.config().telegram.lastOutboundAt);
  await api(settings, {
    telegram: {
      hideBody: true,
      publicUrl: "http://localhost:9100/",
      events: { newReply: false },
    },
  });
  receive(20, refs);
  receive(21);
  await setImmediate();
  assert.equal(remote.calls.length, 3);
  assert.match(remote.calls[2].body.text, /Текст скрыт/);
  assert.equal(remote.calls[2].body.reply_markup, undefined);
  store.fullInbox.changeChat(reply.id, "status", "call");
  await setImmediate();
  assert.equal(
    store.db
      .prepare("SELECT entity_id FROM telegram_cards WHERE kind='warm_lead'")
      .get().entity_id,
    reply.id,
  );
});
test("analytics chart and overview agree at 22:00 UTC, including campaign lifetime", async (t) => {
  const { store, api } = await setup(t);
  const { c, sent } = fixture(store);
  store.db
    .prepare("UPDATE messages SET sent=? WHERE id=?")
    .run(Date.parse("2020-11-30T22:00:00Z"), sent.id);
  const path = "/api/analytics";
  for (const [filter, first, timezone] of [
    [
      "from=2020-12-01&to=2020-12-02&tz=Europe/Moscow",
      "2020-12-01",
      "Europe/Moscow",
    ],
    ["scope=all", "2020-11-30", "UTC"],
    ["scope=all&tz=Europe/Moscow", "2020-12-01", "Europe/Moscow"],
  ]) {
    const query = "?campaign=" + c.id + "&" + filter;
    const report = await api(path + query);
    const overview = await api(path + "/overview" + query);
    assert.equal(report.timezone, timezone);
    assert.equal(report.from, first);
    assert.equal(report.from, overview.from);
    assert.equal(report.to, overview.to);
    assert.equal(report.days, overview.days);
    assert.equal(report.daily[0].sent, 1);
    assert.equal(report.daily[1].sent, 0);
    assert.equal(report.sent, overview.funnel.sent);
    assert.equal(report.contacted, 1);
  }
  assert.equal(
    (await api(path + "?from=2020-11-30&to=2020-11-30&tz=Europe/Moscow")).sent,
    0,
  );
  await api(
    path + "?from=2020-12-01&to=2020-12-01&tz=Bad/Zone",
    undefined,
    400,
  );
});
test("overview uses first campaign send and local midnight including DST", async (t) => {
  const { store, api } = await setup(t);
  const { c, sent } = fixture(store);
  store.db
    .prepare("UPDATE messages SET sent=? WHERE id=?")
    .run(Date.parse("2020-01-01T21:00:00Z"), sent.id);
  const path = "/api/analytics/overview?campaign=" + c.id;
  const all = await api(path + "&scope=all");
  assert.equal(all.from, "2020-01-01");
  assert.equal(all.funnel.sent, 1);
  const day = path + "&from=2020-01-02&to=2020-01-02";
  assert.equal((await api(day)).funnel.sent, 0);
  const moscow = await api(day + "&tz=Europe/Moscow");
  assert.equal(moscow.funnel.sent, 1);
  assert.equal(moscow.from, "2020-01-02");
  await api(day + "&tz=Unknown/Zone", undefined, 400);
  const since = Date.parse("2024-03-31T00:00Z");
  const range = overviewRange(
    store,
    new URLSearchParams("tz=Europe/Berlin&from=2024-03-31&to=2024-03-31"),
    { since, until: since + 86400000 },
  );
  assert.equal(range.until - range.since, 23 * 3600000);
});

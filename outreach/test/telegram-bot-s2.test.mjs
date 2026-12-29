import test from "node:test";
import assert from "node:assert/strict";
import { setImmediate } from "node:timers/promises";
import { simpleParser } from "mailparser";
import { Store } from "../store.mjs";
import { Worker } from "../worker.mjs";
import { MailGateway } from "../mail.mjs";
import { createApp } from "../server.mjs";

const recipient = "buyer@example.test",
  draft = "private TG draft",
  origin = "http://localhost:9100";
async function fixture(
  t,
  { interactive = true, event = "inbox_incoming", failure } = {},
) {
  const store = new Store(":memory:", "a".repeat(64));
  const mailbox = store.saveMailbox({
    email: "sales@company.test",
    signature: "Team",
    limit: 5,
    smtp: { host: "smtp.company.test", port: 465, password: "fixture" },
    imap: { host: "imap.company.test", port: 993, password: "fixture" },
  });
  store.markMailbox(mailbox.id, true);
  const { id } = store.fullInbox.capture(mailbox.id, {
    uid: 1,
    folder: "INBOX",
    messageId: "<parent@example.test>",
    references: ["<root@example.test>"],
    from: recipient,
    to: [mailbox.email],
    subject: "Re: Offer",
    text: "Hello",
  });
  const gateway = new MailGateway(store, origin),
    smtp = [],
    copies = [],
    calls = [],
    screens = [];
  const send = t.mock.method(gateway, "send");
  gateway.transport = () => ({
    async sendMail({ raw }) {
      smtp.push(raw);
      if (failure)
        throw Object.assign(Error(draft), { definitive: failure === "failed" });
      return { accepted: [recipient] };
    },
    close() {},
  });
  gateway.imap = () => ({
    async connect() {},
    async list() {
      return [{ path: "Sent", specialUse: "\\Sent" }];
    },
    async append(folder, raw) {
      copies.push({ folder, raw });
      return true;
    },
    close() {},
  });
  const n = store.notifications;
  n.fetchImpl = async (url, options) => {
    const method = url.split("/").pop(),
      body = JSON.parse(options.body);
    calls.push({ method, body });
    if (method === "editMessageText" && n.rejectEdit)
      return Response.json({ ok: false });
    if (method === "sendMessage" || method === "editMessageText")
      screens.push({ ...body, message_id: body.message_id ?? calls.length });
    return Response.json({
      ok: true,
      result: method === "sendMessage" ? { message_id: calls.length } : true,
    });
  };
  n.save({
    telegramEnabled: true,
    telegramChatId: "42",
    telegramBotToken: "123:fixture",
    webhookEnabled: true,
    webhookUrl: "https://example.org/hook",
    telegram: { events: { inboxIncoming: true } },
  });
  n.updateTelegram(
    n.settings().telegram.configRev,
    { interactiveEnabled: interactive },
    "secret",
  );
  const password = "long-fixture-password";
  const server = createApp({
    store,
    worker: new Worker(store, gateway),
    gateway,
    password,
    publicURL: origin,
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    store.close();
  });
  const base = "http://127.0.0.1:" + server.address().port;
  const post = (path, data, headers) =>
    fetch(base + path, { method: "POST", headers, body: JSON.stringify(data) });
  async function status(status) {
    const login = await post("/api/login", { password }, { origin });
    const res = await post(
      "/api/mailbox/conversations/" + id,
      { action: "status", status },
      { origin, cookie: login.headers.get("set-cookie").split(";")[0] },
    );
    assert.equal(res.status, 200);
    await setImmediate();
  }
  let sequence = 0;
  async function webhook(update, expected = 200) {
    const res = await post(
      "/api/telegram/webhook",
      { update_id: ++sequence, ...update },
      { "x-telegram-bot-api-secret-token": "secret" },
    );
    assert.equal(res.status, expected);
  }
  const screen = () => screens.at(-1);
  const buttons = (msg = screen()) => msg.reply_markup.inline_keyboard.flat();
  const click = (
    label,
    msg = screen(),
    user = 42,
    chat = 42,
    expected = 200,
  ) => {
    const button = buttons(msg).find((b) => b.text.includes(label));
    assert.ok(button, label + " missing in " + JSON.stringify(msg));
    return webhook(
      {
        callback_query: {
          id: String(sequence + 1),
          from: { id: user },
          data: button.callback_data,
          message: { message_id: msg.message_id, chat: { id: chat } },
        },
      },
      expected,
    );
  };
  const text = (text, user = 42) =>
    webhook({ message: { chat: { id: 42 }, from: { id: user }, text } });
  const session = () =>
    store.db.prepare("SELECT * FROM telegram_sessions").get();
  await n.emit(event, {
    conversationKey: id,
    snippet: "private incoming excerpt",
    email: recipient,
    subject: "Offer",
    mailboxId: mailbox.id,
  });
  return {
    store,
    n,
    mailbox,
    screen,
    buttons,
    calls,
    click,
    text,
    session,
    smtp,
    copies,
    send,
    id,
    status,
    screens,
  };
}

for (const event of ["new_reply", "inbox_incoming", "warm_lead"])
  for (const interactive of [false, true])
    test(event + " interactive=" + interactive, async (t) => {
      const { buttons, screen, store } = await fixture(t, {
        event,
        interactive,
      });
      assert.match(buttons()[0].url, /^https:.*#inbox/);
      assert.equal(
        buttons().length,
        interactive ? (event === "warm_lead" ? 2 : 6) : 1,
      );
      for (const b of buttons().slice(1)) {
        assert.match(b.callback_data, /^a:[\w-]{16}$/);
        assert.ok(
          store.db
            .prepare("SELECT expires_at FROM telegram_actions WHERE token=?")
            .get(b.callback_data.slice(2)).expires_at >
            Date.now() + 6 * 86400000,
        );
      }
      assert.equal(
        screen().reply_markup.inline_keyboard.length,
        interactive && event !== "warm_lead" ? 2 : 1,
      );
    });
test("Telegram status edits retain HTTP warm lead notifications", async (t) => {
  const { store, id, click, screen, buttons, calls } = await fixture(t);
  for (const [status, label] of [
    ["interested", "Интересно"],
    ["call", "Созвон"],
    ["later", "Позже"],
  ]) {
    await click(label);
    assert.equal(store.fullInbox.conversation(id).chat.status, status);
    assert.match(screen().text, new RegExp("Статус: .*" + label));
    assert.ok(!buttons().some((b) => b.text.includes(label)));
  }
  assert.equal(calls.filter((c) => c.method === "editMessageText").length, 3);
  assert.equal(calls.filter((c) => c.method === "sendMessage").length, 1);
  assert.equal(
    calls.filter((c) => c.method === "hook" && c.body.event === "warm_lead")
      .length,
    2,
  );
});
for (const entry of [recipient, "@example.test"])
  test("confirm suppression " + entry, async (t) => {
    const { click, store, screen } = await fixture(t);
    await click("стоп-лист");
    const old = screen();
    await click("Отмена");
    await click("Заблокировать", old);
    assert.ok(!store.checkSuppression(recipient));
    await click("стоп-лист");
    assert.ok(!store.checkSuppression(recipient));
    await click(entry === recipient ? recipient : "весь домен");
    const row = store.db
      .prepare("SELECT * FROM suppressions WHERE email=?")
      .get(entry);
    assert.equal(row.reason, "manual");
    assert.equal(row.note, "Из Telegram");
    assert.ok(screen().text.includes(entry));
  });
test("cabinet sync edits fresh card and falls back on failure or expiration", async (t) => {
  const { status, screen, n, calls, store } = await fixture(t);
  await status("interested");
  assert.match(screen().text, /Статус: 🔥 Интересно/);
  assert.equal(calls.filter((c) => c.method === "sendMessage").length, 1);
  n.rejectEdit = true;
  await status("call");
  assert.match(screen().text, /Тёплый лид/);
  store.db.exec("UPDATE telegram_cards SET created=0");
  n.rejectEdit = false;
  await status("interested");
  assert.equal(calls.filter((c) => c.method === "sendMessage").length, 3);
});
test("snippet, edit, stale preview, cancel, encrypted free text and simultaneous confirmations", async (t) => {
  const { store, n, click, screen, session, text, smtp, copies, send, calls } =
    await fixture(t);
  const card = screen();
  store.saveSnippet({ title: "Welcome", body: "Snippet text" });
  await click("Ответить");
  await text("foreign", 17);
  assert.equal(session().state, "await_text");
  await click("Welcome");
  const old = screen();
  assert.match(old.text, /Snippet text/);
  await click("Изменить");
  await text(draft);
  await click("Отправить", old);
  await click("Отмена");
  assert.match(screen().text, /отменена/);
  assert.equal(session(), undefined);
  assert.equal(send.mock.callCount(), 0);
  await click("Ответить", card);
  await text(draft);
  const preview = screen(),
    s = session();
  assert.equal(s.state, "await_confirm");
  assert.ok(!s.draft_sealed.includes(draft));
  assert.equal(store.unseal(s.draft_sealed), draft);
  assert.match(
    preview.text,
    /Предпросмотр ответа.*Re: Offer.*private TG draft.*Team/s,
  );
  await click("Отправить", preview, 17);
  assert.equal(send.mock.callCount(), 0);
  await Promise.all([click("Отправить", preview), click("Отправить", preview)]);
  assert.equal(send.mock.callCount(), 1);
  assert.equal(smtp.length, 1);
  assert.deepEqual(copies, [{ folder: "Sent", raw: smtp[0] }]);
  const parsed = await simpleParser(smtp[0]);
  assert.equal(parsed.inReplyTo, "<parent@example.test>");
  assert.deepEqual(parsed.references, [
    "<root@example.test>",
    "<parent@example.test>",
  ]);
  assert.equal(parsed.to.value[0].address, recipient);
  assert.match(parsed.text, /private TG draft.*Team/s);
  assert.equal(
    store.db
      .prepare(
        "SELECT status FROM messages JOIN full_inbox_outgoing o ON messages.id=o.message_id WHERE o.request_id=?",
      )
      .get(s.request_id).status,
    "sent",
  );
  assert.equal(session(), undefined);
  assert.match(screen().text, /Ответ отправлен/);
  assert.ok(calls.some((c) => c.body.text === "Подтверждение уже обработано"));
  assert.ok(n.log().some((r) => r.event === "tg_reply_sent" && r.ok));
  assert.ok(!JSON.stringify(n.log()).includes(draft));
});

for (const failure of ["unknown", "failed"])
  test("SMTP " + failure + " is terminal and safe", async (t) => {
    const { click, screen, text, n, smtp, session, store, calls } =
      await fixture(t, {
        failure,
      });
    await click("Ответить");
    await text(draft);
    const preview = screen();
    await click("Отправить");
    await click("Отправить", preview);
    assert.equal(calls.at(-1).body.text, "Подтверждение уже обработано");
    assert.equal(smtp.length, 1);
    assert.equal(session(), undefined);
    assert.equal(
      store.db.prepare("SELECT status FROM messages WHERE kind='mail'").get()
        .status,
      failure,
    );
    assert.match(
      screen().text,
      failure === "failed"
        ? /Не удалось отправить/
        : /Результат отправки не подтверждён/,
    );
    assert.ok(!JSON.stringify(n.log()).includes(draft));
    assert.ok(n.log().some((r) => r.event === "tg_reply_sent" && !r.ok));
  });
for (const mode of [
  "token",
  "chat",
  "remove",
  "disabled",
  "channel",
  "blocked",
  "suppressed",
  "quota",
  "expired",
  "session expired",
  "wrong chat",
])
  test("confirmation denied after " + mode, async (t) => {
    const { store, mailbox, click, text, n, session, screen, send, calls } =
      await fixture(t);
    await click("Ответить");
    await text(draft);
    const preview = screen();
    switch (mode) {
      case "token":
        n.save({ telegramBotToken: "456:new" });
        break;
      case "chat":
        n.save({ telegramChatId: "-100" });
        break;
      case "remove":
        await n.telegramBot.connection({ action: "remove" });
        break;
      case "disabled":
        n.save({ telegram: { interactiveEnabled: false } });
        break;
      case "channel":
        n.save({ telegramEnabled: false });
        break;
      case "blocked":
        store.markMailbox(mailbox.id, false);
        break;
      case "suppressed":
        store.suppress(recipient, "manual");
        break;
      case "quota":
        store.dispatch.save(mailbox.id, { externalReserve: 5 });
        break;
      case "expired":
        store.db.exec("UPDATE telegram_actions SET expires_at=0");
        break;
      case "session expired":
        store.db.exec("UPDATE telegram_sessions SET expires_at=0");
        break;
    }
    if (["token", "chat", "remove", "disabled", "channel"].includes(mode)) {
      assert.equal(session(), undefined);
      assert.equal(
        store.db.prepare("SELECT count(*) n FROM telegram_actions").get().n,
        0,
      );
    }
    const changes = () => store.db.prepare("SELECT total_changes() n").get().n;
    const before = changes();
    await click(
      "Отправить",
      preview,
      42,
      mode === "wrong chat" ? 55 : 42,
      ["token", "chat", "remove"].includes(mode) ? 403 : 200,
    );
    assert.equal(send.mock.callCount(), 0);
    if (mode === "suppressed") {
      await click("Отправить", preview);
      assert.equal(calls.at(-1).body.text, "Подтверждение уже обработано");
      assert.equal(send.mock.callCount(), 0);
    }
    if (mode.includes("expired") || mode === "wrong chat")
      assert.equal(changes(), before);
    if (mode.includes("expired"))
      assert.match(calls.at(-1).body.text, /Кнопка устарела/);
    if (["blocked", "suppressed", "quota"].includes(mode))
      assert.match(screen().text, /Не удалось отправить/);
  });
test("long preview exposes complete body and only final chunk has confirmation", async (t) => {
  const { click, text, screens, session } = await fixture(t);
  await click("Ответить");
  await text(" ");
  await text("a".repeat(10001));
  assert.equal(session().state, "await_text");
  const offset = screens.length;
  await text("x".repeat(10000));
  const parts = screens.slice(offset);
  assert.ok(parts.every((p) => p.text.length <= 4096));
  assert.ok(!parts.slice(0, -1).some((p) => p.reply_markup));
  assert.ok(
    parts
      .map((p) => p.text)
      .join("")
      .includes("x".repeat(10000)),
  );
  await click("Отмена");
});

test("reply start rejects unavailable mailboxes, suppressed addresses and missing conversations", async (t) => {
  const { store, click, calls, session, mailbox, id } = await fixture(t);
  for (const reason of ["AUTH_REQUIRED", "SPAM_RBL_BLOCK", "POLICY_BLOCK"]) {
    store.db
      .prepare(
        "UPDATE mailbox_dispatch_policy SET blocked=1,reason=? WHERE mailbox_id=?",
      )
      .run(reason, mailbox.id);
    await click("Ответить");
    assert.match(calls.at(-1).body.text, /Ящик недоступен/);
  }
  store.dispatch.clearDiagnosticBlock(mailbox.id);
  store.suppress(recipient, "manual");
  await click("Ответить");
  assert.match(calls.at(-1).body.text, /стоп-листе/);
  store.db.prepare("DELETE FROM full_inbox_messages WHERE id=?").run(id);
  await click("Ответить");
  assert.equal(calls.at(-1).body.text, "Переписка не найдена");
  assert.equal(session(), undefined);
});
test("only the latest prompt accepts snippets and replaced sessions cannot send", async (t) => {
  const { store, screen, buttons, click, session, send } = await fixture(t);
  const card = screen();
  for (let i = 0; i < 6; i++)
    store.saveSnippet({ title: "Quick " + i, body: "Body " + i });
  await click("Ответить");
  assert.equal(buttons().length, 5);
  const prompt = screen();
  await click("Quick");
  const old = screen();
  await click("Ответить", card);
  await click("Quick", prompt);
  await click("Отправить", old);
  assert.equal(session().state, "await_text");
  assert.equal(send.mock.callCount(), 0);
  await click("Quick");
  await click("Отправить");
  assert.equal(send.mock.callCount(), 1);
});
test("cabinet synchronizes later even when warm lead delivery is disabled", async (t) => {
  const { n, screen, status, calls } = await fixture(t);
  n.save({ telegram: { events: { warmLead: false } } });
  await status("later");
  assert.match(screen().text, /Статус: ⏰ Позже/);
  n.rejectEdit = true;
  await status("call");
  assert.equal(calls.filter((c) => c.method === "sendMessage").length, 1);
  assert.ok(
    calls.some((c) => c.method === "hook" && c.body.event === "warm_lead"),
  );
});

for (const entry of [recipient, "@example.test"])
  test("Telegram preserves existing suppression " + entry, async (t) => {
    const { store, click, screen } = await fixture(t);
    await click("стоп-лист");
    store.suppress(entry, "unsubscribe", "Original note");
    const read = () =>
      store.db.prepare("SELECT * FROM suppressions WHERE email=?").get(entry);
    const before = read();
    await click(entry === recipient ? recipient : "весь домен");
    assert.deepEqual(read(), before);
    assert.ok(screen().text.includes(entry));
  });

test("card edits apply current privacy settings to Telegram, cabinet and legacy cards", async (t) => {
  const { n, store, click, screen, status, calls } = await fixture(t);
  const original = screen().text;
  assert.match(original, /private incoming excerpt/);
  n.save({ telegram: { hideBody: true } });
  await click("Интересно");
  assert.ok(screen().text.includes(recipient));
  await status("call");
  store.db
    .prepare("UPDATE telegram_cards SET meta=?")
    .run(JSON.stringify({ text: store.seal(original) }));
  await click("стоп-лист");
  const edits = calls.filter((c) => c.method === "editMessageText");
  assert.equal(edits.length, 3);
  for (const { body } of edits) {
    assert.match(body.text, /Текст скрыт настройками приватности/);
    assert.doesNotMatch(body.text, /private incoming excerpt/);
  }
});

test(
  "card edits serialize delayed Telegram and cabinet status changes",
  { timeout: 10000 },
  async (t) => {
    const { n, store, click, screen, status, buttons } = await fixture(t);
    const transport = n.fetchImpl;
    const started = Promise.withResolvers(),
      release = Promise.withResolvers(),
      finished = Promise.withResolvers();
    let count = 0;
    n.fetchImpl = async (url, options) => {
      if (url.endsWith("/editMessageText")) {
        const index = ++count;
        if (index === 1) {
          started.resolve();
          await release.promise;
        }
        const result = await transport(url, options);
        if (index === 2) finished.resolve();
        return result;
      }
      return transport(url, options);
    };
    const first = click("Интересно");
    await started.promise;
    try {
      await status("call");
      assert.equal(count, 1);
      n.save({ telegram: { hideBody: true } });
    } finally {
      release.resolve();
      await first;
    }
    await finished.promise;
    await setImmediate();
    assert.match(screen().text, /Текст скрыт настройками приватности/);
    assert.doesNotMatch(screen().text, /private incoming excerpt/);
    assert.match(screen().text, /Статус: 📞 Созвон/);
    assert.ok(!buttons().some((b) => b.text.includes("Созвон")));
    assert.equal(
      JSON.parse(store.db.prepare("SELECT meta FROM telegram_cards").get().meta)
        .status,
      "call",
    );
  },
);

test("cabinet keyboard replacement revokes both pending suppression choices", async (t) => {
  const { store, click, screen, status, calls } = await fixture(t);
  await click("стоп-лист");
  const old = screen();
  await status("later");
  for (const label of [recipient, "весь домен"]) {
    await click(label, old);
    assert.match(calls.at(-1).body.text, /Кнопка устарела/);
    assert.ok(!store.checkSuppression(recipient));
  }
});

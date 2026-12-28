import test from "node:test";
import assert from "node:assert/strict";
import { Store } from "../store.mjs";
import { createApp } from "../server.mjs";
import { TelegramAutomation } from "../telegram-automation.mjs";
import { defaultSchedule } from "../core.mjs";
import { Worker } from "../worker.mjs";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

const now = Date.parse("2026-12-28T06:00Z"),
  day = 86400000,
  origin = "http://localhost:9100",
  password = "local-test-long-password";
async function fixture(t, events, digest = {}) {
  const folder = mkdtempSync(join(tmpdir(), "tg3-"));
  const open = () => new Store(join(folder, "store"), "a".repeat(64));
  const store = open();
  const { id } = store.saveMailbox({
    email: "box@example.test",
    limit: 100,
    smtp: { host: "smtp.example.test", port: 465, password },
    imap: { host: "imap.example.test", port: 993, password },
  });
  store.markMailbox(id, true);
  const n = store.notifications;
  const calls = [],
    cards = [];
  const transport = async (url, options) => {
    const method = url.split("/").at(-1),
      body = JSON.parse(options.body);
    calls.push({ method, body });
    if (["sendMessage", "editMessageText"].includes(method))
      cards.push({ ...body, message_id: body.message_id ?? calls.length });
    return Response.json({ ok: true, result: { message_id: calls.length } });
  };
  n.fetchImpl = transport;
  n.save({
    telegramEnabled: true,
    telegramChatId: "42",
    telegramBotToken: "123:fixture",
    telegram: { events, digest, publicUrl: "https://test.example" },
  });
  n.updateTelegram(
    n.settings().telegram.configRev,
    { interactiveEnabled: true },
    "secret",
  );
  const verify = t.mock.fn(async () => ({ validity: "1" }));
  const gateway = { verify };
  const worker = new Worker(store, gateway);
  const server = createApp({
    store,
    password,
    publicURL: origin,
    gateway,
    worker,
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    store.close();
    rmSync(folder, { recursive: true, force: true });
  });
  let cookie = "";
  const api = (path, data) =>
    fetch("http://127.0.0.1:" + server.address().port + "/api/" + path, {
      method: data ? "POST" : "GET",
      headers: { origin, cookie },
      body: JSON.stringify(data),
    });
  cookie = (await api("login", { password })).headers
    .get("set-cookie")
    .split(";")[0];
  let seq = 0;
  const last = () => cards.at(-1);
  async function click(label, card = last()) {
    const button = card.reply_markup.inline_keyboard
      .flat()
      .find((b) => b.text.includes(label));
    assert.ok(button, label);
    await n.telegramBot.receive(
      {
        update_id: ++seq,
        callback_query: {
          id: String(seq),
          data: button.callback_data,
          from: { id: 42 },
          message: { message_id: card.message_id, chat: { id: 42 } },
        },
      },
      "secret",
    );
  }
  const tick = (time = now, health) =>
    new TelegramAutomation(store).tick(time, health);
  async function restart(time = now) {
    const reopened = open();
    try {
      reopened.notifications.fetchImpl = transport;
      await new TelegramAutomation(reopened).tick(time);
    } finally {
      reopened.close();
    }
  }
  function campaign(count) {
    const c = store.saveCampaign({
      name: "Тест",
      mailboxIds: [id],
      steps: [
        {
          delay: 0,
          variants: ["A", "B"].map((id) => ({
            id,
            subject: "Тема " + id,
            body: "Текст " + id,
            format: "plain",
            enabled: true,
          })),
        },
      ],
      schedule: {
        ...defaultSchedule,
        days: [0, 1, 2, 3, 4, 5, 6],
        start: "00:00",
        end: "23:59",
        interval: 1,
        domainCap: 0,
      },
    });
    store.importContacts(
      c.id,
      Array.from({ length: count }, (_, i) => ({
        email: "buyer" + i + "@example.test",
        fields: {},
      })),
    );
    store.setCampaignStatus(c.id, "active");
    return c.id;
  }
  function reserve(time) {
    return store.reserve(time, new Set([id]));
  }
  function send(count) {
    return Array.from({ length: count }, (_, i) => {
      const time = now - 12 * 3600000 + i * 600000;
      const m = reserve(time);
      assert.ok(m);
      store.finish(m.id, "sent", time);
      return m;
    });
  }
  function feedback(m, kind) {
    store.db
      .prepare(
        `INSERT INTO messages(id,message_id,mailbox_id,campaign_id,lead_id,step,kind,direction,status,recipient,subject,body,parent,created,token) VALUES(?,?,?,?,?,?,?,'in','received',?,'','',?,?,?)`,
      )
      .run(
        crypto.randomUUID(),
        crypto.randomUUID(),
        id,
        m.campaign_id,
        m.lead_id,
        m.step,
        kind,
        m.recipient,
        m.message_id,
        m.created + 1000,
        crypto.randomUUID(),
      );
  }
  return {
    store,
    n,
    id,
    api,
    tick,
    click,
    cards,
    last,
    calls,
    verify,
    campaign,
    reserve,
    send,
    feedback,
    restart,
    worker,
  };
}

test("manual pause API CAS, reservation, verification and health", async (t) => {
  const { api, id, store, campaign, reserve } = await fixture(t, {});
  campaign(2);
  const path = "mailboxes/" + id + "/";
  const pause = (paused, expectedRevision) =>
    api(path + "manual-pause", { paused, expectedRevision });
  assert.equal(
    (await api("mailboxes/missing/manual-pause", { paused: true })).status,
    404,
  );
  assert.equal((await pause(1)).status, 400);
  assert.deepEqual(await (await pause(true, 0)).json(), {
    ok: true,
    revision: 1,
    paused: true,
    blocked: false,
    reason: "",
  });
  const conflict = await pause(false, 0);
  assert.equal(conflict.status, 409);
  assert.equal((await conflict.json()).code, "REVISION_CONFLICT");
  assert.equal(store.dispatch.budget(id).available, false);
  assert.ok(!reserve(now));
  for (const reason of ["SPAM_RBL_BLOCK", "POLICY_BLOCK", "AUTH_REQUIRED"]) {
    store.db
      .prepare(
        "UPDATE mailbox_dispatch_policy SET blocked=1,reason=? WHERE mailbox_id=?",
      )
      .run(reason, id);
    assert.equal((await api(path + "verify", {})).status, 200);
    assert.equal(store.dispatch.policy(id).blocked, reason !== "AUTH_REQUIRED");
    assert.equal(store.mailbox(id).manualPaused, true);
  }
  assert.equal(
    (await (await api("state")).json()).mailboxes[0].manualPauseRev,
    1,
  );
  assert.equal(
    (await (await api(path + "detail")).json()).mailbox.manualPaused,
    true,
  );
  assert.equal(store.notifications.telegramBot.getHealth().mailboxes.paused, 1);
  assert.equal((await (await pause(false, 1)).json()).revision, 2);
  assert.ok(reserve(now));
});

for (const mode of ["automatic-v1", "custom"])
  test("14 active days, restart and " + mode, async (t) => {
    const { store, id, tick, restart, last, cards, click } = await fixture(t, {
      warmupComplete: true,
    });
    const start = Date.now() - 15 * day;
    store.warmup(
      id,
      { enabled: true, consent: true, mode, providers: ["google"] },
      start,
    );
    const add = (i) =>
      store.db
        .prepare(
          `INSERT INTO messages(id,message_id,mailbox_id,kind,direction,status,recipient,subject,body,created,token) VALUES(?,?,?,'warmup','out','sent','a@test.com','','',?,?)`,
        )
        .run("m" + i, "m" + i, id, start + i * day, "t" + i);
    for (let i = 0; i < 13; i++) add(i);
    await tick(Date.now());
    assert.equal(cards.length, 0);
    add(13);
    const snapshot = store.mailbox(id).warmup;
    await tick(Date.now());
    assert.match(
      last().text,
      /14\/14.*оценка \d{1,2}\/100.*Данных о попадании пока нет/,
    );
    await restart(Date.now());
    assert.equal(cards.length, 1);
    await click("Напомнить");
    assert.match(last().text, /Напомним/);
    await tick(Date.now() + 6 * day);
    assert.equal(cards.length, 2);
    await tick(Date.now() + 7 * day + 1000);
    assert.equal(cards.length, 3);
    await click("Отключить");
    assert.equal(store.mailbox(id).warmup.enabled, false);
    await click("Вернуть");
    assert.deepEqual(store.mailbox(id).warmup, snapshot);
    assert.match(last().text, /снова включён/);
  });

for (const empty of ["compact", "skip"])
  test("Moscow weekly empty " + empty, async (t) => {
    const { cards, tick, restart, store } = await fixture(
      t,
      { weeklyDigest: true },
      { empty },
    );
    await tick(now - 1);
    assert.equal(cards.length, 0);
    await tick(now + day - 60000);
    await restart(now + day - 50000);
    assert.equal(cards.length, Number(empty === "compact"));
    assert.equal(
      store.db
        .prepare(
          "SELECT last_slot FROM telegram_schedule_state WHERE key='weekly'",
        )
        .get().last_slot,
      "weekly:2026-12-28",
    );
    if (cards.length) {
      assert.match(cards[0].text, /2026-12-21–2026-12-27/);
      assert.match(cards[0].text, /отправок не было · Ящиков в норме: 1\/1/);
    }
  });

test("Sunday digest catches up on Monday at 08:59 Moscow only once", async (t) => {
  const { cards, restart, store } = await fixture(
    t,
    { weeklyDigest: true },
    { weekday: 7, empty: "compact" },
  );
  await restart(now - 60000);
  await restart(now - 1000);
  assert.equal(cards.length, 1);
  assert.match(cards[0].text, /2026-12-20–2026-12-26/);
  assert.equal(
    store.db
      .prepare(
        "SELECT last_slot FROM telegram_schedule_state WHERE key='weekly'",
      )
      .get().last_slot,
    "weekly:2026-12-27",
  );
});

test("Sunday digest expires at Monday 09:00 Moscow", async (t) => {
  const { cards, restart } = await fixture(
    t,
    { weeklyDigest: true },
    { weekday: 7, empty: "compact" },
  );
  await restart(now);
  assert.equal(cards.length, 0);
});

for (const [count, expected] of [
  [19, 0],
  [20, 1],
  [25, 1],
  [26, 0],
]) {
  test("bounce spike with two bounces out of " + count, async (t) => {
    const { campaign, send, feedback, tick, cards } = await fixture(t, {
      bounceSpike: true,
    });
    campaign(count + 1);
    const batch = send(count);
    feedback(batch[0], "bounce");
    feedback(batch[1], "bounce");
    await tick();
    assert.equal(cards.length, expected);
    if (expected) assert.ok(cards[0].text.includes("2 из " + count));
  });
}

test("weekly cohort, real A/B winner, active to completed only once", async (t) => {
  const { campaign, store, tick, cards, last, send, feedback, restart } =
    await fixture(t, { weeklyDigest: true, campaignCompleted: true });
  const old = store.saveCampaign({
    name: "Архив",
    mailboxIds: [store.mailboxes()[0].id],
    steps: [{ subject: "Тема", body: "текст", delay: 0 }],
  });
  store.db
    .prepare("UPDATE campaigns SET status='completed' WHERE id=?")
    .run(old.id);
  const id = campaign(11);
  const batch = send(10);
  feedback(batch[0], "reply");
  feedback(batch[1], "bounce");
  await tick();
  assert.equal(cards.length, 1);
  assert.match(
    last().text,
    /2026-12-21–2026-12-27.*\n.*Отправлено: 10 · Отказов: 1 · Ответили: 1/,
  );
  assert.match(last().text, /A\/B-лидер/);
  assert.deepEqual(
    last()
      .reply_markup.inline_keyboard.flat()
      .map((b) => new URL(b.url).hash),
    [
      "#analytics?from=2026-12-21&to=2026-12-27&tz=Europe%2FMoscow",
      "#inbox?status=interested,call",
    ],
  );
  store.db
    .prepare("UPDATE leads SET status='completed' WHERE campaign_id=?")
    .run(id);
  store.completeCampaign(id);
  store.completeCampaign(id);
  await tick();
  await restart();
  assert.equal(cards.length, 2);
  assert.match(
    last().text,
    /Кампания завершена: «Тест»\nОтправлено: 10 · Отказов: 1 · Ответили: 1 · Тёплых: 0/,
  );
  assert.deepEqual(
    last()
      .reply_markup.inline_keyboard.flat()
      .map((b) => new URL(b.url).hash),
    ["#analytics?campaign=" + id + "&scope=all", "#campaigns/" + id],
  );
  assert.deepEqual(
    store.notifications.log().map((r) => r.event),
    ["campaign_completed", "weekly_digest"],
  );
});

test("event flags, incident controls, verify cooldown and RBL protection", async (t) => {
  const { store, n, id, click, cards, last, verify, calls } = await fixture(t, {
    authRequired: false,
    spamRblBlock: true,
    policyBlock: false,
  });
  for (const reason of [
    "AUTH_REQUIRED",
    "POLICY_BLOCK",
    "SPAM_RBL_BLOCK",
    "SPAM_RBL_BLOCK",
  ])
    await n.emit("mailbox_alert", { mailboxId: id, reason }, now);
  assert.equal(cards.length, 1);
  store.db
    .prepare(
      "UPDATE mailbox_dispatch_policy SET blocked=1,reason='SPAM_RBL_BLOCK' WHERE mailbox_id=?",
    )
    .run(id);
  await click("Поставить");
  assert.equal(store.mailbox(id).manualPaused, true);
  await click("Перепроверить");
  assert.match(last().text, /подключение ок/);
  await click("Перепроверить");
  assert.equal(verify.mock.callCount(), 1);
  assert.match(calls.at(-1).body.text, /раз в минуту/);
  assert.equal(store.dispatch.policy(id).reason, "SPAM_RBL_BLOCK");
  assert.equal(store.mailbox(id).manualPaused, true);
  await click("Снять");
  assert.equal(store.mailbox(id).manualPaused, false);
});
test("sync, bounce, spam and worker health thresholds and cooldown", async (t) => {
  const { campaign, send, feedback, store, id, cards, tick, click, last } =
    await fixture(t, {
      syncError: true,
      bounceSpike: true,
      spamSpike: true,
      workerHealth: true,
    });
  campaign(21);
  const batch = send(20);
  store.synced(id, {}, now - 1800000);
  store.syncError(id);
  for (let i = 0; i < 3; i++) {
    feedback(batch[i], "bounce");
    store.diagnostics.record(
      {
        mailboxId: id,
        category: "policy_spam",
        source: "smtp",
        messageId: "m" + i,
      },
      now - 100,
    );
  }
  await tick(now, { consecutiveErrors: 3 });
  assert.equal(cards.length, 4);
  assert.match(cards[1].text, /30 мин/);
  assert.match(cards[2].text, /3 из 20.*15%/);
  assert.match(cards[3].text, /3 инцидентов/);
  await tick(now + 1000, { stale: true });
  assert.equal(cards.length, 4);
  await click("Проверить статус", cards[0]);
  assert.match(last().text, /Воркер:/);
  await tick(now + 3600000, { stale: true });
  assert.equal(cards.length, 6);
  await tick(now + 7200000);
  assert.equal(cards.length, 7);
  await tick(now + 6 * 3600000);
  assert.equal(cards.length, 10);
});

test("parallel schedulers, delivery failure and retry after restart", async (t) => {
  const { n, tick, restart, cards, store } = await fixture(
    t,
    { weeklyDigest: true },
    { empty: "compact" },
  );
  n.fetchImpl = async () => Response.json({ ok: false });
  await Promise.all([tick(), tick()]);
  assert.equal(n.log().length, 1);
  assert.equal(n.log()[0].ok, false);
  assert.equal(
    store.db.prepare("SELECT count(*) n FROM telegram_schedule_state").get().n,
    0,
  );
  await restart();
  await restart();
  assert.equal(cards.length, 1);
  assert.equal(n.log().length, 2);
});
test("worker errors trigger health and scheduler failures never fail a cycle", async (t) => {
  const { worker, cards } = await fixture(t, { workerHealth: true });
  worker.runCycle = async () => {
    throw Error("cycle failed");
  };
  for (let i = 0; i < 3; i++) await worker.tick(now);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(cards.length, 1);
  assert.match(cards[0].text, /ошибок подряд: 3/);
  worker.runCycle = async () => {};
  worker.automation.tick = async () => {
    throw Error("scheduler failed");
  };
  await worker.tick(now);
  assert.equal(worker.consecutiveErrors, 0);
  assert.ok(worker.lastSuccessAt);
});
test("first known placement counts once, rescue preserves spam and old cards cannot undo web edits", async (t) => {
  const { store, id, tick, last, click } = await fixture(t, {
    warmupComplete: true,
  });
  const since = now - 15 * day;
  store.warmup(id, { enabled: true, consent: true }, since);
  for (let i = 0; i < 14; i++)
    store.db
      .prepare(
        `INSERT INTO messages(id,message_id,mailbox_id,kind,direction,status,recipient,subject,body,created,token) VALUES(?,?,?,'warmup','out','sent','a@test.com','','',?,?)`,
      )
      .run("m" + i, "m" + i, id, since + i * day, "t" + i);
  for (const [messageId, placement, observedAt] of [
    ["m0", "spam", now - 3],
    ["m0", "inbox", now - 2],
    ["m1", "inbox", now - 1],
    ["m2", "unknown", now],
  ]) {
    store.recordPlacement(id, {
      messageId,
      placement,
      provider: "google",
      observedAt,
      rescuedAt: placement === "spam" ? now : 0,
    });
  }
  await tick();
  assert.match(last().text, /Inbox 50% .1.2. · спасено 1/);
  await click("Отключить");
  store.warmup(id, { enabled: false, consent: false });
  await click("Вернуть");
  assert.equal(store.mailbox(id).warmup.enabled, false);
});

test("completion includes the final SMTP receipt when tick started earlier", async (t) => {
  const { campaign, store, reserve, last, tick, restart, cards } =
    await fixture(t, { campaignCompleted: true });
  campaign(1);
  const message = reserve(now);
  t.mock.method(Date, "now", () => now + 1000);
  store.finish(message.id, "sent");
  await tick(now);
  assert.match(last().text, /Отправлено: 1/);
  await restart(now + 2000);
  assert.equal(cards.length, 1);
});
test("each block flag selects only its own incident without inline actions", async (t) => {
  const { id, n, cards } = await fixture(t, {});
  const flags = {
    AUTH_REQUIRED: "authRequired",
    SPAM_RBL_BLOCK: "spamRblBlock",
    POLICY_BLOCK: "policyBlock",
  };
  n.updateTelegram(n.settings().telegram.configRev, {
    interactiveEnabled: false,
  });
  for (const [reason, flag] of Object.entries(flags)) {
    const events = Object.fromEntries(
      Object.values(flags).map((key) => [key, key === flag]),
    );
    n.save({ telegram: { events } });
    const previous = cards.length;
    for (const value of Object.keys(flags))
      await n.emit(
        "mailbox_alert",
        { mailboxId: id, reason: value },
        now + previous * day,
      );
    assert.equal(cards.length, previous + 1);
    assert.ok(cards.at(-1).text.includes(reason));
    assert.deepEqual(
      cards
        .at(-1)
        .reply_markup.inline_keyboard.flat()
        .map((b) => new URL(b.url).hash),
      ["#mailboxes/" + id],
    );
  }
});

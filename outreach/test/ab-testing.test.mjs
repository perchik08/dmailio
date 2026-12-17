import test from "node:test";
import assert from "node:assert/strict";

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store } from "../store.mjs";
import { createApp } from "../server.mjs";
import { defaultSchedule } from "../core.mjs";

const key = "a".repeat(64);
function setup(t, domainCap = 0) {
  const store = new Store(":memory:", key);
  t.after(() => store.close());
  const smtp = {
    host: "smtp.acme.test",
    user: "a@acme.test",
    password: "secret",
    port: 465,
    secure: true,
  };
  const mb = store.saveMailbox({
    email: smtp.user,
    name: "Анна",
    limit: 100,
    smtp,
    imap: { ...smtp, host: "imap.acme.test", port: 993 },
  });
  store.markMailbox(mb.id, true);
  const campaign = store.saveCampaign({
    name: "Test",
    mailboxIds: [mb.id],
    steps: [{ subject: "Тема", body: "Письмо", delay: 0 }],
    schedule: {
      ...defaultSchedule,
      days: [0, 1, 2, 3, 4, 5, 6],
      start: "00:00",
      end: "23:59",
      interval: 1,
      domainCap,
    },
  });
  const add = (...emails) =>
    store.importContacts(
      campaign.id,
      emails.map((email, i) => ({ email, fields: { name: "Имя" + i } })),
    );
  return { store, mb, campaign, add, id: campaign.id };
}
async function api(
  t,
  mxResolver = {
    resolveMx: async () => [{ exchange: "mx.test", priority: 10 }],
  },
) {
  const context = setup(t);
  const password = "test-password-long",
    origin = "http://localhost:9100",
    ok = { status: "ok" };
  const app = createApp({
    store: context.store,
    password,
    publicURL: origin,
    gateway: {},
    worker: {},
    dnsChecker: async () => ({ spf: ok, dkim: ok, dmarc: ok, mx: ok }),
    mxResolver,
  });
  await new Promise((resolve) => app.listen(0, "127.0.0.1", resolve));
  t.after(() => app.close());
  const base = "http://127.0.0.1:" + app.address().port + "/api/";
  let cookie = "";
  const request = (path, data, method = data ? "POST" : "GET") =>
    fetch(base + path, {
      method,
      headers: { cookie, origin },
      body: JSON.stringify(data),
    });
  for (const [path, data] of [
    ["campaigns/" + context.id + "/ab-stats"],
    ["campaigns/" + context.id + "/deliverability", {}],
    ["campaigns/" + context.id + "/leads-health"],
  ])
    assert.equal((await request(path, data)).status, 401);
  assert.equal(
    (
      await request(
        "campaigns/" + context.id + "/steps/0/variants/A",
        { enabled: false },
        "PATCH",
      )
    ).status,
    401,
  );
  const login = await request("login", { password });
  cookie = login.headers.get("set-cookie").split(";")[0];
  const json = async (...args) => {
    const res = await request(...args),
      value = await res.json();
    assert.equal(res.status, 200, JSON.stringify(value));
    return value;
  };
  return { ...context, request, json, path: "campaigns/" + context.id + "/" };
}

const variant = (id) => ({
  id,
  subject: "Тема " + id,
  body: "Текст " + id,
  format: "plain",
  enabled: true,
});
const step = (...ids) => ({ delay: 0, variants: ids.map(variant) });
function save({ store, campaign }, ...steps) {
  return store.saveCampaign({ ...campaign, steps });
}
function activate(ctx, n) {
  ctx.add(...Array.from({ length: n }, (_, i) => "user" + i + "@x.test"));
  ctx.store.setCampaignStatus(ctx.id, "active");
  let time = Date.parse("2026-09-21T08:00Z");
  return (status = "sent") => {
    time += 600000;
    const m = ctx.store.reserve(time, new Set([ctx.mb.id]));
    assert.ok(m);
    if (status !== "sending") ctx.store.finish(m.id, status, time);
    return m;
  };
}
test("migration adds a non-null variant_id with empty default and reopens safely", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "ab-"));
  t.after(() => rmSync(dir, { recursive: true }));
  const file = join(dir, "store");
  const old = new Store(file, key);
  old.db.exec(
    "DROP INDEX messages_campaign_step_variant; ALTER TABLE messages DROP COLUMN variant_id",
  );
  old.close();
  for (let i = 0; i < 2; i++) {
    const store = new Store(file, key);
    try {
      const col = store.db
        .prepare("PRAGMA table_info(messages)")
        .all()
        .find((c) => c.name === "variant_id");
      assert.equal(col.notnull, 1);
      assert.equal(col.dflt_value, "''");
    } finally {
      store.close();
    }
  }
});

test("save normalizes ids and mirrors the first enabled variant", (t) => {
  const ctx = setup(t);
  assert.deepEqual(ctx.store.abStats(ctx.id), { steps: [] });
  const s = step("A", "b", "A");
  s.variants[0].enabled = false;
  s.variants[1].format = "markdown";
  const saved = save(ctx, s).steps[0];
  assert.deepEqual(
    saved.variants.map((v) => v.id),
    ["A", "B", "C"],
  );
  assert.deepEqual(
    [saved.subject, saved.body, saved.format],
    ["Тема b", "Текст b", "markdown"],
  );
  for (const v of s.variants) v.enabled = false;
  assert.throws(
    () => save(ctx, s),
    /В шаге должен оставаться хотя бы один активный вариант/,
  );
  for (const bad of [step("A"), step("A", "B", "C", "D", "E")])
    assert.throws(() => save(ctx, bad), /от 2 до 4/);
  assert.deepEqual(
    ctx.store.abStats(
      save(ctx, { delay: 0, body: "b", subject: "s", variants: [] }).id,
    ),
    { steps: [] },
  );
});

test("reserve balances sent, sending and unknown and excludes failed", (t) => {
  const ctx = setup(t);
  save(ctx, step("B", "A"));
  const send = activate(ctx, 5);
  assert.deepEqual(
    ["unknown", "failed", "sent", "sending", "sent"].map(
      (status) => send(status).variant_id,
    ),
    ["B", "A", "A", "B", "A"],
  );
});
test("follow-ups inherit the actual subject for each lead", (t) => {
  const ctx = setup(t);
  const next = step("A", "B");
  for (const v of next.variants) v.subject = "";
  save(ctx, step("A", "B"), next);
  const send = activate(ctx, 2);
  const mails = [send(), send(), send(), send()];
  for (const m of mails.filter((m) => m.step === 1))
    assert.equal(
      m.subject,
      mails.find((p) => p.message_id === m.parent).subject,
    );
  assert.deepEqual(
    mails.filter((m) => m.step === 1).map((m) => m.variant_id),
    ["A", "B"],
  );
});

test("activation checks every enabled body, rotation, subject and variable", (t) => {
  const ctx = setup(t);
  ctx.add("lead@x.test");
  const s = step("A", "B");
  for (const invalid of [
    { body: "{{missing}}" },
    { body: "{hello|bye" },
    { body: " " },
    { subject: "" },
  ]) {
    s.variants[1] = { ...variant("B"), ...invalid };
    save(ctx, s);
    assert.throws(
      () => ctx.store.setCampaignStatus(ctx.id, "active"),
      /Вариант B/,
    );
  }
  s.variants[1].enabled = false;
  save(ctx, s);
  ctx.store.setCampaignStatus(ctx.id, "active");
  assert.throws(
    () => ctx.store.setVariantEnabled(ctx.id, 0, "B", true),
    /Вариант B/,
  );
});

test("preview and scoring select variant content through authenticated routes", async (t) => {
  const ctx = await api(t);
  const { path, json } = ctx;
  const s = step("A", "B");
  s.variants[1].body = "100% бесплатно {{name}}";
  save(ctx, s);
  ctx.add("lead@x.test");
  assert.equal((await json(path + "preview", {})).subject, "Тема A");
  assert.equal(
    (await json(path + "preview", { variantId: "B" })).body,
    "100% бесплатно Имя0",
  );
  const score = await json(path + "deliverability", {});
  assert.equal(score.senders.length, 1);
  const report = score.steps[0];
  assert.deepEqual(
    report.variants.map((v) => v.subject),
    ["Тема A", "Тема B"],
  );
  assert.equal(report.score, report.variants[1].score);
  assert.ok(
    report.factors.some(
      (f) => f.code.startsWith("spam_") && f.label.includes("Вариант B"),
    ),
  );
  s.variants[1].enabled = false;
  assert.equal(
    (await json(path + "deliverability", { steps: [s] })).steps[0].variants
      .length,
    1,
  );
});

test("PATCH toggles draft, live and paused steps and protects the last active variant", async (t) => {
  const ctx = await api(t);
  const { store, id, path, json, request } = ctx;
  save(ctx, step("A", "B"));
  const patch = (v, enabled) =>
    json(path + "steps/0/variants/" + v, { enabled }, "PATCH");
  const disabled = await patch("A", false);
  assert.equal(disabled.ok, true);
  assert.equal(disabled.step, 0);
  assert.equal(disabled.variants[0].enabled, false);
  assert.equal(store.campaignConfig(id).steps[0].subject, "Тема B");
  const bad = await request(
    path + "steps/0/variants/B",
    { enabled: false },
    "PATCH",
  );
  assert.equal(bad.status, 400);
  assert.deepEqual(await bad.json(), {
    error: "Нельзя отключить последний активный вариант",
  });
  for (const [url, status] of [
    ["1/variants/A", 404],
    ["0/variants/D", 404],
    ["0/variants/A", 400],
  ])
    assert.equal(
      (await request(path + "steps/" + url, { enabled: 0 }, "PATCH")).status,
      status,
    );
  await patch("A", true);
  const send = activate(ctx, 9);
  assert.deepEqual(
    Array.from({ length: 6 }, () => send().variant_id),
    ["A", "B", "A", "B", "A", "B"],
  );
  await patch("B", false);
  assert.deepEqual([send().variant_id, send().variant_id], ["A", "A"]);
  store.setCampaignStatus(id, "paused");
  await patch("B", true);
  store.setCampaignStatus(id, "active");
  assert.equal(send().variant_id, "B");
});

test("preview and subject overview share variant selection and reject missing ids", async (t) => {
  const ctx = await api(t);
  const s = step("A", "B", "C");
  s.variants[0].enabled = false;
  s.variants[2].subject = "Тема C {{name}}";
  s.variants[2].body = "Начало C {{name}}";
  save(ctx, s);
  ctx.add("lead@x.test");
  for (const route of ["preview", "subject-overview"]) {
    const data = { step: 0, mailboxId: ctx.mb.id };
    const load = async (variantId) => {
      const result = await ctx.json(ctx.path + route, { ...data, variantId });
      return result.rows?.[0] ?? result;
    };
    for (const id of [undefined, "", " "])
      assert.equal((await load(id)).subject, "Тема B");
    const selected = await load("C");
    assert.equal(selected.subject, "Тема C Имя0");
    assert.equal(selected.snippet ?? selected.body, "Начало C Имя0");
    const bad = await ctx.request(ctx.path + route, {
      ...data,
      variantId: "D",
    });
    assert.equal(bad.status, 404);
    assert.deepEqual(await bad.json(), { error: "Вариант не найден" });
  }
});

function feedbackFor(store) {
  return (m, kind, parent = m.message_id) =>
    store.db
      .prepare(
        `INSERT INTO messages(id,message_id,mailbox_id,campaign_id,lead_id,step,kind,direction,status,recipient,subject,body,parent,created,token) VALUES(?,?,?,?,?,?,?,'in','received',?,'','',?,?,?)`,
      )
      .run(
        crypto.randomUUID(),
        crypto.randomUUID(),
        m.mailbox_id,
        m.campaign_id,
        m.lead_id,
        m.step,
        kind,
        m.recipient,
        parent,
        m.created + 1000,
        crypto.randomUUID(),
      );
}

test("only qualified candidates compete for winner when C has one reply from one send", (t) => {
  const ctx = setup(t);
  const { store, id } = ctx;
  const s = step("A", "B", "C");
  s.variants[2].enabled = false;
  save(ctx, s);
  const send = activate(ctx, 13);
  const mails = Array.from({ length: 12 }, () => send());
  store.setVariantEnabled(id, 0, "C", true);
  const feedback = feedbackFor(store);
  for (const m of [mails[0], mails[2], send()]) feedback(m, "reply");
  const variants = store.abStats(id).steps[0].variants;
  assert.deepEqual(
    variants.map((v) => [v.id, v.replies, v.sent, v.isWinner]),
    [
      ["A", 2, 6, true],
      ["B", 0, 6, false],
      ["C", 1, 1, false],
    ],
  );
});

test("GET ab-stats deduplicates engagement and replies, handles bounces, sample threshold and ties", async (t) => {
  const ctx = await api(t);
  const { store, path, json } = ctx;
  const stats = () => json(path + "ab-stats");
  assert.deepEqual(await stats(), { steps: [] });
  save(ctx, step("A", "B"));
  const send = activate(ctx, 11);
  const mails = Array.from({ length: 9 }, () => send());
  const event = (m, kind) =>
    store.db
      .prepare("INSERT INTO events VALUES(?,?,?,?)")
      .run(crypto.randomUUID(), m.id, kind, m.created);
  const feedback = feedbackFor(store);
  event(mails[0], "open");
  event(mails[0], "click");
  event(mails[2], "open");
  event(mails[1], "bounce");
  feedback(mails[1], "bounce");
  feedback(mails[0], "reply");
  feedback(mails[0], "reply");
  feedback(mails[2], "reply", null);
  assert.equal((await stats()).steps[0].variants[0].isWinner, false);
  send();
  const [a, b] = (await stats()).steps[0].variants;
  assert.deepEqual(a, {
    id: "A",
    label: "Вариант A",
    subject: "Тема A",
    enabled: true,
    sent: 5,
    bounced: 0,
    opens: 2,
    clicks: 1,
    replies: 2,
    openRate: 40,
    replyRate: 40,
    isWinner: true,
  });
  assert.equal(b.sent, 5);
  assert.equal(b.bounced, 1);
  assert.equal(b.replies, 0);
  feedback(mails[3], "reply");
  feedback(mails[5], "reply");
  assert.ok((await stats()).steps[0].variants.every((v) => !v.isWinner));
  send();
  assert.equal((await stats()).steps[0].variants[0].replyRate, 33.3);
});

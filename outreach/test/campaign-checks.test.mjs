import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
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
    ["suppressions"],
    ["campaigns/" + context.id + "/deliverability", {}],
    ["campaigns/" + context.id + "/leads-health"],
  ])
    assert.equal((await request(path, data)).status, 401);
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

test("legacy suppressions survive two opens and manual updates preserve creation time", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "suppress-"));
  t.after(() => rmSync(dir, { recursive: true }));
  const file = join(dir, "db");
  const db = new DatabaseSync(file);
  db.exec(
    "CREATE TABLE suppressions(email TEXT PRIMARY KEY, reason TEXT NOT NULL); INSERT INTO suppressions VALUES('a@x.test','bounce')",
  );
  db.close();
  for (let i = 0; i < 2; i++) {
    const store = new Store(file, key);
    try {
      assert.deepEqual(store.checkSuppression(" A@X.test "), {
        entry: "a@x.test",
        scope: "email",
        reason: "bounce",
        created: 0,
        note: "",
      });
      store.suppress("x.test", "manual", "Первый");
      const { created } = store.checkSuppression("b@x.test");
      assert.ok(created > 0);
      store.suppress("@X.test", "manual", "Второй");
      assert.deepEqual(store.checkSuppression("b@x.test"), {
        entry: "@x.test",
        scope: "domain",
        created,
        reason: "manual",
        note: "Второй",
      });
      assert.equal(store.checkSuppression("b@sub.x.test"), null);
    } finally {
      store.close();
    }
  }
});

test("duplicate single suppression POST preserves reason, note and creation time", async (t) => {
  const { store, json } = await api(t);
  for (const entry of ["a@x.test", "@other.test"]) {
    store.suppress(entry, "unsubscribe", "original");
    const original = store.checkSuppression(entry);
    const result = await json("suppressions", { entry, reason: "manual" });
    assert.equal(result.skipped, 1);
    assert.equal(result.added, 0);
    assert.deepEqual(store.checkSuppression(entry), original);
    assert.deepEqual(result.items, []);
  }
});

test("suppression API normalizes batches, filters Cyrillic notes, exports safe CSV and deletes", async (t) => {
  const { request, json } = await api(t);
  const path = "suppressions";
  for (const entry of [
    "x",
    "@-x.test",
    "a@@x.test",
    "@x..test",
    "@x.test/path",
  ])
    assert.equal((await request(path, { entry })).status, 400);
  const result = await json(path, {
    entries: " X.Test, @x.test\nbad\nA@X.TEST",
    note: '=Конкурент,"а"',
  });
  assert.deepEqual(
    [result.added, result.skipped, result.invalid],
    [2, 1, ["bad"]],
  );
  assert.deepEqual(
    result.items.map((x) => x.entry),
    ["@x.test", "a@x.test"],
  );
  await json(path, { entries: ["b@y.test"], reason: "bounce" });
  const page = await json(path + "?q=кОнКуР&scope=domain&reason=manual");
  assert.deepEqual(page, {
    total: 1,
    items: [result.items[0]],
    counts: {
      all: 3,
      domain: 1,
      email: 2,
      bounce: 1,
      manual: 2,
      unsubscribe: 0,
    },
  });
  assert.equal(
    (await json(path + "?q=X.TEST&limit=1&offset=1")).items.length,
    1,
  );
  const csv = await request(path + "/export.csv");
  assert.equal(
    csv.headers.get("content-disposition"),
    'attachment; filename="suppressions.csv"',
  );
  assert.equal(csv.headers.get("content-type"), "text/csv; charset=utf-8");
  const data = Buffer.from(await csv.arrayBuffer()).toString();
  assert.ok(data.startsWith("\ufeffentry,scope,reason,created,note\r\n"));
  assert.ok(data.includes("'@x.test,domain,manual,"));
  assert.ok(data.includes(`"'=Конкурент,""а"""`));
  for (const removed of [true, false])
    assert.deepEqual(await json(path + "/%40x.test", undefined, "DELETE"), {
      ok: true,
      removed,
    });
});

test("domain block excludes imports, activation, reservations and manual mail", (t) => {
  const { store, id, add, mb } = setup(t);
  store.suppress("@x.test", "manual");
  add("a@x.test");
  assert.equal(store.campaign(id).leads[0].status, "unsubscribed");
  assert.throws(() => store.setCampaignStatus(id, "active"), /стоп-листе/);
  add("b@y.test");
  store.setCampaignStatus(id, "active");
  store.db.exec("UPDATE leads SET status='pending'");
  assert.equal(
    store.reserve(Date.parse("2026-09-21T12:00Z"), new Set([mb.id])).recipient,
    "b@y.test",
  );
  assert.throws(
    () =>
      store.fullInbox.reserveOutgoing({
        requestId: "r",
        mailboxId: mb.id,
        to: ["a@x.test"],
        subject: "Hi",
        body: "Hi",
      }),
    /стоп-листе/,
  );
});

for (const status of ["sent", "unknown", "sending"])
  test(
    "domain quota skips blocked head and resets at Moscow midnight: " + status,
    (t) => {
      const { store, id, add, mb } = setup(t, 1);
      add("a@x.test", "b@x.test", "c@y.test");
      store.setCampaignStatus(id, "active");
      const now = Date.parse("2026-09-21T20:50Z");
      const reserve = (minutes) =>
        store.reserve(now + minutes * 60000, new Set([mb.id]));
      const first = reserve(0);
      assert.equal(first.recipient, "a@x.test");
      if (status !== "sending") store.finish(first.id, status, now);
      const other = reserve(4);
      assert.equal(other.recipient, "c@y.test");
      store.finish(other.id, "sent", now + 240000);
      assert.ok(!reserve(7));
      assert.equal(reserve(11).recipient, "b@x.test");
    },
  );

test("forecast counts domain workdays and saving validates integer bounds", async (t) => {
  const { store, id, add, campaign, request } = await api(t);
  for (const domainCap of [null, -1, 1.2, "1", 1001])
    assert.equal(
      (
        await request("campaigns", {
          ...campaign,
          schedule: { ...campaign.schedule, domainCap },
        })
      ).status,
      400,
    );
  store.saveCampaign({
    ...campaign,
    schedule: { ...campaign.schedule, domainCap: 2 },
  });
  add(...Array.from({ length: 6 }, (_, i) => i + "@x.test"));
  store.setCampaignStatus(id, "active");
  assert.equal(
    store.campaignProgress(Date.parse("2026-09-21T12:00Z"))[0]
      .remainingWorkdays,
    3,
  );
});

test("campaign scorer renders a draft and selected sample without saving, reports domain blocks and idle state", async (t) => {
  const { store, id, mb, add, json, path } = await api(t);
  const url = path + "deliverability";
  add("p@y.test", "b@x.test");
  store.suppress("x.test", "manual");
  const idle = await json(url, { steps: [] });
  assert.deepEqual(idle, {
    ready: false,
    score: null,
    level: "idle",
    summary: "Добавьте хотя бы одно письмо в цепочку",
    senders: idle.senders,
    steps: [],
    factors: [],
  });
  assert.equal(idle.senders[0].id, mb.id);
  const score = await json(url, {
    mailboxes: [mb.id],
    sampleLeadId: store.campaign(id).leads[1].id,
    steps: [
      { subject: "Привет {{name}}", body: "{{город ?? Москва}}" },
      { subject: "", body: "Письмо" },
    ],
  });
  assert.equal(score.steps.length, 2);
  assert.equal(score.steps[0].subject, "Привет Имя1");
  assert.equal(score.level, "low");
  assert.ok(score.score <= 8);
  assert.ok(
    score.factors.some((f) => f.detail.includes("Домен @x.test в стоп-листе")),
  );
  assert.deepEqual(Object.keys(score.factors[0]).sort(), [
    "code",
    "delta",
    "detail",
    "label",
    "severity",
  ]);
  assert.equal((await json(url, undefined, "POST")).steps[0].subject, "Тема");
});

test("lead health is offline by default, reuses MX cache and orders critical flags first", async (t) => {
  let calls = 0;
  const { store, add, path, json } = await api(t, {
    async resolveMx(d) {
      calls++;
      if (d === "null.test") return [{ priority: 0, exchange: "." }];
      if (d === "down.test") throw new Error("offline");
      if (["implicit.test", "missing.test"].includes(d)) return [];
      return [{ priority: 1, exchange: "mx.test" }];
    },
    resolve4: async (d) => (d === "implicit.test" ? ["192.0.2.1"] : []),
  });
  add(
    "info@ok.test",
    "a@ok.test",
    "b@null.test",
    "c@down.test",
    "d@implicit.test",
    "sales@missing.test",
    "e@ok.test",
  );
  store.suppress("a@ok.test");
  const url = path + "leads-health";
  const local = await json(url);
  assert.equal(calls, 0);
  assert.equal(local.checkedDns, false);
  assert.equal(local.counts.healthy, 4);
  const remote = await json(url + "?checkDns=1");
  assert.equal(remote.checkedDomains, 5);
  assert.equal(remote.truncatedDomains, false);
  assert.deepEqual(remote.counts, {
    healthy: 1,
    suppressed: 1,
    role: 2,
    noMx: 1,
    nullMx: 1,
    implicitMx: 1,
    dnsUnavailable: 1,
  });
  assert.deepEqual(remote.issues[2].flags, ["role", "no_mx"]);
  assert.equal(remote.issues[3].severity, "warn");
  await json(url + "?checkDns=1");
  assert.equal(calls, 6);
});
test("health limits concurrency, domains and reported issues", async (t) => {
  let active = 0,
    peak = 0;
  const { add, path, json } = await api(t, {
    async resolveMx() {
      peak = Math.max(++active, peak);
      await new Promise((resolve) => setImmediate(resolve));
      active--;
      return [{ exchange: "mx.test" }];
    },
  });
  add(...Array.from({ length: 203 }, (_, i) => "info@d" + i + ".test"));
  const result = await json(path + "leads-health?checkDns=1");
  assert.equal(peak, 5);
  assert.equal(result.truncatedDomains, true);
  assert.equal(result.checkedDomains, 50);
  assert.equal(result.issues.length, 200);
  assert.equal(result.counts.role, 203);
});
test("scheduled mail rechecks suppression for all recipients at claim time", (t) => {
  const { store, mb } = setup(t);
  const now = Date.now();
  const message = store.fullInbox.reserveOutgoing(
    {
      requestId: "delayed",
      mailboxId: mb.id,
      to: ["a@ok.test"],
      bcc: ["a@bad.test"],
      subject: "Test",
      body: "Test",
      scheduledAt: now + 60000,
    },
    now,
  );
  store.suppress("bad.test", "manual");
  assert.equal(store.fullInbox.claimScheduled(now + 60000), null);
  assert.equal(store.message(message.id).status, "schedule_cancelled");
});

test("draft scores include all senders, content factors and rendering errors", async (t) => {
  const { json, path, mb } = await api(t);
  const draft = {
    steps: [{ subject: "ПРИВЕТ!!!", body: "{{город ?? Москва}}" }],
    mailboxes: [mb.id, "missing"],
  };
  const report = await json(path + "deliverability", draft);
  assert.equal(report.senders.length, 2);
  assert.equal(report.senders[1].ok, false);
  assert.ok(report.factors.some((f) => f.code === "sender_missing"));
  assert.ok(report.steps[0].factors.some((f) => f.code !== "render"));
  draft.steps[0].body = "{{город}}";
  const failed = await json(path + "deliverability", draft);
  assert.equal(failed.ready, false);
  assert.equal(failed.steps[0].factors[0].code, "render");
});

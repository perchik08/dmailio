import test from "node:test";
import assert from "node:assert/strict";
import { Store } from "../store.mjs";
import { createApp } from "../server.mjs";
import { remainingWorkdays } from "../campaign-forecast.mjs";
function fixture(t) {
  const s = new Store(":memory:", "a".repeat(64));
  t.after(() => s.close());
  const box = s.saveMailbox({
    email: "sender@example.com",
    limit: 30,
    smtp: { host: "smtp.example.com", port: 465, password: "fixture-only" },
    imap: { host: "imap.example.com", port: 993, password: "fixture-only" },
  });
  const c = s.saveCampaign({
    name: "Counts",
    mailboxIds: [box.id],
    steps: [{ subject: "S", body: "B", delay: 0 }],
  });
  const empty = s.createCampaignDraft("Empty");
  s.importContacts(c.id, [
    { email: "a@example.com", fields: {} },
    { email: "b@example.com", fields: {} },
    { email: "c@example.com", fields: {} },
  ]);
  const leads = s.campaign(c.id).leads;
  let step = 0;
  const message = (
    lead,
    kind = "campaign",
    status = "sent",
    campaign = c.id,
    direction = "out",
  ) => {
    const m = s.insertMessage(
      {
        mailbox_id: box.id,
        campaign_id: campaign,
        lead_id: lead.id,
        recipient: lead.email,
        subject: "S",
        body: "B",
        kind,
        step: step++,
      },
      Date.now(),
    );
    if (["sent", "failed", "unknown"].includes(status)) s.finish(m.id, status);
    else
      s.db.prepare("UPDATE messages SET status=? WHERE id=?").run(status, m.id);
    if (direction !== "out")
      s.db
        .prepare("UPDATE messages SET direction=? WHERE id=?")
        .run(direction, m.id);
    return m;
  };
  return { s, c, empty, leads, message };
}
test("campaign send counts reflect successful outbound history, distinct contacts and zero defaults", (t) => {
  const { s, c, empty, leads, message } = fixture(t);
  message(leads[0]);
  message(leads[0]);
  message(leads[1]);
  message(leads[1], "manual");
  for (const status of ["failed", "unknown", "cancelled", "sending"])
    message(leads[2], "manual", status);
  for (const kind of ["warmup", "marketing", "marketing_test"])
    message(leads[2], kind);
  message(leads[2], "reply", "sent", c.id, "in");
  s.db.prepare("UPDATE leads SET status='replied' WHERE id=?").run(leads[0].id);
  s.db
    .prepare("UPDATE leads SET status='completed' WHERE id=?")
    .run(leads[1].id);
  const other = s.createCampaignDraft("Other");
  message(leads[2], "manual", "sent", other.id);
  const rows = s.campaigns(),
    result = rows.find((r) => r.id === c.id);
  assert.equal(result.sentMessages, 4);
  assert.equal(result.contactedContacts, 2);
  assert.equal(result.sentMessages, s.analytics(c.id).sent);
  assert.equal(rows.find((r) => r.id === empty.id).sentMessages, 0);
  assert.equal(rows.find((r) => r.id === empty.id).contactedContacts, 0);
  assert.equal(rows.find((r) => r.id === other.id).sentMessages, 1);
  const progress = s.campaignProgress().find((r) => r.id === c.id);
  assert.equal(progress.sentMessages, 4);
  assert.equal(progress.contactedContacts, 2);
  assert.equal(progress.totalContacts, 3);
  assert.equal(progress.repliedContacts, 1);
  assert.equal(progress.attentionContacts, 0);
  assert.deepEqual(
    Object.keys(progress).sort(),
    [
      "id",
      "status",
      "sentMessages",
      "contactedContacts",
      "totalContacts",
      "repliedContacts",
      "attentionContacts",
      "fullSequenceContacts",
      "remainingWorkdays",
    ].sort(),
  );
  assert.equal(
    s.campaignProgress().find((r) => r.id === empty.id).totalContacts,
    0,
  );
});
test("a full sequence requires a successful automatic send for every step of the same contact", (t) => {
  const { s, c, leads } = fixture(t);
  s.saveCampaign({
    ...c,
    steps: [0, 1, 2].map((i) => ({ subject: "S", body: "B", delay: i })),
  });
  const add = (lead, step, status, kind = "campaign") => {
    const m = s.insertMessage(
      {
        mailbox_id: c.mailboxIds[0],
        campaign_id: c.id,
        lead_id: lead.id,
        recipient: lead.email,
        step,
        subject: "S",
        body: "B",
        kind,
      },
      Date.now(),
    );
    s.finish(m.id, status);
  };
  for (const i of [0, 1, 2]) add(leads[0], i, "sent");
  s.db.prepare("UPDATE leads SET status='replied' WHERE id=?").run(leads[0].id);
  add(leads[1], 0, "sent");
  add(leads[1], 1, "failed");
  add(leads[1], 2, "sent", "manual");
  add(leads[2], 2, "sent");
  for (const rows of [s.campaigns(), s.campaignProgress()]) {
    const row = rows.find((r) => r.id === c.id);
    assert.equal(row.totalContacts, 3);
    assert.equal(row.fullSequenceContacts, 1);
  }
});
test("forecast uses scheduled weekdays, follow-up delays, window and sending limits", () => {
  const now = Date.parse("2026-11-27T08:00:00Z"); // Friday at 11:00 in Moscow
  const config = {
    status: "active",
    mailboxIds: ["a"],
    dailyLimit: 0,
    recentSends: 0,
    delays: [0, 1, 1],
    schedule: {
      start: "09:00",
      end: "12:00",
      interval: 30,
      days: [1, 2, 3, 4, 5],
      timezone: "Europe/Moscow",
    },
  };
  const groups = [{ mailbox_id: "a", contacts: 1, latestDue: 0, step: 0 }];
  const budget = () => ({
    limit: 50,
    remaining: 50,
    intervalSeconds: 60,
    nextAvailableAt: now,
  });
  assert.equal(remainingWorkdays(config, groups, budget, now), 3); // Fri, Mon, Tue
  assert.equal(
    remainingWorkdays(
      { ...config, delays: [0] },
      [{ ...groups[0], contacts: 9 }],
      budget,
      now,
    ),
    3,
  ); // 2 + 6 + 1 sends
  assert.equal(
    remainingWorkdays(
      { ...config, delays: [0], dailyLimit: 2, recentSends: 1 },
      [{ ...groups[0], contacts: 6 }],
      budget,
      now,
    ),
    4,
  );
  assert.equal(
    remainingWorkdays({ ...config, status: "paused" }, groups, budget, now),
    null,
  );
  assert.equal(
    remainingWorkdays({ ...config, status: "completed" }, [], budget, now),
    0,
  );
  assert.equal(
    remainingWorkdays(
      config,
      groups,
      () => ({ ...budget(), nextAvailableAt: null }),
      now,
    ),
    null,
  );
});
test("forecast respects each sender's pause, including partial windows, weekends and follow-up delays", () => {
  const now = Date.parse("2026-11-27T08:00:00Z"); // Friday, 11:00 in Moscow
  const forecast = (
    until,
    contacts,
    mailbox = "a",
    delays = [0],
    mailboxIds = ["a"],
  ) =>
    remainingWorkdays(
      {
        status: "active",
        mailboxIds,
        dailyLimit: 0,
        recentSends: 0,
        delays,
        schedule: {
          start: "09:00",
          end: "12:00",
          interval: 30,
          days: [1, 2, 3, 4, 5],
          timezone: "Europe/Moscow",
        },
      },
      [{ mailbox_id: mailbox, contacts, latestDue: now, step: 0 }],
      (id) => ({
        limit: 50,
        remaining: 50,
        intervalSeconds: 60,
        nextAvailableAt: id === "a" ? Date.parse(until) : now,
      }),
      now,
    );
  assert.equal(forecast("2026-11-27T08:30:00Z", 2), 2);
  assert.equal(forecast("2026-11-27T09:00:00Z", 1), 2);
  assert.equal(forecast("2026-11-30T08:30:00Z", 2), 3);
  const tuesday = "2026-12-01T06:00:00Z";
  assert.equal(forecast(tuesday, 1, "a", [0, 1]), 4);
  assert.equal(forecast(tuesday, 1, "a", [0], ["a", "b"]), 3);
  assert.equal(forecast(tuesday, 2, null, [0], ["a", "b"]), 1);
  assert.equal(forecast(tuesday, 9, null, [0], ["a", "b"]), 3);
});

test("authenticated campaign state exposes numeric successful-send counters", async (t) => {
  const { s, c, leads, message } = fixture(t);
  message(leads[0]);
  message(leads[0], "manual");
  const app = createApp({
    store: s,
    gateway: {},
    worker: {},
    password: "fixture-password-only",
    publicURL: "http://localhost:9100",
  });
  await new Promise((r) => app.listen(0, "127.0.0.1", r));
  t.after(() => new Promise((r) => app.close(r)));
  const base = `http://127.0.0.1:${app.address().port}`;
  assert.equal((await fetch(base + "/api/state")).status, 401);
  assert.equal((await fetch(base + "/api/campaigns/progress")).status, 401);
  const login = await fetch(base + "/api/login", {
    method: "POST",
    headers: { Origin: "http://localhost:9100" },
    body: JSON.stringify({ password: "fixture-password-only" }),
  });
  const cookie = login.headers.get("set-cookie").split(";")[0];
  const state = await (
    await fetch(base + "/api/state", { headers: { Cookie: cookie } })
  ).json();
  const row = state.campaigns.find((r) => r.id === c.id);
  assert.equal(row.sentMessages, 2);
  assert.equal(row.contactedContacts, 1);
  const response = await fetch(base + "/api/campaigns/progress", {
    headers: { Cookie: cookie },
  });
  assert.equal(response.status, 200);
  const progress = (await response.json()).campaigns.find((r) => r.id === c.id);
  assert.equal(progress.sentMessages, 2);
  assert.equal(progress.contactedContacts, 1);
  assert.equal(progress.config, undefined);
  assert.equal(progress.leads, undefined);
});

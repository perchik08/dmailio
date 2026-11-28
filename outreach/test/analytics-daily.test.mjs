import test from "node:test";
import assert from "node:assert/strict";
import { Store } from "../store.mjs";

test("daily analytics zero-fills UTC dates and uses actual event timestamps with campaign isolation", (t) => {
  const store = new Store(":memory:", "a".repeat(64));
  t.after(() => store.close());
  const now = Date.UTC(2026, 10, 28, 12);
  const day = 86400000;
  const box = store.saveMailbox({
    email: "fixture@example.com",
    limit: 30,
    smtp: { host: "smtp.invalid", port: 465, password: "fixture" },
    imap: { host: "imap.invalid", port: 993, password: "fixture" },
  });
  const campaign = store.saveCampaign({
    name: "Series",
    mailboxIds: [box.id],
    steps: [{ subject: "S", body: "B", delay: 0 }],
  });
  const other = store.saveCampaign({
    name: "Other",
    mailboxIds: [box.id],
    steps: [{ subject: "S", body: "B", delay: 0 }],
  });
  const insert = (kind, created, campaignId = campaign.id) =>
    store.insertMessage(
      {
        mailbox_id: box.id,
        campaign_id: campaignId,
        kind,
        recipient: "recipient@example.com",
        subject: "S",
        body: "B",
        step: 0,
      },
      created,
    );
  const sent = insert("campaign", now - 9 * day);
  store.finish(sent.id, "sent", now - 2 * day);
  store.track(sent.token, now - day);
  store.db
    .prepare("INSERT INTO events VALUES(?,?,?,?)")
    .run("fixture-click", sent.id, "click", now);
  const reply = insert("reply", now - day);
  store.db
    .prepare("UPDATE messages SET direction='in',status='received' WHERE id=?")
    .run(reply.id);
  const bounce = insert("bounce", now);
  store.db
    .prepare("UPDATE messages SET direction='in',status='received' WHERE id=?")
    .run(bounce.id);
  const failed = insert("campaign", now - day);
  store.finish(failed.id, "failed", now, "rejected");
  const excluded = insert("warmup", now);
  store.finish(excluded.id, "sent", now);
  const foreign = insert("campaign", now, other.id);
  store.finish(foreign.id, "sent", now);
  const future = insert("campaign", now + day);
  store.finish(future.id, "sent", now + day);
  const series = store.analyticsDaily(campaign.id, 7, now);
  assert.equal(series.length, 7);
  assert.equal(series[0].date, "2026-11-22");
  assert.equal(series[0].sent, 0);
  assert.equal(series[4].sent, 1); // Created outside the window, SMTP accepted inside it.
  assert.equal(series[5].opens, 1);
  assert.equal(series[5].replies, 1);
  assert.equal(series[5].errors, 1);
  assert.equal(series[6].clicks, 1);
  assert.equal(series[6].bounces, 1);
  assert.equal(
    series.reduce((sum, row) => sum + row.sent, 0),
    1,
  );
  assert.equal(
    store.analyticsDaily("", 7, now).reduce((sum, row) => sum + row.sent, 0),
    2,
  );
  assert.equal(store.analyticsDaily(campaign.id, 30, now).length, 30);
  assert.throws(() => store.analyticsDaily(campaign.id, 14, now));
});

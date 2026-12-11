import test from "node:test";
import assert from "node:assert/strict";
import { Store } from "../store.mjs";
import {
  reportRange,
  activityReport,
  activityJournal,
} from "../activity-report.mjs";
import ExcelJS from "exceljs";
import { analyticsWorkbook } from "../analytics-workbook.mjs";

test("daily analytics zero-fills UTC dates and uses actual event timestamps with campaign isolation", async (t) => {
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
  store.db
    .prepare("UPDATE messages SET parent=? WHERE id IN (?,?)")
    .run(sent.message_id, reply.id, bounce.id);
  const params = new URLSearchParams({ from: "2026-11-28", to: "2026-11-28" });
  const range = reportRange(params);
  const report = activityReport(store, campaign.id, range);
  assert.equal(report.days, 1);
  assert.equal(report.sent, 0);
  assert.equal(report.steps[0].clicks, 1);
  assert.equal(report.steps[0].bounces, 1);
  const filter = (query, period = range) =>
    activityJournal(store, campaign.id, period, new URLSearchParams(query))
      .events;
  assert.deepEqual(
    filter({ action: "click", sender: box.id, search: "RECIPIENT" }).map(
      (r) => r.id,
    ),
    [sent.id],
  );
  assert.equal(filter({ action: "sent" }).length, 0);
  assert.equal(filter({ action: "click", sender: "other" }).length, 0);
  const week = reportRange(new URLSearchParams({ days: "7" }), now);
  assert.deepEqual(
    filter({ action: "delivered" }, week).map((r) => r.id),
    [sent.id],
  );
  assert.equal(filter({ action: "no_open" }, week).length, 0);
  for (const to of ["2026-11-27", "2026-11-31", ""]) {
    assert.throws(() =>
      reportRange(new URLSearchParams({ from: "2026-11-28", to })),
    );
  }
  const { steps } = store.analytics(campaign.id);
  assert.deepEqual(
    { ...steps[0] },
    { step: 1, sent: 2, opens: 1, clicks: 1, replies: 1, bounces: 1 },
  );
  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.load(
    await analyticsWorkbook({ daily: series, steps }, campaign.name),
  );
  const dates = workbook.getWorksheet("По дням");
  assert.equal(dates.rowCount, 8);
  assert.deepEqual(dates.getRow(8).values.slice(1), [
    new Date("2026-11-28T00:00:00Z"),
    0,
    0,
    0,
    1,
    1,
    0,
  ]);
  assert.deepEqual(
    workbook.getWorksheet("Результаты шагов").getRow(2).values.slice(1),
    ["Письмо 1", 2, 1, 1, 1, 1],
  );
});

import ExcelJS from "exceljs";
import { requireValue } from "./core.mjs";
import { mailboxDetails } from "./system-health.mjs";

import { timezoneFormatter } from "./telegram-settings.mjs";

// First instant of a local date, including zones where midnight is skipped.
function localBoundary(utc, formatter) {
  const target = date(utc);
  let lo = utc - 86400000,
    hi = utc + 86400000;
  while (lo < hi) {
    const mid = Math.floor((lo + hi) / 2);
    if (formatter.format(mid) < target) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}
export function overviewRange(store, params, range, now = Date.now()) {
  const tz = params.has("tz") ? timezoneFormatter(params.get("tz")) : null;
  const campaign = params.get("campaign");
  if (campaign && params.get("scope") === "all") {
    const { first } = store.db
      .prepare(
        "SELECT min(coalesce(sent,created)) first FROM messages WHERE campaign_id=? AND direction='out' AND kind='campaign' AND status='sent' AND coalesce(sent,created)<=?",
      )
      .get(campaign, now);
    const since = first ?? now;
    const from = tz ? tz.format(since) : date(since);
    const to = tz ? tz.format(now) : date(now);
    return {
      since,
      until: now + 1,
      from,
      to,
      timezone: params.get("tz") || "UTC",
      days: (Date.parse(to) - Date.parse(from)) / 86400000 + 1,
    };
  }
  if (!tz || !params.has("from")) return range;
  return {
    ...range,
    since: localBoundary(range.since, tz),
    until: localBoundary(range.until, tz),
    timezone: params.get("tz"),
    from: params.get("from"),
    to: params.get("to"),
  };
}

const labels = {
  new: "Новый",
  interested: "Интересно",
  call: "Созвон",
  later: "Позже",
  closed: "Закрыто",
  not_interested: "Не интересно",
  auto: "Автоответ",
};
const warm = (status) => status === "interested" || status === "call";
const date = (time) => new Date(time).toISOString().slice(0, 10);

// Count each send once, even if its provider returns several delivery notices.
const cohort = `WITH cohort AS (
 SELECT s.message_id,s.mailbox_id,s.campaign_id,s.lead_id,coalesce(s.sent,s.created) sent_at,
   EXISTS(SELECT 1 FROM messages b WHERE b.direction='in' AND b.kind='bounce'
     AND b.mailbox_id=s.mailbox_id AND b.parent=s.message_id) bounced
 FROM messages s
 WHERE s.kind='campaign' AND s.direction='out' AND s.status='sent'
   AND s.campaign_id IS NOT NULL AND ($campaign='' OR s.campaign_id=$campaign)
   AND coalesce(s.sent,s.created)>=$since AND coalesce(s.sent,s.created)<$until
) `;

// Outcomes follow the selected sends, including replies received after the window.
// Only fall back to the campaign lead when there is no explicit parent.
const cohortReplies = `${cohort}, replies AS (
 SELECT m.id,m.created,m.mailbox_id,s.lead_id lead,m.rowid seq
 FROM cohort s JOIN messages m ON m.mailbox_id=s.mailbox_id AND m.parent=s.message_id
 WHERE NOT s.bounced AND m.direction='in' AND m.kind='reply'
 UNION ALL
 SELECT m.id,m.created,m.mailbox_id,m.lead_id,m.rowid
 FROM messages m WHERE m.direction='in' AND m.kind='reply' AND coalesce(m.parent,'')=''
   AND EXISTS(SELECT 1 FROM cohort s WHERE NOT s.bounced AND s.lead_id=m.lead_id
     AND s.mailbox_id=m.mailbox_id AND s.campaign_id=m.campaign_id AND s.sent_at<=m.created)
)`;

// Exports still select by reply date, independently of the send date.
const exportReplies = `WITH replies AS (
 SELECT m.id,m.created,m.mailbox_id,coalesce(m.lead_id,p.lead_id) lead,m.rowid seq
 FROM messages m LEFT JOIN messages p ON p.mailbox_id=m.mailbox_id AND p.message_id=m.parent AND p.direction='out' AND p.kind='campaign'
 WHERE m.direction='in' AND m.kind='reply' AND m.created >= $since AND m.created < $until
 AND ($campaign='' OR coalesce(m.campaign_id,p.campaign_id)=$campaign))`;

function* responders(store, args, details = false) {
  const rows = store.db
    .prepare(
      `${details ? exportReplies : cohortReplies}, ranked AS (
 SELECT *,row_number() OVER(PARTITION BY lead ORDER BY created DESC,seq DESC) position
 FROM replies)
 SELECT r.*,l.campaign_id,t.status,f.id inboxId
 ${details ? ",l.email,l.fields,m.subject,m.body,c.name,b.email mailbox" : ""}
 FROM ranked r JOIN leads l ON l.id=r.lead
 LEFT JOIN thread_status t ON t.lead_id=l.id
 LEFT JOIN (SELECT legacy_id,min(id) id FROM full_inbox_messages WHERE legacy_id IS NOT NULL GROUP BY legacy_id) f ON f.legacy_id=r.id
 ${details ? "JOIN messages m ON m.id=r.id JOIN campaigns c ON c.id=l.campaign_id JOIN mailboxes b ON b.id=r.mailbox_id" : ""}
 WHERE r.position=1 ORDER BY r.created DESC,r.id`,
    )
    .iterate(args);
  const inbox = store.fullInbox;
  const index = inbox.chatIndex();
  for (const row of rows) {
    const thread = index.byId.get(row.inboxId || row.id);
    row.status = thread
      ? inbox.chatSummary(thread).status
      : row.status || "new";
    if (details)
      row.note = inbox.noteFields([
        ...(thread || []),
        { id: row.id },
        { id: row.lead },
      ]).note;
    yield row;
  }
}

const counts = () => ({ sent: 0, bounced: 0, replied: 0, warm: 0 });
const rate = (count, base) =>
  base ? Math.round((count / base) * 1000) / 10 : 0;
function metrics(row, includeWarm = true) {
  const { sent, bounced, replied, warm } = row;
  const delivered = Math.max(0, sent - bounced);
  return {
    ...row,
    delivered,
    bounceRate: rate(bounced, sent),
    replyRate: rate(replied, delivered || sent),
    ...(includeWarm ? { warmRate: rate(warm, delivered || sent) } : {}),
  };
}

export function analyticsOverview(store, args, days, period = {}) {
  const funnel = {
    ...counts(),
    interested: 0,
    call: 0,
    later: 0,
    closed: 0,
    notInterested: 0,
  };
  const campaigns = new Map(
    store.db
      .prepare("SELECT id,name,status FROM campaigns")
      .all()
      .map((c) => [c.id, { ...c, ...counts() }]),
  );
  const boxes = new Map(
    mailboxDetails(store).map(
      ({
        id,
        email,
        enabled,
        verified,
        blocked,
        blockedReason,
        pausedUntil,
      }) => [
        id,
        {
          id,
          email,
          enabled,
          verified,
          blocked,
          blockedReason,
          pausedUntil,
          ...counts(),
        },
      ],
    ),
  );
  const groups = (row) => [
    funnel,
    campaigns.get(row.campaign_id),
    boxes.get(row.mailbox_id),
  ];
  const events = store.db
    .prepare(
      `${cohort} SELECT campaign_id,mailbox_id,count(*) sent,sum(bounced) bounced
 FROM cohort
 GROUP BY campaign_id,mailbox_id`,
    )
    .all(args);
  for (const row of events)
    for (const group of groups(row)) {
      group.sent += row.sent;
      group.bounced += row.bounced;
    }
  for (const row of responders(store, args)) {
    for (const group of groups(row)) {
      group.replied++;
      if (warm(row.status)) group.warm++;
    }
    const key = row.status === "not_interested" ? "notInterested" : row.status;
    if (
      ["interested", "call", "later", "closed", "notInterested"].includes(key)
    )
      funnel[key]++;
  }
  const active = (r) => r.sent || r.replied || r.bounced;
  return {
    from: period.from ?? date(args.since),
    to: period.to ?? date(args.until - 1),
    days,
    campaign: args.campaign,
    funnel: metrics(funnel),
    byCampaign: [...campaigns.values()]
      .filter(active)
      .map((r) => metrics(r))
      .sort(
        (a, b) =>
          b.sent - a.sent ||
          b.replied - a.replied ||
          a.name.localeCompare(b.name, "ru"),
      ),
    byMailbox: [...boxes.values()]
      .filter(active)
      .map((r) => metrics(r, false))
      .sort((a, b) => b.sent - a.sent || a.email.localeCompare(b.email)),
  };
}

function csvCell(value) {
  const safe = String(value).replace(/^([\s\u0000-\u001f]*[=+@-])/, "'$1");
  return '"' + safe.replaceAll('"', '""') + '"';
}

export async function exportResponders(store, args, status, ext) {
  requireValue(
    [
      "all",
      "warm",
      "interested",
      "call",
      "later",
      "closed",
      "not_interested",
    ].includes(status),
    "Некорректный статус",
  );
  const rows = [
    [
      "Email",
      "Имя",
      "Компания",
      "Кампания",
      "Ящик",
      "Статус",
      "Заметка",
      "Дата ответа",
      "Тема",
      "Фрагмент ответа",
    ],
  ];
  for (const r of responders(store, args, true)) {
    if (
      status !== "all" &&
      (status === "warm" ? !warm(r.status) : r.status !== status)
    )
      continue;
    const f = JSON.parse(r.fields);
    rows.push([
      r.email,
      String(f.firstName || f.name || f.Имя || ""),
      String(f.company || f.Компания || ""),
      r.name,
      r.mailbox,
      labels[r.status] || labels.new,
      r.note,
      new Date(r.created).toISOString().slice(0, 16).replace("T", " "),
      r.subject,
      r.body.replace(/\s+/g, " ").trim().slice(0, 300),
    ]);
  }
  if (ext === "csv")
    return (
      "\uFEFF" + rows.map((row) => row.map(csvCell).join(",")).join("\r\n")
    );
  const book = new ExcelJS.Workbook();
  const sheet = book.addWorksheet("Ответившие", {
    views: [{ state: "frozen", ySplit: 1 }],
  });
  sheet.addRows(rows);
  sheet.getRow(1).font = { bold: true };
  sheet.columns.forEach((column, i) => {
    column.width = [32, 20, 25, 28, 32, 18, 45, 22, 40, 65][i];
  });
  sheet.autoFilter = "A1:J1";
  return book.xlsx.writeBuffer();
}

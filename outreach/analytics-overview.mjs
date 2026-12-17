import ExcelJS from "exceljs";
import { requireValue } from "./core.mjs";
import { mailboxDetails } from "./system-health.mjs";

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

// Use the last reply in the window for attribution, but the current conversation label.
function* responders(store, args, details = false) {
  const rows = store.db
    .prepare(
      `WITH ranked AS (
 SELECT m.id,m.created,m.mailbox_id,coalesce(m.lead_id,p.lead_id) lead,
 row_number() OVER(PARTITION BY coalesce(m.lead_id,p.lead_id) ORDER BY m.created DESC,m.rowid DESC) position
 FROM messages m LEFT JOIN messages p ON p.mailbox_id=m.mailbox_id AND p.message_id=m.parent AND p.direction='out' AND p.kind='campaign'
 WHERE m.direction='in' AND m.kind='reply' AND m.created >= $since AND m.created < $until
 AND ($campaign='' OR coalesce(m.campaign_id,p.campaign_id)=$campaign))
 SELECT r.*,l.campaign_id,t.status,f.id inboxId
 ${details ? ",l.email,l.fields,m.subject,m.body,c.name,b.email mailbox" : ""}
 FROM ranked r JOIN leads l ON l.id=r.lead
 LEFT JOIN thread_status t ON t.lead_id=l.id
 LEFT JOIN full_inbox_messages f ON f.legacy_id=r.id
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

export function analyticsOverview(store, args, days) {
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
      ({ id, email, enabled, verified, blocked, blockedReason }) => [
        id,
        { id, email, enabled, verified, blocked, blockedReason, ...counts() },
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
      `SELECT campaign_id,mailbox_id,sum(direction='out') sent,sum(direction='in') bounced
 FROM messages WHERE campaign_id IS NOT NULL AND ($campaign='' OR campaign_id=$campaign)
 AND ((kind='campaign' AND direction='out' AND status='sent' AND coalesce(sent,created)>=$since AND coalesce(sent,created)<$until)
 OR (kind='bounce' AND direction='in' AND created>=$since AND created<$until))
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
    from: date(args.since),
    to: date(args.until - 1),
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

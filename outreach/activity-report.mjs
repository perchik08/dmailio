import { requireValue } from "./core.mjs";

const day = 86400000;
const isoDay = (time) => new Date(time).toISOString().slice(0, 10);

export function reportRange(params, now = Date.now()) {
  if (!params.has("from") && !params.has("to")) {
    const days = Number(params.get("days") || 30);
    requireValue(
      [7, 30].includes(days),
      "Выберите неделю, месяц или диапазон дат",
    );
    const until = (Math.floor(now / day) + 1) * day;
    return { since: until - days * day, until, days };
  }
  const parse = (key) => {
    const value = params.get(key) || "";
    const time = Date.parse(value + "T00:00:00Z");
    requireValue(
      /^\d{4}-\d\d-\d\d$/.test(value) &&
        Number.isFinite(time) &&
        isoDay(time) === value,
      "Укажите обе даты диапазона",
    );
    return time;
  };
  const since = parse("from");
  const until = parse("to") + day;
  const days = (until - since) / day;
  requireValue(days >= 1, "Конечная дата должна быть не раньше начальной");
  requireValue(days <= 3660, "Выберите период до десяти лет");
  return { since, until, days };
}

// Keep timestamps on the observation itself so a reply today to an older send
// belongs to today's report. A tracking record is unique per message and kind.
const activity = `WITH observations AS (
  SELECT m.id, m.campaign_id, m.mailbox_id, m.lead_id, m.step, m.recipient,
    m.kind, m.message_id, m.subject, m.error,
    CASE WHEN m.direction='out' AND m.status='sent' THEN coalesce(m.sent,m.created) ELSE m.created END AS time,
    CASE WHEN m.direction='in' THEN m.kind ELSE m.status END AS action,
    m.parent, m.direction
  FROM messages m
  WHERE m.campaign_id IS NOT NULL AND ($campaign='' OR m.campaign_id=$campaign)
    AND m.kind NOT IN ('warmup','marketing','marketing_test')
    AND (time >= $since AND time < $until)
  UNION ALL
  SELECT m.id,m.campaign_id,m.mailbox_id,m.lead_id,m.step,m.recipient,m.kind,
    m.message_id,m.subject,'',e.created,e.kind,m.parent,m.direction
  FROM events e JOIN messages m ON m.id=e.message_id
  WHERE m.kind='campaign' AND m.campaign_id IS NOT NULL AND ($campaign='' OR m.campaign_id=$campaign)
    AND e.kind IN ('open','click') AND e.created >= $since AND e.created < $until
), activity AS (
  SELECT o.*,coalesce(l.email,p.recipient,o.recipient) AS contact,
    json_extract(l.fields,'$.name') AS name, b.email AS sender,
    CASE WHEN o.direction='in' THEN p.step WHEN o.kind='campaign' THEN o.step END AS sequence_step
  FROM observations o JOIN mailboxes b ON b.id=o.mailbox_id
  LEFT JOIN leads l ON l.id=o.lead_id
  LEFT JOIN messages p ON o.direction='in' AND p.message_id=o.parent AND p.mailbox_id=o.mailbox_id AND p.direction='out' AND p.kind='campaign'
)`;
const metrics = `sum(action='sent') AS sent,sum(action='open') AS opens,
  sum(action='reply' AND direction='in') AS replies,sum(action='click') AS clicks,
  sum(action='bounce') AS bounces,sum(action='failed') AS errors`;
const bindings = (campaign, { since, until }) => ({ campaign, since, until });

export function activityReport(store, campaign, range) {
  const args = bindings(campaign, range);
  const query = (select) => store.db.prepare(activity + select);
  const summary =
    query(`SELECT count(DISTINCT CASE WHEN action='sent' THEN contact END) AS contacted,
    count(DISTINCT CASE WHEN action='reply' AND direction='in' THEN contact END) AS replies,
    count(*) FILTER (WHERE action='unknown') AS uncertain FROM activity`).get(
      args,
    );
  const timezone = range.timezone || "UTC";
  const local = timezone !== "UTC";
  const dateExpression = local
    ? "report_day(time,$timezone)"
    : "strftime('%Y-%m-%d',time/1000,'unixepoch')";
  const groups = query(`SELECT ${dateExpression} AS date,${metrics}
    FROM activity GROUP BY date`).all(local ? { ...args, timezone } : args);
  const dates = new Map(groups.map((row) => [row.date, row]));
  // Advance calendar labels independently of 23- or 25-hour local days.
  const firstDay = range.from ? Date.parse(range.from) : range.since;
  const daily = Array.from({ length: range.days }, (_, i) => {
    const date = isoDay(firstDay + i * day);
    return (
      dates.get(date) || {
        date,
        sent: 0,
        opens: 0,
        replies: 0,
        clicks: 0,
        bounces: 0,
        errors: 0,
      }
    );
  });
  const steps = query(`SELECT sequence_step+1 AS step,${metrics} FROM activity
    WHERE sequence_step IS NOT NULL GROUP BY sequence_step ORDER BY sequence_step`).all(
    args,
  );
  const senders = query(
    "SELECT DISTINCT mailbox_id AS id,sender AS email FROM activity ORDER BY sender",
  ).all(args);
  const total = (metric) => daily.reduce((sum, row) => sum + row[metric], 0);
  return {
    ...summary,
    campaign,
    from: daily[0].date,
    to: daily.at(-1).date,
    days: range.days,
    timezone,
    daily,
    steps,
    senders,
    sent: total("sent"),
    opens: total("opens"),
    bounces: total("bounces"),
  };
}

export function activityJournal(store, campaign, range, params) {
  const action = params.get("action") || "";
  const page = Number(params.get("page") || 1);
  requireValue(
    Number.isSafeInteger(page) && page >= 1 && page <= 10000000,
    "Некорректная страница",
  );
  const terms = [
    "($sender='' OR mailbox_id=$sender)",
    "($search='' OR instr(lower(contact),$search) OR instr(report_lower(name),$search))",
  ];
  const args = {
    ...bindings(campaign, range),
    sender: params.get("sender") || "",
    search: (params.get("search") || "").trim().toLowerCase(),
    offset: (page - 1) * 50,
  };
  const hasReply = `EXISTS(SELECT 1 FROM messages r WHERE r.parent=a.message_id AND r.mailbox_id=a.mailbox_id AND r.direction='in' AND r.kind='reply' AND r.created < $until)`;
  const hasOpen = `EXISTS(SELECT 1 FROM events e WHERE e.message_id=a.id AND e.kind='open' AND e.created < $until)`;
  if (action === "no_open") terms.push("action='sent' AND NOT " + hasOpen);
  else if (action === "delivered") terms.push("action='sent' AND " + hasReply);
  else if (action) {
    requireValue(
      [
        "sent",
        "open",
        "reply",
        "click",
        "bounce",
        "failed",
        "unknown",
        "auto",
      ].includes(action),
      "Неизвестное действие",
    );
    terms.push("action=$action");
    args.action = action;
  }
  const rows = store.db
    .prepare(
      activity +
        ` SELECT id,time,action,contact,sender,subject,error,kind,
    sequence_step+1 AS step, CASE WHEN action='sent' THEN ${hasReply} END AS delivered,
    CASE WHEN action='sent' THEN ${hasOpen} END AS opened,
    CASE WHEN action='sent' THEN EXISTS(SELECT 1 FROM messages r WHERE r.parent=a.message_id
      AND r.mailbox_id=a.mailbox_id AND r.direction='in' AND r.kind='bounce' AND r.created < $until) END AS bounced
    FROM activity a WHERE ${terms.join(" AND ")} ORDER BY time DESC,id DESC,action LIMIT 51 OFFSET $offset`,
    )
    .all(args);
  return {
    page,
    more: rows.length > 50,
    events: rows.slice(0, 50).map((row) => ({
      ...row,
      delivery:
        row.kind === "campaign" &&
        ["sent", "failed", "unknown"].includes(row.action)
          ? store.campaignDelivery.get(row.id)
          : null,
    })),
  };
}

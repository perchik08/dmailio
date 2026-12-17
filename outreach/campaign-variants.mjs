import { requireValue } from "./core.mjs";
import { contentFormat } from "./content.mjs";

export function activeVariants(step) {
  return step?.variants?.filter((v) => v.enabled !== false) ?? [];
}

export function previewVariant(step, variantId) {
  if (variantId == null || (typeof variantId === "string" && !variantId.trim()))
    return activeVariants(step)[0];
  const variant = step?.variants?.find((v) => v.id === variantId);
  if (!variant)
    throw Object.assign(new Error("Вариант не найден"), { status: 404 });
  return variant;
}

export function withVariant(step, { subject, body, format }) {
  return { ...step, subject, body, format };
}

export function normalizeVariants(step) {
  const input = step?.variants;
  if (input === undefined || (Array.isArray(input) && !input.length))
    return step;
  requireValue(
    Array.isArray(input) && input.length >= 2 && input.length <= 4,
    "В шаге должно быть от 2 до 4 вариантов",
  );
  const ids = ["A", "B", "C", "D"];
  const requested = input.map((v) =>
    String(v?.id ?? "")
      .trim()
      .toUpperCase(),
  );
  const spare = ids.filter((id) => !requested.includes(id));
  const variants = input.map((v, i) => {
    const id =
      ids.includes(requested[i]) && requested.indexOf(requested[i]) === i
        ? requested[i]
        : spare.shift();
    requireValue(
      typeof v?.body === "string" && v.body.length <= 100000,
      "Заполните текст письма",
    );
    requireValue(
      typeof v.subject === "string" &&
        v.subject.length <= 998 &&
        !/[\r\n]/.test(v.subject),
      "Некорректная тема",
    );
    return {
      id,
      label: String(v.label ?? "").trim() || "Вариант " + id,
      subject: v.subject,
      body: v.body,
      format: contentFormat(v.format ?? step.format),
      enabled: v.enabled !== false,
    };
  });
  const first = variants.find((v) => v.enabled);
  requireValue(first, "В шаге должен оставаться хотя бы один активный вариант");
  return withVariant({ ...step, variants }, first);
}

export function abStats(db, campaign) {
  const steps = [];
  if (!campaign.steps.some((step) => step.variants?.length)) return { steps };
  const rows = db
    .prepare(
      `WITH feedback AS MATERIALIZED (
         SELECT r.kind, coalesce(p.id, fallback.id) AS target
         FROM messages r
         LEFT JOIN messages p ON p.mailbox_id=r.mailbox_id AND p.message_id=r.parent AND p.direction='out'
         -- automatic_step guarantees at most one campaign message per lead and step.
         LEFT JOIN messages fallback ON p.id IS NULL AND fallback.lead_id=r.lead_id
           AND fallback.step=r.step AND fallback.kind='campaign' AND fallback.direction='out'
           AND coalesce(fallback.sent,fallback.created)<=r.created
         WHERE r.campaign_id=? AND r.direction='in' AND r.kind IN ('reply','bounce')
       )
       SELECT m.step,m.variant_id,
         count(DISTINCT m.id) FILTER(WHERE m.status='sent') sent,
         count(DISTINCT m.id) FILTER(WHERE m.status='bounced' OR e.kind='bounce' OR f.kind='bounce') bounced,
         count(DISTINCT m.id) FILTER(WHERE m.status='sent' AND e.kind='open') opens,
         count(DISTINCT m.id) FILTER(WHERE m.status='sent' AND e.kind='click') clicks,
         count(DISTINCT m.lead_id) FILTER(WHERE m.status='sent' AND f.kind='reply') replies
       FROM messages m
       LEFT JOIN events e ON e.message_id=m.id
       LEFT JOIN feedback f ON f.target=m.id
       WHERE m.campaign_id=? AND m.direction='out' AND m.kind='campaign'
         AND m.status IN ('sent','bounced') AND m.variant_id!=''
       GROUP BY m.step,m.variant_id`,
    )
    .all(campaign.id, campaign.id);
  for (const [step, s] of campaign.steps.entries()) {
    if (!s.variants?.length) continue;
    const variants = s.variants.map(({ id, label, subject, enabled }) => {
      const {
        sent = 0,
        bounced = 0,
        opens = 0,
        clicks = 0,
        replies = 0,
      } = rows.find((r) => r.step === step && r.variant_id === id) ?? {};
      const rate = (x) => (sent ? Math.round((x / sent) * 1000) / 10 : 0);
      return {
        id,
        label,
        subject,
        enabled,
        sent,
        bounced,
        opens,
        clicks,
        replies,
        openRate: rate(opens),
        replyRate: rate(replies),
        isWinner: false,
      };
    });
    const candidates = variants.filter((v) => v.sent >= 5);
    if (candidates.length >= 2)
      for (const v of candidates)
        v.isWinner =
          v.replies > 0 &&
          candidates.every(
            (other) => other === v || v.replyRate > other.replyRate,
          );
    steps.push({ step, variants });
  }
  return { steps };
}

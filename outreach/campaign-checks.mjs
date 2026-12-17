import { requireValue } from "./core.mjs";
import { normalizeVariants, activeVariants } from "./campaign-variants.mjs";
import { isValidEmailSyntax } from "./deliverability.mjs";

const roles = new Set(
  "info sales support admin administrator hello office hr noreply no-reply billing contact marketing team press abuse postmaster webmaster jobs help feedback mail secretariat".split(
    " ",
  ),
);
const mxFlags = {
  missing: ["no_mx", "noMx", "Домен не принимает почту (нет MX/A)"],
  null_mx: ["null_mx", "nullMx", "Домен не принимает почту (Null MX)"],
  implicit: ["implicit_mx", "implicitMx", "Нет MX, используется адрес домена"],
  unavailable: ["dns_unavailable", "dnsUnavailable", "DNS временно недоступен"],
};
export async function leadsHealth(store, id, checkedDns, scorer) {
  store.campaignConfig(id);
  const leads = store.db
    .prepare("SELECT id,email FROM leads WHERE campaign_id=? ORDER BY rowid")
    .all(id);
  const domains = new Set();
  for (const lead of leads) {
    lead.domain = lead.email.split("@")[1]?.toLowerCase() || "";
    lead.valid = isValidEmailSyntax(lead.email);
    if (checkedDns && lead.valid) domains.add(lead.domain);
  }
  const queue = [...domains].slice(0, 50),
    results = new Map();
  async function worker() {
    while (queue.length) {
      const domain = queue.shift();
      const { status } = await scorer.getRecipientMx(domain, Date.now(), 1200);
      results.set(domain, mxFlags[status]);
    }
  }
  await Promise.all(Array.from({ length: Math.min(5, queue.length) }, worker));
  const counts = {
    healthy: 0,
    suppressed: 0,
    role: 0,
    noMx: 0,
    nullMx: 0,
    implicitMx: 0,
    dnsUnavailable: 0,
  };
  const critical = [],
    warnings = [];
  for (const { id: leadId, email, domain, valid } of leads) {
    const flags = [],
      details = [];
    function flag(code, key, detail) {
      flags.push(code);
      details.push(detail);
      if (key) counts[key]++;
    }
    if (!valid) flag("invalid", null, "Некорректный email");
    const block = store.checkSuppression(email);
    if (block)
      flag(
        "suppressed",
        "suppressed",
        block.scope === "domain"
          ? "Домен " + block.entry + " в стоп-листе"
          : "Адрес в стоп-листе",
      );
    if (roles.has(email.split("@")[0].toLowerCase()))
      flag("role", "role", "Ролевой адрес");
    if (results.get(domain)) flag(...results.get(domain));
    if (!flags.length) {
      counts.healthy++;
      continue;
    }
    const severe = flags.some((f) =>
      ["invalid", "suppressed", "no_mx", "null_mx"].includes(f),
    );
    const bucket = severe ? critical : warnings;
    if (bucket.length < 200)
      bucket.push({
        leadId,
        email,
        domain,
        flags,
        severity: severe ? "critical" : "warn",
        detail: details.join("; "),
      });
  }
  return {
    total: leads.length,
    checkedDns,
    checkedDomains: results.size,
    truncatedDomains: domains.size > results.size,
    counts,
    issues: [...critical, ...warnings].slice(0, 200),
  };
}

function factor({ id: code, title: label, detail, severity, delta }) {
  return { code, label, detail, severity, delta };
}
export async function campaignScore(store, id, input, scorer) {
  const saved = store.campaignConfig(id);
  const {
    steps: rawSteps = saved.steps,
    mailboxes = saved.mailboxIds,
    sampleLeadId,
  } = input;
  requireValue(
    Array.isArray(rawSteps) && rawSteps.length <= 20,
    "Проверьте шаги цепочки",
  );
  const steps = rawSteps.map(normalizeVariants);
  requireValue(
    steps.every(
      (s) =>
        typeof s?.body === "string" &&
        s.body.length <= 100000 &&
        typeof (s.subject ?? "") === "string" &&
        (s.subject ?? "").length <= 998,
    ),
    "Проверьте шаги цепочки",
  );
  requireValue(
    Array.isArray(mailboxes) &&
      mailboxes.every((m) => typeof m === "string" && m.trim()),
    "Проверьте ящики",
  );
  const campaign = { ...saved, steps };
  const lead = store.db
    .prepare(
      "SELECT email,fields FROM leads WHERE campaign_id=? AND (? IS NULL OR id=?) ORDER BY rowid LIMIT 1",
    )
    .get(id, sampleLeadId ?? null, sampleLeadId ?? null);
  requireValue(!sampleLeadId || lead, "Контакт не найден в кампании");
  const sample = lead
    ? { ...lead, fields: JSON.parse(lead.fields) }
    : { email: "", fields: {} };
  const senders = [],
    global = new Map(),
    reports = [];
  const ids = [...new Set(mailboxes)];
  const boxes = new Map(store.mailboxOverview().map((m) => [m.id, m]));
  const now = Date.now();
  for (const mailboxId of ids.length ? ids : [""]) {
    const mailbox = boxes.has(mailboxId)
      ? store.mailbox(mailboxId)
      : { email: "", name: "", signature: "" };
    for (let index = 0; index < Math.max(steps.length, 1); index++) {
      const variants = activeVariants(steps[index]);
      for (const variant of variants.length ? variants : [undefined]) {
        let mail = {},
          failure;
        if (steps.length) {
          try {
            mail = store.compose(
              campaign,
              sample,
              mailbox,
              index,
              false,
              undefined,
              variant,
            );
          } catch (error) {
            failure = {
              code: "render",
              label: "Ошибка подстановки",
              detail: error.message,
              severity: "error",
              delta: 0,
            };
          }
        }
        const result = await scorer(
          store,
          {
            mailboxId,
            to: lead && steps.length ? [lead.email] : [],
            subject: mail.subject,
            body: mail.html || mail.plainText,
            format: mail.html ? "html" : "plain",
          },
          now,
        );
        const senderFactors = result.factors.filter(
          (f) => f.group === "sender",
        );
        if (!index && mailboxId && variant === variants[0]) {
          const issues = senderFactors
            .filter(
              (f) => ["warn", "error"].includes(f.severity) || f.delta < 0,
            )
            .map((f) => f.title);
          senders.push({
            id: mailboxId,
            email: mailbox.email,
            ok: !issues.length,
            issues,
          });
        }
        if (!steps.length) continue;
        for (const f of result.factors.filter((f) => f.group !== "content"))
          global.set(f.id, factor(f));
        const factors = result.factors
          .filter((f) => f.group === "content")
          .map(factor);
        if (failure) factors.unshift(failure);
        if (variant)
          for (const f of factors)
            f.label = "Вариант " + variant.id + ": " + f.label;
        const report = {
          index,
          subject:
            mail.subject ?? variant?.subject ?? steps[index].subject ?? "",
          score: failure ? 0 : (result.score ?? 0),
          level: failure ? "low" : result.level,
          factors,
        };
        if (variant) {
          const list = reports[index]?.variants ?? [];
          const existing = list.find((v) => v.id === variant.id);
          const { subject, score, level } = report;
          if (!existing)
            list.push({
              id: variant.id,
              label: variant.label,
              subject,
              score,
              level,
              factors,
            });
          else if (existing.score > score)
            Object.assign(existing, { subject, score, level, factors });
          report.variants = list;
        }
        if (!reports[index] || reports[index].score > report.score)
          reports[index] = report;
      }
    }
  }
  for (const report of reports)
    if (report.variants)
      report.factors = report.variants.flatMap((v) => v.factors);
  if (!steps.length)
    return {
      ready: false,
      score: null,
      level: "idle",
      summary: "Добавьте хотя бы одно письмо в цепочку",
      senders,
      steps: [],
      factors: [],
    };
  const { score, level } = reports.reduce((a, b) =>
    a.score <= b.score ? a : b,
  );
  const ready =
    !!ids.length &&
    reports.every((r) => !r.factors.some((f) => f.code === "render"));
  return {
    ready,
    score,
    level,
    summary: !ids.length
      ? "Выберите ящик отправителя"
      : ready && level === "high"
        ? "Цепочка выглядит безопасно для отправки"
        : "Проверьте замечания перед отправкой",
    senders,
    steps: reports,
    factors: [...global.values()],
  };
}

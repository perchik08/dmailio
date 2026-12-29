import { analyzeMessageContent } from "../deliverability.mjs";
import { parseDsn } from "./dsn-parser.mjs";
import { analyzeHeaders, organizationalDomain } from "./header-analyzer.mjs";

const PROVIDER_LABELS = {
  google: "Google / Gmail",
  microsoft: "Microsoft 365 / Outlook",
  yandex: "Яндекс",
  mailru: "Mail.ru",
  other: "Почтовый сервер получателя",
};

function hostOf(url) {
  try {
    return new URL(String(url || "")).hostname.toLowerCase();
  } catch {
    return "";
  }
}

const senderDomainOf = (value) =>
  String(value || "")
    .trim()
    .split("@")
    .at(-1)
    .toLowerCase();

const contentFixes = {
  empty_subject: "Кратко укажите в теме цель письма.",
  short_subject: "Уточните в теме проект или вопрос для адресата.",
  subject_caps: "Оставьте заглавные буквы в именах и аббревиатурах.",
  subject_punctuation: "Оставьте один знак в конце предложения.",
  link_only_body:
    "Поясните, что получатель найдёт по ссылке и зачем она ему нужна.",
  body_caps:
    "Проверьте регистр предложений и уберите выделение целых фраз заглавными буквами.",
  url_shortener: "Вставьте конечный URL без промежуточного перенаправления.",
  ip_url: "Используйте адрес сайта, совпадающий с его TLS-сертификатом.",
  too_many_links:
    "Оставьте ссылку на основной материал и удалите второстепенные переходы.",
  many_links: "Объедините материалы на одной странице.",
  http_link: "Проверьте, открывается ли страница по HTTPS, и обновите адрес.",
  spam_phrases:
    "Уберите обещания гарантированного результата и призывы к срочным действиям.",
  spam_phrase_mild: "Объясните пользу предложения для конкретного получателя.",
};

export function auditOutboundContent({
  subject = "",
  text = "",
  html = "",
  format = "plain",
  senderEmail = "",
  publicURL = "",
  trackOpens = false,
  trackClicks = false,
  kind = "campaign",
  hasListUnsubscribe = true,
} = {}) {
  const senderDomain = senderDomainOf(senderEmail);
  const htmlSlice = String(html || "").slice(0, 128000);
  const findings = [];

  // Reuse existing deterministic content checks from deliverability.mjs
  const base = analyzeMessageContent({
    subject,
    body: text,
    html: htmlSlice,
    format,
    senderDomain,
  });

  for (const factor of base.factors) {
    if (factor.id === "empty_body" && html) continue;
    if (factor.severity === "error" || factor.severity === "warn") {
      findings.push({
        code: `content_${factor.id}`,
        layer: "content",
        severity: factor.severity === "error" ? "critical" : "warning",
        confidence: "likely",
        title: factor.title,
        detail: factor.detail,
        fix: contentFixes[factor.id] || "",
      });
    }
  }

  // Tracking domain mismatch (publicURL vs sender domain)
  const trackingHost = hostOf(publicURL);
  if (
    (trackOpens || trackClicks) &&
    senderDomain &&
    trackingHost &&
    organizationalDomain(trackingHost) !== organizationalDomain(senderDomain)
  ) {
    findings.push({
      code: "tracking_domain_mismatch",
      layer: "content",
      severity: "warning",
      confidence: "likely",
      title: "Домен трекинга отличается от домена отправителя",
      detail: `Письмо отправлено с ${senderDomain}, а ссылки трекинга/открытий ведут на ${trackingHost}. Спам-фильтры часто понижают доверие к таким письмам.`,
      fix: "Отключите трекинг кликов/открытий для холодных писем или настройте собственный домен трекинга на том же домене.",
    });
  }

  // HTML structure: image-heavy / link-text spoofing check (bounded slice <= 128 KB)
  if (htmlSlice) {
    const imgCount = base.imageCount;
    const textLength = base.stats.bodyLength;
    if ((imgCount > 1 && textLength < 120) || (imgCount === 1 && !textLength)) {
      findings.push({
        code: "image_heavy_html",
        layer: "content",
        severity: "warning",
        confidence: "likely",
        title: "В письме много картинок и слишком мало текста",
        detail: `Количество изображений — ${imgCount}. Длина текста — ${textLength} симв. Фильтрам трудно оценить содержание изображений.`,
        fix: "Добавьте осмысленный текст (от 150–250 символов) и уберите лишние изображения.",
      });
    }

    // Mismatched visible URL vs href (phishing trigger)
    let mismatchFound = false;
    for (const match of htmlSlice.matchAll(
      /<a\b[^>]*href=["'](https?:\/\/[^"']+)["'][^>]*>([^<]{4,200})<\/a>/gi,
    )) {
      const hrefHost = hostOf(match[1]);
      const visible = match[2].trim();
      if (/^https?:\/\//i.test(visible)) {
        const visibleHost = hostOf(visible);
        if (
          hrefHost &&
          visibleHost &&
          organizationalDomain(hrefHost) !== organizationalDomain(visibleHost)
        ) {
          mismatchFound = true;
          break;
        }
      }
    }
    if (mismatchFound) {
      findings.push({
        code: "link_href_mismatch",
        layer: "content",
        severity: "critical",
        confidence: "likely",
        title: "Видимый текст ссылки не совпадает с адресом перехода",
        detail:
          "Когда в тексте указан один домен, а ссылка ведёт на другой, фильтры считают письмо фишинговым.",
        fix: "Замените текст ссылки на обычную фразу или убедитесь, что видимый URL совпадает с целевым адресом.",
      });
    }
  }

  if (kind === "campaign" && !hasListUnsubscribe) {
    findings.push({
      code: "missing_list_unsubscribe",
      layer: "headers",
      severity: "warning",
      confidence: "likely",
      title: "Отсутствует заголовок List-Unsubscribe",
      detail:
        "Gmail, Yahoo и Outlook требуют заголовок быстрой отписки для массовых рассылок.",
      fix: "Убедитесь, что для кампании включена генерация List-Unsubscribe с HTTPS URL.",
    });
  }

  return findings;
}

export function analyzeDsnIncident({
  deliveryStatus = "",
  text = "",
  subject = "",
  smtpError = "",
  recipient = "",
  source = "dsn_bounce",
} = {}) {
  const dsn = parseDsn({ deliveryStatus, text, subject, smtpError, recipient });
  const providerLabel = PROVIDER_LABELS[dsn.provider] || PROVIDER_LABELS.other;
  const targetEmail =
    source === "smtp_reject"
      ? recipient
      : dsn.finalRecipient || recipient || "";
  const findings = [];

  if (dsn.category === "rbl_block") {
    findings.push({
      code: "rbl_listed",
      layer: "reputation",
      severity: "critical",
      confidence: "confirmed",
      title:
        `IP отправителя ${dsn.senderIp || ""} находится в чёрном списке ${dsn.rblName}`.trim(),
      detail: `${providerLabel} отклонил письмо (${[dsn.smtpCode, dsn.enhancedStatus].filter(Boolean).join(" ") || "550 5.7.1"})${dsn.remoteMta ? ` на сервере ${dsn.remoteMta}` : ""}. Адрес получателя ${targetEmail || ""} при этом валиден и НЕ внесён в чёрный список.`,
      fix: dsn.senderIp
        ? `Проверьте IP ${dsn.senderIp} в ${dsn.rblName} и подайте запрос на делистинг, либо смените исходящий SMTP/IP${dsn.reportingMta ? ` (${dsn.reportingMta})` : ""}.`
        : `Проверьте репутацию исходящего IP в ${dsn.rblName} или обратитесь к почтовому провайдеру.`,
      url: dsn.delistUrl || "",
    });
  } else if (dsn.category === "auth_fail") {
    findings.push({
      code: "dsn_auth_fail",
      layer: "auth",
      severity: "critical",
      confidence: "confirmed",
      title: `Ошибка проверки ${dsn.authIssue || "SPF/DKIM/DMARC"} на сервере получателя`,
      detail: `${providerLabel} отклонил письмо с кодом ${[dsn.smtpCode, dsn.enhancedStatus].filter(Boolean).join(" ")}. Адрес ${targetEmail || "получателя"} валиден и не заблокирован.`,
      fix:
        dsn.authIssue === "PTR"
          ? "Настройте обратную DNS-запись (PTR / rDNS) для исходящего IP у хостинг-провайдера."
          : `Проверьте и исправьте DNS-запись ${dsn.authIssue || "SPF/DKIM/DMARC"} во вкладке «DNS-записи» этого ящика.`,
      url: dsn.delistUrl || "",
    });
  } else if (dsn.category === "policy_spam") {
    findings.push({
      code: "dsn_policy_spam",
      layer: "reputation",
      severity: "critical",
      confidence: "confirmed",
      title: `Письмо отклонено спам-фильтром (${providerLabel})`,
      detail: `Сервер получателя вернул отказ политики доставки (${[dsn.smtpCode, dsn.enhancedStatus].filter(Boolean).join(" ") || "5.7.x"}). Контакт ${targetEmail || ""} сохранён активным и не добавлен в чёрный список.`,
      fix: "Проверьте SPF/DKIM/DMARC, сократите объём отправки с ящика и проверьте текст/ссылки письма.",
      url: dsn.delistUrl || "",
    });
  } else if (dsn.category === "soft_bounce") {
    findings.push({
      code: "dsn_soft_bounce",
      layer: "delivery",
      severity: "warning",
      confidence: "confirmed",
      title:
        dsn.policyReason === "RATE_LIMIT"
          ? `Превышен лимит скорости отправки (${providerLabel})`
          : "Временная ошибка доставки (ящик переполнен или недоступен)",
      detail: `Сервер вернул временный отказ (${[dsn.smtpCode, dsn.enhancedStatus].filter(Boolean).join(" ") || "4.x.x"}). Контакт ${targetEmail || ""} не заблокирован.`,
      fix:
        dsn.policyReason === "RATE_LIMIT"
          ? "Увеличьте интервал между письмами и снизьте суточный лимит ящика."
          : "Попробуйте отправить письмо позже — у получателя временная проблема с ящиком.",
    });
  } else if (dsn.category === "content_reject") {
    findings.push({
      code: "dsn_content_reject",
      layer: "content",
      severity: "warning",
      confidence: "confirmed",
      title: "Сервер отклонил содержимое или вложения письма",
      detail: `Код отказа: ${[dsn.smtpCode, dsn.enhancedStatus].filter(Boolean).join(" ") || "5.6.x"}. Контакт ${targetEmail || ""} не заблокирован.`,
      fix: "Уменьшите размер письма/вложений и уберите запрещённые типы файлов (архивы, скрипты).",
    });
  } else {
    const codes = [dsn.smtpCode, dsn.enhancedStatus].filter(Boolean).join(" ");
    findings.push({
      code: "dsn_hard_bounce",
      layer: "recipient",
      severity: "info",
      confidence: dsn.confidence,
      title: dsn.suppressLead
        ? "Сервер не нашёл адрес получателя или домен"
        : "Сервер отклонил письмо",
      detail: `Сервер вернул отказ${targetEmail ? ` для ${targetEmail}` : ""}${codes ? ` (${codes})` : ""}.`,
      fix: "Проверьте корректность email-адреса в базе контактов.",
    });
  }

  let summaryRu = findings[0].title;
  if (dsn.category === "rbl_block") {
    summaryRu = `${providerLabel} отклонил письмо: IP ${dsn.senderIp || "отправителя"} в чёрном списке ${dsn.rblName}. Контакт ${targetEmail || "получателя"} валиден и не заблокирован.`;
  } else if (dsn.category === "auth_fail") {
    summaryRu = `${providerLabel} отклонил письмо из-за ошибки ${dsn.authIssue || "SPF/DKIM/DMARC"}. Контакт не заблокирован.`;
  } else if (dsn.category === "policy_spam") {
    summaryRu = `${providerLabel} отклонил письмо спам-фильтром (${dsn.enhancedStatus || dsn.smtpCode || "5.7.x"}). Контакт не заблокирован.`;
  }

  return {
    source,
    category: dsn.category,
    severity: dsn.severity,
    confidence: dsn.confidence,
    provider: dsn.provider,
    smtpCode: dsn.smtpCode,
    enhancedStatus: dsn.enhancedStatus,
    rblName: dsn.rblName,
    senderIp: dsn.senderIp,
    remoteMta: dsn.remoteMta,
    recipient: targetEmail,
    // Parsing recommends an action. Only the store can verify the suppression.
    suppressedLead: false,
    summaryRu,
    findings,
    rawExcerpt: dsn.rawExcerpt,
    recommendedPolicy: {
      suppressLead: dsn.suppressLead,
      pauseMailbox: dsn.pauseMailbox,
      policyReason: dsn.policyReason,
      pauseMinutes: dsn.pauseMinutes,
    },
    enrichmentHints: {
      domain: "",
      dkimSelector: "",
      senderIp: dsn.senderIp,
    },
  };
}

export function analyzeSpamPlacementIncident({
  headers = "",
  headerLines = null,
  provider = "other",
  placement = "spam",
  folder = "Junk",
  senderEmail = "",
  recipient = "",
  subject = "",
  text = "",
  html = "",
  publicURL = "",
  trackOpens = false,
  trackClicks = false,
  kind = "warmup",
  source = "warmup_spam",
  senderBehavior = null,
} = {}) {
  const parsed = analyzeHeaders(headerLines || headers);
  const findings = [];
  const providerLabel = PROVIDER_LABELS[provider] || PROVIDER_LABELS.other;

  // 1. Authentication-Results verdict from receiving MTA
  const { spf, dkim, dmarc } = parsed.auth;
  let hasAuthProblem = false;

  if (["fail", "softfail", "permerror"].includes(spf.result)) {
    hasAuthProblem = true;
    findings.push({
      code: "header_spf_fail",
      layer: "auth",
      severity: "critical",
      confidence: "confirmed",
      title: `SPF не прошёл проверку (${spf.result})`,
      detail: `Принимающий сервер (${providerLabel}) зафиксировал spf=${spf.result}${spf.domain ? ` для ${spf.domain}` : ""}.`,
      fix: "Добавьте IP/include вашего почтового сервера в TXT-запись SPF домена и убедитесь, что число DNS-lookup не превышает 10.",
    });
  }
  if (["fail", "permerror", "none"].includes(dkim.result)) {
    hasAuthProblem = true;
    findings.push({
      code: "header_dkim_fail",
      layer: "auth",
      severity: "critical",
      confidence: "confirmed",
      title:
        dkim.result === "none"
          ? "Письмо пришло без DKIM-подписи"
          : `DKIM-подпись не прошла проверку (${dkim.result})`,
      detail: `Сервер получателя вернул dkim=${dkim.result}${dkim.selector ? ` (селектор ${dkim.selector}, домен ${dkim.domain || "—"})` : ""}.`,
      fix: dkim.selector
        ? `Проверьте публичный ключ в DNS по адресу ${dkim.selector}._domainkey.${dkim.domain || "ваш-домен"} и укажите этот селектор в настройках ящика.`
        : "Включите DKIM-подпись на почтовом сервере и добавьте публичный ключ в DNS.",
    });
  }
  if (["fail", "permerror"].includes(dmarc.result)) {
    hasAuthProblem = true;
    findings.push({
      code: "header_dmarc_fail",
      layer: "auth",
      severity: "critical",
      confidence: "confirmed",
      title: `DMARC не прошёл проверку (${dmarc.result})`,
      detail: `Нарушено соответствие (alignment) домена From (${parsed.alignment.fromDomain || "—"}) с SPF/DKIM${dmarc.policy ? `, политика p=${dmarc.policy}` : ""}.`,
      fix: "Убедитесь, что домен в заголовке From совпадает с доменом DKIM-подписи (d=) и Return-Path.",
    });
  } else if (
    parsed.alignment.fromDomain &&
    ((dkim.result === "pass" && !parsed.alignment.dkimAligned) ||
      (spf.result === "pass" && !parsed.alignment.spfAligned))
  ) {
    findings.push({
      code: "header_alignment_mismatch",
      layer: "auth",
      severity: "warning",
      confidence: "confirmed",
      title: "Домен подписи не совпадает с доменом отправителя (Alignment)",
      detail: `From: ${parsed.alignment.fromDomain}, DKIM: ${dkim.domain || "нет"}, Return-Path: ${parsed.alignment.returnPathDomain || "нет"}.`,
      fix: "Настройте подпись DKIM от имени вашего собственного домена, а не технического домена SMTP-провайдера.",
    });
  }

  // 2. Provider spam verdict headers
  if (parsed.spamVerdict.summary && parsed.spamVerdict.flagged) {
    findings.push({
      code: "provider_spam_header",
      layer: "headers",
      severity: placement === "spam" ? "critical" : "warning",
      confidence: "confirmed",
      title: parsed.spamVerdict.summary,
      detail: parsed.spamVerdict.rules.length
        ? `Сработавшие правила фильтра: ${parsed.spamVerdict.rules.slice(0, 8).join(", ")}.`
        : "Принимающий фильтр явно классифицировал письмо как спам.",
      fix: "Устраните технические/контентные замечания ниже и снизьте нагрузку на ящик до восстановления репутации.",
    });
  }

  // 3. Content & tracking audit (for our outbound messages)
  if (subject || text || html) {
    const contentFindings = auditOutboundContent({
      subject,
      text,
      html,
      senderEmail: senderEmail || parsed.alignment.fromDomain,
      publicURL,
      trackOpens,
      trackClicks,
      kind,
      hasListUnsubscribe:
        kind !== "campaign" || parsed.hasListUnsubscribe || !parsed.hasHeaders,
    });
    findings.push(...contentFindings);
  }

  // 4. Behavioral signals from local DB
  if (senderBehavior) {
    if (
      senderBehavior.sent24h >= 20 &&
      senderBehavior.avgDaily7d > 0 &&
      senderBehavior.sent24h >= senderBehavior.avgDaily7d * 2.5
    ) {
      findings.push({
        code: "volume_spike",
        layer: "behavior",
        severity: "warning",
        confidence: "likely",
        title: "Резкий скачок объёма отправки за последние 24 часа",
        detail: `За 24 часа отправлено ${senderBehavior.sent24h} писем при среднем объёме ${Math.round(senderBehavior.avgDaily7d)}/день. Резкий рост часто переводит ящик в спам.`,
        fix: "Плавно снижайте и наращивайте лимит не более чем на 20–30% в день.",
      });
    }
    if (senderBehavior.sent14d >= 10 && senderBehavior.bounceRate14d >= 0.08) {
      findings.push({
        code: "high_bounce_rate",
        layer: "behavior",
        severity: "warning",
        confidence: "likely",
        title: `Повышенный процент недоставки (${Math.round(senderBehavior.bounceRate14d * 100)}%)`,
        detail: `За 14 дней из ${senderBehavior.sent14d} отправок вернулось ${senderBehavior.bounces14d} bounce-отчётов. Порог для хорошей репутации — ниже 3–5%.`,
        fix: "Очистите базу контактов от несуществующих адресов перед следующей рассылкой.",
      });
    }
  }

  // 5. Honest reputation hypothesis when technical checks are clean
  const authAllPassed =
    spf.result === "pass" &&
    dkim.result === "pass" &&
    (dmarc.result === "pass" || dmarc.result === "bestguesspass");

  if (!findings.length) {
    findings.push({
      code: authAllPassed ? "reputation_or_filter" : "spam_without_headers",
      layer: "reputation",
      severity: placement === "spam" ? "warning" : "info",
      confidence: "hypothesis",
      title: authAllPassed
        ? `Технически письмо чистое (SPF/DKIM/DMARC pass), но ${providerLabel} положил его в ${placement === "promotions" ? "«Промоакции»" : "«Спам»"}`
        : `Письмо попало в папку «${folder}» (${providerLabel})`,
      detail: authAllPassed
        ? "Подписи и DNS-проверки пройдены успешно. Наиболее вероятная причина — репутация домена/ящика, новый домен или поведенческий фильтр провайдера."
        : "Сервер получателя не добавил явных спам-заголовков. Возможна низкая репутация домена/IP или индивидуальные фильтры ящика.",
      fix: "Продолжайте плавный прогрев, поддерживайте высокий процент ответов и избегайте однотипных шаблонов без вариативности.",
    });
  }

  const category = hasAuthProblem
    ? "auth_fail"
    : placement === "promotions"
      ? "reputation_signal"
      : findings.some((f) => f.layer === "content")
        ? "content_reject"
        : "reputation_signal";

  const severity = hasAuthProblem
    ? "critical"
    : placement === "spam"
      ? "warning"
      : "info";

  const confidence = findings.some((f) => f.confidence === "confirmed")
    ? "confirmed"
    : findings.some((f) => f.confidence === "likely")
      ? "likely"
      : "hypothesis";

  const top = findings[0];
  const summaryRu =
    placement === "promotions"
      ? `Письмо попало в «Промоакции» (${providerLabel}): ${top.title}`
      : `Письмо попало в «Спам» (${providerLabel}): ${top.title}`;

  return {
    source,
    category,
    severity,
    confidence,
    provider,
    smtpCode: "",
    enhancedStatus: "",
    rblName: "",
    senderIp: parsed.senderIp,
    remoteMta: "",
    recipient,
    suppressedLead: false,
    summaryRu,
    findings,
    authSummary: {
      spf: spf.result || "unknown",
      dkim: dkim.result || "unknown",
      dkimSelector: dkim.selector || "",
      dkimDomain: dkim.domain || "",
      dmarc: dmarc.result || "unknown",
      dkimAligned: parsed.alignment.dkimAligned,
      spfAligned: parsed.alignment.spfAligned,
      spamVerdict: parsed.spamVerdict.summary || "",
    },
    rawExcerpt: parsed.rawExcerpt,
    recommendedPolicy: {
      suppressLead: false,
      pauseMailbox: "none",
      policyReason: "",
      pauseMinutes: 0,
    },
    enrichmentHints: {
      domain: parsed.alignment.fromDomain || senderDomainOf(senderEmail),
      dkimSelector: dkim.selector || parsed.dkimSignature.selector || "",
      senderIp: parsed.senderIp,
    },
  };
}

export function mergeDnsEnrichment(diagnostic, dnsResult = {}) {
  const findings = Array.isArray(diagnostic.findings)
    ? [...diagnostic.findings]
    : [];
  const existingCodes = new Set(findings.map((f) => f.code));
  let severity = diagnostic.severity;
  let rblName = diagnostic.rblName || "";
  let category = diagnostic.category;

  if (dnsResult.spf?.exceeded && !existingCodes.has("dns_spf_permerror")) {
    findings.unshift({
      code: "dns_spf_permerror",
      layer: "dns",
      severity: "critical",
      confidence: "confirmed",
      title: `SPF превышает лимит 10 DNS-запросов (${dnsResult.spf.lookups})`,
      detail:
        "По стандарту RFC 7208 при более чем 10 DNS-lookup запись SPF возвращает permerror и ломает проверку подлинности.",
      fix: "Упростите TXT-запись SPF: уберите лишние include и замените неиспользуемые сервисы.",
    });
    severity = "critical";
  }

  if (
    dnsResult.spf?.status === "incomplete" &&
    !existingCodes.has("dns_spf_incomplete")
  ) {
    findings.push({
      code: "dns_spf_incomplete",
      layer: "dns",
      severity: "warning",
      confidence: "confirmed",
      title: "Проверка SPF выполнена частично",
      detail: dnsResult.spf.detail,
      fix: "Повторите проверку DNS позже.",
    });
    if (severity === "info") severity = "warning";
  }

  if (
    dnsResult.dkim &&
    ["missing", "revoked"].includes(dnsResult.dkim.status) &&
    !existingCodes.has("dns_dkim_selector_invalid")
  ) {
    findings.unshift({
      code: "dns_dkim_selector_invalid",
      layer: "dns",
      severity: "critical",
      confidence: "confirmed",
      title:
        dnsResult.dkim.status === "revoked"
          ? `DKIM-ключ селектора «${dnsResult.dkim.selector}» отозван (пустой p=)`
          : `В DNS не найден DKIM-селектор «${dnsResult.dkim.selector}»`,
      detail: `Проверена запись ${dnsResult.dkim.selector}._domainkey.${dnsResult.dkim.domain}.`,
      fix: "Опубликуйте корректный публичный ключ DKIM для этого селектора в DNS домена.",
    });
    severity = "critical";
  }

  if (
    dnsResult.ptr?.status === "missing" &&
    !existingCodes.has("dns_ptr_missing")
  ) {
    findings.push({
      code: "dns_ptr_missing",
      layer: "dns",
      severity: "warning",
      confidence: "confirmed",
      title: `Отсутствует PTR-запись (rDNS) для IP ${dnsResult.ptr.ip}`,
      detail:
        "Многие корпоративные и крупные почтовые серверы (Gmail, Outlook) отклоняют или отправляют в спам письма с IP без PTR.",
      fix: `Настройте PTR-запись для IP ${dnsResult.ptr.ip} в панели вашего хостинг-провайдера.`,
    });
    if (severity === "info") severity = "warning";
  }

  if (dnsResult.dnsbl?.status === "listed" && dnsResult.dnsbl.listed?.length) {
    const first = dnsResult.dnsbl.listed[0];
    if (!rblName) rblName = first.name;
    if (
      !existingCodes.has("rbl_listed") &&
      !existingCodes.has("dns_rbl_listed")
    ) {
      findings.unshift({
        code: "dns_rbl_listed",
        layer: "reputation",
        severity: "critical",
        confidence: "confirmed",
        title: `IP ${dnsResult.dnsbl.ip} найден в чёрном списке ${first.name}`,
        detail: `Активная проверка DNSBL подтвердила наличие IP в ${dnsResult.dnsbl.listed.map((x) => x.name).join(", ")}.`,
        fix: `Подайте запрос на делистинг IP ${dnsResult.dnsbl.ip} или переключите отправку на другой SMTP-сервер.`,
        url:
          first.name === "Spamhaus"
            ? `https://check.spamhaus.org/listed/?searchterm=${encodeURIComponent(dnsResult.dnsbl.ip)}`
            : first.name === "Barracuda"
              ? "https://www.barracudacentral.org/rbl/removal-request"
              : "",
      });
    }
    severity = "critical";
    category = "rbl_block";
  }

  const changed =
    severity !== diagnostic.severity || category !== diagnostic.category;
  const top =
    category === "rbl_block"
      ? findings.find((f) => ["rbl_listed", "dns_rbl_listed"].includes(f.code))
      : findings.find((f) => f.layer === "dns" && f.severity === severity);
  return {
    findings,
    severity,
    rblName,
    category,
    summaryRu: changed && top ? top.title : diagnostic.summaryRu,
    dns: dnsResult,
  };
}

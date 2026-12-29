import * as dns from "node:dns/promises";
import { domainToASCII } from "node:url";
import { compile } from "html-to-text";
import { marked } from "marked";
import { checkDomainDNS } from "./dns.mjs";

const EMAIL_RE = /^[a-z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-z0-9-]+(?:\.[a-z0-9-]+)+$/i;
const MISSING_DNS_CODES = new Set(["ENODATA", "ENOTFOUND", "ENOENT"]);
const SENDER_SIDE_DIAGNOSTICS = new Set([
  "rbl_block",
  "auth_fail",
  "policy_spam",
  "soft_bounce",
  "content_reject",
]);

const DISPOSABLE_DOMAINS = new Set([
  "10minutemail.com",
  "10minutemail.net",
  "dispostable.com",
  "fakeinbox.com",
  "getnada.com",
  "guerrillamail.com",
  "guerrillamail.net",
  "guerrillamail.org",
  "maildrop.cc",
  "mailinator.com",
  "mailnesia.com",
  "mintemail.com",
  "mohmal.com",
  "mytemp.email",
  "sharklasers.com",
  "temp-mail.io",
  "temp-mail.org",
  "tempail.com",
  "tempmail.com",
  "tempmail.net",
  "throwawaymail.com",
  "trashmail.com",
  "trashmail.me",
  "yopmail.com",
  "yopmail.fr",
  "yopmail.net",
]);

const NOREPLY_PREFIXES = new Set([
  "noreply",
  "no-reply",
  "no_reply",
  "donotreply",
  "do-not-reply",
  "mailer-daemon",
  "postmaster",
  "bounces",
]);

const SHORTENER_HOSTS = new Set([
  "bit.ly",
  "clck.ru",
  "cutt.ly",
  "goo.gl",
  "is.gd",
  "ow.ly",
  "rb.gy",
  "shorturl.at",
  "t.co",
  "tinyurl.com",
  "u.to",
  "vk.cc",
]);

const DANGEROUS_EXTS = new Set([
  "bat",
  "cmd",
  "com",
  "cpl",
  "dll",
  "exe",
  "hta",
  "jar",
  "js",
  "jse",
  "lnk",
  "msi",
  "pif",
  "ps1",
  "reg",
  "scr",
  "vbe",
  "vbs",
]);

const ARCHIVE_EXTS = new Set(["7z", "iso", "rar", "zip"]);

const SPAM_PHRASES = [
  /100%\s*бесплатн/i,
  /без\s+вложений/i,
  /вы\s+выиграли/i,
  /гарантированн\w+\s+доход/i,
  /заработок\s+без/i,
  /криптосигнал/i,
  /перейдите\s+прямо\s+сейчас/i,
  /срочно\s+переведите/i,
  /только\s+сегодня\s+скидк/i,
  /увеличьте\s+доход\s+в\s+\d+\s+раз/i,
  /act\s+now/i,
  /click\s+here\s+immediately/i,
  /earn\s+\$?\d+\s+per\s+day/i,
  /free\s+money/i,
  /guaranteed\s+income/i,
  /limited\s+time\s+offer/i,
  /wire\s+transfer/i,
  /you\s+have\s+won/i,
];

const CACHE_TTL_MS = 10 * 60 * 1000;
const CACHE_MAX = 400;

class TtlCache {
  constructor(ttlMs = CACHE_TTL_MS, maxEntries = CACHE_MAX) {
    this.ttlMs = ttlMs;
    this.maxEntries = maxEntries;
    this.map = new Map();
  }
  get(key, now) {
    const entry = this.map.get(key);
    if (!entry) return null;
    if (entry.expires <= now) {
      this.map.delete(key);
      return null;
    }
    return entry.value;
  }
  set(key, value, now) {
    if (this.map.size >= this.maxEntries) {
      const oldest = this.map.keys().next().value;
      if (oldest !== undefined) this.map.delete(oldest);
    }
    this.map.set(key, { value, expires: now + this.ttlMs });
  }
}

export function extractEmailAddress(raw) {
  const value = String(raw || "").trim();
  if (!value) return "";
  const angle = value.match(/<([^<>\s]+)>/);
  const candidate = (angle ? angle[1] : value).trim().toLowerCase();
  return candidate;
}

export function isValidEmailSyntax(address) {
  return (
    typeof address === "string" &&
    address.length <= 254 &&
    EMAIL_RE.test(address)
  );
}

export function classifyDeliveryFailure(text) {
  const sample = String(text || "").slice(0, 4000);
  // Match the reply position, not incidental port numbers or HTTP statuses.
  const reply = sample.match(
    /(?:^[ \t]*|\bsmtp(?:\s+(?:reply|error|response))?[:;]?\s*|\bwith\s+code\s+)([45]\d\d)(?=[\s-]|$)/im,
  )?.[1];
  if (
    reply?.startsWith("4") ||
    /\b4\.\d\.\d+\b|mailbox\s+full|over\s+quota|quota\s+exceeded|temporarily\s+deferred|try\s+again\s+later|greylist/i.test(
      sample,
    )
  ) {
    return {
      code: "soft_bounce",
      hard: false,
      label: "Временный отказ (4.x.x / переполнен)",
    };
  }
  if (
    /\b5\.7\.\d+\b|550[- ]5\.7\.|blacklist|blocklist|blocked|spam\s*(?:detected|rejected|filter)|policy\s*(?:reject|block|violation)|rejected\s+due\s+to|reputation|dmarc\s+fail|spf\s+fail/i.test(
      sample,
    )
  ) {
    return {
      code: "policy_block",
      hard: true,
      label: "Отклонён сервером (5.7.x / спам-фильтр)",
    };
  }
  if (
    /\b5\.1\.(?:1|10)\b|550[- ]5\.1\.1|user\s+unknown|no\s+such\s+user|does\s+not\s+exist|mailbox\s+(?:unavailable|not\s+found)|unknown\s+(?:user|recipient)|recipient\s+(?:not\s+found|rejected)|address\s+rejected/i.test(
      sample,
    )
  ) {
    return {
      code: "user_unknown",
      hard: true,
      label: "Адрес не существует (5.1.1)",
    };
  }
  return {
    code: "bounce",
    hard: true,
    label: "Ранее была недоставка (bounce)",
  };
}

export function detectMxProvider(records) {
  const joined = (records || []).join(" ").toLowerCase();
  if (!joined) return "";
  if (
    joined.includes("google.com") ||
    joined.includes("googlemail.com") ||
    joined.includes("smtp.google")
  )
    return "Google / Gmail";
  if (joined.includes("yandex.ru") || joined.includes("yandex.net"))
    return "Яндекс";
  if (joined.includes("mail.ru") || joined.includes("mxs.mail.ru"))
    return "Mail.ru";
  if (
    joined.includes("protection.outlook.com") ||
    joined.includes("outlook.com") ||
    joined.includes("hotmail.com")
  )
    return "Microsoft 365 / Outlook";
  if (joined.includes("icloud.com") || joined.includes("mail.me.com"))
    return "iCloud";
  if (joined.includes("protonmail.ch") || joined.includes("proton.me"))
    return "Proton Mail";
  if (joined.includes("zoho.com") || joined.includes("zoho.eu")) return "Zoho";
  return "Корпоративный почтовый сервер";
}

async function resolveMxWithTimeout(domain, resolver, timeoutMs = 3500) {
  const ascii = domainToASCII(String(domain || "").toLowerCase());
  const empty = (status) => ({ status, records: [], provider: "" });
  if (!ascii) return empty("missing");
  async function lookup() {
    let rows;
    try {
      rows = await resolver.resolveMx(ascii);
    } catch (error) {
      if (error.code !== "ENODATA") throw error;
      rows = [];
    }
    if (!rows.length) {
      // RFC 5321 §5.1: only an empty MX answer permits address fallback.
      const methods = ["resolve4", "resolve6"].filter(
        (method) => typeof resolver[method] === "function",
      );
      if (!methods.length) return empty("unavailable");
      const addresses = await Promise.allSettled(
        methods.map(async (method) => resolver[method](ascii)),
      );
      if (addresses.some((result) => result.value?.length))
        return empty("implicit");
      if (
        addresses.some(
          (result) =>
            result.status === "rejected" &&
            !MISSING_DNS_CODES.has(result.reason?.code),
        )
      )
        return empty("unavailable");
      return empty("missing");
    }
    // RFC 7505: Node may return the root exchange as an empty string.
    if (
      rows.length === 1 &&
      rows[0].priority === 0 &&
      ["", "."].includes(rows[0].exchange)
    )
      return empty("null_mx");
    const ordered = rows
      .slice()
      .sort((a, b) => (a.priority ?? 0) - (b.priority ?? 0));
    const exchanges = ordered
      .map((row) => String(row?.exchange || "").trim())
      .filter((host) => host && host !== ".");
    if (!exchanges.length) {
      return empty("missing");
    }
    return {
      status: "ok",
      records: exchanges.slice(0, 10),
      provider: detectMxProvider(exchanges),
    };
  }
  let timer;
  try {
    return await Promise.race([
      lookup(),
      new Promise((resolve) => {
        timer = setTimeout(() => resolve(empty("unavailable")), timeoutMs);
      }),
    ]);
  } catch (error) {
    return empty(
      MISSING_DNS_CODES.has(error?.code) ? "missing" : "unavailable",
    );
  } finally {
    clearTimeout(timer);
  }
}

function letterStats(text) {
  let letters = 0;
  let upper = 0;
  for (const ch of String(text || "")) {
    const low = ch.toLowerCase();
    const up = ch.toUpperCase();
    if (low !== up) {
      letters++;
      if (ch === up && ch !== low) upper++;
    }
  }
  return { letters, upper, ratio: letters ? upper / letters : 0 };
}

const URL_PATTERN = /\bhttps?:\/\/[^\s<>()[\]"']+/gi;

function addUrl(urls, raw) {
  if (urls.size >= 30 || !/^https?:\/\//i.test(raw)) return;
  try {
    urls.add(new URL(raw).href);
  } catch {
    /* Ignore malformed links. */
  }
}

// Inspect decoded HTML attributes separately from visible text. In particular,
// the converter must not append hrefs, uppercase headings or count image URLs.
const visibleText = compile({
  wordwrap: false,
  selectors: [
    { selector: "a", format: "linkText" },
    { selector: "img", format: "countImage" },
    ...["script", "style", "hr"].map((selector) => ({
      selector,
      format: "skip",
    })),
    ...["h1", "h2", "h3", "h4", "h5", "h6"].map((selector) => ({
      selector,
      options: { uppercase: false },
    })),
  ],
  formatters: {
    linkText(element, walk, builder) {
      addUrl(builder.metadata.urls, element.attribs.href?.trim() || "");
      // Adjacent anchors must not be parsed as one longer visible URL.
      builder.addInline(" ");
      walk(element.children, builder);
      builder.addInline(" ");
    },
    countImage(element, walk, builder) {
      const { width, height, style = "" } = element.attribs;
      const tinyWidth =
        /^[01](?:px)?$/i.test(width) ||
        /(?:^|;)\s*width:\s*[01]px\b/i.test(style);
      const tinyHeight =
        /^[01](?:px)?$/i.test(height) ||
        /(?:^|;)\s*height:\s*[01]px\b/i.test(style);
      if (!(tinyWidth && tinyHeight)) builder.metadata.images++;
    },
  },
});

export function analyzeMessageContent({
  subject = "",
  body = "",
  html = "",
  format = "plain",
  attachments = [],
  senderDomain = "",
} = {}) {
  const factors = [];
  const cleanSubject = String(subject || "").trim();
  const rawBody = String(body || "");
  const urls = new Set();
  const metadata = { urls, images: 0 };
  const markup =
    html ||
    (format === "markdown"
      ? marked.parse(rawBody, { gfm: true, breaks: true, async: false })
      : format === "html" || /<[a-z][a-z\d-]*(?:\s[^<>]*)?\/?>/i.test(rawBody)
        ? rawBody
        : "");
  const visible = markup ? visibleText(markup, metadata).trim() : "";
  const plainBody = visible || (html || !markup ? rawBody.trim() : "");
  const collectLinks = (value) => {
    for (const match of value.matchAll(URL_PATTERN)) {
      addUrl(urls, match[0].replace(/[.,!?;:]+$/, ""));
      if (urls.size >= 30) break;
    }
  };
  collectLinks(plainBody);
  if (html && rawBody !== plainBody) collectLinks(rawBody);
  const hasBodyLink = urls.size > 0;
  const emptyDraft =
    !cleanSubject &&
    !plainBody &&
    !hasBodyLink &&
    !metadata.images &&
    !attachments?.length;
  collectLinks(cleanSubject);

  if (!cleanSubject) {
    factors.push({
      id: "empty_subject",
      group: "content",
      severity: emptyDraft ? "info" : "warn",
      delta: emptyDraft ? 0 : -12,
      title: "Не указана тема письма",
      detail: emptyDraft
        ? "Добавьте тему письма для проверки."
        : "Письма без темы заметно чаще попадают в спам и реже открываются.",
    });
  } else {
    if (cleanSubject.length < 3) {
      factors.push({
        id: "short_subject",
        group: "content",
        severity: "warn",
        delta: -4,
        title: "Слишком короткая тема",
        detail: "Добавьте осмысленную тему от 3–5 слов.",
      });
    }
    // Short business abbreviations (ООО, НДС, CRM, SEO) are common in subjects.
    const subjLetters = letterStats(
      cleanSubject.replace(/(?<!\p{L})\p{Lu}{2,4}(?!\p{L})/gu, ""),
    );
    if (subjLetters.letters >= 12 && subjLetters.ratio > 0.75) {
      factors.push({
        id: "subject_caps",
        group: "content",
        severity: "warn",
        delta: -10,
        title: "Тема набрана ЗАГЛАВНЫМИ буквами",
        detail: "Избыток CAPS в теме — частый триггер спам-фильтров.",
      });
    }
    if (/[!?]{3,}/.test(cleanSubject)) {
      factors.push({
        id: "subject_punctuation",
        group: "content",
        severity: "warn",
        delta: -6,
        title: "Много «!» или «?» в теме",
        detail: "Уберите повторяющиеся восклицательные/вопросительные знаки.",
      });
    }
  }

  if (!plainBody && !hasBodyLink) {
    factors.push({
      id: "empty_body",
      group: "content",
      severity: "info",
      delta: emptyDraft ? 0 : -8,
      title: "Текст письма пока пуст",
      detail: "Напишите текст — скоринг пересчитается автоматически.",
    });
  } else {
    const context = plainBody
      .replace(URL_PATTERN, " ")
      .replace(/\s+/g, " ")
      .trim();
    if (context.length < 20 && hasBodyLink) {
      factors.push({
        id: "link_only_body",
        group: "content",
        severity: "warn",
        delta: -14,
        title: "Почти один лишь URL без контекста",
        detail:
          "Короткие письма со ссылкой без пояснительного текста часто режутся фильтрами.",
      });
    }
    const bodyLetters = letterStats(context);
    if (bodyLetters.letters >= 40 && bodyLetters.ratio > 0.4) {
      factors.push({
        id: "body_caps",
        group: "content",
        severity: "warn",
        delta: -10,
        title: "Слишком много ЗАГЛАВНЫХ в тексте",
        detail: "Оформите текст обычным регистром.",
      });
    }
  }

  let hasShortener = false;
  let hasIpUrl = false;
  let hasInsecureHttp = false;
  let externalLinkDomains = new Set();

  for (const rawUrl of urls) {
    try {
      const parsed = new URL(rawUrl);
      const host = parsed.hostname.toLowerCase();
      if (SHORTENER_HOSTS.has(host)) hasShortener = true;
      if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(host)) hasIpUrl = true;
      if (parsed.protocol === "http:") hasInsecureHttp = true;
      if (
        senderDomain &&
        host !== senderDomain &&
        !host.endsWith("." + senderDomain)
      ) {
        externalLinkDomains.add(host);
      }
    } catch {
      /* ignore malformed URL fragment */
    }
  }

  if (hasShortener) {
    factors.push({
      id: "url_shortener",
      group: "content",
      severity: "error",
      delta: -18,
      title: "В тексте есть сокращатель ссылок",
      detail:
        "Ссылки вроде bit.ly / clck.ru / tinyurl часто ведут к блокировке в Gmail и Outlook. Используйте прямой адрес.",
    });
  }
  if (hasIpUrl) {
    factors.push({
      id: "ip_url",
      group: "content",
      severity: "error",
      delta: -20,
      title: "Ссылка ведёт на голый IP-адрес",
      detail: "Замените IP в ссылке на доменное имя с HTTPS.",
    });
  }
  if (urls.size > 6) {
    factors.push({
      id: "too_many_links",
      group: "content",
      severity: "warn",
      delta: -16,
      title: `Слишком много ссылок (${urls.size})`,
      detail: "Для персонального письма оптимально оставлять 1–2 ссылки.",
    });
  } else if (urls.size > 3) {
    factors.push({
      id: "many_links",
      group: "content",
      severity: "warn",
      delta: -8,
      title: `Много ссылок в письме (${urls.size})`,
      detail: "Попробуйте сократить количество ссылок до 1–2.",
    });
  }
  if (hasInsecureHttp) {
    factors.push({
      id: "http_link",
      group: "content",
      severity: "warn",
      delta: -5,
      title: "Есть ссылка без HTTPS (http://)",
      detail: "Используйте https:// — незашифрованные ссылки снижают доверие.",
    });
  }

  const combinedText = `${cleanSubject}\n${plainBody}`;
  const matchedSpam = SPAM_PHRASES.filter((re) => re.test(combinedText));
  if (matchedSpam.length >= 2) {
    factors.push({
      id: "spam_phrases",
      group: "content",
      severity: "warn",
      delta: -14,
      title: "Найдены стоп-фразы спам-фильтров",
      detail:
        "Переформулируйте рекламные/срочные обороты в более спокойный деловой стиль.",
    });
  } else if (matchedSpam.length === 1) {
    factors.push({
      id: "spam_phrase_mild",
      group: "content",
      severity: "warn",
      delta: -6,
      title: "Есть фраза, похожая на промо/спам-триггер",
      detail: "Персональные письма лучше доходят без шаблонных продающих фраз.",
    });
  }

  const safeAttachments = Array.isArray(attachments) ? attachments : [];
  let dangerousFiles = [];
  let archiveFiles = [];
  let totalBytes = 0;
  for (const file of safeAttachments) {
    const name = String(file?.name || "");
    const ext = name.includes(".") ? name.split(".").pop().toLowerCase() : "";
    totalBytes += Math.max(0, Number(file?.size) || 0);
    if (DANGEROUS_EXTS.has(ext)) dangerousFiles.push(name);
    else if (ARCHIVE_EXTS.has(ext)) archiveFiles.push(name);
  }
  if (dangerousFiles.length) {
    factors.push({
      id: "dangerous_attachment",
      group: "content",
      severity: "error",
      delta: -35,
      title: "Запрещённый тип вложения",
      detail: `Исполняемые файлы и скрипты (${dangerousFiles.slice(0, 2).join(", ")}) блокируются Gmail/Яндексом.`,
    });
  } else if (archiveFiles.length) {
    factors.push({
      id: "archive_attachment",
      group: "content",
      severity: "warn",
      delta: -8,
      title: "Вложен архив",
      detail:
        "Почтовые фильтры строже проверяют .zip/.rar/.7z; при первом контакте лучше PDF или ссылка на облако.",
    });
  }
  if (totalBytes > 5 * 1024 * 1024) {
    factors.push({
      id: "large_attachments",
      group: "content",
      severity: "warn",
      delta: -5,
      title: "Тяжёлые вложения (> 5 МБ)",
      detail: "Большие письма чаще задерживаются корпоративными шлюзами.",
    });
  }

  return {
    factors,
    imageCount: metadata.images,
    stats: {
      subjectLength: cleanSubject.length,
      bodyLength: plainBody.length,
      linkCount: urls.size,
      externalLinkDomains: externalLinkDomains.size,
      attachmentCount: safeAttachments.length,
    },
  };
}

function queryRecipientHistory(store, address, mailboxId) {
  const db = store.db;
  const suppression = store.checkSuppression(address);

  const diagnostic = db
    .prepare(
      `SELECT mailbox_id, category, resolved_at, summary_ru
      FROM delivery_diagnostics WHERE lower(recipient)=?
      ORDER BY created_at DESC, rowid DESC LIMIT 1`,
    )
    .get(address);
  const senderSide = SENDER_SIDE_DIAGNOSTICS.has(diagnostic?.category);

  const legacyStats = db
    .prepare(
      `SELECT
        coalesce(sum(direction='out' AND status='sent' AND kind != 'warmup'), 0) AS sentCount,
        coalesce(sum(direction='out' AND status='failed' AND kind != 'warmup'), 0) AS failedCount,
        coalesce(sum(direction='in' AND kind IN ('reply','mail')), 0) AS replyCount,
        coalesce(sum(direction='in' AND kind='bounce'), 0) AS bounceCount
      FROM messages
      WHERE lower(recipient)=?`,
    )
    .get(address);

  const lastBounce = db
    .prepare(
      `SELECT m.subject, m.body, m.error, m.created, d.raw_excerpt, d.smtp_code, d.enhanced_status
      FROM messages m LEFT JOIN delivery_diagnostics d ON d.local_message_id=m.id AND d.source='smtp_reject'
      WHERE lower(m.recipient)=? AND (
        (m.direction='in' AND m.kind='bounce') OR (m.direction='out' AND m.status='failed' AND m.error != '')
      )
      ORDER BY m.created DESC LIMIT 1`,
    )
    .get(address);

  // Also check full_inbox_messages for direct personal replies not tracked in legacy messages
  const escaped = address.replace(/[\\%_]/g, "\\$&");
  const likeExact = `%${escaped}%`;
  const inboxIncoming = db
    .prepare(
      `SELECT kind, sender, subject, metadata, created
      FROM full_inbox_messages
      WHERE kind IN ('mail','reply','campaign') AND chat_lower(sender) LIKE ? ESCAPE '\\'
      ORDER BY created DESC LIMIT 10`,
    )
    .all(likeExact);

  let inboxReplies = 0;
  for (const row of inboxIncoming) {
    if (extractEmailAddress(row.sender) === address) {
      inboxReplies++;
    }
  }

  let inboxBounce = null;
  if (!lastBounce) {
    const bounceRow = db
      .prepare(
        `SELECT subject, search_text, created
        FROM full_inbox_messages
        WHERE kind='bounce' AND chat_lower(search_text) LIKE ? ESCAPE '\\'
        ORDER BY created DESC LIMIT 1`,
      )
      .get(likeExact);
    if (bounceRow) {
      inboxBounce = {
        subject: bounceRow.subject,
        body: bounceRow.search_text,
        error: "",
        created: bounceRow.created,
      };
    }
  }

  return {
    suppression,
    suppressionReason: suppression?.reason || "",
    sentCount: Number(legacyStats?.sentCount || 0),
    failedCount: Number(legacyStats?.failedCount || 0),
    replyCount: Math.max(Number(legacyStats?.replyCount || 0), inboxReplies),
    bounceCount: Number(legacyStats?.bounceCount || 0) + (inboxBounce ? 1 : 0),
    // A sender-side rejection is not evidence of a bad recipient address.
    lastFailure: senderSide ? null : lastBounce || inboxBounce,
    senderWarning:
      senderSide &&
      diagnostic.mailbox_id === mailboxId &&
      !diagnostic.resolved_at
        ? diagnostic
        : null,
  };
}

function querySenderMetrics(store, mailboxId, now) {
  const since14d = now - 14 * 86400000;
  const row = store.db
    .prepare(
      `SELECT
        coalesce(sum(direction='out' AND status='sent' AND kind != 'warmup' AND created >= ?), 0) AS sent14d,
        coalesce(sum(direction='in' AND kind='bounce' AND created >= ?), 0) AS bounces14d,
        coalesce(sum(direction='out' AND status='failed' AND kind != 'warmup' AND created >= ?), 0) AS failed14d,
        coalesce(sum(direction='out' AND status='sent'), 0) AS sentTotal
      FROM messages
      WHERE mailbox_id=?`,
    )
    .get(since14d, since14d, since14d, mailboxId);
  return {
    sent14d: Number(row?.sent14d || 0),
    bounces14d: Number(row?.bounces14d || 0),
    failed14d: Number(row?.failed14d || 0),
    sentTotal: Number(row?.sentTotal || 0),
  };
}

function suppressionLabel(reason) {
  if (reason === "bounce") return "В стоп-листе после недоставки (bounce)";
  if (reason === "unsubscribe") return "Получатель отписался ранее";
  return "В локальном чёрном списке";
}

export function createDeliverabilityScorer({
  dnsChecker = checkDomainDNS,
  mxResolver = dns,
  cacheTtlMs = CACHE_TTL_MS,
} = {}) {
  const senderDnsCache = new TtlCache(cacheTtlMs);
  const recipientMxCache = new TtlCache(cacheTtlMs);

  async function getSenderDns(mailbox, now) {
    const domain = mailbox.email.split("@")[1]?.toLowerCase() || "";
    const selector = mailbox.dkimSelector || "";
    const key = `${domain}|${selector}`;
    const cached = senderDnsCache.get(key, now);
    if (cached) return cached;
    const result = await dnsChecker(
      mailbox.email,
      selector
        ? { selectors: [selector], timeoutMs: 3500 }
        : { timeoutMs: 3500 },
    );
    senderDnsCache.set(key, result, now);
    return result;
  }

  async function getRecipientMx(domain, now, timeoutMs = 3500) {
    const key = String(domain || "").toLowerCase();
    const cached = recipientMxCache.get(key, now);
    if (cached) return cached;
    const result = await resolveMxWithTimeout(key, mxResolver, timeoutMs);
    // Do not cache transient DNS unavailability for long
    if (result.status !== "unavailable") {
      recipientMxCache.set(key, result, now);
    }
    return result;
  }

  async function evaluate(store, input = {}, now = Date.now()) {
    const factors = [];
    let hardCap = 98;
    let capFactor;
    function addLimit(cap, factor) {
      if (cap < hardCap) {
        hardCap = cap;
        capFactor = factor;
      }
      factors.push(factor);
    }

    const mailboxId = String(input.mailboxId || "").trim();
    const rawRecipients = [
      ...(Array.isArray(input.to) ? input.to : []),
      ...(Array.isArray(input.cc) ? input.cc : []),
      ...(Array.isArray(input.bcc) ? input.bcc : []),
    ];
    const uniqueRecipients = [
      ...new Set(rawRecipients.map(extractEmailAddress).filter(Boolean)),
    ].slice(0, 20);

    const subject = String(input.subject || "");
    const body = String(input.body || "");
    const format = ["markdown", "html"].includes(input.format)
      ? input.format
      : "plain";
    const attachments = Array.isArray(input.attachments)
      ? input.attachments.slice(0, 20)
      : [];

    let senderSummary = null;
    let senderDomain = "";

    // 1. Sender evaluation
    if (!mailboxId) {
      factors.push({
        id: "no_sender",
        group: "sender",
        severity: "info",
        delta: 0,
        title: "Выберите ящик отправителя",
        detail:
          "После выбора проверим SPF, DKIM, DMARC, квоту и репутацию ящика.",
      });
    } else {
      const overview = store
        .mailboxOverview(now)
        .find((m) => m.id === mailboxId);
      if (!overview) {
        factors.push({
          id: "sender_missing",
          group: "sender",
          severity: "error",
          delta: -40,
          title: "Ящик отправителя не найден",
          detail: "Выберите подключённый активный почтовый ящик.",
        });
      } else {
        senderDomain = overview.email.split("@")[1]?.toLowerCase() || "";
        const budget = store.dispatch.budget(mailboxId, now);
        const metrics = querySenderMetrics(store, mailboxId, now);
        const dnsInfo = await getSenderDns(overview, now);

        senderSummary = {
          id: overview.id,
          email: overview.email,
          verified: Boolean(overview.verified),
          enabled: Boolean(overview.enabled),
          detached: Boolean(overview.detached),
          warmupScore: overview.warmupProgress?.score ?? 0,
          healthScore: overview.health?.score ?? 0,
          remainingQuota: budget.remaining,
          limit: budget.limit,
          budgetReason: budget.reason || "",
          dns: {
            mx: dnsInfo.mx?.status || "unavailable",
            spf: dnsInfo.spf?.status || "unavailable",
            dkim: dnsInfo.dkim?.status || "unavailable",
            dmarc: dnsInfo.dmarc?.status || "unavailable",
          },
          sent14d: metrics.sent14d,
          bounces14d: metrics.bounces14d,
        };

        if (
          overview.detached ||
          !overview.enabled ||
          !overview.verified ||
          overview.error
        ) {
          addLimit(15, {
            id: "sender_unhealthy",
            group: "sender",
            severity: "error",
            delta: -40,
            title: "Ящик отправителя не готов к отправке",
            detail:
              overview.error ||
              (!overview.verified
                ? "Подключение SMTP/IMAP не проверено."
                : "Ящик отключён."),
          });
        } else if (
          ["POLICY_BLOCK", "SPAM_RBL_BLOCK", "AUTH_REQUIRED"].includes(
            budget.reason,
          )
        ) {
          const rblBlocked = budget.reason === "SPAM_RBL_BLOCK";
          addLimit(15, {
            id: "sender_policy_block",
            group: "sender",
            severity: "error",
            delta: -40,
            title: rblBlocked
              ? "Отправка приостановлена: IP в чёрном списке (SPAM_RBL_BLOCK)"
              : budget.reason === "AUTH_REQUIRED"
                ? "Требуется повторная авторизация SMTP"
                : `Провайдер ограничил отправку (${budget.reason})`,
            detail: rblBlocked
              ? "Исходящий IP ящика попал в RBL. Проверьте вкладку «Доставляемость»."
              : "Отправка с этого ящика приостановлена из-за ответа почтового сервера.",
          });
        } else if (budget.reason === "QUOTA") {
          addLimit(25, {
            id: "sender_quota",
            group: "sender",
            severity: "error",
            delta: -30,
            title: "Исчерпан суточный лимит ящика",
            detail: `Доступно 0 из ${budget.limit} писем за 24 часа.`,
          });
        } else if (budget.reason === "RATE_LIMIT") {
          factors.push({
            id: "sender_rate_limit",
            group: "sender",
            severity: "warn",
            delta: -20,
            title: "Временное ограничение скорости у провайдера",
            detail: "Сервер вернул временный отказ. Дождитесь окончания паузы.",
          });
        }

        if (
          dnsInfo.spf?.status === "missing" ||
          dnsInfo.spf?.status === "invalid"
        ) {
          factors.push({
            id: "sender_spf_missing",
            group: "sender",
            severity: "error",
            delta: -15,
            title: "У отправителя не настроен SPF",
            detail: `Для домена ${senderDomain} не найдена корректная TXT-запись v=spf1.`,
          });
        }
        if (
          dnsInfo.dkim?.status === "missing" ||
          dnsInfo.dkim?.status === "invalid"
        ) {
          factors.push({
            id: "sender_dkim_missing",
            group: "sender",
            severity: "warn",
            delta: -12,
            title: "Не обнаружена DKIM-подпись домена",
            detail:
              "Без DKIM письма чаще попадают в спам (или укажите селектор в настройках почты).",
          });
        }
        if (
          dnsInfo.dmarc?.status === "missing" ||
          dnsInfo.dmarc?.status === "invalid"
        ) {
          factors.push({
            id: "sender_dmarc_missing",
            group: "sender",
            severity: "warn",
            delta: -10,
            title: "У отправителя отсутствует DMARC",
            detail:
              "Gmail и Яндекс требуют DMARC для стабильной доставляемости.",
          });
        } else if (
          dnsInfo.dmarc?.status === "ok" &&
          dnsInfo.dmarc.values?.some((v) => /\bp\s*=\s*none\b/i.test(v))
        ) {
          factors.push({
            id: "sender_dmarc_none",
            group: "sender",
            severity: "info",
            delta: -2,
            title: "DMARC в режиме мониторинга (p=none)",
            detail:
              "Базовая проверка пройдена; политика quarantine/reject даёт выше доверие.",
          });
        }
        if (
          dnsInfo.spf?.status === "ok" &&
          dnsInfo.dkim?.status === "ok" &&
          dnsInfo.dmarc?.status === "ok"
        ) {
          factors.push({
            id: "sender_dns_ok",
            group: "sender",
            severity: "good",
            delta: 3,
            title: "SPF, DKIM и DMARC настроены",
            detail: `Домен отправителя ${senderDomain} прошёл базовую DNS-проверку.`,
          });
        }
        if (
          dnsInfo.mx?.status === "missing" ||
          dnsInfo.mx?.status === "invalid"
        ) {
          factors.push({
            id: "sender_mx_missing",
            group: "sender",
            severity: "warn",
            delta: -10,
            title: "Нет MX-записей у домена отправителя",
            detail:
              "Многие фильтры отклоняют письма с доменов, не принимающих почту.",
          });
        }

        const attempts14d = metrics.sent14d + metrics.failed14d;
        if (attempts14d >= 5) {
          const bounceRate = metrics.bounces14d / attempts14d;
          if (bounceRate >= 0.1) {
            factors.push({
              id: "sender_high_bounce_rate",
              group: "sender",
              severity: "error",
              delta: -20,
              title: `Высокий процент недоставок ящика (${Math.round(bounceRate * 100)}%)`,
              detail: `За 14 дней зафиксировано ${metrics.bounces14d} bounce из ${attempts14d} отправок.`,
            });
          } else if (bounceRate >= 0.05) {
            factors.push({
              id: "sender_elevated_bounce_rate",
              group: "sender",
              severity: "warn",
              delta: -10,
              title: `Повышенный процент недоставок (${Math.round(bounceRate * 100)}%)`,
              detail: `За 14 дней: ${metrics.bounces14d} bounce из ${attempts14d} отправок.`,
            });
          }
        } else if (
          metrics.sentTotal === 0 &&
          (overview.warmupProgress?.score ?? 0) < 20
        ) {
          factors.push({
            id: "sender_cold",
            group: "sender",
            severity: "info",
            delta: -5,
            title: "Новый ящик без истории отправок",
            detail:
              "У новых ящиков фильтры осторожнее; прогрев и ответы повышают доверие.",
          });
        }
      }
    }

    // 2. Recipients evaluation (MX + suppression + historical bounces + engagement)
    const recipients = [];
    const domainMxMemo = new Map();

    for (const address of uniqueRecipients) {
      if (!isValidEmailSyntax(address)) {
        recipients.push({
          email: address,
          status: "invalid",
          blacklistState: "risk",
          badge: "Некорректный email",
          detail:
            "Проверьте синтаксис адреса — отправить на него не получится.",
          provider: "",
          mxStatus: "invalid",
          engaged: false,
        });
        continue;
      }

      const [localPart, domain] = address.split("@");
      const history = queryRecipientHistory(store, address, mailboxId);
      if (!domainMxMemo.has(domain)) {
        domainMxMemo.set(domain, await getRecipientMx(domain, now));
      }
      const mx = domainMxMemo.get(domain);

      let status = "ok";
      let blacklistState = "no_known_blocks";
      let badge = "Блокировок не найдено";
      let detail = "Подтверждённых отказов и стоп-листов по этому адресу нет.";

      if (history.suppressionReason) {
        status = "blocked";
        blacklistState = "blocked";
        badge =
          history.suppressionReason === "unsubscribe"
            ? "Отписался"
            : history.suppressionReason === "bounce"
              ? "Недоставка (стоп-лист)"
              : "В чёрном списке";
        detail =
          history.suppression.scope === "domain"
            ? "Домен " + history.suppression.entry + " в стоп-листе"
            : suppressionLabel(history.suppressionReason);
      } else if (history.lastFailure) {
        const last = history.lastFailure;
        // Prefer the actual SMTP reply over words or numbers in outgoing copy.
        const failure = classifyDeliveryFailure(
          last.raw_excerpt ||
            [last.smtp_code, last.enhanced_status].filter(Boolean).join(" ") ||
            [last.error, last.subject, last.body].filter(Boolean).join("\n"),
        );
        if (failure.hard) {
          status = failure.code;
          blacklistState = "blocked";
          badge = failure.label;
          detail =
            failure.code === "policy_block"
              ? "Ранее почтовый сервер получателя отклонил письмо политикой/антиспамом."
              : failure.code === "user_unknown"
                ? "Ранее сервер получателя сообщил, что такой почтовый ящик не существует."
                : "Ранее по этому адресу приходил отчёт о недоставке.";
        } else {
          status = "soft_bounce";
          blacklistState = "risk";
          badge = failure.label;
          detail =
            "Ранее фиксировался временный отказ (переполненный ящик или лимит).";
        }
      } else if (mx.status === "missing" || mx.status === "null_mx") {
        status = "no_mx";
        blacklistState = "blocked";
        badge =
          mx.status === "null_mx"
            ? "Домен не принимает почту (Null MX)"
            : "Не найден почтовый сервер";
        detail =
          mx.status === "null_mx"
            ? `Домен ${domain} явно отключил приём почты записью Null MX (0 .).`
            : `У домена ${domain} не найдено доступного адреса для доставки по MX, A или AAAA.`;
      } else if (history.senderWarning) {
        status = "soft_bounce";
        blacklistState = "risk";
        badge = "Проблема доставки с этого ящика";
        detail = history.senderWarning.summary_ru;
      } else if (NOREPLY_PREFIXES.has(localPart)) {
        status = "noreply";
        blacklistState = "risk";
        badge = "Технический адрес (no-reply)";
        detail =
          "Письма на no-reply адреса обычно игнорируются или отклоняются.";
      } else if (DISPOSABLE_DOMAINS.has(domain)) {
        status = "disposable";
        blacklistState = "risk";
        badge = "Одноразовая почта";
        detail = `Домен ${domain} относится к временным почтовым сервисам.`;
      } else if (mx.status === "implicit") {
        status = "implicit_mx";
        badge = "Доставка возможна без MX";
        detail = `У домена ${domain} нет MX, но есть запись A или AAAA. Доставка возможна, если сервер по этому адресу принимает почту.`;
      } else if (mx.status === "unavailable") {
        status = "dns_unavailable";
        badge = "Проверка DNS не завершена";
        detail =
          "Временная ошибка DNS. Повторите проверку домена получателя позже.";
      } else if (history.replyCount > 0) {
        status = "engaged";
        blacklistState = "no_known_blocks";
        badge = "Ранее отвечал вам";
        detail = `В истории есть ${history.replyCount} входящ. писем от этого контакта — высокий шанс попадания во «Входящие».`;
      } else if (history.sentCount >= 3) {
        status = "no_response";
        badge = `Нет ответа (${history.sentCount} писем)`;
        detail =
          "Ответов пока нет. По отсутствию ответов нельзя судить о доставке письма.";
      }

      recipients.push({
        email: address,
        status,
        blacklistState,
        badge,
        detail,
        provider: mx.provider || "",
        mxStatus: mx.status,
        engaged: history.replyCount > 0,
        sentCount: history.sentCount,
        replyCount: history.replyCount,
        bounceCount: history.bounceCount,
      });
    }

    // Aggregate recipient factors into overall score
    const invalidRecipients = recipients.filter((r) => r.status === "invalid");
    const blockedRecipients = recipients.filter((r) =>
      ["blocked", "policy_block", "user_unknown", "bounce"].includes(r.status),
    );
    const noMxRecipients = recipients.filter((r) => r.status === "no_mx");
    const noreplyRecipients = recipients.filter((r) => r.status === "noreply");
    const disposableRecipients = recipients.filter(
      (r) => r.status === "disposable",
    );
    const softBounceRecipients = recipients.filter(
      (r) => r.status === "soft_bounce",
    );
    const noResponseRecipients = recipients.filter(
      (r) => r.status === "no_response",
    );
    const engagedRecipients = recipients.filter((r) => r.engaged);

    if (invalidRecipients.length) {
      addLimit(15, {
        id: "recipient_invalid",
        group: "recipient",
        severity: "error",
        delta: -50,
        title: `Некорректный email: ${invalidRecipients[0].email}`,
        detail: "Исправьте опечатку в адресе получателя.",
      });
    }
    if (blockedRecipients.length) {
      addLimit(8, {
        id: "recipient_blocked",
        group: "recipient",
        severity: "error",
        delta: -70,
        title: `${blockedRecipients[0].badge} (${blockedRecipients[0].email})`,
        detail: blockedRecipients[0].detail,
      });
    }
    if (noMxRecipients.length) {
      addLimit(5, {
        id: "recipient_no_mx",
        group: "recipient",
        severity: "error",
        delta: -75,
        title: noMxRecipients[0].badge,
        detail: noMxRecipients[0].detail,
      });
    }
    for (const status of ["implicit_mx", "dns_unavailable"]) {
      const recipient = recipients.find((r) => r.status === status);
      if (recipient)
        factors.push({
          id: `recipient_${status}`,
          group: "recipient",
          severity: status === "implicit_mx" ? "warn" : "info",
          delta: 0,
          title: recipient.badge,
          detail: recipient.detail,
        });
    }
    if (noreplyRecipients.length) {
      factors.push({
        id: "recipient_noreply",
        group: "recipient",
        severity: "warn",
        delta: -25,
        title: "Получатель — технический адрес no-reply",
        detail: noreplyRecipients[0].detail,
      });
    }
    if (disposableRecipients.length) {
      factors.push({
        id: "recipient_disposable",
        group: "recipient",
        severity: "warn",
        delta: -25,
        title: "Одноразовый почтовый домен",
        detail: disposableRecipients[0].detail,
      });
    }
    if (softBounceRecipients.length) {
      factors.push({
        id: "recipient_soft_bounce",
        group: "recipient",
        severity: "warn",
        delta: -15,
        title: softBounceRecipients[0].badge,
        detail: softBounceRecipients[0].detail,
      });
    }
    if (noResponseRecipients.length) {
      factors.push({
        id: "recipient_no_response",
        group: "recipient",
        severity: "info",
        delta: 0,
        title: noResponseRecipients[0].badge,
        detail: noResponseRecipients[0].detail,
      });
    }
    if (uniqueRecipients.length > 5) {
      factors.push({
        id: "many_recipients",
        group: "recipient",
        severity: "warn",
        delta: -8,
        title: `Много получателей в одном письме (${uniqueRecipients.length})`,
        detail:
          "Для рассылки на много адресов лучше использовать кампанию, а не массовый To/Cc.",
      });
    }
    if (
      engagedRecipients.length &&
      !blockedRecipients.length &&
      !noMxRecipients.length
    ) {
      factors.push({
        id: "recipient_engaged",
        group: "recipient",
        severity: "good",
        delta: 10,
        title: "С получателем уже была переписка",
        detail:
          "Почтовые фильтры почти всегда доставляют продолжение диалога во «Входящие».",
      });
    }

    // 3. Content evaluation
    const contentAnalysis = analyzeMessageContent({
      subject,
      body,
      format,
      attachments,
      senderDomain,
    });
    factors.push(...contentAnalysis.factors);

    // 4. Overall blacklist check summary (honest protocol transparency)
    let blacklistCheck;
    if (!uniqueRecipients.length) {
      blacklistCheck = {
        state: "pending",
        knownBlock: false,
        label: "Укажите получателя",
        note: "Проверим стоп-лист, прошлые отказы (5.7.x / 5.1.1) и MX домена. Скрытый личный ЧС на стороне Gmail/Яндекса протокол SMTP не раскрывает.",
      };
    } else if (blockedRecipients.length || noMxRecipients.length) {
      const primary = blockedRecipients[0] || noMxRecipients[0];
      blacklistCheck = {
        state: "blocked",
        knownBlock: true,
        label: primary.badge,
        note: primary.detail,
      };
    } else if (
      invalidRecipients.length ||
      softBounceRecipients.length ||
      disposableRecipients.length ||
      noreplyRecipients.length
    ) {
      const primary =
        invalidRecipients[0] ||
        softBounceRecipients[0] ||
        disposableRecipients[0] ||
        noreplyRecipients[0];
      blacklistCheck = {
        state: "risk",
        knownBlock: false,
        label: primary.badge,
        note: "Личный ЧС на стороне почты получателя скрыт протоколом SMTP; показаны реальные сигналы риска.",
      };
    } else if (engagedRecipients.length) {
      blacklistCheck = {
        state: "engaged",
        knownBlock: false,
        label: "Ранее отвечал · не в ЧС у вас",
        note: "В истории есть ответы от этого контакта и нет отказов. Скрытый ЧС у внешнего провайдера технически не виден.",
      };
    } else {
      blacklistCheck = {
        state: "no_known_blocks",
        knownBlock: false,
        label: "Блокировок не найдено",
        note: "Нет в стоп-листе и не было отказов сервера. Личный ЧС на стороне Gmail/Яндекса/Mail.ru скрыт протоколом SMTP.",
      };
    }

    // 5. Compute final bounded score
    const hasAnyInput =
      Boolean(mailboxId) ||
      uniqueRecipients.length > 0 ||
      Boolean(subject.trim()) ||
      Boolean(
        contentAnalysis.stats.bodyLength ||
        contentAnalysis.stats.linkCount ||
        contentAnalysis.imageCount,
      ) ||
      attachments.length > 0;

    if (!hasAnyInput) {
      return {
        ready: false,
        score: null,
        level: "idle",
        label: "Ожидает данных",
        blacklistCheck,
        sender: senderSummary,
        recipients,
        factors,
        stats: contentAnalysis.stats,
        checkedAt: now,
      };
    }

    // Start from 92 so only genuinely strong setups (or engaged contacts) reach 95-98%
    const base = 92;
    const totalDelta = factors.reduce(
      (sum, f) => sum + (Number(f.delta) || 0),
      0,
    );
    const score = Math.max(0, Math.min(hardCap, base + totalDelta));
    if (capFactor && base + totalDelta > hardCap)
      capFactor.detail += ` По этой причине итоговая оценка ограничена ${hardCap}%.`;
    const level = score >= 75 ? "high" : score >= 45 ? "medium" : "low";
    const label =
      level === "high" ? "Высокая" : level === "medium" ? "Средняя" : "Низкая";

    // Sort factors: errors first, then warnings, then info, then positives
    const order = { error: 0, warn: 1, info: 2, good: 3 };
    factors.sort(
      (a, b) =>
        (order[a.severity] ?? 9) - (order[b.severity] ?? 9) ||
        Math.abs(b.delta) - Math.abs(a.delta),
    );

    return {
      ready: true,
      score,
      level,
      label,
      blacklistCheck,
      sender: senderSummary,
      recipients,
      factors,
      stats: contentAnalysis.stats,
      checkedAt: now,
    };
  }
  return Object.assign(evaluate, { getRecipientMx });
}

const MAX_DSN_BYTES = 65536;
const MAX_DIAG_LEN = 2000;

const ALLOWED_DELIST_HOSTS = new Set([
  "spamhaus.org",
  "www.spamhaus.org",
  "check.spamhaus.org",
  "barracudacentral.org",
  "www.barracudacentral.org",
  "sender.office.com",
  "postmaster.google.com",
  "support.google.com",
  "postmaster.mail.ru",
  "help.mail.ru",
  "yandex.ru",
  "yandex.com",
  "www.spamcop.net",
  "spamcop.net",
  "talosintelligence.com",
  "www.talosintelligence.com",
  "senderscore.org",
  "www.senderscore.org",
]);

const RBL_PATTERNS = [
  {
    name: "Spamhaus",
    re: /\bspamhaus\b|\bzen\.spamhaus\b|\bsbl\b|\bxbl\b|\bpbl\b|\bdbl\.spamhaus\b/i,
    delistUrl: (ip) =>
      ip
        ? `https://check.spamhaus.org/listed/?searchterm=${encodeURIComponent(ip)}`
        : "https://check.spamhaus.org/",
  },
  {
    name: "Barracuda",
    re: /\bbarracuda\b|\bb\.barracudacentral\b/i,
    delistUrl: () => "https://www.barracudacentral.org/rbl/removal-request",
  },
  {
    name: "SpamCop",
    re: /\bspamcop\b|\bbl\.spamcop\.net\b/i,
    delistUrl: (ip) =>
      ip
        ? `https://www.spamcop.net/w3m?action=checkblock&ip=${encodeURIComponent(ip)}`
        : "https://www.spamcop.net/bl.shtml",
  },
  {
    name: "SORBS",
    re: /\bsorbs\b/i,
    delistUrl: () => "",
  },
  {
    name: "UCEPROTECT",
    re: /\buceprotect\b/i,
    delistUrl: () => "",
  },
  {
    name: "Proofpoint",
    re: /\bproofpoint\b|\bpphosted\b/i,
    delistUrl: () => "",
  },
  {
    name: "Cloudmark",
    re: /\bcloudmark\b|\bcsi\.cloudmark\b/i,
    delistUrl: () => "",
  },
  {
    name: "Microsoft Blocklist",
    re: /\bsender\.office\.com\b|\bs3140\b|\bs3150\b|\bas\(1450\)/i,
    delistUrl: () => "https://sender.office.com/",
  },
];

function isValidIpv4(ip) {
  const parts = String(ip || "").split(".");
  if (parts.length !== 4) return false;
  return parts.every((part) => {
    if (!/^\d{1,3}$/.test(part)) return false;
    const n = Number(part);
    return n >= 0 && n <= 255;
  });
}

function isPublicIpv4(ip) {
  if (!isValidIpv4(ip)) return false;
  const [a, b] = ip.split(".").map(Number);
  if (a === 10 || a === 127 || a === 0) return false;
  if (a === 169 && b === 254) return false;
  if (a === 172 && b >= 16 && b <= 31) return false;
  if (a === 192 && b === 168) return false;
  if (a >= 224) return false;
  return true;
}

export function detectProviderFromHost(text) {
  const s = String(text || "").toLowerCase();
  if (!s) return "other";
  if (
    s.includes("protection.outlook.com") ||
    s.includes("outlook.com") ||
    s.includes("hotmail.com") ||
    s.includes("office365") ||
    s.includes("microsoft") ||
    s.includes("eurprd") ||
    s.includes("namprd")
  )
    return "microsoft";
  if (
    s.includes("google.com") ||
    s.includes("gmail.com") ||
    s.includes("googlemail.com") ||
    s.includes("gsmtp")
  )
    return "google";
  if (
    s.includes("yandex.ru") ||
    s.includes("yandex.net") ||
    s.includes("ya.ru")
  )
    return "yandex";
  if (
    s.includes("mail.ru") ||
    s.includes("mxs.mail.ru") ||
    s.includes("bk.ru") ||
    s.includes("list.ru") ||
    s.includes("inbox.ru")
  )
    return "mailru";
  return "other";
}

function sanitizeDelistUrl(rawUrl) {
  if (!rawUrl) return "";
  try {
    const parsed = new URL(String(rawUrl).trim());
    if (parsed.protocol !== "https:") return "";
    if (parsed.username || parsed.password) return "";
    if (!ALLOWED_DELIST_HOSTS.has(parsed.hostname.toLowerCase())) return "";
    return parsed.href;
  } catch {
    return "";
  }
}

function extractSafeUrl(text) {
  const matches = String(text || "").matchAll(/https:\/\/[^\s<>()[\]"']+/gi);
  for (const match of matches) {
    const cleaned = match[0].replace(/[.,!?;:'"]+$/, "");
    const safe = sanitizeDelistUrl(cleaned);
    if (safe) return safe;
  }
  return "";
}

function extractSenderIp(text) {
  const s = String(text || "");
  const bracketed = s.match(/\[(\d{1,3}(?:\.\d{1,3}){3})\]/);
  if (bracketed && isPublicIpv4(bracketed[1])) return bracketed[1];
  const labeled = s.match(
    /(?:client\s+host|ip|address|from)\s*[:=]?\s*(\d{1,3}(?:\.\d{1,3}){3})/i,
  );
  if (labeled && isPublicIpv4(labeled[1])) return labeled[1];
  for (const match of s.matchAll(/\b(\d{1,3}(?:\.\d{1,3}){3})\b/g)) {
    if (isPublicIpv4(match[1])) return match[1];
  }
  return "";
}

function parseRfc3464Fields(rawText) {
  const text = String(rawText || "")
    .slice(0, MAX_DSN_BYTES)
    .replace(/\r\n/g, "\n")
    .replace(/\r/g, "\n");
  const fields = new Map();
  let currentKey = "";
  for (const line of text.split("\n")) {
    if (!line.trim()) {
      currentKey = "";
      continue;
    }
    if (/^[ \t]+/.test(line) && currentKey) {
      const prev = fields.get(currentKey) || "";
      fields.set(currentKey, `${prev} ${line.trim()}`.trim());
      continue;
    }
    const idx = line.indexOf(":");
    if (idx <= 0) {
      currentKey = "";
      continue;
    }
    const key = line.slice(0, idx).trim().toLowerCase();
    const val = line.slice(idx + 1).trim();
    if (/^[a-z0-9-]+$/.test(key)) {
      currentKey = key;
      if (!fields.has(key) || key === "diagnostic-code" || key === "status") {
        fields.set(key, val);
      }
    }
  }
  return fields;
}

function stripTypePrefix(value) {
  const s = String(value || "").trim();
  const idx = s.indexOf(";");
  if (idx > 0 && idx < 20 && /^[a-z0-9-]+$/i.test(s.slice(0, idx).trim())) {
    return s.slice(idx + 1).trim();
  }
  return s;
}

function extractEmail(value) {
  const s = stripTypePrefix(value);
  const angle = s.match(/<([^<>\s@]+@[^<>\s@]+)>/);
  if (angle) return angle[1].toLowerCase();
  const plain = s.match(
    /\b([a-z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-z0-9-]+(?:\.[a-z0-9-]+)+)\b/i,
  );
  return plain ? plain[1].toLowerCase() : "";
}

function detectRbl(text, senderIp) {
  const sample = String(text || "");
  for (const item of RBL_PATTERNS) {
    if (item.re.test(sample)) {
      return {
        name: item.name,
        delistUrl: sanitizeDelistUrl(item.delistUrl(senderIp)),
      };
    }
  }
  if (/\b(?:rbl|dnsbl|blocklist|blacklist|blacklisted)\b/i.test(sample)) {
    return {
      name: "DNSBL / Blacklist",
      delistUrl: extractSafeUrl(sample),
    };
  }
  return { name: "", delistUrl: "" };
}

export function isNonStandardBounce(parsed) {
  if (!parsed) return false;
  const from = String(
    parsed.from?.value?.[0]?.address || parsed.from?.text || "",
  ).toLowerCase();
  const returnPath = String(
    parsed.headers?.get?.("return-path")?.value ||
      parsed.headers?.get?.("return-path") ||
      "",
  )
    .trim()
    .toLowerCase();
  const subject = String(parsed.subject || "").toLowerCase();
  const text = String(parsed.text || "").slice(0, 4000);

  const daemonSender =
    returnPath === "<>" ||
    /^(?:mailer-daemon|postmaster|mail-daemon|bounces?)@/i.test(from) ||
    from.includes("mailer-daemon") ||
    from.includes("mail delivery");

  const bounceSubject =
    /undelivered|undeliverable|delivery\s+status\s+notification|failed\s+to\s+deliver|mail\s+delivery\s+failed|returned\s+mail|не\s+доставлено|письмо\s+не\s+доставлено/i.test(
      subject,
    );

  const bounceBody =
    /\b(?:diagnostic-code|final-recipient|reporting-mta|remote-mta)\s*:/i.test(
      text,
    ) ||
    (/\b(?:550|551|552|553|554|421|450|451|452)\b/.test(text) &&
      /\b[45]\.\d\.\d{1,3}\b/.test(text));

  if (daemonSender && (bounceSubject || bounceBody)) return true;
  if (bounceSubject && bounceBody) return true;
  return false;
}

// Nodemailer exposes the reply code separately and often repeats it in response.
export function smtpReply(error) {
  const code = String(error.responseCode || "");
  const text = String(error.response || error.message || "")
    .trim()
    .slice(0, MAX_DIAG_LEN);
  return /^[45]\d\d$/.test(code) && !text.startsWith(code)
    ? [code, text].filter(Boolean).join(" ")
    : text;
}

export function parseDsn({
  deliveryStatus = "",
  text = "",
  subject = "",
  smtpError = "",
  recipient = "",
} = {}) {
  const statusBlock = String(deliveryStatus || "").slice(0, MAX_DSN_BYTES);
  const bodySample = String(text || "").slice(0, 8000);
  const fields = parseRfc3464Fields(statusBlock || bodySample);

  const action = String(fields.get("action") || "").toLowerCase();
  let enhancedStatus = String(fields.get("status") || "").trim();
  const diagnosticRaw =
    fields.get("diagnostic-code") || String(smtpError || "").trim() || "";
  const diagnosticCode = stripTypePrefix(diagnosticRaw).slice(0, MAX_DIAG_LEN);

  const combined = [diagnosticCode, statusBlock, bodySample, smtpError, subject]
    .filter(Boolean)
    .join("\n")
    .slice(0, 12000);

  if (!/^[245]\.\d\.\d{1,3}$/.test(enhancedStatus)) {
    const match = combined.match(/\b([45]\.\d\.\d{1,3})\b/);
    enhancedStatus = match ? match[1] : "";
  }

  let smtpCode = "";
  const smtpMatch =
    diagnosticCode.match(/\b([45]\d\d)\b/) ||
    combined.match(/\bwith\s+code\s+([45]\d\d)\b/i) ||
    combined.match(/\b([45]\d\d)[ -][45]\.\d\.\d{1,3}\b/);
  if (smtpMatch) smtpCode = smtpMatch[1];

  const reportingMta = stripTypePrefix(fields.get("reporting-mta") || "").slice(
    0,
    255,
  );
  let remoteMta = stripTypePrefix(fields.get("remote-mta") || "").slice(0, 255);
  if (!remoteMta) {
    const hostMatch = combined.match(/host\s+'?([a-z0-9.-]+\.[a-z]{2,})'?/i);
    if (hostMatch) remoteMta = hostMatch[1].toLowerCase();
  }

  const finalRecipient =
    extractEmail(fields.get("final-recipient") || "") ||
    extractEmail(fields.get("original-recipient") || "") ||
    extractEmail(recipient);

  const senderIp = extractSenderIp(`${diagnosticCode}\n${bodySample}`);
  const rbl = detectRbl(combined, senderIp);
  const delistUrl = extractSafeUrl(combined) || rbl.delistUrl;
  const provider = detectProviderFromHost(`${remoteMta} ${combined}`);

  const classification = classifyDsn({
    action,
    enhancedStatus,
    smtpCode,
    diagnosticCode,
    combined,
    rblName: rbl.name,
  });

  const excerptLines = [
    reportingMta ? `Reporting-MTA: ${reportingMta}` : "",
    remoteMta ? `Remote-MTA: ${remoteMta}` : "",
    finalRecipient ? `Final-Recipient: ${finalRecipient}` : "",
    action ? `Action: ${action}` : "",
    enhancedStatus ? `Status: ${enhancedStatus}` : "",
    diagnosticCode ? `Diagnostic-Code: ${diagnosticCode}` : "",
  ].filter(Boolean);

  return {
    action: action || (enhancedStatus.startsWith("4.") ? "delayed" : "failed"),
    enhancedStatus,
    smtpCode,
    diagnosticCode: diagnosticCode || bodySample.trim().slice(0, 600),
    reportingMta,
    remoteMta,
    finalRecipient,
    senderIp,
    rblName: rbl.name,
    delistUrl,
    provider,
    rawExcerpt: (excerptLines.length
      ? excerptLines.join("\n")
      : bodySample
    ).slice(0, 4000),
    ...classification,
  };
}

function classifyDsn({
  action,
  enhancedStatus,
  smtpCode,
  diagnosticCode,
  combined,
  rblName,
}) {
  const sample = `${diagnosticCode}\n${combined}`;
  const is4xx =
    action === "delayed" ||
    enhancedStatus.startsWith("4.") ||
    /^4\d\d$/.test(smtpCode);

  // A temporary reply takes precedence even when it mentions a blocklist or SPF.
  if (!is4xx && rblName) {
    return {
      category: "rbl_block",
      severity: "critical",
      confidence: "confirmed",
      suppressLead: false,
      pauseMailbox: "block",
      policyReason: "SPAM_RBL_BLOCK",
      pauseMinutes: 0,
      authIssue: "",
    };
  }

  // 2. Authentication / DNS configuration rejection by recipient MTA
  if (
    !is4xx &&
    (["5.7.26", "5.7.25", "5.7.23", "5.7.27", "5.7.24"].includes(
      enhancedStatus,
    ) ||
      /\b(?:dmarc\s+fail|dkim\s+(?:fail|signature|required)|spf\s+(?:fail|check)|reverse\s+dns|ptr\s+record|missing\s+ptr|unauthenticated\s+email|550[- ]5\.7\.2[3567])\b/i.test(
        sample,
      ))
  ) {
    const authIssue = /dmarc/i.test(sample)
      ? "DMARC"
      : /dkim/i.test(sample)
        ? "DKIM"
        : /ptr|reverse\s+dns/i.test(sample)
          ? "PTR"
          : /spf/i.test(sample)
            ? "SPF"
            : "SPF/DKIM/DMARC";
    return {
      category: "auth_fail",
      severity: "critical",
      confidence: "confirmed",
      suppressLead: false,
      pauseMailbox: "block",
      policyReason: "POLICY_BLOCK",
      pauseMinutes: 0,
      authIssue,
    };
  }

  // 3. Soft / temporary bounce (rate limit, greylisting, mailbox full)
  if (
    is4xx ||
    ["5.2.2", "4.2.2", "4.7.0", "4.7.1", "4.7.28"].includes(enhancedStatus) ||
    /\b(?:mailbox\s+full|over\s+quota|quota\s+exceeded|rate\s+limit|too\s+many\s+(?:messages|connections|requests)|temporarily\s+deferred|try\s+again\s+later|greylist)\b/i.test(
      sample,
    )
  ) {
    const isRateLimit =
      /^4\.7\./.test(enhancedStatus) ||
      ["421", "450", "451", "452"].includes(smtpCode) ||
      /\b(?:rate\s+limit|too\s+many|throttl|unusual\s+rate)\b/i.test(sample);
    return {
      category: "soft_bounce",
      severity: "warning",
      confidence: "confirmed",
      suppressLead: false,
      pauseMailbox: isRateLimit ? "pause" : "none",
      policyReason: isRateLimit ? "RATE_LIMIT" : "",
      pauseMinutes: isRateLimit ? 20 : 0,
      authIssue: "",
    };
  }

  // 4. Hard bounce — recipient address/domain does not exist
  if (
    ["5.1.1", "5.1.2", "5.1.3", "5.1.6", "5.1.10", "5.4.4"].includes(
      enhancedStatus,
    ) ||
    ((!enhancedStatus || enhancedStatus === "5.0.0") &&
      /\b(?:user\s+unknown|no\s+such\s+user|does\s+not\s+exist|mailbox\s+(?:unavailable|not\s+found|disabled)|unknown\s+(?:user|recipient)|recipient\s+not\s+found|invalid\s+recipient|bad\s+destination\s+mailbox)\b/i.test(
        sample,
      ))
  ) {
    return {
      category: "hard_bounce",
      severity: "info",
      confidence: "confirmed",
      suppressLead: true,
      pauseMailbox: "none",
      policyReason: "",
      pauseMinutes: 0,
      authIssue: "",
    };
  }

  // 5. Content / size / attachment rejection
  if (
    ["5.2.3", "5.3.4", "5.6.0", "5.6.1", "5.6.2"].includes(enhancedStatus) ||
    /\b(?:message\s+too\s+(?:big|large)|exceeds\s+maximum\s+message\s+size|attachment\s+(?:blocked|rejected|prohibited)|unsupported\s+media)\b/i.test(
      sample,
    )
  ) {
    return {
      category: "content_reject",
      severity: "warning",
      confidence: "confirmed",
      suppressLead: false,
      pauseMailbox: "none",
      policyReason: "",
      pauseMinutes: 0,
      authIssue: "",
    };
  }

  // 6. Spam / policy / reputation rejection (5.7.x or explicit spam policy)
  if (
    enhancedStatus.startsWith("5.7.") ||
    /\b(?:spam|policy\s*(?:reject|block|violation)|reputation|blocked\s+by|access\s+denied|service\s+unavailable|rejected\s+for\s+policy|bulk\s+mail|unsolicited|suspicious\s+message)\b/i.test(
      sample,
    )
  ) {
    return {
      category: "policy_spam",
      severity: "critical",
      confidence: "confirmed",
      suppressLead: false,
      pauseMailbox: "threshold",
      policyReason: "POLICY_BLOCK",
      pauseMinutes: 60,
      authIssue: "",
    };
  }

  // A generic refusal alone does not establish that the address is invalid.
  return {
    category: "hard_bounce",
    severity: "info",
    confidence: "likely",
    suppressLead: false,
    pauseMailbox: "none",
    policyReason: "",
    pauseMinutes: 0,
    authIssue: "",
  };
}

const MAX_HEADER_BYTES = 65536;
const MAX_EXCERPT_BYTES = 8192;

const DIAGNOSTIC_HEADERS = new Set([
  "authentication-results",
  "arc-authentication-results",
  "received-spf",
  "dkim-signature",
  "from",
  "return-path",
  "reply-to",
  "message-id",
  "list-unsubscribe",
  "list-unsubscribe-post",
  "x-yandex-spam",
  "x-forefront-antispam-report",
  "x-microsoft-antispam",
  "x-mras",
  "x-spam",
  "x-spam-status",
  "x-spam-score",
  "x-spam-flag",
  "x-spam-report",
  "x-spamd-result",
  "x-rspamd-bar",
  "x-rspamd-score",
  "received",
]);

function normalizeHeaderLines(input) {
  if (Array.isArray(input)) {
    const out = [];
    let bytes = 0;
    for (const item of input) {
      const key = String(item?.key || "").toLowerCase();
      const line = String(item?.line || "").slice(0, 4000);
      if (!key && !line) continue;
      bytes += line.length;
      if (bytes > MAX_HEADER_BYTES) break;
      const idx = line.indexOf(":");
      const name =
        key || (idx > 0 ? line.slice(0, idx).trim().toLowerCase() : "");
      const value =
        idx > 0
          ? line
              .slice(idx + 1)
              .replace(/\r?\n[ \t]+/g, " ")
              .trim()
          : "";
      if (name) out.push({ name, value, raw: line.replace(/\r\n/g, "\n") });
    }
    return out;
  }

  const rawText = Buffer.isBuffer(input)
    ? input.subarray(0, MAX_HEADER_BYTES).toString("utf8")
    : String(input || "").slice(0, MAX_HEADER_BYTES);
  const headOnly = rawText.split(/\r?\n\r?\n/, 1)[0] || "";
  const lines = headOnly
    .replace(/\r\n/g, "\n")
    .replace(/\r/g, "\n")
    .split("\n");
  const unfolded = [];
  for (const line of lines) {
    if (!line) continue;
    if (/^[ \t]+/.test(line) && unfolded.length) {
      unfolded[unfolded.length - 1] += " " + line.trim();
    } else {
      unfolded.push(line);
    }
  }
  const out = [];
  for (const line of unfolded) {
    const idx = line.indexOf(":");
    if (idx <= 0) continue;
    const name = line.slice(0, idx).trim().toLowerCase();
    const value = line.slice(idx + 1).trim();
    if (/^[a-z0-9-]+$/.test(name)) {
      out.push({ name, value, raw: `${name}: ${value}` });
    }
  }
  return out;
}

function extractDomain(value) {
  const s = String(value || "").toLowerCase();
  const angle = s.match(/<[^<>\s@]+@([a-z0-9.-]+\.[a-z]{2,})>/i);
  if (angle) return angle[1];
  const plain = s.match(/@([a-z0-9.-]+\.[a-z]{2,})/i);
  if (plain) return plain[1];
  const bare = s.match(/^([a-z0-9.-]+\.[a-z]{2,})$/i);
  return bare ? bare[1] : "";
}

export function organizationalDomain(domain) {
  const parts = String(domain || "")
    .toLowerCase()
    .replace(/\.$/, "")
    .split(".")
    .filter(Boolean);
  if (parts.length <= 2) return parts.join(".");
  const sld = parts.slice(-2).join(".");
  if (
    [
      "co.uk",
      "org.uk",
      "com.au",
      "com.br",
      "com.tr",
      "com.ua",
      "com.ru",
      "net.ru",
      "org.ru",
      "spb.ru",
      "msk.ru",
    ].includes(sld) &&
    parts.length >= 3
  ) {
    return parts.slice(-3).join(".");
  }
  return sld;
}

function parseAuthResults(value) {
  const text = String(value || "");
  if (!text) return null;
  const parsed = {
    spf: { result: "", domain: "", ip: "" },
    dkim: { result: "", domain: "", selector: "" },
    dmarc: { result: "", domain: "", policy: "" },
    compauth: { result: "", reason: "" },
  };
  const spfMatch = text.match(
    /\bspf=(pass|fail|softfail|neutral|none|temperror|permerror)\b([^;]*)/i,
  );
  if (spfMatch) {
    parsed.spf.result = spfMatch[1].toLowerCase();
    const tail = spfMatch[2] || "";
    const dom =
      tail.match(/smtp\.mailfrom=([^\s;)]+)/i) ||
      tail.match(/smtp\.helo=([^\s;)]+)/i);
    if (dom) parsed.spf.domain = extractDomain(dom[1]) || dom[1].toLowerCase();
    const ip = tail.match(/\b(\d{1,3}(?:\.\d{1,3}){3})\b/);
    if (ip) parsed.spf.ip = ip[1];
  }
  const dkimMatch = text.match(
    /\bdkim=(pass|fail|neutral|none|temperror|permerror|policy)\b([^;]*)/i,
  );
  if (dkimMatch) {
    parsed.dkim.result = dkimMatch[1].toLowerCase();
    const tail = dkimMatch[2] || "";
    const d = tail.match(/header\.d=([^\s;)]+)/i);
    const s = tail.match(/header\.s=([^\s;)]+)/i);
    if (d) parsed.dkim.domain = d[1].toLowerCase().replace(/^@/, "");
    if (s) parsed.dkim.selector = s[1];
  }
  const dmarcMatch = text.match(
    /\bdmarc=(pass|fail|bestguesspass|none|temperror|permerror)\b([^;]*)/i,
  );
  if (dmarcMatch) {
    parsed.dmarc.result = dmarcMatch[1].toLowerCase();
    const tail = dmarcMatch[2] || "";
    const d = tail.match(/header\.from=([^\s;)]+)/i);
    const p = tail.match(/\bp=(none|quarantine|reject)\b/i);
    if (d) parsed.dmarc.domain = d[1].toLowerCase();
    if (p) parsed.dmarc.policy = p[1].toLowerCase();
  }
  const compMatch = text.match(
    /\bcompauth=(pass|fail|softpass|none)\b([^;]*)/i,
  );
  if (compMatch) {
    parsed.compauth.result = compMatch[1].toLowerCase();
    const r = (compMatch[2] || "").match(/reason=([0-9]+)/i);
    if (r) parsed.compauth.reason = r[1];
  }
  return parsed;
}

function parseDkimSignature(value) {
  const text = String(value || "");
  if (!text) return { domain: "", selector: "" };
  const d = text.match(/(?:^|;)\s*d\s*=\s*([^;\s]+)/i);
  const s = text.match(/(?:^|;)\s*s\s*=\s*([^;\s]+)/i);
  return {
    domain: d ? d[1].toLowerCase() : "",
    selector: s ? s[1] : "",
  };
}

function parseReceived(receivedHeaders) {
  const hops = [];
  let senderIp = "";
  let hasTls = false;
  for (const value of receivedHeaders.slice(0, 6)) {
    const ipMatch = value.match(/\[(\d{1,3}(?:\.\d{1,3}){3})\]/);
    const tls = /\b(?:ESMTPS|TLSv1\.[23]|using\s+TLS|SMTPS)\b/i.test(value);
    if (tls) hasTls = true;
    const ip = ipMatch ? ipMatch[1] : "";
    if (
      !senderIp &&
      ip &&
      !/^(?:10\.|127\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.)/.test(ip)
    ) {
      senderIp = ip;
    }
    hops.push({ ip, tls, raw: value.slice(0, 240) });
  }
  return { senderIp, hasTls, hops };
}

function parseSpamVerdict(byName) {
  const verdict = {
    engine: "",
    flagged: false,
    score: null,
    threshold: null,
    scl: null,
    bcl: null,
    yandexLevel: null,
    rules: [],
    summary: "",
  };

  // Yandex: X-Yandex-Spam: 1 (clean) | 2 (suspicious) | 4 (spam)
  const yx = byName.get("x-yandex-spam")?.[0];
  if (yx !== undefined) {
    const level = Number(String(yx).trim());
    if (Number.isFinite(level)) {
      verdict.engine = "yandex";
      verdict.yandexLevel = level;
      verdict.flagged = level >= 2;
      verdict.summary =
        level >= 4
          ? "Яндекс пометил письмо как спам (X-Yandex-Spam: 4)"
          : level >= 2
            ? "Яндекс пометил письмо как подозрительное (X-Yandex-Spam: 2)"
            : "Яндекс не отметил письмо как спам (X-Yandex-Spam: 1)";
    }
  }

  // Microsoft Exchange Online Protection
  const forefront = byName.get("x-forefront-antispam-report")?.[0];
  if (forefront) {
    verdict.engine = verdict.engine || "microsoft";
    const scl = forefront.match(/\bSCL:(-?\d+)/i);
    const bcl = forefront.match(/\bBCL:(\d+)/i);
    const sfv = forefront.match(/\bSFV:([A-Z]+)/i);
    const cat = forefront.match(/\bCAT:([A-Z]+)/i);
    const cip = forefront.match(/\bCIP:(\d{1,3}(?:\.\d{1,3}){3})/i);
    if (scl) verdict.scl = Number(scl[1]);
    if (bcl) verdict.bcl = Number(bcl[1]);
    if (verdict.scl !== null && verdict.scl >= 5) verdict.flagged = true;
    if (sfv && ["SPM", "BLK"].includes(sfv[1].toUpperCase()))
      verdict.flagged = true;
    const parts = [];
    if (verdict.scl !== null) parts.push(`SCL=${verdict.scl}`);
    if (verdict.bcl !== null) parts.push(`BCL=${verdict.bcl}`);
    if (cat) parts.push(`CAT=${cat[1]}`);
    if (sfv) parts.push(`SFV=${sfv[1]}`);
    if (cip) verdict.senderIp = cip[1];
    verdict.summary = `Microsoft EOP (${parts.join(", ")})`;
  }

  // Mail.ru
  const mras = byName.get("x-mras")?.[0];
  const xSpam = byName.get("x-spam")?.[0];
  if (mras || xSpam) {
    verdict.engine = verdict.engine || "mailru";
    if (/yes|spam/i.test(String(xSpam || ""))) verdict.flagged = true;
    if (mras) {
      verdict.summary = `Mail.ru (X-Mras: ${String(mras).slice(0, 60)})`;
    }
  }

  // SpamAssassin / Rspamd
  const saStatus = byName.get("x-spam-status")?.[0];
  const spamdResult = byName.get("x-spamd-result")?.[0];
  if (saStatus) {
    verdict.engine = verdict.engine || "spamassassin";
    if (/^yes\b/i.test(saStatus)) verdict.flagged = true;
    const score = saStatus.match(/\bscore=(-?\d+(?:\.\d+)?)/i);
    const req = saStatus.match(/\brequired=(-?\d+(?:\.\d+)?)/i);
    const tests = saStatus.match(/\btests=([^\s;]+)/i);
    if (score) verdict.score = Number(score[1]);
    if (req) verdict.threshold = Number(req[1]);
    if (tests) {
      verdict.rules = tests[1]
        .split(",")
        .map((r) => r.trim())
        .filter(Boolean)
        .slice(0, 15);
    }
    verdict.summary = `SpamAssassin (${verdict.score ?? "?"}/${verdict.threshold ?? "?"})`;
  } else if (spamdResult) {
    verdict.engine = verdict.engine || "rspamd";
    const scoreMatch = spamdResult.match(
      /\[(-?\d+(?:\.\d+)?)\s*\/\s*(\d+(?:\.\d+)?)\]/,
    );
    if (scoreMatch) {
      verdict.score = Number(scoreMatch[1]);
      verdict.threshold = Number(scoreMatch[2]);
      if (verdict.score >= verdict.threshold) verdict.flagged = true;
    }
    const rules = [
      ...spamdResult.matchAll(/\b([A-Z][A-Z0-9_]{2,40})\([^)]*\)/g),
    ].map((m) => m[1]);
    verdict.rules = [...new Set(rules)].slice(0, 15);
    verdict.summary = `Rspamd (${verdict.score ?? "?"}/${verdict.threshold ?? "?"})`;
  }

  return verdict;
}

export function analyzeHeaders(headerInput) {
  const lines = normalizeHeaderLines(headerInput);
  const byName = new Map();
  for (const item of lines) {
    const arr = byName.get(item.name) || [];
    arr.push(item.value);
    byName.set(item.name, arr);
  }

  // Anti-spoofing: trust ONLY the topmost Authentication-Results added by the receiving MTA
  const topAuthHeader =
    byName.get("authentication-results")?.[0] ||
    byName.get("arc-authentication-results")?.[0] ||
    "";
  const auth = parseAuthResults(topAuthHeader) || {
    spf: { result: "", domain: "", ip: "" },
    dkim: { result: "", domain: "", selector: "" },
    dmarc: { result: "", domain: "", policy: "" },
    compauth: { result: "", reason: "" },
  };

  if (!auth.spf.result) {
    const receivedSpf = byName.get("received-spf")?.[0] || "";
    const m = receivedSpf.match(
      /^(pass|fail|softfail|neutral|none|temperror|permerror)\b/i,
    );
    if (m) auth.spf.result = m[1].toLowerCase();
  }

  const dkimSig = parseDkimSignature(byName.get("dkim-signature")?.[0] || "");
  if (!auth.dkim.domain && dkimSig.domain) auth.dkim.domain = dkimSig.domain;
  if (!auth.dkim.selector && dkimSig.selector)
    auth.dkim.selector = dkimSig.selector;

  const fromDomain = extractDomain(byName.get("from")?.[0] || "");
  const returnPathDomain = extractDomain(byName.get("return-path")?.[0] || "");
  const replyToDomain = extractDomain(byName.get("reply-to")?.[0] || "");
  const messageIdDomain = extractDomain(byName.get("message-id")?.[0] || "");

  const fromOrg = organizationalDomain(fromDomain);
  const dkimOrg = organizationalDomain(auth.dkim.domain);
  const spfOrg = organizationalDomain(auth.spf.domain || returnPathDomain);

  const alignment = {
    fromDomain,
    returnPathDomain,
    replyToDomain,
    messageIdDomain,
    dkimAligned: Boolean(fromOrg && dkimOrg && fromOrg === dkimOrg),
    spfAligned: Boolean(fromOrg && spfOrg && fromOrg === spfOrg),
    replyToMismatch: Boolean(
      fromOrg &&
      replyToDomain &&
      organizationalDomain(replyToDomain) !== fromOrg,
    ),
  };

  const received = parseReceived(byName.get("received") || []);
  const spamVerdict = parseSpamVerdict(byName);
  const senderIp =
    spamVerdict.senderIp || auth.spf.ip || received.senderIp || "";

  const listUnsubscribe = byName.get("list-unsubscribe")?.[0] || "";
  const listUnsubscribePost = byName.get("list-unsubscribe-post")?.[0] || "";

  // Build safe bounded excerpt of diagnostic headers only
  const excerptParts = [];
  let excerptBytes = 0;
  let receivedCount = 0;
  for (const item of lines) {
    if (!DIAGNOSTIC_HEADERS.has(item.name)) continue;
    if (item.name === "received") {
      receivedCount++;
      if (receivedCount > 4) continue;
    }
    const clean = `${item.name}: ${item.value}`.slice(0, 1000);
    if (excerptBytes + clean.length + 1 > MAX_EXCERPT_BYTES) break;
    excerptParts.push(clean);
    excerptBytes += clean.length + 1;
  }

  return {
    hasHeaders: lines.length > 0,
    auth,
    dkimSignature: dkimSig,
    alignment,
    senderIp,
    hasTls: received.hasTls,
    hopsCount: received.hops.length,
    spamVerdict,
    hasListUnsubscribe: Boolean(listUnsubscribe),
    hasOneClickUnsubscribe: /List-Unsubscribe=One-Click/i.test(
      listUnsubscribePost,
    ),
    rawExcerpt: excerptParts.join("\n"),
  };
}

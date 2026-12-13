import * as dns from "node:dns/promises";
import { domainToASCII } from "node:url";

const MISSING_CODES = new Set(["ENODATA", "ENOTFOUND", "ENOENT"]);
const DEFAULT_TIMEOUT_MS = 2500;
const MAX_SPF_LOOKUPS = 10;
const MAX_SPF_DEPTH = 6;
const CACHE_TTL_MS = 30 * 60 * 1000;
const MEMORY_CACHE_MAX = 500;

const DNSBL_ZONES = [
  { name: "Spamhaus", zone: "zen.spamhaus.org", spamhaus: true },
  { name: "Barracuda", zone: "b.barracudacentral.org", spamhaus: false },
];

function isPublicIpv4(ip) {
  const parts = String(ip || "").split(".");
  if (parts.length !== 4) return false;
  const nums = parts.map((p) => (/^\d{1,3}$/.test(p) ? Number(p) : -1));
  if (nums.some((n) => n < 0 || n > 255)) return false;
  const [a, b] = nums;
  if (a === 10 || a === 127 || a === 0) return false;
  if (a === 169 && b === 254) return false;
  if (a === 172 && b >= 16 && b <= 31) return false;
  if (a === 192 && b === 168) return false;
  if (a >= 224) return false;
  return true;
}

function withTimeout(promise, timeoutMs = DEFAULT_TIMEOUT_MS) {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      timer = setTimeout(
        () =>
          reject(Object.assign(new Error("DNS timeout"), { code: "ETIMEOUT" })),
        timeoutMs,
      );
    }),
  ]).finally(() => clearTimeout(timer));
}

export async function inspectSpfLookups(
  domain,
  { resolver = dns, timeoutMs = DEFAULT_TIMEOUT_MS } = {},
) {
  const ascii = domainToASCII(
    String(domain || "")
      .toLowerCase()
      .trim(),
  );
  if (!ascii) {
    return { status: "missing", lookups: 0, exceeded: false, record: "" };
  }

  let lookups = 0;
  let rootRecord = "";
  let unavailable = false;
  const visited = new Set();

  async function walk(target, depth) {
    if (depth > MAX_SPF_DEPTH || lookups > 15) return;
    const key = target.toLowerCase();
    if (visited.has(key)) return;
    visited.add(key);

    let rows;
    try {
      rows = await withTimeout(resolver.resolveTxt(key), timeoutMs);
    } catch (error) {
      if (!MISSING_CODES.has(error?.code)) unavailable = true;
      return;
    }

    const spf = rows
      .map((parts) => (Array.isArray(parts) ? parts.join("") : String(parts)))
      .find((value) => value.toLowerCase().startsWith("v=spf1"));
    if (!spf) return;
    if (depth === 0) rootRecord = spf.slice(0, 1000);

    const tokens = spf.split(/\s+/).slice(1);
    for (const rawToken of tokens) {
      const token = rawToken.replace(/^[+\-~?]/, "").toLowerCase();
      if (token.startsWith("include:")) {
        lookups++;
        const nextDomain = token.slice("include:".length).trim();
        if (nextDomain && lookups <= 15) await walk(nextDomain, depth + 1);
      } else if (token.startsWith("redirect=")) {
        lookups++;
        const nextDomain = token.slice("redirect=".length).trim();
        if (nextDomain && lookups <= 15) await walk(nextDomain, depth + 1);
      } else if (
        token === "a" ||
        token.startsWith("a:") ||
        token.startsWith("a/") ||
        token === "mx" ||
        token.startsWith("mx:") ||
        token.startsWith("mx/") ||
        token === "ptr" ||
        token.startsWith("ptr:") ||
        token.startsWith("exists:")
      ) {
        lookups++;
      }
    }
  }

  await walk(ascii, 0);

  if (!rootRecord) {
    return {
      status: unavailable ? "unavailable" : "missing",
      lookups: 0,
      exceeded: false,
      record: "",
    };
  }
  return {
    status:
      lookups > MAX_SPF_LOOKUPS
        ? "permerror"
        : unavailable
          ? "incomplete"
          : "ok",
    ...(unavailable && {
      detail:
        "DNS не ответил при проверке вложенной записи SPF. Число запросов может быть больше.",
    }),
    lookups,
    exceeded: lookups > MAX_SPF_LOOKUPS,
    record: rootRecord,
  };
}

export async function checkDkimSelector(
  domain,
  selector,
  { resolver = dns, timeoutMs = DEFAULT_TIMEOUT_MS } = {},
) {
  const ascii = domainToASCII(
    String(domain || "")
      .toLowerCase()
      .trim(),
  );
  const cleanSelector = String(selector || "").trim();
  if (!ascii || !/^[a-z0-9_-]{1,63}$/i.test(cleanSelector)) {
    return { status: "missing", selector: cleanSelector, domain: ascii };
  }
  try {
    const rows = await withTimeout(
      resolver.resolveTxt(`${cleanSelector}._domainkey.${ascii}`),
      timeoutMs,
    );
    const values = rows
      .map((parts) => (Array.isArray(parts) ? parts.join("") : String(parts)))
      .filter(
        (v) =>
          v.toLowerCase().includes("v=dkim1") || /(?:^|;)\s*p\s*=/i.test(v),
      );
    if (!values.length) {
      return { status: "missing", selector: cleanSelector, domain: ascii };
    }
    const usable = values.some((v) => /(?:^|;)\s*p\s*=\s*[^;\s]+/i.test(v));
    return {
      status: usable ? "ok" : "revoked",
      selector: cleanSelector,
      domain: ascii,
    };
  } catch (error) {
    return {
      status: MISSING_CODES.has(error?.code) ? "missing" : "unavailable",
      selector: cleanSelector,
      domain: ascii,
    };
  }
}

export async function checkPtrRecord(
  ip,
  { resolver = dns, timeoutMs = DEFAULT_TIMEOUT_MS } = {},
) {
  if (!isPublicIpv4(ip)) {
    return { status: "skipped", ip: String(ip || ""), hostnames: [] };
  }
  try {
    const hostnames = await withTimeout(resolver.reverse(ip), timeoutMs);
    const list = (Array.isArray(hostnames) ? hostnames : [])
      .map((h) => String(h).toLowerCase())
      .filter(Boolean)
      .slice(0, 5);
    return {
      status: list.length ? "ok" : "missing",
      ip,
      hostnames: list,
    };
  } catch (error) {
    return {
      status: MISSING_CODES.has(error?.code) ? "missing" : "unavailable",
      ip,
      hostnames: [],
    };
  }
}

export async function checkIpDnsbl(
  ip,
  { resolver = dns, timeoutMs = DEFAULT_TIMEOUT_MS, enabled = false } = {},
) {
  if (!enabled || !isPublicIpv4(ip)) {
    return { status: "skipped", ip: String(ip || ""), listed: [] };
  }
  const reversed = ip.split(".").reverse().join(".");
  const listed = [];
  let unavailable = false;

  await Promise.all(
    DNSBL_ZONES.map(async (entry) => {
      try {
        const answers = await withTimeout(
          resolver.resolve4(`${reversed}.${entry.zone}`),
          timeoutMs,
        );
        const ips = Array.isArray(answers) ? answers.map(String) : [];
        if (!ips.length) return;
        // Spamhaus returns 127.255.255.252/254/255 when queried through blocked public resolvers (e.g. 8.8.8.8)
        if (
          entry.spamhaus &&
          ips.every((addr) => addr.startsWith("127.255.255."))
        ) {
          unavailable = true;
          return;
        }
        listed.push({
          name: entry.name,
          zone: entry.zone,
          codes: ips.slice(0, 4),
        });
      } catch (error) {
        if (!MISSING_CODES.has(error?.code)) unavailable = true;
      }
    }),
  );

  return {
    status: listed.length ? "listed" : unavailable ? "unavailable" : "clean",
    ip,
    listed,
  };
}

export function createDnsReputationService({
  diagnosticsStore = null,
  resolver = null,
  dnsblEnabled = process.env.DIAGNOSTICS_DNSBL_ENABLED === "true",
  dnsServers = process.env.DIAGNOSTICS_DNS_SERVERS || "",
  cacheTtlMs = CACHE_TTL_MS,
  timeoutMs = DEFAULT_TIMEOUT_MS,
} = {}) {
  const mem = new Map();
  let effectiveResolver = resolver || dns;
  if (!resolver && dnsServers.trim()) {
    const servers = dnsServers
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    if (servers.length) {
      const custom = new dns.Resolver();
      custom.setServers(servers);
      effectiveResolver = custom;
    }
  }

  async function cached(key, fn, now = Date.now(), bypassCache = false) {
    if (!bypassCache) {
      const hit = mem.get(key);
      if (hit && hit.expiresAt > now) return hit.value;
      const dbHit = diagnosticsStore?.getCache?.(key, now);
      if (dbHit) {
        if (mem.size >= MEMORY_CACHE_MAX) mem.delete(mem.keys().next().value);
        mem.set(key, { value: dbHit, expiresAt: now + cacheTtlMs });
        return dbHit;
      }
    }
    const value = await fn();
    const ttl = ["unavailable", "incomplete"].includes(value?.status)
      ? 2 * 60 * 1000
      : cacheTtlMs;
    if (mem.size >= MEMORY_CACHE_MAX) mem.delete(mem.keys().next().value);
    mem.set(key, { value, expiresAt: now + ttl });
    diagnosticsStore?.setCache?.(key, value, now, ttl);
    return value;
  }

  return {
    async inspect(
      { domain = "", dkimSelector = "", senderIp = "" },
      options = {},
    ) {
      const now = options.now || Date.now();
      const bypassCache = Boolean(options.bypassCache);
      const tasks = {};

      if (domain) {
        tasks.spf = cached(
          `spf:${domain.toLowerCase()}`,
          () =>
            inspectSpfLookups(domain, {
              resolver: effectiveResolver,
              timeoutMs,
            }),
          now,
          bypassCache,
        );
      }
      if (domain && dkimSelector) {
        tasks.dkim = cached(
          `dkim:${dkimSelector}.${domain.toLowerCase()}`,
          () =>
            checkDkimSelector(domain, dkimSelector, {
              resolver: effectiveResolver,
              timeoutMs,
            }),
          now,
          bypassCache,
        );
      }
      if (senderIp && isPublicIpv4(senderIp)) {
        tasks.ptr = cached(
          `ptr:${senderIp}`,
          () =>
            checkPtrRecord(senderIp, {
              resolver: effectiveResolver,
              timeoutMs,
            }),
          now,
          bypassCache,
        );
        if (dnsblEnabled || options.forceDnsbl) {
          tasks.dnsbl = cached(
            `dnsbl:${senderIp}`,
            () =>
              checkIpDnsbl(senderIp, {
                resolver: effectiveResolver,
                timeoutMs,
                enabled: true,
              }),
            now,
            bypassCache,
          );
        }
      }

      const keys = Object.keys(tasks);
      const values = await Promise.all(keys.map((k) => tasks[k]));
      const out = {};
      keys.forEach((k, i) => {
        out[k] = values[i];
      });
      return out;
    },
    clearMemory() {
      mem.clear();
    },
  };
}

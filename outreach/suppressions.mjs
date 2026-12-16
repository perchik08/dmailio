import { email, requireValue } from "./core.mjs";
import { domainToASCII } from "node:url";
const reasons = ["manual", "bounce", "unsubscribe"];
export function normalizeEntry(value) {
  requireValue(typeof value === "string", "Введите email или домен");
  const entry = value.trim().toLowerCase();
  if (entry.includes("@") && !entry.startsWith("@")) return email(entry);
  const domain = entry.replace(/^@/, "");
  const ascii = domainToASCII(domain);
  requireValue(
    /^[\p{L}\p{N}.-]+$/u.test(domain) &&
      domain.includes(".") &&
      ascii.length <= 253 &&
      ascii
        .split(".")
        .every((label) =>
          /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(label),
        ) &&
      !/^\d+$/.test(ascii.split(".").at(-1)),
    "Некорректный домен",
  );
  return "@" + domain;
}
export function item({ email: entry, reason, created, note }) {
  return {
    entry,
    scope: entry.startsWith("@") ? "domain" : "email",
    reason: reason === "inbox" ? "manual" : reason,
    created,
    note,
  };
}
export function list(store, params) {
  const q = (params.get("q") || "").trim().toLowerCase(),
    reason = params.get("reason"),
    scope = params.get("scope");
  const limit = Number(params.get("limit") || 50),
    offset = Number(params.get("offset") || 0);
  requireValue(
    (!reason || reasons.includes(reason)) &&
      (!scope || ["email", "domain"].includes(scope)) &&
      Number.isSafeInteger(offset) &&
      offset >= 0 &&
      Number.isSafeInteger(limit) &&
      limit >= 0,
    "Некорректные параметры списка",
  );
  const counts = {
      all: 0,
      email: 0,
      domain: 0,
      bounce: 0,
      unsubscribe: 0,
      manual: 0,
    },
    items = [];
  let total = 0;
  for (const row of store.db
    .prepare("SELECT * FROM suppressions ORDER BY created DESC,rowid DESC")
    .iterate()) {
    const x = item(row);
    counts.all++;
    counts[x.scope]++;
    if (reasons.includes(x.reason)) counts[x.reason]++;
    if (
      (reason && reason !== x.reason) ||
      (scope && scope !== x.scope) ||
      (q && !x.entry.includes(q) && !x.note.toLowerCase().includes(q))
    )
      continue;
    if (total++ >= offset && items.length < limit) items.push(x);
  }
  return { items, total, counts };
}
export function add(store, { entry, entries, reason = "manual", note = "" }) {
  requireValue(
    reasons.includes(reason) && typeof note === "string",
    "Проверьте причину и примечание",
  );
  const values =
    entry !== undefined
      ? [normalizeEntry(entry)]
      : typeof entries === "string"
        ? entries.split(/[\r\n,]+/).filter((v) => v.trim())
        : entries;
  requireValue(
    Array.isArray(values) && values.length,
    "Введите email или домен",
  );
  return store.transaction(() => {
    let added = 0,
      skipped = 0;
    const invalid = [],
      items = [];
    for (const value of values) {
      let key;
      try {
        key = normalizeEntry(value);
      } catch {
        invalid.push(String(value));
        continue;
      }
      const existing = store.checkSuppression(key)?.entry === key;
      if (existing) {
        skipped++;
        if (entry === undefined) continue;
      } else added++;
      store.suppress(key, reason, note);
      items.push(store.checkSuppression(key));
    }
    return { ok: true, added, skipped, invalid, items };
  });
}
function cell(value) {
  let s = String(value);
  if (/^\s*[=+@-]|^[\r\n\t]/.test(s)) s = "'" + s;
  return /[",\r\n]/.test(s) ? '"' + s.replaceAll('"', '""') + '"' : s;
}
export function csv(store) {
  const lines = ["entry,scope,reason,created,note"];
  for (const row of store.db
    .prepare("SELECT * FROM suppressions ORDER BY created DESC,rowid DESC")
    .iterate())
    lines.push(Object.values(item(row)).map(cell).join(","));
  return "\ufeff" + lines.join("\r\n") + "\r\n";
}

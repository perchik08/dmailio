import { requireValue } from "./core.mjs";

export function telegramDefaults({ newReply, warmLead, mailboxAlert }) {
  return {
    interactiveEnabled: false,
    hideBody: false,
    publicUrl: "",
    configRev: 1,
    webhookState: "inactive",
    botUsername: "",
    verifiedAt: null,
    lastOutboundAt: null,
    lastInboundAt: null,
    lastError: "",
    events: {
      newReply,
      inboxIncoming: false,
      warmLead,
      weeklyDigest: false,
      authRequired: mailboxAlert,
      spamRblBlock: mailboxAlert,
      policyBlock: mailboxAlert,
      syncError: false,
      bounceSpike: false,
      spamSpike: false,
      warmupComplete: false,
      campaignCompleted: false,
      workerHealth: false,
    },
    digest: {
      weekday: 1,
      time: "09:00",
      timezone: "Europe/Moscow",
      empty: "skip",
    },
  };
}
function validateUrl(value) {
  requireValue(
    typeof value === "string" &&
      /^https?:\/\//i.test(value) &&
      URL.canParse(value),
    "Некорректный адрес кабинета",
  );
  const url = new URL(value);
  requireValue(
    !url.username &&
      !url.password &&
      !url.search &&
      !url.hash &&
      (url.protocol === "https:" ||
        ["localhost", "127.0.0.1"].includes(url.hostname)),
    "Укажите HTTPS-адрес кабинета",
  );
  return url.href.replace(/\/+$/, "");
}
export function publicUrl(t) {
  return validateUrl(
    process.env.OUTREACH_PUBLIC_URL ||
      process.env.PUBLIC_URL ||
      t.publicUrl ||
      "https://lk.dmailio.ru",
  );
}
export function timezoneFormatter(timeZone) {
  try {
    if (typeof timeZone === "string" && /^[a-z]/i.test(timeZone))
      return new Intl.DateTimeFormat("sv-SE", {
        timeZone,
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
      });
  } catch {}
  throw Error("Некорректный часовой пояс");
}
function object(input) {
  requireValue(
    input && typeof input === "object" && !Array.isArray(input),
    "Некорректные настройки",
  );
}
export function mergeEvents(events, input = {}) {
  object(input);
  for (const [key, value] of Object.entries(input)) {
    requireValue(
      Object.hasOwn(events, key) && typeof value === "boolean",
      "Некорректное событие",
    );
    events[key] = value;
  }
}
export function mergeTelegram(t, input = {}) {
  object(input);
  for (const key of ["hideBody", "interactiveEnabled"])
    if (input[key] !== undefined) {
      requireValue(
        typeof input[key] === "boolean",
        "Некорректный переключатель",
      );
      t[key] = input[key];
    }
  if (input.publicUrl !== undefined)
    t.publicUrl = input.publicUrl === "" ? "" : validateUrl(input.publicUrl);
  mergeEvents(t.events, input.events);
  if (input.digest !== undefined) {
    object(input.digest);
    const d = t.digest;
    for (const key of Object.keys(d))
      if (Object.hasOwn(input.digest, key)) d[key] = input.digest[key];
    requireValue(
      Number.isInteger(d.weekday) &&
        d.weekday >= 1 &&
        d.weekday <= 7 &&
        typeof d.time === "string" &&
        /^(?:[01]\d|2[0-3]):[0-5]\d$/.test(d.time) &&
        ["skip", "compact"].includes(d.empty),
      "Некорректное расписание дайджеста",
    );
    timezoneFormatter(d.timezone);
  }
}

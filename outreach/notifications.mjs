import { createHmac } from "node:crypto";
import { requireValue } from "./core.mjs";

const defaults = { newReply: true, warmLead: true, mailboxAlert: true };
const eventKeys = {
  new_reply: "newReply",
  warm_lead: "warmLead",
  mailbox_alert: "mailboxAlert",
};
const titles = {
  test: "Тестовое уведомление Dmailio",
  new_reply: "Новый ответ",
  warm_lead: "Тёплый лид",
  mailbox_alert: "Отправка с ящика заблокирована",
};
function text(event, p) {
  return [
    titles[event],
    p.email,
    p.subject,
    p.snippet,
    p.status === "call"
      ? "Созвон"
      : p.status === "interested"
        ? "Есть интерес"
        : "",
    p.reason,
    p.campaign && "Кампания: " + p.campaign,
    p.mailbox && "Ящик: " + p.mailbox,
  ]
    .filter(Boolean)
    .join("\n")
    .slice(0, 4000);
}
function validUrl(value) {
  if (!/^https?:\/\//i.test(value) || !URL.canParse(value)) return false;
  const url = new URL(value);
  return !!url.hostname && !url.username && !url.password;
}
function check(channel, c) {
  if (channel === "telegram")
    requireValue(
      c.telegramBotToken && c.telegramChatId,
      "Укажите токен Telegram и ID чата",
    );
  else
    requireValue(
      channel === "webhook" && validUrl(c.webhookUrl),
      "Укажите HTTP или HTTPS адрес вебхука",
    );
}
function publicConfig(c) {
  return {
    telegramEnabled: c.telegramEnabled,
    hasTelegramToken: !!c.telegramBotToken,
    telegramChatId: c.telegramChatId,
    webhookEnabled: c.webhookEnabled,
    webhookUrl: c.webhookUrl,
    hasWebhookSecret: !!c.webhookSecret,
    events: c.events,
  };
}
export class Notifications {
  constructor({ store, fetchImpl = fetch, timeoutMs = 8000 }) {
    this.store = store;
    this.db = store.db;
    this.fetchImpl = fetchImpl;
    this.timeoutMs = timeoutMs;
    this.cooldowns = new Map();
  }
  settings() {
    const row = this.db
      .prepare("SELECT config FROM notification_settings WHERE id=1")
      .get();
    return row
      ? JSON.parse(row.config)
      : {
          telegramEnabled: false,
          telegramChatId: "",
          webhookEnabled: false,
          webhookUrl: "",
          events: { ...defaults },
        };
  }
  config() {
    return publicConfig(this.settings());
  }
  save(input) {
    requireValue(
      input && typeof input === "object" && !Array.isArray(input),
      "Некорректные настройки",
    );
    const c = this.settings();
    for (const key of ["telegramEnabled", "webhookEnabled"]) {
      if (input[key] !== undefined) {
        requireValue(
          typeof input[key] === "boolean",
          "Укажите состояние канала",
        );
        c[key] = input[key];
      }
    }
    for (const key of [
      "telegramChatId",
      "webhookUrl",
      "telegramBotToken",
      "webhookSecret",
    ]) {
      requireValue(
        input[key] === undefined || typeof input[key] === "string",
        "Ожидается строка",
      );
    }
    for (const key of ["telegramChatId", "webhookUrl"])
      if (input[key] !== undefined) c[key] = input[key].trim();
    if (c.webhookUrl)
      requireValue(validUrl(c.webhookUrl), "Некорректный адрес вебхука");
    for (const [key, clear] of [
      ["telegramBotToken", "clearTelegramToken"],
      ["webhookSecret", "clearWebhookSecret"],
    ]) {
      if (input[clear] === true) delete c[key];
      else if (input[key]?.trim())
        c[key] = this.store.seal(
          key === "webhookSecret" ? input[key] : input[key].trim(),
        );
    }
    requireValue(
      input.events === undefined ||
        (input.events &&
          typeof input.events === "object" &&
          !Array.isArray(input.events)),
      "Некорректный список событий",
    );
    for (const key of Object.keys(defaults)) {
      const flag = input.events?.[key];
      if (flag !== undefined) {
        requireValue(
          typeof flag === "boolean",
          "Некорректное состояние события",
        );
        c.events[key] = flag;
      }
    }
    for (const channel of ["telegram", "webhook"])
      if (c[channel + "Enabled"]) check(channel, c);
    this.db
      .prepare(
        "INSERT INTO notification_settings VALUES(1,?,?) ON CONFLICT(id) DO UPDATE SET config=excluded.config,updated=excluded.updated",
      )
      .run(JSON.stringify(c), Date.now());
    return publicConfig(c);
  }
  log() {
    return this.db
      .prepare("SELECT * FROM notification_log ORDER BY id DESC LIMIT 30")
      .all()
      .map((row) => ({ ...row, ok: !!row.ok }));
  }
  async test(channel) {
    const c = this.settings();
    check(channel, c);
    return this.send(channel, c, "test", {});
  }
  async emit(event, payload, now = Date.now()) {
    const c = this.settings();
    const channels = ["telegram", "webhook"].filter(
      (channel) => c[channel + "Enabled"],
    );
    if (!channels.length || !c.events[eventKeys[event]]) return;
    if (event === "mailbox_alert") {
      const key = payload.mailboxId + ":" + payload.reason;
      for (const [k, until] of this.cooldowns)
        if (until <= now) this.cooldowns.delete(k);
      if (this.cooldowns.has(key)) return;
      this.cooldowns.set(key, now + 30 * 60000);
    }
    const mailbox = this.db
      .prepare("SELECT email FROM mailboxes WHERE id=?")
      .get(payload.mailboxId)?.email;
    const campaign = payload.campaignId
      ? this.db
          .prepare("SELECT name FROM campaigns WHERE id=?")
          .get(payload.campaignId)?.name
      : undefined;
    await Promise.all(
      channels.map((channel) =>
        this.send(channel, c, event, { ...payload, mailbox, campaign }),
      ),
    );
  }
  async send(channel, c, event, payload) {
    let ok = false,
      detail;
    try {
      const headers = { "Content-Type": "application/json" };
      let url, body;
      if (channel === "telegram") {
        const token = this.store.unseal(c.telegramBotToken);
        url =
          "https://api.telegram.org/bot" +
          encodeURIComponent(token).replace("%3A", ":") +
          "/sendMessage";
        body = JSON.stringify({
          chat_id: c.telegramChatId,
          text: text(event, payload),
          disable_web_page_preview: true,
        });
      } else {
        url = c.webhookUrl;
        body = JSON.stringify({ event, timestamp: Date.now(), payload });
        headers["X-Dmailio-Event"] = event;
        if (c.webhookSecret)
          headers["X-Dmailio-Signature"] =
            "sha256=" +
            createHmac("sha256", this.store.unseal(c.webhookSecret))
              .update(body)
              .digest("hex");
      }
      const response = await this.fetchImpl(url, {
        method: "POST",
        headers,
        body,
        redirect: "error",
        signal: AbortSignal.timeout(this.timeoutMs),
      });
      ok = response.ok;
      if (ok && channel === "telegram")
        ok = (await response.json()).ok === true;
      else await response.body?.cancel();
      detail = ok
        ? "Отправлено"
        : "Ошибка отправки (HTTP " + response.status + ")";
    } catch (error) {
      // Transport errors and response bodies can contain credentials.
      detail =
        error?.name === "TimeoutError"
          ? "Истекло время ожидания"
          : "Ошибка отправки";
      ok = false;
    }
    this.store.transaction(() => {
      this.db
        .prepare(
          "INSERT INTO notification_log(channel,event,ok,detail,created) VALUES(?,?,?,?,?)",
        )
        .run(channel, event, Number(ok), detail, Date.now());
      this.db.exec(
        "DELETE FROM notification_log WHERE id <= (SELECT id FROM notification_log ORDER BY id DESC LIMIT 1 OFFSET 100)",
      );
    });
    return { ok, detail };
  }
}

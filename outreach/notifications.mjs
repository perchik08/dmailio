import { createHmac } from "node:crypto";
import { requireValue } from "./core.mjs";

import { TelegramBot } from "./telegram-bot.mjs";
import {
  telegramDefaults,
  mergeEvents,
  mergeTelegram,
} from "./telegram-settings.mjs";
const defaults = { newReply: true, warmLead: true, mailboxAlert: true };
const eventKeys = {
  new_reply: "newReply",
  warm_lead: "warmLead",
  mailbox_alert: "mailboxAlert",
};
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
    telegram: c.telegram,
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
    this.telegramBot = new TelegramBot({
      store,
      notifications: this,
      fetchImpl: (...args) => this.fetchImpl(...args),
      timeoutMs,
    });
    this.cooldowns = new Map();
  }
  settings() {
    const row = this.db
      .prepare("SELECT config FROM notification_settings WHERE id=1")
      .get();
    const config = row
      ? JSON.parse(row.config)
      : {
          telegramEnabled: false,
          telegramChatId: "",
          webhookEnabled: false,
          webhookUrl: "",
          events: { ...defaults },
        };
    config.telegram ??= telegramDefaults(config.events);
    return config;
  }
  config() {
    return publicConfig(this.settings());
  }
  save(input) {
    requireValue(
      input && typeof input === "object" && !Array.isArray(input),
      "Некорректные настройки",
    );
    if (this.telegramBot.busy)
      throw Object.assign(Error("Дождитесь завершения проверки Telegram"), {
        status: 409,
      });
    const c = this.settings();
    const wasInteractive = c.telegram.interactiveEnabled,
      oldChat = c.telegramChatId,
      oldToken = c.telegramBotToken,
      oldSettings = JSON.stringify(c.telegram);
    const first = !this.db.prepare("SELECT 1 FROM notification_settings").get();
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
    mergeEvents(c.events, input.events);
    if (first) c.telegram = telegramDefaults(c.events);
    mergeTelegram(c.telegram, input.telegram);
    const changedToken =
      oldToken !== c.telegramBotToken &&
      (!oldToken ||
        !c.telegramBotToken ||
        this.store.unseal(oldToken) !== this.store.unseal(c.telegramBotToken));
    if (changedToken || oldChat !== c.telegramChatId) {
      delete c.telegramWebhookSecret;
      Object.assign(c.telegram, {
        interactiveEnabled: false,
        webhookState: "inactive",
        verifiedAt: null,
        botUsername: "",
        lastInboundAt: null,
        lastOutboundAt: null,
        lastError: "",
      });
    }
    if (
      !first &&
      (changedToken ||
        oldChat !== c.telegramChatId ||
        oldSettings !== JSON.stringify(c.telegram))
    )
      c.telegram.configRev++;
    for (const channel of ["telegram", "webhook"])
      if (c[channel + "Enabled"]) check(channel, c);
    return this.store.transaction(() => {
      if (
        changedToken ||
        oldChat !== c.telegramChatId ||
        ((!c.telegramEnabled || !c.telegram.interactiveEnabled) &&
          wasInteractive)
      )
        this.invalidateTelegram();
      return this.write(c);
    });
  }
  invalidateTelegram() {
    this.db.exec(
      "DELETE FROM telegram_sessions; DELETE FROM telegram_actions; UPDATE telegram_cards SET meta='{}' WHERE meta<>'{}';",
    );
  }
  updateTelegram(rev, patch, secret) {
    return this.store.transaction(() => {
      const c = this.settings();
      if (c.telegram.configRev !== rev) return null;
      if (patch.interactiveEnabled === false || secret === null)
        this.invalidateTelegram();
      Object.assign(c.telegram, patch);
      if (secret === null) delete c.telegramWebhookSecret;
      else if (secret) c.telegramWebhookSecret = this.store.seal(secret);
      return this.write(c);
    });
  }
  write(c) {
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
  async emit(event, payload, now = Date.now(), context = {}) {
    const c = this.settings();
    const channels = [];
    if (
      context.threadIds &&
      !context.skip &&
      c.telegramEnabled &&
      c.telegram.interactiveEnabled
    ) {
      context.skip = await this.telegramBot
        .syncStatus(c, context.threadIds, payload.status)
        .catch(() => false);
      if (this.settings().telegram.configRev !== c.telegram.configRev)
        context.skip = true;
    }
    if (
      c.telegramEnabled &&
      !context.skip &&
      this.telegramBot.enabled(c.telegram, event, payload)
    )
      channels.push("telegram");
    if (!context.telegramOnly && c.webhookEnabled && c.events[eventKeys[event]])
      channels.push("webhook");
    if (!channels.length) return;
    if (event === "mailbox_alert") {
      const key = payload.mailboxId + ":" + payload.reason;
      for (const [k, until] of this.cooldowns)
        if (until <= now) this.cooldowns.delete(k);
      if (this.cooldowns.has(key)) return;
      this.cooldowns.set(key, now + 30 * 60000);
    }
    const mailbox = this.db
      .prepare("SELECT email FROM mailboxes WHERE id=?")
      .get(payload.mailboxId ?? null)?.email;
    const campaign = payload.campaignId
      ? this.db
          .prepare("SELECT name FROM campaigns WHERE id=?")
          .get(payload.campaignId)?.name
      : undefined;
    await Promise.all(
      channels.map((channel) =>
        this.send(
          channel,
          c,
          event,
          { ...payload, mailbox, campaign },
          context,
        ),
      ),
    );
  }
  async send(channel, c, event, payload, context) {
    let ok = false,
      detail;
    try {
      const headers = { "Content-Type": "application/json" };
      let url, body, response;
      if (channel === "telegram") {
        await this.telegramBot.deliver(c, event, { ...payload, ...context });
        ok = true;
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
        response = await this.fetchImpl(url, {
          method: "POST",
          headers,
          body,
          redirect: "error",
          signal: AbortSignal.timeout(this.timeoutMs),
        });
        ok = response.ok;
        await response.body?.cancel();
      }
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
    if (channel === "telegram")
      this.updateTelegram(
        c.telegram.configRev,
        ok
          ? { lastOutboundAt: Date.now(), lastError: "" }
          : { lastError: detail },
      );
    this.store.transaction(() => {
      if (ok) context?.onDelivered?.();
      this.record(channel, event, ok, detail);
    });
    return { ok, detail };
  }
  record(channel, event, ok, detail) {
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
  }
}

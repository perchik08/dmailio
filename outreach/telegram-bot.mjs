import { randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { TelegramInteraction } from "./telegram-interaction.mjs";
import { convert } from "html-to-text";
import { requireValue } from "./core.mjs";
import { publicUrl } from "./telegram-settings.mjs";
import { analyticsOverview } from "./analytics-overview.mjs";

function limit(text, max = 3900) {
  return text.length > max
    ? text.slice(0, max - 1).replace(/[\uD800-\uDBFF]$/, "") + "…"
    : text;
}
export function extractCleanReplyExcerpt(body, options = {}) {
  if (options === true || options.hideBody)
    return "Текст скрыт настройками приватности";
  let value = String(body || "").slice(0, 200000);
  if (/<\/?[a-z][^>]*>/i.test(value))
    value = convert(value, {
      wordwrap: false,
      selectors: [
        ...[
          "blockquote",
          "script",
          "style",
          "img",
          ".gmail_quote",
          ".yahoo_quoted",
        ].map((selector) => ({ selector, format: "skip" })),
        { selector: "a", options: { ignoreHref: true } },
      ],
    });
  const lines = value
    .replace(/\r\n?/g, "\n")
    .replace(
      /[\u0000-\u0008\u000b-\u001f\u007f\u202a-\u202e\u2066-\u2069]/g,
      "",
    )
    .split("\n");
  const out = [];
  for (const [i, raw] of lines.entries()) {
    const line = raw.trim();
    if (!line || line.startsWith(">")) continue;
    if (
      /^(?:--$|on .+ wrote:|.*писал(?:а|\(а\))?:|[- ]*(?:исходное сообщение|original message)[- ]*$|sent from my |отправлено с )/i.test(
        line,
      ) ||
      (/^(?:от|from):/i.test(line) &&
        /(?:кому|to):/i.test(lines.slice(i, i + 5).join(" ")))
    )
      break;
    out.push(line.replace(/\s+/g, " "));
  }
  return limit(out.join("\n"), 400) || "Откройте оригинал";
}
const events = {
  new_reply: "newReply",
  warm_lead: "warmLead",
  inbox_incoming: "inboxIncoming",
  AUTH_REQUIRED: "authRequired",
  SPAM_RBL_BLOCK: "spamRblBlock",
  POLICY_BLOCK: "policyBlock",
};
const titles = {
  new_reply: "Новый ответ",
  inbox_incoming: "Инбокс · Новое письмо",
  warm_lead: "Тёплый лид",
  mailbox_alert: "Отправка с ящика заблокирована",
  test: "Тестовое уведомление Dmailio",
};
const conflict = () =>
  Object.assign(Error("Настройки изменились, повторите проверку"), {
    status: 409,
  });
export class TelegramBot {
  cardEdits = new Map();
  constructor({
    store,
    notifications,
    fetchImpl = fetch,
    timeoutMs = 8000,
    getHealth,
  }) {
    Object.assign(this, {
      store,
      notifications,
      fetchImpl,
      timeoutMs,
      getHealth,
    });
  }
  async call(token, method, payload = {}) {
    try {
      const res = await this.fetchImpl(
        "https://api.telegram.org/bot" +
          encodeURIComponent(token).replace("%3A", ":") +
          "/" +
          method,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          redirect: "error",
          signal: AbortSignal.timeout(this.timeoutMs),
          body: JSON.stringify(payload),
        },
      );
      const data = await res.json();
      if (res.ok && data.ok === true) return data.result;
    } catch {}
    throw Object.assign(Error("Telegram не подтвердил запрос " + method), {
      status: 502,
      code: "TELEGRAM_ERROR",
    });
  }
  getMe(token) {
    return this.call(token, "getMe");
  }
  getChat(token, id) {
    return this.call(token, "getChat", { chat_id: id });
  }
  getWebhookInfo(token) {
    return this.call(token, "getWebhookInfo");
  }
  setWebhook(token, payload) {
    return this.call(token, "setWebhook", payload);
  }
  deleteWebhook(token) {
    return this.call(token, "deleteWebhook", { drop_pending_updates: false });
  }
  sendMessage(token, payload) {
    return this.call(token, "sendMessage", {
      disable_web_page_preview: true,
      ...payload,
    });
  }
  editMessageText(token, payload) {
    return this.call(token, "editMessageText", payload);
  }
  answerCallbackQuery(token, payload) {
    return this.call(token, "answerCallbackQuery", payload);
  }
  enabled(t, event, p) {
    return (
      t.events[events[event === "mailbox_alert" ? p.reason : event]] === true
    );
  }
  async syncStatus(c, ids, status) {
    const card = this.store.db
      .prepare(
        "SELECT * FROM telegram_cards WHERE chat_id=? AND entity_id IN (SELECT value FROM json_each(?)) AND kind IN ('new_reply','inbox_incoming','warm_lead') AND created>? ORDER BY created DESC,rowid DESC LIMIT 1",
      )
      .get(c.telegramChatId, JSON.stringify(ids), Date.now() - 48 * 3600000);
    if (!card) return false;
    return new TelegramInteraction(this, c).updateCard(card, { status });
  }
  async deliver(c, event, p) {
    const t = c.telegram;
    const fields = p.leadId
      ? JSON.parse(
          this.store.db
            .prepare("SELECT fields FROM leads WHERE id=?")
            .get(p.leadId)?.fields || "{}",
        )
      : {};
    const incoming = ["new_reply", "inbox_incoming"].includes(event);
    const thread = p.threadId || p.conversationKey;
    const entity = p.entity || thread || p.messageId || p.mailboxId;
    const lines = p.lines || [
      titles[event],
      p.campaign && "Кампания: " + p.campaign,
      fields.name || fields.firstName || p.fromName,
      fields.company,
      p.email,
      p.mailbox && "Ящик: " + p.mailbox,
      (p.subject || incoming) && "Тема: " + (p.subject || "Без темы"),
      p.status === "call"
        ? "Созвон"
        : p.status === "interested"
          ? "Есть интерес"
          : "",
      p.reason,
    ];
    const card = { id: randomUUID(), entity_id: entity, kind: event };
    const payload = { chat_id: c.telegramChatId };
    if (incoming || event === "warm_lead") {
      const url =
        publicUrl(t) +
        "/#inbox" +
        (thread ? "?thread=" + encodeURIComponent(thread) : "");
      if (!url.startsWith("https://")) lines.push(url);
      payload.reply_markup = new TelegramInteraction(this, c).keyboard(card);
    }
    if (event === "mailbox_alert" || p.lines)
      payload.reply_markup = new TelegramInteraction(
        this,
        c,
      ).automationKeyboard(card, p.links);
    const header = limit(
      lines
        .filter(Boolean)
        .map((x) => limit(String(x), 500))
        .join("\n"),
    );
    const excerpt = incoming ? extractCleanReplyExcerpt(p.snippet, t) : "";
    payload.text = excerpt ? limit(header + "\n" + excerpt) : header;
    const result = await this.sendMessage(
      this.store.unseal(c.telegramBotToken),
      payload,
    );
    if (
      entity &&
      Number.isSafeInteger(result?.message_id) &&
      this.notifications.settings().telegram.configRev === t.configRev
    ) {
      const now = Date.now();
      this.store.db
        .prepare(
          "INSERT INTO telegram_cards(id,chat_id,message_id,kind,entity_id,meta,created,updated) VALUES(?,?,?,?,?,?,?,?)",
        )
        .run(
          card.id,
          c.telegramChatId,
          result.message_id,
          event,
          entity,
          t.interactiveEnabled
            ? JSON.stringify({
                header: this.store.seal(header),
                excerpt: excerpt ? this.store.seal(excerpt) : undefined,
              })
            : "{}",
          now,
          now,
        );
    }
  }
  async connection({ action, force, revision } = {}) {
    requireValue(
      ["check", "register", "remove"].includes(action),
      "Неизвестное действие",
    );
    const c = this.notifications.settings(),
      rev = c.telegram.configRev;
    requireValue(
      c.telegramBotToken && c.telegramChatId,
      "Укажите токен и ID чата",
    );
    if (this.busy || (revision !== undefined && revision !== rev))
      throw conflict();
    this.busy = true;
    try {
      const token = this.store.unseal(c.telegramBotToken),
        url = publicUrl(c.telegram) + "/api/telegram/webhook";
      const save = (patch, secret) => {
        const config = this.notifications.updateTelegram(rev, patch, secret);
        if (!config) throw conflict();
        return config;
      };
      if (action === "remove") {
        if ((await this.getWebhookInfo(token)).url === url)
          await this.deleteWebhook(token);
        const config = save(
          {
            interactiveEnabled: false,
            webhookState: "inactive",
            lastError: "",
            configRev: rev + 1,
          },
          null,
        );
        return { ok: true, webhookState: "inactive", config };
      }
      const me = await this.getMe(token),
        chat = await this.getChat(token, c.telegramChatId),
        info = await this.getWebhookInfo(token);
      const needsRegistration =
        info.url === url &&
        (!c.telegramWebhookSecret || c.telegram.interactiveEnabled !== true);
      const status = {
        botUsername: me.username,
        verifiedAt: Date.now(),
        webhookState:
          !info.url || needsRegistration
            ? "inactive"
            : info.url === url
              ? "active"
              : "conflict",
      };
      const result = {
        ok: true,
        chatAccessible: true,
        chatTitle:
          chat.title || chat.first_name || chat.username || c.telegramChatId,
        pendingCount: info.pending_update_count || 0,
        detail: needsRegistration
          ? "Настройки изменены — нажмите «Подключить Webhook» заново"
          : info.last_error_message
            ? "Telegram сообщил об ошибке доставки"
            : "Подключение проверено",
      };
      if (
        action === "check" ||
        (status.webhookState === "conflict" && force !== true)
      ) {
        const config = save({
          ...status,
          lastError:
            info.last_error_message || needsRegistration ? result.detail : "",
        });
        if (action === "check") return { ...result, ...status, config };
        throw Object.assign(Error("У бота уже настроен другой webhook"), {
          status: 409,
          code: "WEBHOOK_CONFLICT",
        });
      }
      if (this.notifications.settings().telegram.configRev !== rev)
        throw conflict();
      const secret = randomBytes(32).toString("base64url");
      await this.setWebhook(token, {
        url,
        secret_token: secret,
        allowed_updates: ["message", "callback_query"],
        max_connections: 4,
        drop_pending_updates: false,
      });
      status.webhookState = "active";
      const config = save(
        {
          ...status,
          interactiveEnabled: true,
          lastError: "",
          configRev: rev + 1,
        },
        secret,
      );
      return { ...result, ...status, detail: "Webhook подключён", config };
    } catch (e) {
      if (e.status === 502)
        this.notifications.updateTelegram(rev, { lastError: e.message });
      throw e;
    } finally {
      this.busy = false;
    }
  }
  authorized(header) {
    const c = this.notifications.settings();
    if (!header || !c.telegramWebhookSecret) return false;
    const a = Buffer.from(header),
      b = Buffer.from(this.store.unseal(c.telegramWebhookSecret));
    return a.length === b.length && timingSafeEqual(a, b);
  }
  async receive(update, header) {
    const c = this.notifications.settings(),
      t = c.telegram;
    if (!this.authorized(header) || !t.interactiveEnabled || !c.telegramEnabled)
      return;
    requireValue(
      Number.isSafeInteger(update?.update_id),
      "Некорректный update_id",
    );
    const callback = update.callback_query,
      message = callback ? callback.message : update.message;
    if (
      message?.chat?.id == null ||
      String(message.chat.id) !== c.telegramChatId
    )
      return;
    const now = Date.now();
    const accept = () =>
      this.store.transaction(() => {
        this.store.db
          .prepare("DELETE FROM telegram_updates WHERE created<?")
          .run(now - 7 * 86400000);
        const inserted = this.store.db
          .prepare("INSERT OR IGNORE INTO telegram_updates VALUES(?,?,?,?)")
          .run(
            update.update_id,
            c.telegramChatId,
            callback ? "callback_query" : "message",
            now,
          ).changes;
        if (inserted)
          this.notifications.updateTelegram(t.configRev, {
            lastInboundAt: now,
          });
        return inserted;
      });
    if (!callback && !accept()) return;
    const token = this.store.unseal(c.telegramBotToken);
    try {
      const interaction = new TelegramInteraction(this, c);
      if (callback) {
        if (!(await interaction.callback(callback, accept))) return;
      } else if (
        typeof message.text === "string" &&
        !message.text.startsWith("/")
      ) {
        if (!(await interaction.text(message))) return;
      } else {
        const match = String(message.text || "").match(
          /^\/(\w+)(?:@(\w+))?(?:\s|$)/,
        );
        if (
          !match ||
          (match[2] && match[2].toLowerCase() !== t.botUsername.toLowerCase())
        )
          return;
        const text = this.command(match[1].toLowerCase(), t);
        if (!text) return;
        await this.sendMessage(token, {
          chat_id: c.telegramChatId,
          text: limit(text),
        });
      }
      this.notifications.updateTelegram(t.configRev, {
        lastOutboundAt: Date.now(),
        lastError: "",
      });
    } catch (e) {
      this.notifications.updateTelegram(t.configRev, {
        lastError: e.status === 502 ? e.message : "Ошибка обработки команды",
      });
    }
  }
  command(cmd, t) {
    if (["help", "start"].includes(cmd))
      return [
        "Dmailio",
        "/status — состояние системы",
        "/mailboxes — почтовые ящики",
        "/campaigns — кампании",
        "/help — справка",
        "Кабинет: " + publicUrl(t),
      ].join("\n");
    if (cmd === "status") {
      const health = this.getHealth?.(),
        w = health?.worker;
      const active = this.store.db
        .prepare("SELECT count(*) n FROM campaigns WHERE status='active'")
        .get().n;
      return [
        "Воркер: " +
          (!w
            ? "нет данных"
            : !w.running
              ? "остановлен"
              : health.status === "degraded"
                ? "есть ошибки"
                : "работает"),
        "Последний цикл: " +
          (w?.lastTickAt ? new Date(w.lastTickAt).toISOString() : "нет данных"),
        "Ящики: активных " +
          (health?.mailboxes?.active ?? 0) +
          ", заблокированных " +
          (health?.mailboxes?.blocked ?? 0),
        "Активных кампаний: " + active,
      ].join("\n");
    }
    if (cmd === "mailboxes") {
      const rows = this.store
        .mailboxOverview()
        .map(
          (m) =>
            m.email +
            " · " +
            (m.dispatchPolicy.blocked
              ? "Заблокирован"
              : !m.enabled ||
                  !m.verified ||
                  m.manualPaused ||
                  m.dispatchPolicy.pausedUntil > Date.now()
                ? "На паузе"
                : m.warmup?.enabled
                  ? "Прогрев " +
                    m.warmupProgress.day +
                    "/" +
                    m.warmupProgress.totalDays +
                    " дн"
                  : "Активен"),
        );
      return "Ящики\n" + (rows.join("\n") || "Нет ящиков");
    }
    if (cmd === "campaigns") {
      const stats = analyticsOverview(
        this.store,
        { campaign: "", since: 0, until: Date.now() + 1 },
        0,
      ).byCampaign;
      const rows = this.store.db
        .prepare(
          "SELECT id,name,status FROM campaigns ORDER BY (status='active') DESC,created DESC LIMIT 30",
        )
        .all()
        .map((c) => {
          const r = stats.find((x) => x.id === c.id);
          return (
            c.name +
            (c.status === "active" ? " · активна" : "") +
            " · " +
            [r?.sent || 0, r?.replied || 0, r?.warm || 0].join(" / ")
          );
        });
      return (
        "Кампании · отправлено / ответы / тёплых\n" +
        (rows.join("\n") || "Нет кампаний")
      );
    }
  }
}

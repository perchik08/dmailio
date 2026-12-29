import { randomBytes, randomUUID } from "node:crypto";
import { sendInboxMessage } from "./full-inbox-api.mjs";
import { add as addSuppression } from "./suppressions.mjs";
import { publicUrl } from "./telegram-settings.mjs";

const ttl = 30 * 60000;
const stale = "Кнопка устарела. Откройте переписку в кабинете.";
const unknown =
  "⚠️ Результат отправки не подтверждён. Проверьте «Отправленные» в кабинете — повторная отправка не выполнялась.";
const duplicate = "Подтверждение уже обработано";
const missing = "Переписка не найдена";
const unavailable =
  "Ящик недоступен для отправки. Проверьте «Почты» в кабинете.";
const statuses = {
  interested: "🔥 Интересно",
  call: "📞 Созвон",
  later: "⏰ Позже",
};
const labels = {
  ...statuses,
  new: "Новый",
  closed: "Закрыт",
  auto: "Автоответ",
  not_interested: "Не интересно",
};
const valid = (text) =>
  text?.trim() && text.length <= 10000 && !text.includes("\0");
function operator(message, from) {
  if (
    from?.id == null ||
    from.is_bot ||
    message.sender_chat ||
    message.forward_origin ||
    message.chat.type === "channel" ||
    (message.chat.type === "private" && from.id !== message.chat.id)
  )
    return;
  return String(from.id);
}

export class TelegramInteraction {
  constructor(bot, c) {
    this.bot = bot;
    this.store = bot.store;
    this.db = this.store.db;
    this.chat = c.telegramChatId;
    this.t = c.telegram;
    this.token = this.store.unseal(c.telegramBotToken);
  }
  time() {
    return new Date().toLocaleTimeString("ru-RU", {
      hour: "2-digit",
      minute: "2-digit",
      timeZone: this.t.digest.timezone,
    });
  }
  cleanup() {
    const now = Date.now();
    this.db
      .prepare("DELETE FROM telegram_actions WHERE expires_at<=?")
      .run(now);
    this.db
      .prepare("DELETE FROM telegram_sessions WHERE expires_at<=?")
      .run(now);
  }
  button(text, kind, target, payload, lifetime = payload ? ttl : 7 * 86400000) {
    const token = randomBytes(12).toString("base64url");
    this.db
      .prepare(
        "INSERT INTO telegram_actions(token,chat_id,kind,card_id,entity_id,payload,expires_at) VALUES(?,?,?,?,?,?,?)",
      )
      .run(
        token,
        this.chat,
        kind,
        target.entity_id ? target.id : "",
        target.entity_id || target.id,
        JSON.stringify(payload || {}),
        Date.now() + lifetime,
      );
    return { text, callback_data: "a:" + token };
  }
  links(id) {
    const url =
      publicUrl(this.t) +
      "/#inbox" +
      (id ? "?thread=" + encodeURIComponent(id) : "");
    return url.startsWith("https://")
      ? [{ text: "Открыть в кабинете", url }]
      : [];
  }
  automationKeyboard(card, links, mode) {
    const rows = (links || []).map(([text, path]) => [
      { text, url: publicUrl(this.t) + path },
    ]);
    const id = card.entity_id,
      interactive = this.t.interactiveEnabled;
    const button = (text, kind) => {
      if (kind === "system_status" || kind === "mailbox_recheck")
        return this.button(text, kind, card);
      const m = this.store.mailbox(id);
      const data = kind.startsWith("warmup_")
        ? { warmup: m.warmup, revision: m.connectionRevision }
        : { revision: m.manualPauseRev };
      return this.button(
        text,
        kind,
        card,
        data,
        (kind === "warmup_enable" ? 1 : 7) * 86400000,
      );
    };
    if (interactive) this.cleanup();
    if (card.kind === "worker_health") {
      if (interactive)
        rows.unshift([button("Проверить статус", "system_status")]);
    } else if (id) {
      const warm = card.kind === "warmup_complete";
      const open = [
        {
          text: warm ? "⚙️ Открыть ящик" : "🔧 Открыть ящик",
          url: publicUrl(this.t) + "/#mailboxes/" + encodeURIComponent(id),
        },
      ];
      if (warm) {
        if (interactive && mode !== "snooze") {
          rows.push([
            mode === "disable"
              ? button("↩ Вернуть прогрев", "warmup_enable")
              : button("⏹ Отключить прогрев", "warmup_disable"),
          ]);
          if (!mode)
            rows.push([button("⏰ Напомнить через 7 дней", "warmup_snooze")]);
        }
        rows.push(open);
      } else {
        rows.push(open);
        if (interactive)
          rows.push([
            button("🔄 Перепроверить подключение", "mailbox_recheck"),
            this.store.mailbox(id).manualPaused
              ? button("▶ Снять паузу", "mailbox_unpause")
              : button("⏸ Поставить на паузу", "mailbox_pause"),
          ]);
      }
    }
    if (rows.length) return { inline_keyboard: rows };
  }
  automationAction(card, a, p) {
    const id = card.entity_id,
      now = Date.now();
    if (a.kind === "system_status")
      return {
        notice: "Статус системы",
        run: () => this.send(this.bot.command("status", this.t)),
      };
    const original = this.store.unseal(JSON.parse(card.meta).header);
    const render = (line, mode) =>
      this.edit(
        card.message_id,
        original + "\n" + line,
        this.automationKeyboard(card, undefined, mode),
      );
    if (a.kind === "mailbox_recheck") {
      const key = "mailbox_recheck:" + id;
      if (
        !this.db
          .prepare(
            `INSERT INTO telegram_schedule_state VALUES(?,'check',?) ON CONFLICT(key) DO UPDATE SET last_sent=excluded.last_sent WHERE last_sent<=?`,
          )
          .run(key, now, now - 60000).changes
      )
        return "Повторная проверка доступна раз в минуту";
      return {
        notice: "Проверяем подключение",
        run: async () => {
          let result = "подключение ок";
          try {
            await this.bot.verifyMailbox(id);
          } catch {
            result = "ошибка подключения. Проверьте настройки ящика.";
          }
          return render("🔄 Проверка: " + result);
        },
      };
    }
    this.db
      .prepare(
        "UPDATE telegram_actions SET consumed_at=? WHERE card_id=? AND consumed_at IS NULL",
      )
      .run(now, card.id);
    const mode = a.kind.split("_")[1];
    let line;
    const m = this.store.mailbox(id);
    if (
      p.warmup &&
      (m.detached ||
        m.connectionRevision !== p.revision ||
        JSON.stringify(m.warmup) !== JSON.stringify(p.warmup))
    )
      return "Настройки прогрева изменились. Откройте ящик.";
    if (mode === "snooze") {
      this.db
        .prepare(
          "UPDATE telegram_warmup_state SET snooze_until=?,updated=? WHERE mailbox_id=?",
        )
        .run(now + 7 * 86400000, now, id);
      line = "⏰ Напомним через 7 дней";
    } else if (mode === "enable" || mode === "disable") {
      const enabled = mode === "enable";
      if (enabled && (!m.verified || !m.enabled || !m.warmup.consent))
        throw Error("Ящик недоступен");
      this.store.warmup(id, { ...m.warmup, enabled }, now, {
        preserveCredit: true,
      });
      this.db
        .prepare(
          "UPDATE telegram_warmup_state SET snooze_until=NULL,updated=? WHERE mailbox_id=?",
        )
        .run(now, id);
      line =
        (enabled ? "▶ Прогрев снова включён" : "⏹ Прогрев отключён") +
        " · " +
        this.time();
    } else {
      const { paused } = this.store.setManualPause(
        id,
        mode === "pause",
        p.revision,
      );
      line =
        (paused ? "⏸ Поставлен на ручную паузу" : "▶ Ручная пауза снята") +
        " · " +
        this.time();
    }
    return { notice: line, run: () => render(line, mode) };
  }
  keyboard(card, meta = {}) {
    const first = this.links(card.entity_id),
      rows = [first];
    if (this.t.interactiveEnabled && card.entity_id) {
      this.cleanup();
      first.push(this.button("✍️ Ответить", "reply_start", card));
      if (card.kind !== "warm_lead") {
        const actions = Object.entries(statuses)
          .filter(([key]) => key !== meta.status)
          .map(([key, title]) => this.button(title, key, card));
        if (!meta.block)
          actions.push(this.button("🚫 В стоп-лист", "suppress_prompt", card));
        rows.push(actions);
      }
    }
    if (first.length) return { inline_keyboard: rows };
  }
  send(text, rows) {
    return this.bot.sendMessage(this.token, {
      chat_id: this.chat,
      text,
      reply_markup: rows ? { inline_keyboard: rows } : undefined,
    });
  }
  edit(message_id, text, reply_markup = { inline_keyboard: [] }) {
    return this.bot.editMessageText(this.token, {
      chat_id: this.chat,
      message_id,
      text,
      disable_web_page_preview: true,
      reply_markup,
    });
  }
  async updateCard(card, patch, keyboard, group = "") {
    // Revoke pending confirmations immediately, even while an earlier edit is in flight.
    this.db
      .prepare(
        "UPDATE telegram_actions SET consumed_at=? WHERE card_id=? AND kind IN ('suppress_email','suppress_domain','suppress_cancel') AND consumed_at IS NULL AND json_extract(payload,'$.group') IS NOT ?",
      )
      .run(Date.now(), card.id, group);
    const queue = this.bot.cardEdits;
    const previous = queue.get(card.id);
    const render = () => this.renderCard(card.id, patch, keyboard);
    const current = previous ? previous.then(render, render) : render();
    queue.set(card.id, current);
    try {
      return await current;
    } finally {
      if (queue.get(card.id) === current) queue.delete(card.id);
    }
  }
  async renderCard(id, patch, keyboard) {
    const card = this.db
      .prepare("SELECT * FROM telegram_cards WHERE id=? AND chat_id=?")
      .get(id, this.chat);
    if (!card) return false;
    const meta = { ...JSON.parse(card.meta), ...patch };
    if (!meta.header && !meta.text) return false;
    const config = this.bot.notifications.settings();
    if (
      !config.telegramEnabled ||
      !config.telegram.interactiveEnabled ||
      config.telegramChatId !== this.chat
    )
      return false;
    this.t = config.telegram;
    if (patch.status || meta.status) {
      const inbox = this.store.fullInbox;
      const rows = inbox.chatIndex().byId.get(card.entity_id);
      if (!rows) return false;
      meta.status = inbox.chatSummary(rows).status;
      if (patch.status) meta.time = this.time();
    }
    // Legacy cards store a single sealed string with no reliable excerpt boundary.
    const hidden = "Текст скрыт настройками приватности";
    const text = [
      meta.header && this.store.unseal(meta.header),
      (meta.excerpt || meta.text) &&
        (this.t.hideBody
          ? hidden
          : this.store.unseal(meta.excerpt || meta.text)),
      meta.status && "Статус: " + labels[meta.status] + " · " + meta.time,
      meta.block && "🚫 В стоп-листе: " + meta.block,
      keyboard && "Что заблокировать?",
    ]
      .filter(Boolean)
      .join("\n");
    await this.edit(
      card.message_id,
      text,
      keyboard || this.keyboard(card, meta),
    );
    this.db
      .prepare(
        "UPDATE telegram_cards SET meta=?,updated=? WHERE id=? AND meta=?",
      )
      .run(JSON.stringify(meta), Date.now(), card.id, card.meta);
    return true;
  }
  async callback(q, accept) {
    const answer = (text) =>
      this.bot
        .answerCallbackQuery(this.token, { callback_query_id: q.id, text })
        .catch(() => {});
    const user = operator(q.message, q.from);
    if (!user || !/^a:[\w-]{16}$/.test(q.data)) {
      await answer(stale);
      return false;
    }
    let next;
    try {
      next = this.store.transaction(() => {
        const now = Date.now();
        const a = this.db
          .prepare(
            "SELECT * FROM telegram_actions WHERE token=? AND chat_id=? AND expires_at>?",
          )
          .get(q.data.slice(2), this.chat, now);
        if (!a) return stale;
        const p = JSON.parse(a.payload);
        if (p.user && p.user !== user) return stale;
        if (a.consumed_at !== null)
          return a.kind === "reply_confirm" ? duplicate : stale;
        if (a.card_id) {
          const card = this.db
            .prepare(
              "SELECT * FROM telegram_cards WHERE id=? AND chat_id=? AND message_id=?",
            )
            .get(a.card_id, this.chat, q.message.message_id);
          if (!card) return stale;
          if (!accept()) return;
          return this.cardAction(card, a, p, user);
        }
        const session = this.db
          .prepare(
            "SELECT * FROM telegram_sessions WHERE id=? AND chat_id=? AND user_id=? AND request_id=? AND expires_at>?",
          )
          .get(a.entity_id, this.chat, user, p.version, now);
        if (
          !session ||
          q.message.message_id !==
            (session.preview_message_id ?? session.prompt_message_id)
        )
          return stale;
        if (!accept()) return;
        const next = this.replyAction(session, a, p);
        if (typeof next !== "string" && a.kind !== "reply_confirm")
          this.db
            .prepare("UPDATE telegram_actions SET consumed_at=? WHERE token=?")
            .run(now, a.token);
        return next;
      });
    } catch {
      return answer("Не удалось выполнить действие. Откройте кабинет.");
    }
    if (!next) return;
    if (typeof next === "string") {
      await answer(next);
      return false;
    }
    await Promise.all([answer(next.notice), next.run()]);
    return true;
  }
  cardAction(card, a, p, user) {
    if (
      [
        "system_status",
        "mailbox_recheck",
        "mailbox_pause",
        "mailbox_unpause",
        "warmup_disable",
        "warmup_enable",
        "warmup_snooze",
      ].includes(a.kind)
    )
      return this.automationAction(card, a, p);
    const id = card.entity_id,
      inbox = this.store.fullInbox;
    if (a.kind === "reply_start") return this.start(id, user);
    const rows = inbox.chatIndex().byId.get(id);
    if (!rows) return missing;

    if (Object.hasOwn(statuses, a.kind)) {
      inbox.changeChat(id, "status", a.kind, { fromTelegram: true });
      this.bot.notifications.record(
        "telegram",
        "tg_action",
        true,
        "Статус обновлён",
      );
      return {
        notice: "Статус обновлён: " + statuses[a.kind],
        run: () => this.updateCard(card, { status: a.kind }),
      };
    }
    const contact = inbox.chatSummary(rows).contact;
    if (a.kind === "suppress_prompt") {
      const payload = { user, contact, group: randomUUID() };
      const rows = [
        ["Заблокировать " + contact, "suppress_email"],
        [
          "Заблокировать весь домен " + contact.slice(contact.lastIndexOf("@")),
          "suppress_domain",
        ],
        ["Отмена", "suppress_cancel"],
      ].map(([label, kind]) => [this.button(label, kind, card, payload)]);
      return {
        notice: "Подтвердите действие",
        run: () =>
          this.updateCard(card, {}, { inline_keyboard: rows }, payload.group),
      };
    }
    if (p.contact !== contact || !p.group) return stale;
    this.db
      .prepare(
        "UPDATE telegram_actions SET consumed_at=? WHERE card_id=? AND json_extract(payload,'$.group')=?",
      )
      .run(Date.now(), card.id, p.group);
    if (a.kind === "suppress_cancel")
      return { notice: "Отменено", run: () => this.updateCard(card, {}) };
    const block =
      a.kind === "suppress_domain"
        ? contact.slice(contact.lastIndexOf("@"))
        : contact;
    const { added } = addSuppression(this.store, {
      entry: block,
      note: "Из Telegram",
    });
    const notice = added ? "Добавлено в стоп-лист" : "Уже в стоп-листе";
    this.bot.notifications.record("telegram", "tg_action", true, notice);
    return {
      notice,
      run: () => this.updateCard(card, { block }),
    };
  }

  target(id) {
    const inbox = this.store.fullInbox;
    const rows = inbox.chatIndex().byId.get(id);
    const parent =
      rows?.find((r) => r.id === id && r.direction === "in") ??
      rows?.findLast((r) => r.direction === "in");
    if (!parent) return missing;
    const m = inbox.get(parent.id);
    const mailbox = this.store.mailbox(m.mailboxId);
    if (
      !mailbox?.enabled ||
      !mailbox.verified ||
      mailbox.detached ||
      this.store.dispatch.policy(mailbox.id).blocked
    )
      return unavailable;
    const input = inbox.validateInput(
      {
        replyToId: m.id,
        mailboxId: mailbox.id,
        subject: "Re: " + m.subject.replace(/^(?:re:\s*)+/i, ""),
      },
      true,
    );
    if (
      input.to.length !== 1 ||
      this.db
        .prepare("SELECT 1 FROM mailboxes WHERE email=? COLLATE NOCASE")
        .get(input.to[0]) ||
      !/^<[^<>\s]+@[^<>\s]+>$/.test(m.messageId)
    )
      return "Проверьте адрес и письмо в кабинете.";
    if (this.store.checkSuppression(input.to[0]))
      return "Получатель в стоп-листе";
    return { mailbox, input, latest: rows.at(-1).id };
  }
  start(id, user) {
    const target = this.target(id);
    if (typeof target === "string") return target;
    const { mailbox, input } = target;
    const now = Date.now(),
      sid = randomUUID();
    this.cleanup();
    this.db
      .prepare(
        "DELETE FROM telegram_sessions WHERE chat_id=? AND user_id=? AND state!='sending'",
      )
      .run(this.chat, user);
    this.db
      .prepare(
        "INSERT INTO telegram_sessions(id,chat_id,user_id,state,conversation_key,full_message_id,mailbox_id,recipient,subject,request_id,created,updated,expires_at) VALUES(?,?,?,'await_text',?,?,?,?,?,?,?,?,?)",
      )
      .run(
        sid,
        this.chat,
        user,
        id,
        input.replyToId,
        mailbox.id,
        input.to[0],
        input.subject,
        randomUUID(),
        now,
        now,
        now + ttl,
      );
    return this.prompt(
      this.db.prepare("SELECT * FROM telegram_sessions WHERE id=?").get(sid),
    );
  }
  sessionButton(s, label, kind, data = {}) {
    return this.button(label, kind, s, {
      version: s.request_id,
      user: s.user_id,
      ...data,
    });
  }
  prompt(s) {
    const rows = this.store
      .snippets()
      .filter((r) => valid(r.body) && !/\{\{.*?\}\}/.test(r.body))
      .slice(0, 4)
      .map((r) => [
        this.sessionButton(s, "📄 " + r.title, "pick_snippet", {
          snippet: r.id,
        }),
      ]);
    rows.push([this.sessionButton(s, "❌ Отмена", "reply_cancel")]);
    const text = [
      "✍️ Ответ для " + s.recipient,
      "Ящик: " + this.store.mailbox(s.mailbox_id).email,
      "Тема: " + s.subject,
      "",
      "Напишите текст ответа следующим сообщением" +
        (rows.length > 1 ? " (или выберите быстрый шаблон)" : "") +
        ":",
    ].join("\n");
    return {
      notice: "Введите ответ",
      run: async () => {
        const result = await this.send(text, rows).catch((error) => {
          this.db
            .prepare(
              "DELETE FROM telegram_sessions WHERE id=? AND request_id=?",
            )
            .run(s.id, s.request_id);
          throw error;
        });
        this.db
          .prepare(
            "UPDATE telegram_sessions SET prompt_message_id=? WHERE id=? AND request_id=?",
          )
          .run(result.message_id, s.id, s.request_id);
      },
    };
  }
  async text(message) {
    const user = operator(message, message.from);
    if (!user) return;
    const next = this.store.transaction(() => {
      this.cleanup();
      const s = this.db
        .prepare(
          "SELECT * FROM telegram_sessions WHERE chat_id=? AND user_id=? AND state='await_text'",
        )
        .get(this.chat, user);
      if (
        !s ||
        !s.prompt_message_id ||
        (message.reply_to_message &&
          message.reply_to_message.message_id !== s.prompt_message_id)
      )
        return;
      return this.preview(s, message.text);
    });
    if (typeof next === "string") return this.send(next);
    if (!next) return;
    await next.run();
    return true;
  }
  preview(s, body) {
    if (!valid(body)) return "Введите от 1 до 10 000 символов.";
    const target = this.target(s.conversation_key);
    if (typeof target === "string") return target;
    const { mailbox, input, latest } = target;
    if (
      input.replyToId !== s.full_message_id ||
      input.to[0] !== s.recipient ||
      input.subject !== s.subject ||
      mailbox.id !== s.mailbox_id
    )
      return "Переписка изменилась. Начните заново.";
    const content = this.store.fullInbox.outgoingContent(mailbox, {
      body,
      format: "plain",
    });
    const rendered = this.store.rendered(content).text;
    const version = randomUUID(),
      now = Date.now();
    this.db
      .prepare(
        "UPDATE telegram_sessions SET draft_sealed=?,state='await_confirm',request_id=?,updated=?,expires_at=? WHERE id=?",
      )
      .run(this.store.seal(body), version, now, now + ttl, s.id);
    s.request_id = version;
    const rows = [
      [
        this.sessionButton(s, "✅ Отправить", "reply_confirm", {
          latest,
          signature: this.store.seal(content.signature),
          format: content.signature_format,
          sender: mailbox.email,
        }),
        this.sessionButton(s, "✏️ Изменить", "reply_edit"),
        this.sessionButton(s, "❌ Отмена", "reply_cancel"),
      ],
    ];
    return {
      notice: "Предпросмотр ответа",
      run: async () => {
        let text = [
          "Предпросмотр ответа",
          "От: " + mailbox.email,
          "Кому: " + s.recipient,
          "Тема: " + s.subject,
          "",
          rendered,
        ].join("\n");
        try {
          while (text.length > 4096) {
            const chunk = text.slice(0, 4000).replace(/[\uD800-\uDBFF]$/, "");
            await this.send(chunk);
            text = text.slice(chunk.length);
            if (
              !this.db
                .prepare(
                  "SELECT 1 FROM telegram_sessions WHERE id=? AND request_id=?",
                )
                .get(s.id, version)
            )
              return;
          }
          const result = await this.send(text, rows);
          this.db
            .prepare(
              "UPDATE telegram_sessions SET preview_message_id=? WHERE id=? AND request_id=?",
            )
            .run(result.message_id, s.id, version);
        } catch (e) {
          this.db
            .prepare(
              "DELETE FROM telegram_sessions WHERE id=? AND request_id=?",
            )
            .run(s.id, version);
          throw e;
        }
      },
    };
  }
  replyAction(s, a, p) {
    if (s.state === "sending") return duplicate;
    const now = Date.now();
    if (a.kind === "pick_snippet") {
      if (s.state !== "await_text") return stale;
      const snippet = this.db
        .prepare("SELECT body FROM reply_snippets WHERE id=?")
        .get(p.snippet);
      return snippet ? this.preview(s, snippet.body) : stale;
    }
    if (a.kind === "reply_cancel") {
      this.db.prepare("DELETE FROM telegram_sessions WHERE id=?").run(s.id);
      return {
        notice: "Отменено",
        run: () =>
          this.edit(
            s.preview_message_id ?? s.prompt_message_id,
            "❌ Отправка отменена",
          ),
      };
    }
    if (s.state !== "await_confirm" || !s.preview_message_id) return stale;
    if (a.kind === "reply_edit") {
      s.request_id = randomUUID();
      this.db
        .prepare(
          "UPDATE telegram_sessions SET state='await_text',draft_sealed='',request_id=?,preview_message_id=NULL,prompt_message_id=NULL,updated=?,expires_at=? WHERE id=?",
        )
        .run(s.request_id, now, now + ttl, s.id);
      return this.prompt(s);
    }
    if (a.kind !== "reply_confirm") return stale;
    // BEGIN IMMEDIATE covers both the version check and the claim. Only the
    // transaction winner receives a continuation that can invoke SMTP.
    if (
      !this.db
        .prepare(
          "UPDATE telegram_actions SET consumed_at=? WHERE token=? AND consumed_at IS NULL",
        )
        .run(now, a.token).changes
    )
      return duplicate;
    if (
      !this.db
        .prepare(
          "UPDATE telegram_sessions SET state='sending',updated=?,draft_sealed='' WHERE id=? AND state='await_confirm' AND request_id=?",
        )
        .run(now, s.id, s.request_id).changes
    )
      return duplicate;
    return { notice: "Отправляем ответ", run: () => this.confirm(s, p) };
  }
  async confirm(s, p) {
    let ok = false,
      detail,
      reason = "Проверьте настройки ящика и лимит отправки.";
    try {
      const target = this.target(s.conversation_key);
      if (typeof target === "string") reason = target;
      else {
        const { input, mailbox, latest } = target;
        const body = this.store.unseal(s.draft_sealed);
        const content = this.store.fullInbox.outgoingContent(mailbox, {
          body,
          format: "plain",
        });
        if (
          latest !== p.latest ||
          mailbox.email !== p.sender ||
          content.signature_format !== p.format ||
          content.signature !== this.store.unseal(p.signature) ||
          input.replyToId !== s.full_message_id ||
          input.to[0] !== s.recipient ||
          input.subject !== s.subject ||
          mailbox.id !== s.mailbox_id
        )
          reason = "Переписка или подпись изменилась. Начните заново.";
        else if (this.bot.worker?.deliver) {
          const result = await sendInboxMessage(this.store, this.bot.worker, {
            ...input,
            body,
            requestId: s.request_id,
          });
          ok = result.status === "sent";
          if (ok)
            detail =
              "✅ Ответ отправлен · " +
              this.time() +
              (result.sentCopyError
                ? "\nКопию в «Отправленных» сохранить не удалось."
                : "");
          else if (result.status === "failed")
            reason = "SMTP отклонил письмо. Проверьте подключение или адрес.";
          else detail = unknown;
        }
      }
    } catch {
      const reserved = this.db
        .prepare("SELECT 1 FROM full_inbox_outgoing WHERE request_id=?")
        .get(s.request_id);
      if (reserved) detail = unknown;
    }
    if (!detail) detail = "⚠️ Не удалось отправить: " + reason;
    this.db.prepare("DELETE FROM telegram_sessions WHERE id=?").run(s.id);
    this.bot.notifications.record("telegram", "tg_reply_sent", ok, detail);
    if (
      !this.db
        .prepare(
          "SELECT 1 FROM telegram_actions WHERE entity_id=? AND kind='reply_confirm' AND consumed_at IS NOT NULL",
        )
        .get(s.id)
    )
      return;
    const links = this.links(s.conversation_key);
    await this.edit(s.preview_message_id, detail, {
      inline_keyboard: links.length ? [links] : [],
    });
  }
}

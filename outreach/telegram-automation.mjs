import { analyticsOverview, overviewRange } from "./analytics-overview.mjs";
import { timezoneFormatter } from "./telegram-settings.mjs";
import { mailboxDetails } from "./system-health.mjs";
const hour = 3600000,
  day = 24 * hour;
const date = (n) => new Date(n).toISOString().slice(0, 10);
const metrics = (f) =>
  "Отправлено: " +
  f.sent +
  " · Отказов: " +
  f.bounced +
  " · Ответили: " +
  f.replied +
  " · Тёплых: " +
  f.warm;

function digestWindow(d, now) {
  const today = Date.parse(timezoneFormatter(d.timezone).format(now));
  const weekday = new Date(today).getUTCDay() || 7;
  const time = new Intl.DateTimeFormat("sv-SE", {
    timeZone: d.timezone,
    hour: "2-digit",
    minute: "2-digit",
  }).format(now);
  const delta = (weekday - d.weekday + 7) % 7;
  if (!((delta === 0 && time >= d.time) || (delta === 1 && time < d.time)))
    return;
  const scheduled = today - delta * day;
  return {
    slot: "weekly:" + date(scheduled),
    from: date(scheduled - 7 * day),
    to: date(scheduled - day),
    tz: d.timezone,
  };
}

export class TelegramAutomation {
  constructor(store) {
    this.store = store;
    this.db = store.db;
  }
  state(key) {
    return this.db
      .prepare("SELECT * FROM telegram_schedule_state WHERE key=?")
      .get(key);
  }
  save(key, slot) {
    this.db
      .prepare("INSERT OR REPLACE INTO telegram_schedule_state VALUES(?,?,?)")
      .run(key, slot, this.now);
  }
  send(event, lines, links, onDelivered, entity) {
    const current = this.store.notifications.settings();
    if (
      !current.telegramEnabled ||
      current.telegram.configRev !== this.config.telegram.configRev
    )
      return;
    if (
      !this.db
        .prepare("UPDATE runtime_lock SET expires=? WHERE id=2 AND owner=?")
        .run(Date.now() + 60000, this.owner).changes
    )
      return;
    return this.store.notifications.send(
      "telegram",
      this.config,
      event,
      { lines, links, entity },
      { onDelivered },
    );
  }
  async tick(now = Date.now(), health = {}) {
    if (this.busy) return;
    this.busy = true;
    let owner;
    try {
      this.now = now;
      this.config = this.store.notifications.settings();
      if (!this.config.telegramEnabled) return;
      const { events, digest } = this.config.telegram;
      // Use a separate lease so slow Telegram requests never hold up SMTP.
      const token = crypto.randomUUID();
      if (
        !this.db
          .prepare(
            "INSERT INTO runtime_lock VALUES(2,?,?) ON CONFLICT(id) DO UPDATE SET owner=excluded.owner,expires=excluded.expires WHERE expires<?",
          )
          .run(token, Date.now() + 60000, Date.now()).changes
      )
        return;
      owner = token;
      this.owner = owner;
      if (
        events.workerHealth &&
        (health.stale || health.consecutiveErrors >= 3)
      ) {
        const detail = health.stale
          ? "давно не было цикла"
          : "ошибок подряд: " + health.consecutiveErrors;
        await this.incident(
          "worker_health",
          "worker",
          "🚨 Воркер сбоит · " + detail,
          hour,
          [["Открыть кабинет", "/"]],
        );
      }
      if (events.campaignCompleted) await this.completed();
      if (events.weeklyDigest) await this.weekly(digest);
      if (events.warmupComplete) await this.warmup();
      if (events.syncError || events.bounceSpike || events.spamSpike)
        await this.incidents(events);
    } finally {
      this.busy = false;
      if (owner)
        this.db
          .prepare("DELETE FROM runtime_lock WHERE id=2 AND owner=?")
          .run(owner);
    }
  }
  async incident(event, id, line, cooldown, links) {
    const key = event + ":" + id;
    if (this.state(key)?.last_sent > this.now - cooldown) return;
    await this.send(event, [line], links, () => this.save(key, event), id);
  }
  async incidents(events) {
    const since = this.now - day;
    for (const m of mailboxDetails(this.store)) {
      if (events.syncError && m.enabled && m.verified && m.lastError) {
        const key = "sync_start:" + m.id;
        if (!m.lastSyncAt && !this.state(key)) this.save(key, "error");
        const minutes = Math.floor(
          (this.now - (m.lastSyncAt || this.state(key).last_sent)) / 60000,
        );
        if (minutes >= 30)
          await this.incident(
            "sync_error",
            m.id,
            "⚠️ Сбой синхронизации IMAP · " +
              m.email +
              " · " +
              minutes +
              " мин без успешной синхронизации",
            2 * hour,
          );
      }
      if (events.bounceSpike) {
        const { sent, bounced } = this.db
          .prepare(
            `SELECT count(*) sent,sum(EXISTS(SELECT 1 FROM messages b WHERE b.mailbox_id=s.mailbox_id AND b.direction='in' AND b.kind='bounce' AND b.parent=s.message_id AND b.created BETWEEN ? AND ?)) bounced FROM messages s WHERE mailbox_id=? AND direction='out' AND status='sent' AND kind!='warmup' AND coalesce(sent,created) BETWEEN ? AND ?`,
          )
          .get(since, this.now, m.id, since, this.now);
        if (sent >= 20 && 100 * bounced >= 8 * sent)
          await this.incident(
            "bounce_spike",
            m.id,
            "⚠️ Рост отказов (bounce) · " +
              m.email +
              " · " +
              bounced +
              " из " +
              sent +
              " за 24 ч (" +
              Math.round((1000 * bounced) / sent) / 10 +
              "%)",
            6 * hour,
          );
      }
      if (events.spamSpike) {
        const { count } = this.db
          .prepare(
            `SELECT count(*) count FROM delivery_diagnostics WHERE mailbox_id=? AND source!='inbox_junk' AND created_at BETWEEN ? AND ? AND (category IN ('rbl_block','spam','policy_spam','spam_folder') OR (source='warmup_spam' AND summary_ru NOT LIKE '%«Промоакции»%'))`,
          )
          .get(m.id, since, this.now);
        if (count >= 3)
          await this.incident(
            "spam_spike",
            m.id,
            "⚠️ Попадания в спам · " +
              m.email +
              " · " +
              count +
              " инцидентов за 24 ч",
            6 * hour,
          );
      }
    }
  }
  async warmup() {
    for (const m of this.store.mailboxOverview(this.now)) {
      const days = m.warmupStats.activeDays;
      if (m.detached || !m.warmup.enabled || days < 14) continue;
      const state = this.db
        .prepare("SELECT * FROM telegram_warmup_state WHERE mailbox_id=?")
        .get(m.id);
      if (
        state?.notified_at != null &&
        !(state.snooze_until != null && state.snooze_until <= this.now)
      )
        continue;
      const { total, inbox, rescued } = this.store.warmupPlacementSummary(
        m.id,
        m.warmup.since,
        this.now,
      );
      const placement = total
        ? "Inbox " +
          Math.round((100 * inbox) / total) +
          "% (" +
          inbox +
          "/" +
          total +
          ")"
        : "Данных о попадании пока нет";
      await this.send(
        "warmup_complete",
        [
          "🔥 Прогрев: 14+ активных дней",
          m.email,
          days +
            "/14 активных дней · оценка " +
            m.warmupProgress.score +
            "/100 · " +
            placement +
            " · спасено " +
            rescued,
          "Прогрев продолжается — можно отключить и перевести в боевые кампании.",
        ],
        undefined,
        () =>
          this.db
            .prepare(
              "INSERT OR REPLACE INTO telegram_warmup_state VALUES(?,?,NULL,?)",
            )
            .run(m.id, this.now, this.now),
        m.id,
      );
    }
  }
  async completed() {
    for (const { key, id, name } of this.db
      .prepare(
        `SELECT s.key,c.id,c.name FROM telegram_schedule_state s JOIN campaigns c ON s.key='campaign_completed:'||c.id WHERE s.last_slot='pending' AND c.status='completed'`,
      )
      .all()) {
      const { funnel } = analyticsOverview(this.store, {
        campaign: id,
        since: 0,
        // The SMTP receipt can be newer than the beginning of this worker tick.
        until: Math.max(this.now, Date.now()) + 1,
      });
      await this.send(
        "campaign_completed",
        ["✅ Кампания завершена: «" + name + "»", metrics(funnel)],
        [
          [
            "📊 Аналитика кампании",
            "/#analytics?campaign=" + id + "&scope=all",
          ],
          ["Открыть кампанию", "/#campaigns/" + id],
        ],
        () => this.save(key, "sent"),
      );
    }
  }
  async weekly(d) {
    const window = digestWindow(d, this.now);
    if (!window || this.state("weekly")?.last_slot === window.slot) return;
    const { from, to, tz, slot } = window;
    const save = () => this.save("weekly", slot);
    const { since, until } = overviewRange(
      this.store,
      new URLSearchParams({ from, to, tz }),
      { since: Date.parse(from), until: Date.parse(to) + day },
    );
    const { funnel: f, byCampaign } = analyticsOverview(
      this.store,
      { since, until, campaign: "" },
      7,
      window,
    );
    const boxes = mailboxDetails(this.store);
    const active = boxes.filter(
      (m) =>
        m.enabled &&
        m.verified &&
        !m.lastError &&
        !m.blocked &&
        !m.manualPaused &&
        m.pausedUntil <= this.now,
    );
    const health = "Ящиков в норме: " + active.length + "/" + boxes.length;
    const range = "За неделю " + from + "–" + to;
    if (!f.sent && !f.replied) {
      if (d.empty === "skip") return save();
      return this.send(
        "weekly_digest",
        [range + " отправок не было · " + health],
        undefined,
        save,
      );
    }
    const best = byCampaign.sort(
      (a, b) => b.replied - a.replied || b.warm - a.warm,
    )[0];
    const lines = ["📊 " + range, metrics(f), health];
    if (best)
      lines.push(
        "Лучшая кампания: «" +
          best.name +
          "» · ответили " +
          best.replied +
          " · тёплых " +
          best.warm,
      );
    for (const c of this.db
      .prepare("SELECT id,name FROM campaigns WHERE status='active'")
      .all()) {
      const winner = this.store
        .abStats(c.id)
        .steps.flatMap((s) => s.variants)
        .find((v) => v.enabled && v.isWinner);
      if (winner) {
        lines.push(
          "A/B-лидер: «" +
            c.name +
            "» · " +
            winner.label +
            " · " +
            winner.replyRate +
            "%",
        );
        break;
      }
    }
    await this.send(
      "weekly_digest",
      lines,
      [
        [
          "📊 Открыть аналитику",
          "/#analytics?from=" +
            from +
            "&to=" +
            to +
            "&tz=" +
            encodeURIComponent(tz),
        ],
        ["📥 Тёплые лиды", "/#inbox?status=interested,call"],
      ],
      save,
    );
  }
}

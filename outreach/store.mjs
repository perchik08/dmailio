import { item, normalizeEntry } from "./suppressions.mjs";
import { DatabaseSync } from "node:sqlite";
import { timezoneFormatter } from "./telegram-settings.mjs";
import { leadSelection, queryLeads } from "./leads.mjs";
import { isCustomVariableName } from "./import.mjs";
import { Dispatch } from "./dispatch.mjs";
import { remainingWorkdays } from "./campaign-forecast.mjs";
import { MailboxConnections } from "./mailbox-connections.mjs";
import { Notifications } from "./notifications.mjs";
import { FullInboxStore, chatStatuses } from "./full-inbox-store.mjs";
import { CampaignDelivery } from "./campaign-delivery.mjs";
import { DiagnosticsStore } from "./diagnostics/store.mjs";
import {
  analyzeDsnIncident,
  analyzeSpamPlacementIncident,
} from "./diagnostics/analyzer.mjs";
import { detectProviderFromHost } from "./diagnostics/dsn-parser.mjs";
import { contentFormat, renderContent, validateImage } from "./content.mjs";
import {
  randomUUID,
  randomBytes,
  createCipheriv,
  createDecipheriv,
  createHash,
} from "node:crypto";
import {
  email,
  requireValue,
  render,
  validateSchedule,
  defaultSchedule,
  inWindow,
} from "./core.mjs";
import {
  loadWarmupScenarios,
  pickWarmupScenario,
  renderWarmupText,
} from "./warmup-scenarios.mjs";

import {
  abStats,
  activeVariants,
  normalizeVariants,
  previewVariant,
  withVariant,
} from "./campaign-variants.mjs";
const json = JSON.stringify;
function sequenceDigest(steps) {
  requireValue(
    Array.isArray(steps) && steps.length >= 1 && steps.length <= 20,
    "Некорректная цепочка",
  );
  return createHash("sha256")
    .update(
      json(
        steps.map((step) => [
          step.subject,
          step.body,
          step.delay,
          contentFormat(step.format),
          step.includeSignature !== false,
          ...(step.variants?.length ? [step.variants] : []),
        ]),
      ),
    )
    .digest("hex");
}
const warmupProviders = ["google", "yandex", "mailru", "other"];
const automaticWarmupPlan = [2, 2, 3, 3, 4, 4, 5, 5, 6, 7, 8, 9, 10, 10];
const mailboxProvider = (mailbox) => {
  const host = String(mailbox.imap?.host || "").toLowerCase();
  if (host.includes("gmail") || host.includes("google")) return "google";
  if (host.includes("yandex")) return "yandex";
  if (host.includes("mail.ru") || host.includes("vk")) return "mailru";
  return "other";
};
const warmupTargets = (warmup) =>
  warmup.mode === "custom"
    ? Array.from({ length: 14 }, (_, day) =>
        Math.min(warmup.max, warmup.start + day * warmup.increase),
      )
    : automaticWarmupPlan;
const warmupLabel = (score) =>
  score >= 95
    ? "Высокий прогрев"
    : score >= 80
      ? "Хорошо прогрет"
      : score >= 60
        ? "Хорошая динамика"
        : score >= 40
          ? "Прогревается"
          : score >= 20
            ? "Набирает историю"
            : "Старт";
export class Store {
  constructor(path, key) {
    requireValue(
      /^[a-f0-9]{64}$/i.test(key || ""),
      "DMAILIO_KEY: требуется 64 hex-символа",
    );
    this.key = Buffer.from(key, "hex");
    this.db = new DatabaseSync(path);
    let lastZone, formatter;
    this.db.function("report_day", { deterministic: true }, (time, zone) => {
      if (zone !== lastZone) {
        formatter = timezoneFormatter(zone);
        lastZone = zone;
      }
      return formatter.format(time);
    });
    this.db.function("report_lower", { deterministic: true }, (value) =>
      String(value ?? "").toLowerCase(),
    );
    this.db
      .exec(`PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON;
      CREATE TABLE IF NOT EXISTS mailboxes(id TEXT PRIMARY KEY,email TEXT UNIQUE NOT NULL,config TEXT NOT NULL,secrets TEXT NOT NULL,verified INTEGER DEFAULT 0,error TEXT DEFAULT '',last_sync INTEGER DEFAULT 0,cursor TEXT DEFAULT '{}');
      CREATE TABLE IF NOT EXISTS campaigns(id TEXT PRIMARY KEY,name TEXT NOT NULL,status TEXT NOT NULL DEFAULT 'draft',config TEXT NOT NULL,created INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS outreach_lists(id TEXT PRIMARY KEY,name TEXT NOT NULL,variables TEXT NOT NULL DEFAULT '[]',created INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS outreach_list_contacts(list_id TEXT NOT NULL REFERENCES outreach_lists(id),email TEXT NOT NULL,fields TEXT NOT NULL,PRIMARY KEY(list_id,email));
      CREATE TABLE IF NOT EXISTS leads(id TEXT PRIMARY KEY,campaign_id TEXT NOT NULL REFERENCES campaigns(id),email TEXT NOT NULL,fields TEXT NOT NULL,mailbox_id TEXT REFERENCES mailboxes(id),step INTEGER DEFAULT 0,status TEXT DEFAULT 'pending',due INTEGER DEFAULT 0, UNIQUE(campaign_id,email));
      CREATE TABLE IF NOT EXISTS messages(id TEXT PRIMARY KEY,message_id TEXT NOT NULL,mailbox_id TEXT NOT NULL REFERENCES mailboxes(id),campaign_id TEXT REFERENCES campaigns(id),lead_id TEXT REFERENCES leads(id),step INTEGER,kind TEXT NOT NULL,direction TEXT NOT NULL,status TEXT NOT NULL,recipient TEXT NOT NULL,subject TEXT NOT NULL,body TEXT NOT NULL,parent TEXT,created INTEGER NOT NULL,sent INTEGER,error TEXT DEFAULT '',remote_id TEXT,token TEXT UNIQUE NOT NULL, UNIQUE(mailbox_id,remote_id),UNIQUE(mailbox_id,direction,message_id));
      CREATE UNIQUE INDEX IF NOT EXISTS automatic_step ON messages(lead_id,step) WHERE kind='campaign' AND direction='out';
      CREATE INDEX IF NOT EXISTS leads_by_domain ON leads(substr(email,instr(email,'@'))) WHERE status IN ('pending','sending');
      CREATE INDEX IF NOT EXISTS due_leads ON leads(status,due);
      CREATE INDEX IF NOT EXISTS leads_by_address ON leads(email COLLATE NOCASE,campaign_id);
      CREATE TABLE IF NOT EXISTS suppressions(email TEXT PRIMARY KEY,reason TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS conversation_notes(conversation_key TEXT PRIMARY KEY,note TEXT NOT NULL,updated INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS reply_snippets(id TEXT PRIMARY KEY,title TEXT NOT NULL,body TEXT NOT NULL,shortcut TEXT NOT NULL DEFAULT '',created INTEGER NOT NULL,updated INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS telegram_warmup_state(mailbox_id TEXT PRIMARY KEY,notified_at INTEGER,snooze_until INTEGER,updated INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS telegram_schedule_state(key TEXT PRIMARY KEY,last_slot TEXT NOT NULL,last_sent INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS telegram_actions(
        token TEXT PRIMARY KEY, chat_id TEXT NOT NULL, kind TEXT NOT NULL,
        card_id TEXT NOT NULL DEFAULT '', entity_id TEXT NOT NULL DEFAULT '',
        payload TEXT NOT NULL DEFAULT '{}', expires_at INTEGER NOT NULL, consumed_at INTEGER);
      CREATE INDEX IF NOT EXISTS telegram_actions_exp ON telegram_actions(expires_at);
      CREATE TABLE IF NOT EXISTS telegram_sessions(
        id TEXT PRIMARY KEY, chat_id TEXT NOT NULL, user_id TEXT NOT NULL, state TEXT NOT NULL,
        conversation_key TEXT NOT NULL, full_message_id TEXT NOT NULL, mailbox_id TEXT NOT NULL,
        recipient TEXT NOT NULL, subject TEXT NOT NULL, draft_sealed TEXT NOT NULL DEFAULT '',
        request_id TEXT NOT NULL, prompt_message_id INTEGER, preview_message_id INTEGER,
        created INTEGER NOT NULL, updated INTEGER NOT NULL, expires_at INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS telegram_sessions_chat ON telegram_sessions(chat_id,user_id,state);
      CREATE TABLE IF NOT EXISTS telegram_updates(update_id INTEGER PRIMARY KEY,chat_id TEXT NOT NULL,kind TEXT NOT NULL,created INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS telegram_updates_created ON telegram_updates(created);
      CREATE TABLE IF NOT EXISTS telegram_cards(id TEXT PRIMARY KEY,chat_id TEXT NOT NULL,message_id INTEGER NOT NULL,kind TEXT NOT NULL,entity_id TEXT NOT NULL,meta TEXT NOT NULL DEFAULT '{}',created INTEGER NOT NULL,updated INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS telegram_cards_entity ON telegram_cards(kind,entity_id);
      CREATE TABLE IF NOT EXISTS notification_settings(id INTEGER PRIMARY KEY CHECK(id=1),config TEXT NOT NULL,updated INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS notification_log(id INTEGER PRIMARY KEY AUTOINCREMENT,channel TEXT NOT NULL,event TEXT NOT NULL,ok INTEGER NOT NULL,detail TEXT NOT NULL,created INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS thread_status(lead_id TEXT PRIMARY KEY REFERENCES leads(id),status TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS events(id TEXT PRIMARY KEY,message_id TEXT NOT NULL REFERENCES messages(id),kind TEXT NOT NULL,created INTEGER NOT NULL, UNIQUE(message_id,kind));
      CREATE TABLE IF NOT EXISTS tracked_links(token TEXT PRIMARY KEY,message_id TEXT NOT NULL REFERENCES messages(id),url TEXT NOT NULL,UNIQUE(message_id,url));
      CREATE INDEX IF NOT EXISTS report_message_time ON messages(
        CASE WHEN direction='out' AND status='sent' THEN coalesce(sent,created) ELSE created END
      ) WHERE campaign_id IS NOT NULL;
      CREATE INDEX IF NOT EXISTS report_feedback ON messages(mailbox_id,parent,kind,created) WHERE direction='in';
      CREATE INDEX IF NOT EXISTS report_tracking_time ON events(created);
      CREATE INDEX IF NOT EXISTS campaign_messages ON messages(campaign_id,lead_id);
      CREATE TABLE IF NOT EXISTS runtime_lock(id INTEGER PRIMARY KEY,owner TEXT,expires INTEGER);
      CREATE TABLE IF NOT EXISTS images(id TEXT PRIMARY KEY,mime TEXT NOT NULL,data BLOB NOT NULL,created INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS warmup_placement(id TEXT PRIMARY KEY,mailbox_id TEXT NOT NULL REFERENCES mailboxes(id),message_id TEXT NOT NULL,provider TEXT NOT NULL,placement TEXT NOT NULL,folder TEXT NOT NULL,observed_at INTEGER NOT NULL,rescued_at INTEGER NOT NULL DEFAULT 0,UNIQUE(mailbox_id,message_id,placement));
      CREATE TABLE IF NOT EXISTS warmup_folder_cursor(mailbox_id TEXT NOT NULL REFERENCES mailboxes(id),folder TEXT NOT NULL,validity TEXT NOT NULL,uid INTEGER NOT NULL,PRIMARY KEY(mailbox_id,folder));
    `);
    // Additive migration: existing messages remain plain text without a signature.
    const columns = new Set(
      this.db
        .prepare("PRAGMA table_info(messages)")
        .all()
        .map((c) => c.name),
    );
    for (const [name, value] of [
      ["format", "plain"],
      ["signature", ""],
      ["signature_format", "plain"],
      ["signature_marker", ""],
      ["variant_id", ""],
    ])
      if (!columns.has(name))
        this.db.exec(
          `ALTER TABLE messages ADD COLUMN ${name} TEXT NOT NULL DEFAULT '${value}'`,
        );
    for (const name of [
      "scenario_id",
      "scenario_step",
      "scenario_pair",
      "scenario_source_role",
    ])
      if (!columns.has(name))
        this.db.exec(`ALTER TABLE messages ADD COLUMN ${name} TEXT`);
    this.db.exec(
      "CREATE INDEX IF NOT EXISTS messages_campaign_step_variant ON messages(campaign_id,step,variant_id)",
    );
    this.warmupScenarios = loadWarmupScenarios();
    const leadColumns = new Set(
      this.db
        .prepare("PRAGMA table_info(leads)")
        .all()
        .map((c) => c.name),
    );
    if (!leadColumns.has("preparation_error"))
      this.db.exec(
        "ALTER TABLE leads ADD COLUMN preparation_error TEXT NOT NULL DEFAULT ''",
      );
    if (!leadColumns.has("failed_message_id"))
      this.db.exec(
        "ALTER TABLE leads ADD COLUMN failed_message_id TEXT NOT NULL DEFAULT ''",
      );
    const suppressionColumns = this.db
      .prepare("PRAGMA table_info(suppressions)")
      .all()
      .map((c) => c.name);
    if (!suppressionColumns.includes("created"))
      this.db.exec(
        "ALTER TABLE suppressions ADD COLUMN created INTEGER NOT NULL DEFAULT 0",
      );
    if (!suppressionColumns.includes("note"))
      this.db.exec(
        "ALTER TABLE suppressions ADD COLUMN note TEXT NOT NULL DEFAULT ''",
      );
    this.lookupSuppression = this.db.prepare(
      "SELECT * FROM suppressions WHERE email=?",
    );
    this.notifications = new Notifications({ store: this });
    this.fullInbox = new FullInboxStore(this);
    this.dispatch = new Dispatch(this);
    this.connections = new MailboxConnections(this);
    this.campaignDelivery = new CampaignDelivery(this);
    this.diagnostics = new DiagnosticsStore(this);
  }
  close() {
    this.db.close();
  }
  transaction(fn) {
    if (this.db.isTransaction) return fn();
    this.db.exec("BEGIN IMMEDIATE");
    this.pendingNotifications = [];
    let out;
    try {
      out = fn();
      this.db.exec("COMMIT");
    } catch (e) {
      this.pendingNotifications = null;
      this.db.exec("ROLLBACK");
      throw e;
    }
    const pending = this.pendingNotifications;
    this.pendingNotifications = null;
    for (const args of pending) this.notify(...args);
    return out;
  }
  // Nested ingestion and diagnostic writes can still roll back.
  notify(...args) {
    if (this.pendingNotifications) this.pendingNotifications.push(args);
    else void this.notifications.emit(...args).catch(() => {});
  }
  snippets() {
    return this.db
      .prepare("SELECT * FROM reply_snippets ORDER BY updated DESC,title ASC")
      .all();
  }
  saveSnippet(input, id) {
    const field = (value, max, label, required = true) => {
      requireValue(
        typeof value === "string" &&
          (!required || value.trim()) &&
          value.trim().length <= max,
        label,
      );
      return value.trim();
    };
    const title = field(input?.title, 120, "Название от 1 до 120 символов");
    const body = field(input?.body, 10000, "Текст от 1 до 10000 символов");
    const shortcut = field(
      input?.shortcut === undefined ? "" : input.shortcut,
      40,
      "Сокращение до 40 символов",
      false,
    );
    const now = Date.now();
    return id === undefined
      ? this.db
          .prepare("INSERT INTO reply_snippets VALUES(?,?,?,?,?,?) RETURNING *")
          .get(randomUUID(), title, body, shortcut, now, now)
      : this.db
          .prepare(
            "UPDATE reply_snippets SET title=?,body=?,shortcut=?,updated=? WHERE id=? RETURNING *",
          )
          .get(title, body, shortcut, now, id);
  }
  removeSnippet(id) {
    return !!this.db.prepare("DELETE FROM reply_snippets WHERE id=?").run(id)
      .changes;
  }
  seal(value) {
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", this.key, iv);
    const data = Buffer.concat([cipher.update(json(value)), cipher.final()]);
    return [iv, cipher.getAuthTag(), data]
      .map((b) => b.toString("base64"))
      .join(".");
  }
  unseal(value) {
    const [iv, tag, data] = value
      .split(".")
      .map((v) => Buffer.from(v, "base64"));
    const cipher = createDecipheriv("aes-256-gcm", this.key, iv);
    cipher.setAuthTag(tag);
    return JSON.parse(Buffer.concat([cipher.update(data), cipher.final()]));
  }
  saveMailbox(input) {
    return this.transaction(() => {
      const address = email(input.email);
      const existing = this.db
        .prepare("SELECT id FROM mailboxes WHERE email=?")
        .get(address);
      const prior = input.id
        ? this.mailbox(input.id)
        : existing
          ? this.mailbox(existing.id)
          : null;
      requireValue(
        input.id || !prior || prior.detached,
        "Эта почта уже подключена. Измените существующее подключение.",
      );
      requireValue(
        !prior?.detached || prior.email === address,
        "Для нового адреса создайте отдельное подключение",
      );
      const id = input.id || prior?.id || randomUUID();
      const old = prior?.detached
        ? prior
        : prior
          ? this.mailbox(prior.id, true)
          : null;
      requireValue(
        Number.isInteger(input.limit) &&
          input.limit >= 1 &&
          input.limit <= 10000,
        "Лимит ящика: 1–10000",
      );
      const cfg = {
        email: address,
        name: String(input.name || "").slice(0, 100),
        surname: String(input.surname || "").slice(0, 100),
        signature:
          old?.signature ?? String(input.signature || "").slice(0, 20000),
        signatureFormat: old?.signatureFormat || "plain",
        signatureEnabled: old?.signatureEnabled !== false,
        dkimSelector: old?.dkimSelector ?? "",
        limit: input.limit,
        enabled: input.enabled !== false,
        detachedAt: 0,
        connectionRevision: (old?.connectionRevision || 0) + 1,
        warmup: old?.warmup || {
          enabled: false,
          consent: false,
          start: 2,
          increase: 1,
          max: 10,
          since: 0,
          pausedAt: 0,
          mode: "automatic-v1",
          providers: warmupProviders,
          planCredit: 0,
        },
      };
      const secrets = {};
      for (const type of ["smtp", "imap"]) {
        const v = input[type];
        requireValue(
          v &&
            /^[a-z0-9.-]+$/i.test(v.host || "") &&
            Number.isInteger(v.port) &&
            v.port > 0 &&
            v.port < 65536,
          `Проверьте ${type.toUpperCase()} host/port`,
        );
        cfg[type] = {
          host: v.host,
          port: v.port,
          secure: v.secure !== false,
          user: String(v.user || address),
        };
        secrets[type] =
          v.password || (!old?.detached ? old?.[type]?.password : undefined);
        requireValue(
          typeof secrets[type] === "string" && secrets[type].length > 0,
          `Нужен пароль ${type.toUpperCase()}`,
        );
      }
      requireValue(
        !/[\r\n]/.test(cfg.name + cfg.surname),
        "Имя не должно содержать переносы",
      );
      this.db
        .prepare(
          `INSERT INTO mailboxes(id,email,config,secrets) VALUES(?,?,?,?) ON CONFLICT(id) DO UPDATE SET email=excluded.email,config=excluded.config,secrets=excluded.secrets,verified=0`,
        )
        .run(id, address, json(cfg), this.seal(secrets));
      if (prior?.detached)
        this.db
          .prepare(
            "UPDATE mailboxes SET cursor='{}',last_sync=0,error='' WHERE id=?",
          )
          .run(id);
      return this.mailbox(id);
    });
  }
  setManualPause(id, paused, expectedRevision) {
    requireValue(
      typeof paused === "boolean" &&
        (expectedRevision === undefined ||
          Number.isSafeInteger(expectedRevision)),
      "Некорректные параметры паузы",
    );
    return this.transaction(() => {
      if (!this.db.prepare("SELECT 1 FROM mailboxes WHERE id=?").get(id))
        throw Object.assign(Error("Ящик не найден"), { status: 404 });
      const current = this.mailbox(id);
      if (
        expectedRevision !== undefined &&
        current.manualPauseRev !== expectedRevision
      )
        throw Object.assign(
          Error("Состояние ящика изменилось, обновите страницу"),
          { status: 409, code: "REVISION_CONFLICT" },
        );
      const row = this.db
        .prepare(
          `INSERT INTO mailbox_dispatch_policy(mailbox_id,manual_paused,manual_pause_rev) VALUES(?,?,1) ON CONFLICT(mailbox_id) DO UPDATE SET manual_paused=excluded.manual_paused,manual_pause_rev=manual_pause_rev+1 RETURNING manual_pause_rev revision,blocked,reason`,
        )
        .get(id, Number(paused));
      return { ok: true, paused, ...row, blocked: Boolean(row.blocked) };
    });
  }
  mailbox(id, secrets = false) {
    const row = this.db
      .prepare(
        "SELECT m.*,p.manual_paused,p.manual_pause_rev FROM mailboxes m LEFT JOIN mailbox_dispatch_policy p ON p.mailbox_id=m.id WHERE m.id=?",
      )
      .get(id);
    requireValue(row, "Ящик не найден");
    const cfg = JSON.parse(row.config);
    cfg.warmup = {
      enabled: false,
      consent: false,
      start: 2,
      increase: 1,
      max: 10,
      since: 0,
      pausedAt: 0,
      mode: "automatic-v1",
      providers: warmupProviders,
      planCredit: 0,
      ...(cfg.warmup || {}),
    };
    const result = {
      ...cfg,
      manualPaused: Boolean(row.manual_paused),
      manualPauseRev: row.manual_pause_rev || 0,
      detached: Boolean(cfg.detachedAt),
      connectionRevision: cfg.connectionRevision || 0,
      id,
      verified: !!row.verified,
      error: row.error,
      lastSync: row.last_sync,
    };
    if (secrets) {
      if (result.detached) this.assertMailboxConnection(result);
      const s = this.unseal(row.secrets);
      for (const t of ["smtp", "imap"])
        result[t] = { ...result[t], password: s[t] };
      result.cursor = JSON.parse(row.cursor);
    }
    return result;
  }
  assertMailboxConnection(snapshot) {
    return this.connections.assert(snapshot);
  }
  beginMailboxIO(snapshot, now) {
    return this.connections.begin(snapshot, now);
  }
  touchMailboxIO(id, now) {
    return this.connections.touch(id, now);
  }
  endMailboxIO(id) {
    this.connections.end(id);
  }
  disconnectMailbox(id, now) {
    return this.connections.disconnect(id, now);
  }
  mailboxes() {
    return this.db
      .prepare("SELECT id FROM mailboxes ORDER BY email")
      .all()
      .map((r) => this.mailbox(r.id));
  }
  saveMailboxSettings(id, input) {
    return this.transaction(() => {
      requireValue(
        Number.isInteger(input.limit) &&
          input.limit >= 1 &&
          input.limit <= 10000,
        "Лимит ящика: 1–10000",
      );
      const name = String(input.name || "").slice(0, 100);
      const surname = String(input.surname || "").slice(0, 100);
      const dkimSelector = String(input.dkimSelector || "")
        .trim()
        .toLowerCase();
      requireValue(
        !/[\r\n]/.test(name + surname),
        "Имя не должно содержать переносы",
      );
      requireValue(
        !dkimSelector || /^[a-z0-9_-]{1,63}$/i.test(dkimSelector),
        "Селектор DKIM: латиница, цифры, дефис или подчёркивание",
      );
      const row = this.db
        .prepare("SELECT config FROM mailboxes WHERE id=?")
        .get(id);
      requireValue(row, "Ящик не найден");
      const cfg = JSON.parse(row.config);
      Object.assign(cfg, { name, surname, limit: input.limit, dkimSelector });
      this.db
        .prepare("UPDATE mailboxes SET config=? WHERE id=?")
        .run(json(cfg), id);
      return this.mailbox(id);
    });
  }
  saveSignature(id, input) {
    return this.transaction(() => {
      requireValue(
        typeof input.body === "string" && input.body.length <= 20000,
        "Подпись: максимум 20 000 символов",
      );
      const format = contentFormat(input.format);
      renderContent({ body: input.body, format }, (id) => this.image(id));
      const row = this.db
        .prepare("SELECT config FROM mailboxes WHERE id=?")
        .get(id);
      requireValue(row, "Ящик не найден");
      const cfg = JSON.parse(row.config);
      cfg.signature = input.body;
      cfg.signatureFormat = format;
      cfg.signatureEnabled = input.enabled !== false;
      this.db
        .prepare("UPDATE mailboxes SET config=? WHERE id=?")
        .run(json(cfg), id);
      return this.mailbox(id);
    });
  }
  saveImage(data, mime) {
    validateImage(data, mime);
    const total = this.db
      .prepare("SELECT coalesce(sum(length(data)),0) size FROM images")
      .get().size;
    requireValue(
      total + data.length <= 100_000_000,
      "Хранилище картинок заполнено (100 МБ)",
    );
    const id = randomBytes(16).toString("hex");
    this.db
      .prepare("INSERT INTO images VALUES(?,?,?,?)")
      .run(id, mime, data, Date.now());
    return { id, url: `/api/images/${id}` };
  }
  image(id) {
    return this.db.prepare("SELECT mime,data FROM images WHERE id=?").get(id);
  }
  rendered(message, forEmail = false) {
    return renderContent(message, (id) => this.image(id), forEmail);
  }
  markMailbox(id, ok, error = "", revision) {
    return this.transaction(() => {
      const m = this.mailbox(id);
      if (
        m.detached ||
        (revision !== undefined && revision !== m.connectionRevision)
      )
        return;
      this.db
        .prepare("UPDATE mailboxes SET verified=?,error=? WHERE id=?")
        .run(ok ? 1 : 0, error, id);
      if (ok && this.dispatch) this.dispatch.checked(id);
    });
  }
  synced(id, cursor, now = Date.now(), revision) {
    return this.transaction(() => {
      const m = this.mailbox(id);
      if (
        m.detached ||
        (revision !== undefined && revision !== m.connectionRevision)
      )
        return;
      this.db
        .prepare(
          "UPDATE mailboxes SET last_sync=?,cursor=?,error='' WHERE id=?",
        )
        .run(now, json(cursor), id);
    });
  }
  syncError(id, revision) {
    return this.transaction(() => {
      const m = this.mailbox(id);
      if (
        m.detached ||
        (revision !== undefined && revision !== m.connectionRevision)
      )
        return;
      this.db
        .prepare(
          "UPDATE mailboxes SET error='Не удалось синхронизировать входящие. Проверьте подключение.' WHERE id=?",
        )
        .run(id);
    });
  }
  placementCursor(mailboxId, folder) {
    const row = this.db
      .prepare(
        "SELECT validity,uid FROM warmup_folder_cursor WHERE mailbox_id=? AND folder=?",
      )
      .get(mailboxId, String(folder));
    return row
      ? { validity: row.validity, uid: row.uid }
      : { validity: "", uid: 0 };
  }
  savePlacementCursor(mailboxId, folder, cursor) {
    this.mailbox(mailboxId);
    const validity = String(cursor?.validity || "");
    const uid = Math.max(0, Number(cursor?.uid) || 0);
    requireValue(validity && Number.isInteger(uid), "Некорректный IMAP-курсор");
    this.db
      .prepare(
        `INSERT INTO warmup_folder_cursor(mailbox_id,folder,validity,uid) VALUES(?,?,?,?)
         ON CONFLICT(mailbox_id,folder) DO UPDATE SET validity=excluded.validity,uid=excluded.uid`,
      )
      .run(mailboxId, String(folder).slice(0, 500), validity, uid);
    return { validity, uid };
  }
  pendingPlacementMessageIds(mailboxId) {
    const mailbox = this.mailbox(mailboxId);
    return new Set(
      this.db
        .prepare(
          "SELECT message_id FROM messages WHERE kind='warmup' AND direction='out' AND status='sent' AND recipient=?",
        )
        .all(mailbox.email)
        .map((row) => row.message_id),
    );
  }
  recordPlacement(mailboxId, input) {
    this.mailbox(mailboxId);
    const placements = ["inbox", "spam", "promotions", "unknown"];
    const providers = ["google", "yandex", "mailru", "other"];
    const messageId = String(input.messageId || "").slice(0, 998);
    const placement = String(input.placement || "");
    const provider = String(input.provider || "");
    const observedAt = Number(input.observedAt) || Date.now();
    const rescuedAt = Number(input.rescuedAt) || 0;
    requireValue(messageId, "Не указан Message-ID прогрева");
    requireValue(
      placements.includes(placement),
      "Неизвестное размещение письма",
    );
    requireValue(providers.includes(provider), "Неизвестный почтовый сервис");
    this.db
      .prepare(
        `INSERT INTO warmup_placement(id,mailbox_id,message_id,provider,placement,folder,observed_at,rescued_at)
         VALUES(?,?,?,?,?,?,?,?)
         ON CONFLICT(mailbox_id,message_id,placement) DO UPDATE SET
           rescued_at=CASE WHEN warmup_placement.rescued_at=0 THEN excluded.rescued_at ELSE warmup_placement.rescued_at END`,
      )
      .run(
        randomUUID(),
        mailboxId,
        messageId,
        provider,
        placement,
        String(input.folder || "").slice(0, 500),
        observedAt,
        rescuedAt,
      );
    const row = this.db
      .prepare(
        "SELECT * FROM warmup_placement WHERE mailbox_id=? AND message_id=? AND placement=?",
      )
      .get(mailboxId, messageId, placement);
    if (placement === "spam" || placement === "promotions") {
      try {
        const senderMsg = this.db
          .prepare(
            "SELECT * FROM messages WHERE message_id=? AND direction='out' ORDER BY created DESC LIMIT 1",
          )
          .get(messageId);
        const targetMailboxId = senderMsg?.mailbox_id || mailboxId;
        const senderMailbox = this.mailbox(targetMailboxId);
        const observerMailbox = this.mailbox(mailboxId);
        const diag = analyzeSpamPlacementIncident({
          headers: input.headers || "",
          provider,
          placement,
          folder: input.folder || "",
          senderEmail: senderMailbox?.email || "",
          recipient: observerMailbox?.email || "",
          subject: senderMsg?.subject || "",
          text: senderMsg?.body || "",
          kind: senderMsg?.kind || "warmup",
          source: "warmup_spam",
          senderBehavior: this.senderBehavior(targetMailboxId, observedAt),
        });
        this.diagnostics.record(
          {
            ...diag,
            mailboxId: targetMailboxId,
            observerMailbox: mailboxId,
            messageId,
            localMessageId: senderMsg?.id || "",
          },
          observedAt,
        );
      } catch {
        // Diagnostics must never break placement persistence.
      }
    }
    return row;
  }
  senderBehavior(mailboxId, now = Date.now()) {
    const row = this.db
      .prepare(
        `SELECT
          coalesce(sum(direction='out' AND status='sent' AND created>=?), 0) AS sent24h,
          coalesce(sum(direction='out' AND status='sent' AND created>=?), 0) AS sent7d,
          coalesce(sum(direction='out' AND status='sent' AND kind!='warmup' AND created>=?), 0) AS sent14d,
          coalesce(sum(direction='in' AND kind='bounce' AND created>=?), 0) AS bounces14d
        FROM messages WHERE mailbox_id=?`,
      )
      .get(
        now - 86400000,
        now - 7 * 86400000,
        now - 14 * 86400000,
        now - 14 * 86400000,
        mailboxId,
      );
    const sent14d = Number(row?.sent14d || 0);
    const bounces14d = Number(row?.bounces14d || 0);
    return {
      sent24h: Number(row?.sent24h || 0),
      avgDaily7d: Number(row?.sent7d || 0) / 7,
      sent14d,
      bounces14d,
      bounceRate14d: sent14d ? bounces14d / sent14d : 0,
    };
  }
  mailboxDetail(id, now = Date.now()) {
    const mailbox = this.mailboxOverview(now).find((row) => row.id === id);
    requireValue(mailbox, "Ящик не найден");
    const start = new Date(now);
    const today = Date.UTC(
      start.getUTCFullYear(),
      start.getUTCMonth(),
      start.getUTCDate(),
    );
    const since = today - 29 * 86400000;
    const days = new Map();
    for (let index = 0; index < 30; index++) {
      const time = since + index * 86400000;
      const date = new Date(time).toISOString().slice(0, 10);
      days.set(date, {
        date,
        sent: 0,
        replies: 0,
        inbox: 0,
        spam: 0,
        promotions: 0,
        unknown: 0,
        rescued: 0,
      });
    }
    const messageRows = this.db
      .prepare(
        `SELECT direction,status,parent,created FROM messages
         WHERE mailbox_id=? AND kind='warmup' AND created>=?`,
      )
      .all(id, since);
    for (const row of messageRows) {
      const day = days.get(new Date(row.created).toISOString().slice(0, 10));
      if (!day) continue;
      if (row.direction === "out" && row.status === "sent") day.sent++;
      if (row.direction === "in" && row.parent) day.replies++;
    }
    const placementRows = this.db
      .prepare(
        "SELECT * FROM warmup_placement WHERE mailbox_id=? AND observed_at>=? ORDER BY observed_at",
      )
      .all(id, since);
    for (const row of placementRows) {
      const day = days.get(
        new Date(row.observed_at).toISOString().slice(0, 10),
      );
      if (day) day[row.placement]++;
      if (row.rescued_at) {
        const rescued = days.get(
          new Date(row.rescued_at).toISOString().slice(0, 10),
        );
        if (rescued) rescued.rescued++;
      }
    }
    const latest = new Map();
    for (const row of placementRows) {
      const previous = latest.get(row.message_id);
      if (!previous || previous.observed_at < row.observed_at)
        latest.set(row.message_id, row);
    }
    const providerMap = new Map();
    for (const row of latest.values()) {
      const value = providerMap.get(row.provider) || {
        provider: row.provider,
        inbox: 0,
        spam: 0,
        promotions: 0,
        unknown: 0,
        rescued: 0,
        total: 0,
      };
      value[row.placement]++;
      value.total++;
      providerMap.set(row.provider, value);
    }
    for (const row of placementRows)
      if (row.rescued_at) providerMap.get(row.provider).rescued++;
    return {
      mailbox,
      summary: {
        sent: mailbox.warmupStats.sent,
        replies: mailbox.warmupStats.replies,
        rescued: placementRows.filter((row) => row.rescued_at).length,
      },
      activity: [...days.values()],
      providers: [...providerMap.values()].sort((a, b) =>
        a.provider.localeCompare(b.provider),
      ),
    };
  }
  saveCampaign(input, { draftPatch = false } = {}) {
    const id = input.id || randomUUID();
    const previous = input.id
      ? draftPatch
        ? this.campaignConfig(id)
        : this.campaign(id)
      : null;
    if (draftPatch) {
      requireValue(
        previous?.status === "draft",
        "Кампания уже вышла из черновиков",
      );
      input = { ...previous, ...input };
    }
    requireValue(
      typeof input.name === "string" &&
        input.name.trim() &&
        input.name.length <= 150,
      "Введите название кампании",
    );
    requireValue(
      Array.isArray(input.steps) &&
        input.steps.length > 0 &&
        input.steps.length <= 20,
      "Цепочка: 1–20 писем",
    );
    const normalizeStep = (s, i) => ({
      subject: s.subject,
      body: s.body,
      delay: i ? s.delay : 0,
      format: contentFormat(s.format),
      ...(s.variants?.length && { variants: s.variants }),
      includeSignature: s.includeSignature !== false,
    });
    const steps = input.steps.map((inputStep, i) => {
      const s = normalizeVariants(inputStep);
      requireValue(
        typeof s.body === "string" && s.body.length <= 100000,
        "Заполните текст письма",
      );
      requireValue(
        typeof s.subject === "string" &&
          s.subject.length <= 998 &&
          !/[\r\n]/.test(s.subject),
        "Некорректная тема",
      );
      requireValue(
        Number.isInteger(s.delay) && s.delay >= 0 && s.delay <= 365,
        "Задержка: 0–365 дней",
      );
      return normalizeStep(s, i);
    });
    requireValue(Array.isArray(input.mailboxIds), "Выберите ящики");
    const mailboxIds = [...new Set(input.mailboxIds)];
    mailboxIds.forEach((mid) => this.mailbox(mid));
    const cfg = {
      steps,
      mailboxIds,
      schedule: validateSchedule(input.schedule || defaultSchedule),
      trackOpens: Boolean(input.trackOpens ?? previous?.trackOpens ?? true),
      trackClicks: !!input.trackClicks,
      dailyLimit: input.dailyLimit ?? previous?.dailyLimit ?? 0,
    };
    requireValue(
      Number.isInteger(cfg.dailyLimit) &&
        cfg.dailyLimit >= 0 &&
        cfg.dailyLimit <= 1000000,
      "Лимит кампании: целое число от 0 до 1000000",
    );
    if (previous && previous.status !== "draft") {
      requireValue(
        json(steps) === json(previous.steps.map(normalizeStep)),
        "После запуска можно менять настройки, но не структуру цепочки",
      );
      requireValue(mailboxIds.length > 0, "Выберите хотя бы один ящик");
      for (const mid of mailboxIds) {
        const mailbox = this.mailbox(mid);
        requireValue(
          mailbox.enabled && mailbox.verified,
          "Проверьте подключение выбранных ящиков",
        );
        // Validate remaining personalizations before committing any setting.
        if (!previous.mailboxIds.includes(mid))
          for (const lead of previous.leads.filter(
            (l) => l.status === "pending",
          ))
            for (let step = lead.step; step < steps.length; step++)
              this.validateStep({ ...previous, ...cfg }, lead, mailbox, step);
      }
    }
    this.db
      .prepare(
        "INSERT INTO campaigns(id,name,config,created) VALUES(?,?,?,?) ON CONFLICT(id) DO UPDATE SET name=excluded.name,config=excluded.config",
      )
      .run(id, input.name.trim(), json(cfg), Date.now());
    return draftPatch ? { saved: true } : this.campaign(id);
  }
  campaigns() {
    const progress = new Map(
      this.campaignProgress().map((row) => [row.id, row]),
    );
    return this.db
      .prepare("SELECT * FROM campaigns ORDER BY created DESC")
      .all()
      .map((r) => ({
        ...r,
        ...JSON.parse(r.config),
        config: undefined,
        ...progress.get(r.id),
        counts: this.db
          .prepare(
            "SELECT status,count(*) count FROM leads WHERE campaign_id=? GROUP BY status",
          )
          .all(r.id),
      }));
  }
  campaignProgress(now = Date.now()) {
    const queues = Map.groupBy(
      this.db
        .prepare(
          `SELECT l.campaign_id,l.step,l.mailbox_id,
      CASE WHEN json_extract(c.config,'$.schedule.domainCap')>0 THEN substr(l.email,instr(l.email,'@')+1) END domain,
      sum(l.status='sending') sending,count(*) contacts,max(l.due) latestDue FROM leads l JOIN campaigns c ON c.id=l.campaign_id
      WHERE c.status='active' AND l.status IN ('pending','sending')
      GROUP BY l.campaign_id,l.step,l.mailbox_id,domain`,
        )
        .all(),
      (group) => group.campaign_id,
    );
    const budgets = new Map();
    const budgetFor = (id) => {
      if (!budgets.has(id)) budgets.set(id, this.dispatch.budget(id, now));
      return budgets.get(id);
    };
    const rows = this.db
      .prepare(
        `
      WITH plans AS MATERIALIZED (SELECT id,json_array_length(config,'$.steps') stepCount FROM campaigns),
      sent AS (
        SELECT campaign_id,count(*) sentMessages,count(DISTINCT lead_id) contactedContacts
        FROM messages WHERE campaign_id IS NOT NULL AND direction='out' AND status='sent'
        AND kind NOT IN ('warmup','marketing','marketing_test') GROUP BY campaign_id
      ), contacts AS (
        SELECT l.campaign_id,count(*) totalContacts,
        sum(l.status='replied') repliedContacts,
        sum(l.status IN ('failed','invalid','uncertain')) attentionContacts,
        sum((SELECT count(*) FROM messages m WHERE m.lead_id=l.id AND m.campaign_id=l.campaign_id
          AND m.kind='campaign' AND m.direction='out' AND m.status='sent'
          AND m.step>=0 AND m.step<p.stepCount)
          = p.stepCount) fullSequenceContacts
        FROM leads l JOIN plans p ON p.id=l.campaign_id GROUP BY l.campaign_id
      )
      SELECT c.id,c.status,coalesce(s.sentMessages,0) sentMessages,
      coalesce(s.contactedContacts,0) contactedContacts,
      coalesce(l.totalContacts,0) totalContacts,
      coalesce(l.repliedContacts,0) repliedContacts,
      coalesce(l.attentionContacts,0) attentionContacts,
      coalesce(l.fullSequenceContacts,0) fullSequenceContacts,
      json_extract(c.config,'$.schedule') schedule, json_extract(c.config,'$.mailboxIds') mailboxIds,
      json_extract(c.config,'$.dailyLimit') dailyLimit,
      (SELECT json_group_array(json_extract(value,'$.delay')) FROM json_each(c.config,'$.steps')) delays,
      (SELECT count(*) FROM messages m WHERE m.campaign_id=c.id AND m.kind='campaign'
       AND m.direction='out' AND m.status IN ('sent','sending','unknown') AND m.created>?) recentSends
      FROM campaigns c LEFT JOIN sent s ON s.campaign_id=c.id
      LEFT JOIN contacts l ON l.campaign_id=c.id ORDER BY c.created DESC
    `,
      )
      .all(now - 86400000);
    return rows.map(
      ({
        schedule,
        mailboxIds,
        dailyLimit,
        recentSends,
        delays,
        ...stats
      }) => ({
        ...stats,
        remainingWorkdays: remainingWorkdays(
          {
            ...stats,
            schedule: JSON.parse(schedule),
            domainUsage:
              stats.status === "active"
                ? this.domainUsage(stats.id, JSON.parse(schedule), now)
                : null,
            mailboxIds: JSON.parse(mailboxIds),
            dailyLimit,
            recentSends,
            delays: JSON.parse(delays),
          },
          queues.get(stats.id) || [],
          budgetFor,
          now,
        ),
      }),
    );
  }
  leadPage(id, filters) {
    return queryLeads(this, id, filters);
  }
  updateLeadIdentity(campaignId, leadId, { changes, previous }) {
    const keys = Object.keys(changes || {});
    requireValue(
      keys.length && keys.every((key) => ["Имя", "Компания"].includes(key)),
      "Выберите имя или компанию",
    );
    return this.updateDraftFields(campaignId, leadId, changes, previous);
  }
  updateLeadVariable(campaignId, leadId, { name, value, previous }) {
    requireValue(
      isCustomVariableName(name),
      "Выберите пользовательскую переменную",
    );
    return this.updateDraftFields(
      campaignId,
      leadId,
      { [name]: value },
      { [name]: previous },
    );
  }
  updateDraftFields(campaignId, leadId, changes, previous) {
    return this.transaction(() => {
      requireValue(
        this.campaignConfig(campaignId).status === "draft",
        "Данные можно изменить только в черновике",
      );
      const row = this.db
        .prepare("SELECT fields FROM leads WHERE campaign_id=? AND id=?")
        .get(campaignId, leadId);
      requireValue(row, "Получатель больше не входит в кампанию");
      const fields = JSON.parse(row.fields);
      for (const key of Object.keys(changes)) {
        requireValue(
          typeof changes[key] === "string" &&
            changes[key].length <= 1000 &&
            !/[\r\n]/.test(changes[key]),
          "Введите не более 1000 символов в одну строку",
        );
        const value = changes[key].trim();
        const old = Object.hasOwn(fields, key) ? fields[key] : "";
        requireValue(
          old === previous?.[key] || old === value,
          "Данные изменились. Заново откройте предпросмотр этого контакта.",
        );
        fields[key] = value;
      }
      this.db
        .prepare("UPDATE leads SET fields=? WHERE campaign_id=? AND id=?")
        .run(json(fields), campaignId, leadId);
      return fields;
    });
  }
  trackedLink(message, address, publicURL) {
    const url = new URL(address);
    requireValue(
      ["http:", "https:"].includes(url.protocol) &&
        !url.username &&
        !url.password,
      "Недопустимая ссылка",
    );
    if (
      url.origin === new URL(publicURL).origin &&
      /^\/(unsubscribe|open|click)\//.test(url.pathname)
    )
      return address;
    this.db
      .prepare(
        "INSERT OR IGNORE INTO tracked_links(token,message_id,url) VALUES(?,?,?)",
      )
      .run(randomBytes(24).toString("hex"), message.id, url.href);
    const link = this.db
      .prepare("SELECT token FROM tracked_links WHERE message_id=? AND url=?")
      .get(message.id, url.href);
    return `${publicURL}/click/${link.token}`;
  }
  followLink(token) {
    const link = this.db
      .prepare(
        "SELECT t.* FROM tracked_links t JOIN messages m ON m.id=t.message_id WHERE t.token=? AND m.kind='campaign'",
      )
      .get(token);
    if (!link) return null;
    this.db
      .prepare("INSERT OR IGNORE INTO events VALUES(?,?,?,?)")
      .run(randomUUID(), link.message_id, "click", Date.now());
    return link.url;
  }
  campaignConfig(id) {
    const r = this.db.prepare("SELECT * FROM campaigns WHERE id=?").get(id);
    requireValue(r, "Кампания не найдена");
    return { ...r, ...JSON.parse(r.config), config: undefined };
  }
  campaign(id) {
    return {
      ...this.campaignConfig(id),
      leads: this.db
        .prepare("SELECT * FROM leads WHERE campaign_id=? ORDER BY rowid")
        .all(id)
        .map((l) => ({ ...l, fields: JSON.parse(l.fields) })),
    };
  }
  createCampaignDraft(name) {
    requireValue(
      typeof name === "string" && name.trim() && name.length <= 150,
      "Введите название кампании",
    );
    const id = randomUUID();
    const config = {
      steps: [
        {
          subject: "",
          body: "",
          delay: 0,
          format: "markdown",
          includeSignature: true,
        },
      ],
      mailboxIds: [],
      schedule: defaultSchedule,
      trackOpens: true,
      trackClicks: false,
    };
    this.db
      .prepare("INSERT INTO campaigns(id,name,config,created) VALUES(?,?,?,?)")
      .run(id, name.trim(), json(config), Date.now());
    return this.campaign(id);
  }
  renameCampaignDraft(id, name) {
    requireValue(
      typeof name === "string" && name.trim() && name.length <= 150,
      "Введите название кампании",
    );
    this.campaign(id);
    this.db
      .prepare("UPDATE campaigns SET name=? WHERE id=?")
      .run(name.trim(), id);
    return this.campaign(id);
  }
  importContacts(id, contacts) {
    requireValue(
      this.campaign(id).status === "draft",
      "Импорт доступен только в черновик",
    );
    requireValue(contacts.length > 0, "Нет корректных контактов");
    return this.transaction(() => {
      let added = 0;
      for (const c of contacts) {
        const addr = email(c.email);
        added += Number(
          this.db
            .prepare(
              "INSERT OR IGNORE INTO leads(id,campaign_id,email,fields,status) VALUES(?,?,?,?,?)",
            )
            .run(
              randomUUID(),
              id,
              addr,
              json({ ...c.fields, email: addr }),
              this.checkSuppression(addr) ? "unsubscribed" : "pending",
            ).changes,
        );
      }
      return { added, duplicates: contacts.length - added };
    });
  }
  leadLists() {
    return this.db
      .prepare(
        "SELECT l.id,l.name,(SELECT count(*) FROM outreach_list_contacts c WHERE c.list_id=l.id) AS count FROM outreach_lists l ORDER BY created DESC, name",
      )
      .all();
  }
  saveAudienceList(campaignId, name, selection) {
    return this.transaction(() => {
      this.campaignConfig(campaignId);
      const parameters = [campaignId];
      let clause = "";
      if (selection !== undefined) {
        requireValue(
          selection?.filters &&
            typeof selection.filters === "object" &&
            !Array.isArray(selection.filters) &&
            typeof selection.version === "string",
          "Обновите отбор получателей перед сохранением",
        );
        const { ids, version } = leadSelection(
          this,
          campaignId,
          selection.filters,
        );
        requireValue(
          version === selection.version,
          "Состав отбора изменился. Обновите результаты поиска перед сохранением.",
        );
        requireValue(ids.length, "По выбранным условиям нет получателей");
        clause = " AND id IN (SELECT value FROM json_each(?))";
        parameters.push(json(ids));
      }
      const list = this.createLeadList(name);
      const added = this.db
        .prepare(
          `INSERT INTO outreach_list_contacts(list_id,email,fields)
        SELECT ?,email,fields FROM leads WHERE campaign_id=?${clause} ORDER BY rowid`,
        )
        .run(list.id, ...parameters).changes;
      requireValue(added > 0, "В кампании нет получателей для списка");
      const keys = this.db
        .prepare(
          `SELECT DISTINCT f.key FROM outreach_list_contacts l, json_each(l.fields) f
        WHERE l.list_id=? AND f.key!='email' ORDER BY f.key`,
        )
        .all(list.id);
      this.db
        .prepare("UPDATE outreach_lists SET variables=? WHERE id=?")
        .run(json(keys.map((row) => row.key)), list.id);
      return this.leadList(list.id);
    });
  }
  createLeadList(name) {
    requireValue(
      typeof name === "string" && name.trim() && name.trim().length <= 150,
      "Введите название списка до 150 символов",
    );
    const id = randomUUID();
    this.db
      .prepare("INSERT INTO outreach_lists(id,name,created) VALUES(?,?,?)")
      .run(id, name.trim(), Date.now());
    return this.leadList(id);
  }
  leadList(id) {
    const list = this.db
      .prepare(
        "SELECT id,name,variables,(SELECT count(*) FROM outreach_list_contacts WHERE list_id=?) AS count FROM outreach_lists WHERE id=?",
      )
      .get(id, id);
    requireValue(list, "Список не найден");
    return { ...list, variables: JSON.parse(list.variables) };
  }
  listContacts(id, limit = -1, offset = 0) {
    return this.db
      .prepare(
        "SELECT email,fields FROM outreach_list_contacts WHERE list_id=? ORDER BY rowid LIMIT ? OFFSET ?",
      )
      .all(id, limit, offset)
      .map((row) => ({ email: row.email, fields: JSON.parse(row.fields) }));
  }
  listEmails(id) {
    return this.db
      .prepare("SELECT email FROM outreach_list_contacts WHERE list_id=?")
      .all(id)
      .map((row) => row.email);
  }
  addListContact(id, rawEmail, values = {}) {
    const address = email(rawEmail);
    requireValue(
      values && typeof values === "object" && !Array.isArray(values),
      "Проверьте поля контакта",
    );
    const keys = Object.keys(values);
    requireValue(keys.length <= 199, "Слишком много полей контакта");
    const fields = { email: address, Email: address };
    const known = new Set(this.leadList(id).variables);
    const used = new Set(["email"]);
    for (const key of keys) {
      const name = key.trim();
      const normalized = name.toLowerCase();
      requireValue(
        (known.has(name) ||
          /^[\p{L}\p{N}_][\p{L}\p{N} _.\-]{0,63}$/u.test(name)) &&
          ![
            "__proto__",
            "constructor",
            "prototype",
            "имя отправителя",
            "фамилия отправителя",
            "email отправителя",
            "подпись отправителя",
          ].includes(normalized) &&
          !used.has(normalized),
        "Проверьте название поля: " + name,
      );
      used.add(normalized);
      requireValue(
        typeof values[key] === "string" && values[key].length <= 200000,
        "Проверьте значение поля: " + name,
      );
      if (values[key].trim()) fields[name] = values[key].trim();
    }
    return this.addListContacts(id, {
      contacts: [{ email: address, fields }],
      variables: Object.keys(fields).filter((k) => k !== "email"),
      skippedCount: 0,
    });
  }
  addListContacts(id, preview) {
    return this.transaction(() => {
      const list = this.leadList(id);
      const insert = this.db.prepare(
        "INSERT OR IGNORE INTO outreach_list_contacts(list_id,email,fields) VALUES(?,?,?)",
      );
      let added = 0;
      for (const contact of preview.contacts)
        added += Number(
          insert.run(id, contact.email, json(contact.fields)).changes,
        );
      if (added)
        this.db
          .prepare("UPDATE outreach_lists SET variables=? WHERE id=?")
          .run(
            json([...new Set([...list.variables, ...preview.variables])]),
            id,
          );
      return {
        added,
        duplicates: preview.skippedCount + preview.contacts.length - added,
      };
    });
  }
  existingLeadEmails() {
    return this.db
      .prepare("SELECT DISTINCT lower(email) email FROM leads")
      .all()
      .map(({ email: address }) => address);
  }
  overlapEmails(id, addresses) {
    return this.db
      .prepare(
        `SELECT DISTINCT lower(l.email) AS email FROM leads l
      WHERE l.campaign_id <> ? AND l.email COLLATE NOCASE IN (SELECT value FROM json_each(?))
      ORDER BY email`,
      )
      .all(id, json(addresses))
      .map((row) => row.email);
  }
  recipientCampaigns(id, address, offset) {
    this.campaignConfig(id);
    requireValue(
      Number.isSafeInteger(offset) && offset >= 0,
      "Некорректная страница",
    );
    const rows = this.db
      .prepare(
        `SELECT c.name, c.status,
      (SELECT count(*) FROM messages m WHERE m.lead_id=l.id AND m.kind='campaign'
        AND m.direction='out' AND m.status='sent') AS sent
      FROM leads l JOIN campaigns c ON c.id=l.campaign_id
      WHERE l.email=? COLLATE NOCASE AND c.id<>? ORDER BY c.created DESC, c.id LIMIT 21 OFFSET ?`,
      )
      .all(email(address), id, offset);
    return { campaigns: rows.slice(0, 20), more: rows.length > 20 };
  }
  campaignLeadEmails(campaignId) {
    this.campaign(campaignId);
    return this.db
      .prepare("SELECT lower(email) email FROM leads WHERE campaign_id=?")
      .all(campaignId)
      .map(({ email: address }) => address);
  }
  abStats(id) {
    return abStats(this.db, this.campaignConfig(id));
  }
  setVariantEnabled(id, step, variantId, enabled) {
    return this.transaction(() => {
      const row = this.db
        .prepare("SELECT config,status FROM campaigns WHERE id=?")
        .get(id);
      const cfg = row && JSON.parse(row.config);
      const current = cfg?.steps[step];
      const variant = current?.variants?.find((v) => v.id === variantId);
      if (!variant)
        throw Object.assign(
          new Error(current ? "Вариант не найден" : "Шаг не найден"),
          { status: 404 },
        );
      requireValue(
        typeof enabled === "boolean",
        "Укажите enabled как логическое значение",
      );
      variant.enabled = enabled;
      const [first] = activeVariants(current);
      requireValue(first, "Нельзя отключить последний активный вариант");
      cfg.steps[step] = withVariant(current, first);
      if (enabled && row.status === "active") {
        const campaign = { ...cfg, leads: this.campaign(id).leads };
        for (const mid of cfg.mailboxIds) {
          const mailbox = this.mailbox(mid);
          for (const l of campaign.leads)
            if (!this.checkSuppression(l.email))
              this.validateStep(campaign, l, mailbox, step, [variant]);
        }
      }
      this.db
        .prepare("UPDATE campaigns SET config=? WHERE id=?")
        .run(json(cfg), id);
      return { ok: true, step, variants: current.variants };
    });
  }
  preview(id, leadId, mailboxId, step = 0, variantId) {
    const c = this.campaign(id);
    const l = leadId ? c.leads.find((lead) => lead.id === leadId) : c.leads[0];
    requireValue(
      l,
      leadId ? "Получатель больше не входит в кампанию" : "Загрузите контакты",
    );
    const senderId = mailboxId || c.mailboxIds[0];
    requireValue(senderId, "Выберите ящик для предпросмотра");
    const variables = new Set();
    let mail;
    try {
      mail = this.compose(
        c,
        l,
        this.mailbox(senderId),
        step,
        false,
        variables,
        previewVariant(c.steps[step], variantId),
      );
    } catch (error) {
      if (c.status === "draft" && isCustomVariableName(error.missingVariable))
        error.editableVariable = error.missingVariable;
      throw error;
    }
    if (c.status === "draft")
      mail.personalVariables = [...variables].filter(isCustomVariableName);
    return mail;
  }
  subjectOverview(id, { mailboxId, step, offset = 0, variantId }) {
    const campaign = this.campaignConfig(id);
    requireValue(campaign.status === "draft", "Сводка доступна в черновике");
    requireValue(
      Number.isInteger(step) && campaign.steps[step],
      "Шаг не найден",
    );
    requireValue(
      Number.isSafeInteger(offset) && offset >= 0,
      "Некорректная страница",
    );
    const variant = previewVariant(campaign.steps[step], variantId);
    const sender = this.mailbox(mailboxId);
    const size = 10;
    const { total } = this.db
      .prepare("SELECT COUNT(*) AS total FROM leads WHERE campaign_id=?")
      .get(id);
    const start =
      Math.max(
        0,
        Math.min(Math.floor(offset / size), Math.ceil(total / size) - 1),
      ) * size;
    const leads = this.db
      .prepare(
        "SELECT id,email,fields FROM leads WHERE campaign_id=? ORDER BY rowid LIMIT ? OFFSET ?",
      )
      .all(id, size, start);
    const rows = leads.map((row) => {
      const identity = { id: row.id, email: row.email };
      try {
        const mail = this.compose(
          campaign,
          { ...row, fields: JSON.parse(row.fields) },
          sender,
          step,
          false,
          undefined,
          variant,
        );
        const snippet = mail.plainText.replace(/\s+/gu, " ").trim();
        return {
          ...identity,
          subject: mail.subject,
          snippet: snippet.length > 180 ? snippet.slice(0, 179) + "…" : snippet,
        };
      } catch (error) {
        return { ...identity, error: error.message };
      }
    });
    return { rows, offset: start, size, total };
  }
  reviewBatch(id, { leadIds, mailboxId, step }) {
    const campaign = this.campaignConfig(id);
    requireValue(campaign.status === "draft", "Проверка доступна в черновике");
    requireValue(
      Number.isInteger(step) && campaign.steps[step],
      "Шаг не найден",
    );
    requireValue(
      Array.isArray(leadIds) &&
        leadIds.length > 0 &&
        leadIds.length <= 25 &&
        leadIds.every((key) => typeof key === "string") &&
        new Set(leadIds).size === leadIds.length,
      "Выберите до 25 разных получателей",
    );
    const sender = this.mailbox(mailboxId);
    const rows = this.db
      .prepare(
        `SELECT id, email, fields FROM leads WHERE campaign_id=? AND id IN (${leadIds.map(() => "?").join(",")})`,
      )
      .all(id, ...leadIds);
    requireValue(
      rows.length === leadIds.length,
      "Состав кампании изменился. Откройте предпросмотр заново.",
    );
    const byId = new Map(
      rows.map((row) => [row.id, { ...row, fields: JSON.parse(row.fields) }]),
    );
    return {
      campaign,
      sender,
      step,
      leads: leadIds.map((key) => byId.get(key)),
    };
  }
  checkPersonalization(id, input) {
    const { campaign, sender, step, leads } = this.reviewBatch(id, input);
    const entire = input.scope === "sequence";
    let revision;
    if (entire) {
      const { total } = this.db
        .prepare("SELECT COUNT(*) AS total FROM leads WHERE campaign_id=?")
        .get(id);
      requireValue(
        input.audienceSize === total &&
          input.stepCount === campaign.steps.length,
        "Состав цепочки изменился. Откройте предпросмотр заново.",
      );
      requireValue(
        leads.length * campaign.steps.length <= 100,
        "Уменьшите число писем за одну проверку",
      );
      revision = sequenceDigest(campaign.steps);
      requireValue(
        !input.revision || input.revision === revision,
        "Письма изменились. Повторите проверку.",
      );
    }
    const steps = entire ? campaign.steps.map((_, index) => index) : [step];
    const issues = [];
    for (const row of leads) {
      for (const index of steps) {
        try {
          requireValue(
            campaign.steps[0].subject?.trim() &&
              campaign.steps[index].body?.trim(),
            "Заполните тему первого письма и текст выбранного шага",
          );
          this.validateStep(campaign, row, sender, index);
        } catch (error) {
          issues.push({
            id: row.id,
            email: row.email,
            reason: error.message,
            ...(entire && { step: index }),
          });
        }
      }
    }
    return {
      checked: leads.length * steps.length,
      issues,
      ...(entire && { revision }),
    };
  }
  validateStep(c, l, m, step, variants = activeVariants(c.steps[step])) {
    if (!variants.length) return this.compose(c, l, m, step, true);
    for (const v of variants) {
      try {
        requireValue(
          v.body.trim() && (step || v.subject.trim()),
          "Заполните тему первого письма и текст каждого письма",
        );
        this.compose(c, l, m, step, true, undefined, v);
      } catch (error) {
        error.message = "Вариант " + v.id + ": " + error.message;
        throw error;
      }
    }
  }
  compose(c, l, m, step, validateOnly = false, variables, variant) {
    if (variant) {
      const steps = c.steps.slice();
      steps[step] = withVariant(steps[step], variant);
      c = { ...c, steps };
    }
    requireValue(c.steps[step], "Шаг не найден");
    let subject = "";
    const fallbacks = new Set();
    for (let n = 0; n <= step; n++)
      if (c.steps[n].subject) {
        fallbacks.clear();
        subject = render(
          c.steps[n].subject,
          l.fields,
          m,
          variables ?? new Set(),
          {
            validateOnly,
            fallbacks,
            check: (value) =>
              requireValue(
                !/[\r\n]/.test(value) && value.length <= 998,
                "Тема после подстановки некорректна",
              ),
          },
        );
      }
    requireValue(
      !/[\r\n]/.test(subject) && subject.length <= 998,
      "Тема после подстановки некорректна",
    );
    const used = new Set();
    const format = contentFormat(c.steps[step].format);
    const marker =
      format === "plain" && m.signatureFormat === "markdown"
        ? randomUUID()
        : "";
    if (marker)
      render(c.steps[step].body, l.fields, m, new Set(), {
        validateOnly: true,
        fallbacks: new Set(),
        html: format === "markdown",
      });
    // Render once: replacing an inline rich signature must not reroll phrases.
    const body = render(
      c.steps[step].body,
      l.fields,
      marker ? { ...m, signature: marker } : m,
      used,
      {
        validateOnly,
        fallbacks,
        html: format === "markdown",
        check: (value) => {
          if (format === "markdown") this.rendered({ body: value, format });
        },
      },
    );
    const inlineSignature = marker && used.has("Подпись Отправителя");
    const signature =
      inlineSignature ||
      (c.steps[step].includeSignature !== false &&
        m.signatureEnabled !== false &&
        !used.has("Подпись Отправителя"))
        ? render(m.signature || "", l.fields, m, variables ?? new Set(), {
            validateOnly,
            fallbacks,
            html: m.signatureFormat === "markdown",
            check: (value) => {
              if (m.signatureFormat === "markdown")
                this.rendered({ body: value, format: "markdown" });
            },
          })
        : "";
    const text = inlineSignature ? body.replaceAll(marker, signature) : body;
    if (variables) for (const key of used) variables.add(key);
    const content = {
      body,
      format,
      signature,
      signature_format: m.signatureFormat || "plain",
    };
    // Preserve a rich signature inserted into a legacy plain-text CSV template.
    if (inlineSignature) content.signature_marker = marker;
    const formatted = this.rendered(content);
    return {
      subject,
      text,
      body: content.body,
      signature_marker: content.signature_marker || "",
      format: content.format,
      signature: content.signature,
      signature_format: content.signature_format,
      html: formatted.html,
      plainText: formatted.text,
      ...(fallbacks.size && { fallbackVariables: [...fallbacks] }),
      to: l.email,
      from: m.email,
    };
  }
  setCampaignStatus(id, status, expectedStatus) {
    requireValue(["active", "paused"].includes(status), "Недопустимый статус");
    const c = this.campaign(id);
    if (expectedStatus !== undefined)
      requireValue(
        c.status === expectedStatus,
        "Статус кампании уже изменился. Обновите список",
      );
    if (status === "active") {
      requireValue(c.status !== "completed", "Кампания завершена");
      requireValue(
        c.steps.length > 0 &&
          c.steps[0].subject.trim() &&
          c.steps.every((step) => step.body.trim()),
        "Заполните тему первого письма и текст каждого письма",
      );
      requireValue(
        c.mailboxIds.length && c.leads.length,
        "Нужны ящики и контакты",
      );
      const eligible = c.leads.filter((l) => !this.checkSuppression(l.email));
      requireValue(eligible.length, "Все получатели в стоп-листе");
      for (const mid of c.mailboxIds) {
        const m = this.mailbox(mid);
        requireValue(
          m.verified && m.enabled,
          "Проверьте подключения всех ящиков",
        );
        for (const l of eligible)
          for (let i = 0; i < c.steps.length; i++)
            this.validateStep(c, l, m, i);
      }
    }
    this.db.prepare("UPDATE campaigns SET status=? WHERE id=?").run(status, id);
    return expectedStatus === undefined ? this.campaign(id) : { id, status };
  }
  available(mid, now, interval = 1) {
    return this.dispatch.budget(mid, now, interval).available;
  }

  domainUsage(id, schedule, now) {
    if (!schedule.domainCap) return new Map();
    const day = new Intl.DateTimeFormat("en-CA", {
      timeZone: schedule.timezone,
    });
    // Find local midnight once, including days with a UTC offset change.
    const today = day.format(now);
    let low = now - 48 * 3600000,
      high = now;
    while (high - low > 1) {
      const mid = Math.floor((low + high) / 2);
      if (day.format(mid) === today) high = mid;
      else low = mid;
    }
    return new Map(
      this.db
        .prepare(
          `SELECT lower(substr(recipient,instr(recipient,'@')+1)) domain,count(*) n
      FROM messages WHERE campaign_id=? AND direction='out' AND kind='campaign'
      AND status IN ('sent','sending','unknown') AND created BETWEEN ? AND ?
      GROUP BY domain`,
        )
        .all(id, high, now)
        .map((row) => [row.domain.toLowerCase(), row.n]),
    );
  }
  chooseVariant(c, step) {
    const variants = activeVariants(c.steps[step]);
    if (variants.length < 2) return variants[0];
    const rows = this.db
      .prepare(
        "SELECT variant_id,count(*) n FROM messages WHERE campaign_id=? AND step=? AND direction='out' AND kind='campaign' AND status IN ('sending','sent','unknown') GROUP BY variant_id",
      )
      .all(c.id, step);
    const count = (v) => rows.find((r) => r.variant_id === v.id)?.n ?? 0;
    return variants.reduce((a, b) => (count(a) <= count(b) ? a : b));
  }
  reserve(now, healthy) {
    return this.transaction(() => {
      const rows = this.db
        .prepare(
          `SELECT l.* FROM leads l
           JOIN campaigns c ON c.id=l.campaign_id
           LEFT JOIN (
             SELECT campaign_id,max(created) last_reserved FROM messages
             WHERE kind='campaign' AND direction='out' GROUP BY campaign_id
           ) turns ON turns.campaign_id=c.id
           WHERE c.status='active' AND l.status='pending' AND l.due<=?
           ORDER BY coalesce(turns.last_reserved,0),l.due,l.rowid`,
        )
        .all(now);
      const campaigns = new Map();
      for (const l of rows) {
        if (this.checkSuppression(l.email)) {
          this.db
            .prepare("UPDATE leads SET status='unsubscribed' WHERE id=?")
            .run(l.id);
          continue;
        }
        if (!campaigns.has(l.campaign_id)) {
          const r = this.db
            .prepare("SELECT * FROM campaigns WHERE id=?")
            .get(l.campaign_id);
          const c = { ...r, ...JSON.parse(r.config) };
          c.domainUsage = this.domainUsage(c.id, c.schedule, now);
          c.inWindow = inWindow(new Date(now), c.schedule);
          c.withinDailyLimit =
            !c.dailyLimit ||
            this.db
              .prepare(
                "SELECT count(*) n FROM messages WHERE campaign_id=? AND direction='out' AND kind='campaign' AND status IN ('sent','sending','unknown') AND created>?",
              )
              .get(c.id, now - 86400000).n < c.dailyLimit;
          // Campaign spacing belongs to this campaign/sender pair. Other
          // campaigns and manual mail only consume the shared dispatch budget.
          c.lastByMailbox = new Map(
            this.db
              .prepare(
                "SELECT mailbox_id,max(created) last_reserved FROM messages WHERE campaign_id=? AND kind='campaign' AND direction='out' AND status IN ('sent','sending','unknown') GROUP BY mailbox_id",
              )
              .all(c.id)
              .map((row) => [row.mailbox_id, row.last_reserved]),
          );
          campaigns.set(r.id, c);
        }
        const c = campaigns.get(l.campaign_id);
        if (!c.inWindow || !c.withinDailyLimit) continue;
        if (
          c.schedule.domainCap &&
          c.domainUsage.get(l.email.split("@")[1].toLowerCase()) >=
            c.schedule.domainCap
        )
          continue;
        // Keep a contact's sender while selected; removing it switches future messages.
        const mids =
          l.mailbox_id && c.mailboxIds.includes(l.mailbox_id)
            ? [l.mailbox_id]
            : c.mailboxIds;
        const mid = mids
          .filter(
            (id) =>
              healthy.has(id) &&
              this.available(id, now) &&
              (!c.lastByMailbox.has(id) ||
                now - c.lastByMailbox.get(id) >= c.schedule.interval * 60000),
          )
          .sort((a, b) => this.load(a, now) - this.load(b, now))[0];
        if (!mid) continue;
        const variant = this.chooseVariant(c, l.step);
        let p;
        try {
          p = this.compose(
            c,
            { ...l, fields: JSON.parse(l.fields) },
            this.mailbox(mid),
            l.step,
            false,
            undefined,
            variant,
          );
        } catch (error) {
          this.db
            .prepare(
              "UPDATE leads SET status='invalid',preparation_error=? WHERE id=?",
            )
            .run(
              String(error.message || "Ошибка подготовки письма").slice(
                0,
                2000,
              ),
              l.id,
            );
          continue;
        }
        const previous = this.db
          .prepare(
            "SELECT message_id,subject FROM messages WHERE lead_id=? AND kind='campaign' AND status='sent' ORDER BY step DESC LIMIT 1",
          )
          .get(l.id);
        const message = this.insertMessage(
          {
            mailbox_id: mid,
            campaign_id: c.id,
            lead_id: l.id,
            step: l.step,
            kind: "campaign",
            recipient: l.email,
            subject:
              !(variant ?? c.steps[l.step]).subject && previous
                ? previous.subject
                : p.subject,
            variant_id: variant?.id,
            body: p.body,
            signature_marker: p.signature_marker,
            format: p.format,
            signature: p.signature,
            signature_format: p.signature_format,
            parent: previous?.message_id,
          },
          now,
        );
        this.db
          .prepare("UPDATE leads SET mailbox_id=?,status='sending' WHERE id=?")
          .run(mid, l.id);
        return message;
      }
      return null;
    });
  }
  load(mid, now) {
    return this.db
      .prepare(
        "SELECT count(*) n FROM messages WHERE mailbox_id=? AND direction='out' AND status NOT IN ('scheduled','schedule_cancelled') AND created>?",
      )
      .get(mid, now - 86400000).n;
  }
  warmupPairKey(first, second) {
    return [first.id, second.id].sort().join(":");
  }
  warmupScenarioVariables(source, target) {
    return {
      sender_first_name: source.name || "Коллега",
      recipient_first_name: target.name || "Коллега",
      project: "текущему проекту",
      document: "рабочему документу",
      meeting_time: "11:00",
      deadline: "завтра",
      company: "команде",
      event: "командном мероприятии",
    };
  }
  warmupScenarioForPair(pairKey) {
    const used = new Set(
      this.db
        .prepare(
          "SELECT DISTINCT scenario_id FROM messages WHERE kind='warmup' AND scenario_pair=? AND scenario_id IS NOT NULL",
        )
        .all(pairKey)
        .map((row) => row.scenario_id),
    );
    return pickWarmupScenario(
      this.warmupScenarios,
      used,
      `${pairKey}:${used.size}`,
    );
  }
  warmupScenarioMessage(scenario, step, sourceRole, source, target) {
    const template = scenario.messages[step];
    if (!template || template.from !== sourceRole) return null;
    const sender = sourceRole === "sender" ? source : target;
    const recipient = sourceRole === "sender" ? target : source;
    const variables = this.warmupScenarioVariables(sender, recipient);
    return {
      subject: renderWarmupText(template.subject, variables),
      body: renderWarmupText(template.body, variables),
    };
  }
  insertMessage(v, now) {
    const id = randomUUID();
    const m = this.mailbox(v.mailbox_id);
    const messageId = `<${id}@${m.email.split("@")[1]}>`;
    this.db
      .prepare(
        `INSERT INTO messages(id,message_id,mailbox_id,campaign_id,lead_id,step,kind,direction,status,recipient,subject,body,parent,created,token,format,signature,signature_format,signature_marker,scenario_id,scenario_step,scenario_pair,scenario_source_role,variant_id) VALUES(?,?,?,?,?,?,?,'out','sending',?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      )
      .run(
        id,
        messageId,
        v.mailbox_id,
        v.campaign_id || null,
        v.lead_id || null,
        v.step ?? null,
        v.kind,
        v.recipient,
        v.subject,
        v.body,
        v.parent || null,
        now,
        randomBytes(24).toString("hex"),
        v.format || "plain",
        v.signature || "",
        v.signature_format || "plain",
        v.signature_marker || "",
        v.scenario_id || null,
        v.scenario_step ?? null,
        v.scenario_pair || null,
        v.scenario_source_role || null,
        v.variant_id ?? "",
      );
    return this.message(id);
  }
  message(id) {
    return this.db.prepare("SELECT * FROM messages WHERE id=?").get(id);
  }
  cancelReservation(id) {
    this.transaction(() => {
      const m = this.message(id);
      requireValue(m?.status === "sending", "Отправка уже обработана");
      this.db
        .prepare(
          "UPDATE leads SET status='pending' WHERE id=? AND status='sending'",
        )
        .run(m.lead_id);
      this.db.prepare("DELETE FROM messages WHERE id=?").run(id);
    });
  }
  finish(id, status, now = Date.now(), error = "", expected = "sending") {
    requireValue(
      ["sent", "failed", "unknown"].includes(status),
      "Статус отправки",
    );
    this.transaction(() => {
      const m = this.message(id);
      requireValue(m && m.status === expected, "Отправка уже обработана");
      this.db
        .prepare("UPDATE messages SET status=?,sent=?,error=? WHERE id=?")
        .run(status, status === "sent" ? now : null, error, id);
      if (m.kind === "campaign") {
        const c = this.campaign(m.campaign_id);
        const next = m.step + 1;
        const state =
          status === "sent"
            ? next < c.steps.length
              ? "pending"
              : "completed"
            : status === "unknown"
              ? "uncertain"
              : "failed";
        this.db
          .prepare(
            "UPDATE leads SET step=?,status=?,due=?,failed_message_id=?,preparation_error=CASE WHEN ?='sent' THEN '' ELSE preparation_error END WHERE id=? AND status=?",
          )
          .run(
            status === "sent" ? next : m.step,
            state,
            now + (c.steps[next]?.delay || 0) * 86400000,
            status === "failed" ? m.id : "",
            status,
            m.lead_id,
            expected === "unknown" ? "uncertain" : "sending",
          );
        this.completeCampaign(c.id);
      }
    });
  }
  resolve(id, outcome, now = Date.now()) {
    requireValue(
      ["sent", "cancel"].includes(outcome),
      "Выберите результат проверки",
    );
    requireValue(
      this.message(id)?.status === "unknown",
      "Можно сверять только отправки с неизвестным результатом",
    );
    if (outcome === "sent")
      this.finish(
        id,
        "sent",
        now,
        "Подтверждено оператором после сверки",
        "unknown",
      );
    else
      this.transaction(() => {
        const m = this.message(id);
        this.db
          .prepare(
            "UPDATE messages SET status='cancelled',error='Оператор остановил цепочку после сверки' WHERE id=?",
          )
          .run(id);
        if (m.kind === "campaign") {
          this.db
            .prepare(
              "UPDATE leads SET status='stopped' WHERE id=? AND status='uncertain'",
            )
            .run(m.lead_id);
          this.completeCampaign(m.campaign_id);
        }
      });
    return { id, status: this.message(id).status };
  }
  completeCampaign(id) {
    const row = this.db
      .prepare(
        "SELECT count(*) n FROM leads WHERE campaign_id=? AND status IN ('pending','sending','uncertain','failed','invalid')",
      )
      .get(id);
    if (!row.n)
      this.transaction(() => {
        const result = this.db
          .prepare(
            "UPDATE campaigns SET status='completed' WHERE id=? AND status='active'",
          )
          .run(id);
        if (result.changes) {
          const config = this.notifications.settings();
          if (
            config.telegramEnabled &&
            config.telegram.events.campaignCompleted
          )
            this.db
              .prepare(
                "INSERT OR IGNORE INTO telegram_schedule_state VALUES(?,'pending',0)",
              )
              .run("campaign_completed:" + id);
        }
      });
  }
  retryBlockedLead(campaignId, leadId, now = Date.now()) {
    return this.transaction(() => {
      const c = this.db
        .prepare("SELECT * FROM campaigns WHERE id=?")
        .get(campaignId);
      requireValue(c, "Кампания не найдена");
      const lead = this.db
        .prepare("SELECT * FROM leads WHERE id=? AND campaign_id=?")
        .get(leadId, campaignId);
      requireValue(lead, "Контакт не найден");
      requireValue(
        lead.status === "failed",
        "Повторная отправка доступна только для контактов с ошибкой доставки",
      );
      const suppressed = this.db
        .prepare("SELECT reason FROM suppressions WHERE email=?")
        .get(lead.email);
      requireValue(
        !suppressed,
        "Контакт находится в стоп-листе и не может быть отправлен повторно",
      );
      const targetOut = lead.failed_message_id
        ? this.db
            .prepare(
              "SELECT id, step, status FROM messages WHERE id=? AND lead_id=? AND kind='campaign' AND direction='out'",
            )
            .get(lead.failed_message_id, leadId)
        : this.db
            .prepare(
              "SELECT id, step, status FROM messages WHERE lead_id=? AND kind='campaign' AND direction='out' AND status='failed' AND step IS NOT NULL ORDER BY created DESC LIMIT 1",
            )
            .get(leadId);
      requireValue(
        targetOut && targetOut.step !== null,
        "Не найдена отклонённая отправка для повтора",
      );
      const laterStep = this.db
        .prepare(
          "SELECT 1 FROM messages WHERE lead_id=? AND kind='campaign' AND direction='out' AND step IS NOT NULL AND step>?",
        )
        .get(leadId, targetOut.step);
      requireValue(
        !laterStep,
        "Цепочка контакта уже продолжилась следующими шагами — повтор отклонён во избежание дубля",
      );
      const retryStep = targetOut.step;
      // Preserve SMTP acceptance history/status while releasing the unique (lead_id, step) slot.
      this.db
        .prepare(
          "UPDATE messages SET step=NULL,error=CASE WHEN error='' THEN 'Отклонено после отправки (поставлено на повтор)' ELSE error END WHERE id=?",
        )
        .run(targetOut.id);
      let nextMailboxId = lead.mailbox_id;
      if (nextMailboxId) {
        const mb = this.mailbox(nextMailboxId);
        const pol = this.dispatch.policy(nextMailboxId);
        if (mb.detached || !mb.enabled || !mb.verified || pol.blocked) {
          nextMailboxId = null;
        }
      }
      this.db
        .prepare(
          "UPDATE leads SET step=?,status='pending',due=?,preparation_error='',failed_message_id='',mailbox_id=? WHERE id=?",
        )
        .run(retryStep, now, nextMailboxId, leadId);
      if (c.status === "completed") {
        this.db
          .prepare("UPDATE campaigns SET status='active' WHERE id=?")
          .run(campaignId);
      }
      return this.db.prepare("SELECT * FROM leads WHERE id=?").get(leadId);
    });
  }
  recover(now) {
    for (const row of this.db
      .prepare(
        "SELECT m.id,d.accepted_at FROM messages m JOIN campaign_delivery d ON d.message_id=m.id WHERE m.status='sending' AND d.accepted_at IS NOT NULL",
      )
      .all())
      this.finish(row.id, "sent", row.accepted_at);
    this.db
      .prepare(
        "UPDATE leads SET status='uncertain' WHERE status='sending' AND id IN (SELECT lead_id FROM messages WHERE status='sending' AND created<?)",
      )
      .run(now - 600000);
    this.db
      .prepare(
        "UPDATE messages SET status='unknown',error='Процесс прервался: проверьте отправленные письма перед дальнейшими действиями' WHERE status='sending' AND created<?",
      )
      .run(now - 600000);
  }
  ingestAll(mid, inbound, now = Date.now()) {
    if (!Number.isSafeInteger(inbound.uid) || inbound.uid <= 0)
      return this.ingest(mid, inbound, now);
    return this.transaction(() => {
      const captured = this.fullInbox.capture(mid, inbound, now);
      if (captured.fresh) {
        const related = this.ingest(mid, inbound, now, {
          fullInboxId: captured.id,
        });
        if (related) this.fullInbox.annotate(captured.id, related);
        else if (inbound.type === "bounce") {
          try {
            const diag = analyzeDsnIncident({
              deliveryStatus: inbound.deliveryStatus || "",
              text: inbound.text || "",
              subject: inbound.subject || "",
              recipient: "",
              source: "dsn_bounce",
            });
            const mailbox = this.mailbox(mid);
            diag.enrichmentHints.domain =
              mailbox?.email?.split("@")[1]?.toLowerCase() || "";
            this.diagnostics.record(
              {
                ...diag,
                mailboxId: mid,
                messageId: inbound.messageId || "",
                fullInboxId: captured.id,
              },
              now,
            );
          } catch {
            /* Never block inbox capture on diagnostic parsing. */
          }
        } else if (inbound.isJunkFolder) {
          try {
            const mailbox = this.mailbox(mid);
            const provider = detectProviderFromHost(
              mailbox?.imap?.host || mailbox?.email || "",
            );
            const diag = analyzeSpamPlacementIncident({
              headerLines: inbound.headerLines || [],
              provider,
              placement: "spam",
              folder: inbound.folder || "Junk",
              senderEmail: inbound.from || "",
              recipient: mailbox?.email || "",
              subject: inbound.subject || "",
              text: inbound.text || "",
              html: inbound.html || "",
              kind: "mail",
              source: "inbox_junk",
            });
            this.diagnostics.record(
              {
                ...diag,
                mailboxId: mid,
                messageId: inbound.messageId || "",
                fullInboxId: captured.id,
              },
              now,
            );
          } catch {
            /* Never block inbox capture on diagnostic parsing. */
          }
        }
        this.notifyIncoming(mid, inbound, captured.id, related, now);
      }
      return captured;
    });
  }
  notifyIncoming(mid, inbound, id, related, now) {
    if (inbound.backfill) return;
    const linked =
      related?.kind === "reply" && (related.campaign_id || related.lead_id);
    // A reply to a manual follow-up may still belong to the original campaign.
    // Keep that attribution local to Telegram so the public webhook stays unchanged.
    let campaignId = related?.campaign_id;
    if (id && !linked && related?.kind === "reply" && related.parent) {
      const campaigns = this.db
        .prepare(
          `SELECT DISTINCT campaign_id FROM (
    SELECT f.campaign_id FROM messages m JOIN full_inbox_outgoing o ON o.message_id=m.id
    JOIN full_inbox_messages f ON f.id=json_extract(o.metadata,'$.replyToId')
    WHERE m.mailbox_id=? AND m.message_id=? AND m.direction='out'
    UNION SELECT campaign_id FROM messages WHERE mailbox_id=? AND message_id IN (SELECT value FROM json_each(?))
    ) WHERE campaign_id IS NOT NULL LIMIT 2`,
        )
        .all(
          mid,
          related.parent,
          mid,
          JSON.stringify(inbound.references || []),
        );
      if (campaigns.length === 1) campaignId = campaigns[0].campaign_id;
    }
    if (
      !linked &&
      !campaignId &&
      (!id || !/^inbox$/i.test(inbound.folder || "INBOX"))
    )
      return;
    const skip =
      inbound.telegramBackfill ||
      inbound.ignoreTelegram ||
      inbound.isJunkFolder ||
      !["reply", "mail"].includes(inbound.type || "mail") ||
      related?.kind === "warmup" ||
      !inbound.from ||
      /^(spam|junk|trash|deleted items|sent|drafts|спам|корзина|отправленные|черновики)$/i.test(
        inbound.folder,
      ) ||
      this.db
        .prepare("SELECT 1 FROM mailboxes WHERE email=? COLLATE NOCASE")
        .get(inbound.from) ||
      (id &&
        /^<[^<>\s]+@[^<>\s]+>$/.test(inbound.messageId) &&
        this.db
          .prepare(
            "SELECT 1 FROM full_inbox_messages WHERE mailbox_id=? AND json_extract(metadata,'$.messageId')=? AND id<>? LIMIT 1",
          )
          .get(mid, inbound.messageId, id));
    if (skip && !linked) return;
    this.notify(
      linked || campaignId ? "new_reply" : "inbox_incoming",
      {
        mailboxId: mid,
        campaignId,
        leadId: related?.lead_id,
        email: related?.recipient || inbound.from,
        subject: inbound.subject,
        snippet: (inbound.text || "").slice(0, 300),
        messageId: related?.id,
      },
      now,
      {
        skip,
        telegramOnly: !linked,
        threadId: id,
        fromName: inbound.fromName,
        snippet: inbound.text || inbound.html,
      },
    );
  }
  ingest(mid, inbound, now = Date.now(), options = {}) {
    return this.transaction(() => {
      if (
        this.db
          .prepare("SELECT 1 FROM messages WHERE mailbox_id=? AND remote_id=?")
          .get(mid, inbound.remoteId)
      )
        return null;
      const refs = inbound.references || [];
      let original;
      for (const ref of refs) {
        original = this.db
          .prepare(
            "SELECT * FROM messages WHERE mailbox_id=? AND message_id=? AND direction='out'",
          )
          .get(mid, ref);
        if (original) break;
      }
      // Initial warmup messages are received by a different consenting mailbox.
      if (!original && inbound.messageId) {
        const warm = this.db
          .prepare(
            "SELECT * FROM messages WHERE message_id=? AND kind='warmup' AND direction='out'",
          )
          .get(inbound.messageId);
        const target = this.mailbox(mid);
        if (
          warm &&
          warm.recipient === target.email &&
          target.warmup?.enabled &&
          target.warmup.consent &&
          this.mailbox(warm.mailbox_id).warmup?.consent &&
          inbound.from.toLowerCase() === this.mailbox(warm.mailbox_id).email
        ) {
          const id = randomUUID();
          this.db
            .prepare(
              `INSERT OR IGNORE INTO messages(id,message_id,mailbox_id,kind,direction,status,recipient,subject,body,parent,created,remote_id,token,scenario_id,scenario_step,scenario_pair,scenario_source_role) VALUES(?,?,?,'warmup','in','received',?,?,?,?,?,?,?,?,?,?,?)`,
            )
            .run(
              id,
              inbound.messageId,
              mid,
              inbound.from,
              inbound.subject,
              inbound.text,
              warm.parent,
              now,
              inbound.remoteId,
              randomBytes(24).toString("hex"),
              warm.scenario_id,
              warm.scenario_step,
              warm.scenario_pair,
              warm.scenario_source_role,
            );
          return this.message(id);
        }
      }
      if (!original) return null; // Do not ingest unrelated personal inbox contents.
      let from;
      try {
        from = email(inbound.from);
      } catch {
        return null;
      }
      if (inbound.type !== "bounce" && from !== original.recipient) return null;
      const kind = original.kind === "warmup" ? "warmup" : inbound.type;
      const id = randomUUID();
      this.db
        .prepare(
          `INSERT OR IGNORE INTO messages(id,message_id,mailbox_id,campaign_id,lead_id,kind,direction,status,recipient,subject,body,parent,created,remote_id,token,scenario_id,scenario_step,scenario_pair,scenario_source_role) VALUES(?,?,?,?,?,?,'in','received',?,?,?,?,?,?,?,?,?,?,?)`,
        )
        .run(
          id,
          inbound.messageId || `<${randomUUID()}@local>`,
          mid,
          original.campaign_id,
          original.lead_id,
          kind,
          from,
          String(inbound.subject || "").slice(0, 998),
          String(inbound.text || "").slice(0, 200000),
          original.message_id,
          now,
          inbound.remoteId,
          randomBytes(24).toString("hex"),
          original.scenario_id,
          original.scenario_step,
          original.scenario_pair,
          original.scenario_source_role,
        );
      const received = this.message(id);
      if (!received) return null;
      if (!options.fullInboxId && !options.backfill)
        this.notifyIncoming(mid, inbound, null, received, now);
      let bounceDiag = null;
      let suppressed = false;
      if (kind === "bounce") {
        try {
          bounceDiag = analyzeDsnIncident({
            deliveryStatus: inbound.deliveryStatus || "",
            text: inbound.text || "",
            subject: inbound.subject || "",
            recipient: original.recipient.includes(",")
              ? ""
              : original.recipient,
            source: "dsn_bounce",
          });
          const mailbox = this.mailbox(mid);
          bounceDiag.enrichmentHints.domain =
            mailbox?.email?.split("@")[1]?.toLowerCase() || "";
          bounceDiag.enrichmentHints.dkimSelector = mailbox?.dkimSelector || "";
          if (original.lead_id && bounceDiag.recommendedPolicy.suppressLead)
            suppressed = this.suppressBounce(original, bounceDiag.recipient);
          this.diagnostics.record(
            {
              ...bounceDiag,
              mailboxId: mid,
              messageId: original.message_id,
              localMessageId: id,
              fullInboxId: options.fullInboxId || "",
              campaignId: original.campaign_id || "",
              leadId: original.lead_id || "",
            },
            now,
          );
          this.dispatch.recordAsyncPolicyEvent(
            mid,
            bounceDiag.recommendedPolicy,
            now,
          );
        } catch {
          bounceDiag = null;
        }
      }
      if (original.lead_id && ["reply", "bounce"].includes(kind)) {
        if (kind === "reply") {
          this.db
            .prepare("UPDATE leads SET status='replied' WHERE id=?")
            .run(original.lead_id);
        } else if (!suppressed) {
          // Policy/RBL/auth/soft/content rejection: keep recipient out of suppressions!
          // Ignore stale bounces if the sequence has already progressed past original.step.
          const currentLead = this.db
            .prepare("SELECT status FROM leads WHERE id=?")
            .get(original.lead_id);
          const progressed =
            original.step !== null && original.step !== undefined
              ? Boolean(
                  this.db
                    .prepare(
                      "SELECT 1 FROM messages WHERE lead_id=? AND kind='campaign' AND direction='out' AND step IS NOT NULL AND step>?",
                    )
                    .get(original.lead_id, original.step),
                )
              : false;
          if (
            currentLead &&
            !["replied", "unsubscribed", "stopped", "bounced"].includes(
              currentLead.status,
            ) &&
            !progressed
          ) {
            this.db
              .prepare(
                "UPDATE leads SET status='failed',preparation_error=?,failed_message_id=? WHERE id=?",
              )
              .run(
                String(
                  bounceDiag?.summaryRu ||
                    "Не удалось определить причину отказа",
                ).slice(0, 500),
                original.id,
                original.lead_id,
              );
          }
        }
        this.completeCampaign(original.campaign_id);
      }
      return received;
    });
  }
  suppressBounce(message, recipient) {
    // A DSN or SMTP response may name an address outside our envelope.
    if (
      !recipient ||
      !message.recipient
        .split(",")
        .some((addr) => addr.trim().toLowerCase() === recipient)
    )
      return false;
    return this.transaction(() => {
      if (message.lead_id)
        this.db
          .prepare(
            "UPDATE leads SET status='bounced' WHERE id=? AND email=? AND status!='unsubscribed'",
          )
          .run(message.lead_id, recipient);
      this.suppress(recipient, "bounce");
      return true;
    });
  }
  checkSuppression(addr) {
    const key = String(addr).trim().toLowerCase();
    const row =
      this.lookupSuppression.get(key) ||
      this.lookupSuppression.get("@" + key.split("@").at(-1));
    return row ? item(row) : null;
  }
  suppress(addr, reason = "unsubscribe", note = "") {
    const entry = normalizeEntry(addr);
    const explicit = reason === "manual" || arguments.length >= 3;
    this.transaction(() => {
      this.db
        .prepare(
          "INSERT INTO suppressions(email,reason,created,note) VALUES(?,?,?,?) ON CONFLICT(email) DO UPDATE SET reason=excluded.reason,note=excluded.note,created=CASE WHEN created>0 THEN created ELSE excluded.created END WHERE ? OR suppressions.created=0",
        )
        .run(entry, reason, Date.now(), note, Number(explicit));
      const match = entry.startsWith("@")
        ? "substr(email,instr(email,'@'))=?"
        : "email=? COLLATE NOCASE";
      this.db
        .prepare(
          "UPDATE leads SET status='unsubscribed' WHERE status IN ('pending','sending') AND " +
            match,
        )
        .run(entry);
    });
  }
  unsubscribe(token) {
    const m = this.db
      .prepare("SELECT * FROM messages WHERE token=? AND kind='campaign'")
      .get(token);
    requireValue(m, "Ссылка не найдена");
    this.suppress(m.recipient);
  }
  inbox(campaign = "") {
    return this.db
      .prepare(
        `SELECT l.id,l.email,l.campaign_id,c.name campaign,coalesce(t.status,'new') label,max(m.created) updated,count(*) messages FROM leads l JOIN campaigns c ON c.id=l.campaign_id JOIN messages m ON m.lead_id=l.id LEFT JOIN thread_status t ON t.lead_id=l.id WHERE m.direction='in' AND m.kind!='warmup' AND (?='' OR c.id=?) GROUP BY l.id ORDER BY updated DESC`,
      )
      .all(campaign, campaign);
  }
  thread(id) {
    return this.db
      .prepare(
        "SELECT m.*,b.email sender FROM messages m JOIN mailboxes b ON b.id=m.mailbox_id WHERE lead_id=? ORDER BY created",
      )
      .all(id)
      .map(({ token, ...m }) => m);
  }
  label(id, status) {
    requireValue(chatStatuses.includes(status), "Статус диалога");
    this.db
      .prepare(
        "INSERT INTO thread_status VALUES(?,?) ON CONFLICT(lead_id) DO UPDATE SET status=excluded.status",
      )
      .run(id, status);
  }
  reserveReply(leadId, body, now = Date.now(), options = {}) {
    requireValue(
      typeof body === "string" && body.trim() && body.length <= 100000,
      "Введите ответ",
    );
    return this.transaction(() => {
      const l = this.db.prepare("SELECT * FROM leads WHERE id=?").get(leadId);
      requireValue(l && l.mailbox_id, "Диалог не найден");
      requireValue(
        !this.checkSuppression(l.email),
        "Адрес отписан или заблокирован",
      );
      requireValue(
        this.available(l.mailbox_id, now),
        "Достигнут лимит или интервал ящика",
      );
      const prev = this.db
        .prepare(
          "SELECT * FROM messages WHERE lead_id=? ORDER BY created DESC LIMIT 1",
        )
        .get(leadId);
      requireValue(prev, "Нет переписки");
      const m = this.mailbox(l.mailbox_id);
      const content = {
        body,
        format: contentFormat(options.format),
        signature:
          options.includeSignature !== false && m.signatureEnabled !== false
            ? render(m.signature || "", JSON.parse(l.fields), m)
            : "",
        signature_format: m.signatureFormat || "plain",
      };
      this.rendered(content);
      return this.insertMessage(
        {
          mailbox_id: l.mailbox_id,
          campaign_id: l.campaign_id,
          lead_id: leadId,
          kind: "manual",
          recipient: l.email,
          subject: /^re:/i.test(prev.subject)
            ? prev.subject
            : `Re: ${prev.subject}`,
          ...content,
          parent: prev.message_id,
        },
        now,
      );
    });
  }
  analyticsDaily(campaign = "", days = 30, now = Date.now()) {
    requireValue([7, 30].includes(days), "Период должен быть 7 или 30 дней");
    const day = 86400000;
    const today = Math.floor(now / day) * day;
    const since = today - (days - 1) * day;
    const buckets = Array.from({ length: days }, (_, index) => ({
      date: new Date(since + index * day).toISOString().slice(0, 10),
      sent: 0,
      replies: 0,
      opens: 0,
      clicks: 0,
      bounces: 0,
      errors: 0,
    }));
    // Aggregate inside SQLite: at most one returned row per UTC day, regardless
    // of the number of messages or tracking events in the selected period.
    const totals = this.db
      .prepare(
        `WITH
      bounds AS (SELECT ? AS campaign, ? AS since, ? AS until),
      scoped AS (
        SELECT m.* FROM messages m, bounds b
        WHERE m.campaign_id IS NOT NULL
          AND m.kind NOT IN ('warmup','marketing','marketing_test')
          AND (b.campaign='' OR m.campaign_id=b.campaign)
          AND ((m.created BETWEEN b.since AND b.until)
            OR (coalesce(m.sent,m.created) BETWEEN b.since AND b.until))
      ),
      observations AS (
        SELECT coalesce(sent,created) AS timestamp,'sent' AS metric FROM scoped
          WHERE direction='out' AND status='sent'
        UNION ALL SELECT created,'replies' FROM scoped WHERE direction='in' AND kind='reply'
        UNION ALL SELECT created,'bounces' FROM scoped WHERE kind='bounce'
        UNION ALL SELECT created,'errors' FROM scoped WHERE status='failed'
        UNION ALL SELECT e.created, CASE e.kind WHEN 'open' THEN 'opens' ELSE 'clicks' END
          FROM events e JOIN messages m ON m.id=e.message_id, bounds b
          WHERE e.kind IN ('open','click') AND m.kind='campaign'
            AND (b.campaign='' OR m.campaign_id=b.campaign)
            AND e.created BETWEEN b.since AND b.until
      )
      SELECT strftime('%Y-%m-%d',timestamp/1000,'unixepoch') AS date,
        sum(metric='sent') AS sent, sum(metric='replies') AS replies,
        sum(metric='opens') AS opens, sum(metric='clicks') AS clicks,
        sum(metric='bounces') AS bounces, sum(metric='errors') AS errors
      FROM observations, bounds b WHERE timestamp BETWEEN b.since AND b.until
      GROUP BY date ORDER BY date`,
      )
      .all(campaign, since, now);
    const byDate = new Map(totals.map((row) => [row.date, row]));
    for (const bucket of buckets)
      Object.assign(bucket, byDate.get(bucket.date));
    return buckets;
  }
  analytics(campaign = "", since = 0, days = 30) {
    const rows = this.db
      .prepare(
        "SELECT m.*,l.email FROM messages m LEFT JOIN leads l ON l.id=m.lead_id WHERE kind NOT IN ('warmup','marketing','marketing_test') AND m.status NOT IN ('scheduled','schedule_cancelled') AND (?='' OR m.campaign_id=?) AND m.created>=? ORDER BY m.created DESC",
      )
      .all(campaign, campaign, since);
    const sent = rows.filter(
      (m) => m.direction === "out" && m.status === "sent",
    );
    const replies = rows.filter(
      (m) => m.direction === "in" && m.kind === "reply",
    );
    return {
      daily: this.analyticsDaily(campaign, days),
      days,
      timezone: "UTC",
      sent: sent.length,
      contacted: new Set(sent.map((m) => m.lead_id)).size,
      replies: new Set(replies.map((m) => m.lead_id)).size,
      bounces: rows.filter((m) => m.kind === "bounce").length,
      uncertain: rows.filter((m) => m.status === "unknown").length,
      opens: this.db
        .prepare(
          "SELECT count(*) n FROM events e JOIN messages m ON m.id=e.message_id WHERE e.kind='open' AND (?='' OR m.campaign_id=?) AND e.created>=?",
        )
        .get(campaign, campaign, since).n,
      steps: this.db
        .prepare(
          `WITH sent AS (
          SELECT id, message_id, mailbox_id, step FROM messages
          WHERE kind='campaign' AND direction='out' AND status='sent' AND created>=?
            AND (?='' OR campaign_id=?)
        ), feedback AS (
          SELECT r.parent, r.mailbox_id, count(*) FILTER (WHERE r.kind='reply') AS replies,
                 max(r.kind='bounce') AS bounced
          FROM messages r JOIN sent m ON r.parent=m.message_id AND r.mailbox_id=m.mailbox_id
          WHERE r.direction='in' AND r.kind IN ('reply','bounce') AND r.created>=?
          GROUP BY r.parent,r.mailbox_id
        )
        SELECT m.step+1 AS step,count(*) AS sent,count(o.id) AS opens,count(c.id) AS clicks,
               sum(coalesce(f.replies,0)) AS replies,sum(coalesce(f.bounced,0)) AS bounces
        FROM sent m LEFT JOIN events o ON o.message_id=m.id AND o.kind='open'
        LEFT JOIN events c ON c.message_id=m.id AND c.kind='click'
        LEFT JOIN feedback f ON f.parent=m.message_id AND f.mailbox_id=m.mailbox_id
        GROUP BY m.step ORDER BY m.step`,
        )
        .all(since, campaign, campaign, since),
      events: rows.slice(0, 200).map(({ body, token, ...m }) => ({
        ...m,
        delivery:
          m.kind === "campaign" && m.direction === "out"
            ? this.campaignDelivery.get(m.id)
            : null,
      })),
    };
  }
  track(token, now = Date.now()) {
    const m = this.db
      .prepare("SELECT * FROM messages WHERE token=? AND kind='campaign'")
      .get(token);
    // A pixel already sent remains valid after tracking is disabled for future mail.
    if (m)
      this.db
        .prepare("INSERT OR IGNORE INTO events VALUES(?,?,'open',?)")
        .run(randomUUID(), m.id, now);
  }
  warmupPlacementSummary(id, since, now) {
    const rows = this.db
      .prepare(
        `SELECT message_id,placement,rescued_at FROM warmup_placement WHERE mailbox_id=? AND observed_at BETWEEN ? AND ? ORDER BY observed_at,rowid`,
      )
      .all(id, since, now);
    const first = new Map();
    let rescued = 0;
    for (const row of rows) {
      if (row.rescued_at) rescued++;
      if (row.placement !== "unknown" && !first.has(row.message_id))
        first.set(row.message_id, row.placement);
    }
    const inbox = [...first.values()].filter((p) => p === "inbox").length;
    return { total: first.size, inbox, rescued };
  }
  warmup(id, input, now = Date.now(), { preserveCredit = false } = {}) {
    return this.transaction(() => {
      const m = this.mailbox(id);
      const enabled = !!input.enabled;
      let since = m.warmup.since || 0;
      let pausedAt = m.warmup.pausedAt || 0;
      if (enabled && !m.warmup.enabled) {
        if (!since) since = now;
        pausedAt = 0;
      } else if (!enabled && m.warmup.enabled) pausedAt = now;
      const mode = input.reset
        ? "automatic-v1"
        : input.mode || m.warmup.mode || "automatic-v1";
      requireValue(
        ["automatic-v1", "custom"].includes(mode),
        "Неизвестный режим прогрева",
      );
      const start =
        mode === "custom" ? Number(input.start ?? m.warmup.start) : 2;
      const increase =
        mode === "custom" ? Number(input.increase ?? m.warmup.increase) : 1;
      const max = mode === "custom" ? Number(input.max ?? m.warmup.max) : 10;
      requireValue(
        [start, increase, max].every(
          (value) => Number.isInteger(value) && value >= 1 && value <= 100,
        ) && start <= max,
        "Параметры прогрева: 1–100, старт не больше максимума",
      );
      const providers = input.reset
        ? warmupProviders
        : [
            ...new Set(
              input.providers || m.warmup.providers || warmupProviders,
            ),
          ];
      requireValue(
        providers.length > 0 &&
          providers.every((provider) => warmupProviders.includes(provider)),
        "Выберите доступные почтовые сервисы для прогрева",
      );
      const oldPlan = warmupTargets(m.warmup);
      const sentSince = since
        ? this.db
            .prepare(
              "SELECT count(*) n FROM messages WHERE mailbox_id=? AND kind='warmup' AND direction='out' AND status='sent' AND created>=?",
            )
            .get(id, since).n
        : 0;
      const oldCredit = Math.min(
        1,
        sentSince / oldPlan.reduce((sum, value) => sum + value, 0),
      );
      const w = {
        enabled,
        consent: !!input.consent,
        start,
        increase,
        max,
        since,
        pausedAt,
        mode,
        providers,
        planCredit: preserveCredit
          ? m.warmup.planCredit
          : Math.max(m.warmup.planCredit || 0, oldCredit),
      };
      requireValue(
        !w.enabled || (w.consent && m.verified),
        "Для прогрева нужны согласие владельца и проверенное подключение",
      );
      const cfg = JSON.parse(
        this.db.prepare("SELECT config FROM mailboxes WHERE id=?").get(id)
          .config,
      );
      cfg.warmup = w;
      this.db
        .prepare("UPDATE mailboxes SET config=? WHERE id=?")
        .run(json(cfg), id);
      return this.mailbox(id);
    });
  }
  bulkWarmup(ids, enabled, now = Date.now()) {
    requireValue(
      Array.isArray(ids) && ids.length > 0 && ids.length <= 1000,
      "Выберите от 1 до 1000 ящиков",
    );
    const selected = [...new Set(ids.map(String))];
    const mailboxes = selected.map((id) => this.mailbox(id));
    if (enabled) {
      requireValue(
        mailboxes.every((m) => m.verified && m.enabled),
        "Для прогрева нужны проверенные и включённые ящики",
      );
      const selectedIds = new Set(selected);
      const futurePool = this.mailboxes().filter(
        (m) =>
          m.verified &&
          m.enabled &&
          !m.error &&
          (selectedIds.has(m.id) || (m.warmup?.enabled && m.warmup.consent)),
      );
      requireValue(
        futurePool.length >= 2,
        "Для прогрева нужны минимум два проверенных ящика",
      );
    }
    return this.transaction(() =>
      mailboxes.map((m) =>
        this.warmup(
          m.id,
          {
            ...m.warmup,
            enabled,
            consent: enabled ? true : m.warmup.consent,
          },
          now,
        ),
      ),
    );
  }
  mailboxOverview(now = Date.now()) {
    const mailboxes = this.mailboxes();
    const activePool = mailboxes.filter(
      (m) =>
        m.verified &&
        m.enabled &&
        !m.error &&
        m.warmup?.enabled &&
        m.warmup.consent,
    );
    const stats = this.db.prepare(
      `SELECT
        coalesce(sum(direction='out' AND status='sent'),0) sent,
        coalesce(sum(direction='in'),0) received,
        coalesce(sum(direction='in' AND parent IS NOT NULL),0) replies,
        coalesce(sum(direction='out' AND status='failed'),0) failed,
        coalesce(sum(direction='out' AND status='unknown'),0) uncertain,
        coalesce(sum(direction='out' AND status='sent' AND created>=?),0) sent24h,
        coalesce(sum(direction='in' AND parent IS NOT NULL AND created>=?),0) replies24h,
        coalesce(sum(direction='out' AND status='sent' AND created>=?),0) sentSince,
        coalesce(sum(direction='out' AND status='failed' AND created>=?),0) failedSince,
        coalesce(sum(direction='out' AND status='unknown' AND created>=?),0) uncertainSince,
        coalesce(sum(direction='in' AND created>=?),0) receivedSince,
        count(DISTINCT CASE WHEN direction='out' AND status='sent' AND created>=? THEN strftime('%Y-%m-%d',created/1000.0,'unixepoch') END) activeDays,
        coalesce(sum(direction='out' AND status='sent' AND created>=?),0) sentToday
      FROM messages WHERE mailbox_id=? AND kind='warmup'`,
    );
    return mailboxes.map((m) => {
      const plan = warmupTargets(m.warmup);
      const since = m.warmup.since || now;
      const current = new Date(now);
      const utcDayStart = Date.UTC(
        current.getUTCFullYear(),
        current.getUTCMonth(),
        current.getUTCDate(),
      );
      const warmupStats = stats.get(
        now - 86400000,
        now - 86400000,
        since,
        since,
        since,
        since,
        since,
        utcDayStart,
        m.id,
      );
      const connectionHealthy = m.verified && m.enabled && !m.error;
      const attempts =
        warmupStats.sent + warmupStats.failed + warmupStats.uncertain;
      const parts = {
        connection: connectionHealthy ? 40 : 0,
        sync:
          connectionHealthy && m.lastSync && now - m.lastSync <= 15 * 60000
            ? 25
            : 0,
        sending: connectionHealthy
          ? attempts
            ? Math.round((20 * warmupStats.sent) / attempts)
            : 0
          : 0,
        receiving: connectionHealthy && warmupStats.received ? 15 : 0,
      };
      let warmupStatus = "paused";
      if (m.detached) warmupStatus = "detached";
      else if (!m.verified) warmupStatus = "unverified";
      else if (!m.enabled || m.error) warmupStatus = "error";
      else if (m.warmup?.enabled && m.warmup.consent)
        warmupStatus = activePool.some(
          (peer) =>
            peer.id !== m.id &&
            m.warmup.providers.includes(mailboxProvider(peer)),
        )
          ? "warming"
          : "waiting";
      const day = Math.min(
        plan.length,
        Math.max(1, warmupStats.activeDays + (warmupStats.sentToday ? 0 : 1)),
      );
      const programFraction = Math.min(1, warmupStats.activeDays / plan.length);
      const expected = plan.slice(0, day).reduce((a, b) => a + b, 0);
      const totalPlan = plan.reduce((a, b) => a + b, 0);
      const attemptsSince =
        warmupStats.sentSince +
        warmupStats.failedSince +
        warmupStats.uncertainSince;
      const success = attemptsSince ? warmupStats.sentSince / attemptsSince : 0;
      const progressParts = {
        duration: Math.round(40 * programFraction),
        plan: Math.round(
          25 *
            Math.max(
              m.warmup.planCredit || 0,
              Math.min(1, warmupStats.sentSince / totalPlan),
            ),
        ),
        sending: Math.round(20 * programFraction * success),
        receiving: Math.round(
          15 * programFraction * Number(warmupStats.receivedSince > 0),
        ),
      };
      const progressScore = Object.values(progressParts).reduce(
        (sum, value) => sum + value,
        0,
      );
      const dispatchPolicy = this.dispatch.policy(m.id);
      const diagSummary = this.diagnostics.activeAlertsSummary(m.id, now);
      const baseHealth = Object.values(parts).reduce(
        (sum, value) => sum + value,
        0,
      );
      const penalty = dispatchPolicy.blocked
        ? 35
        : diagSummary.critical > 0
          ? 25
          : 0;
      return {
        ...m,
        warmupStatus,
        warmupStats,
        currentWarmupLimit: plan[day - 1],
        warmupProgress: {
          score: progressScore,
          label: warmupLabel(progressScore),
          day,
          totalDays: plan.length,
          target: plan[day - 1],
          expected,
          parts: progressParts,
        },
        dispatchPolicy: {
          blocked: dispatchPolicy.blocked,
          pausedUntil: dispatchPolicy.pausedUntil,
          reason: dispatchPolicy.reason,
        },
        diagnostics: diagSummary,
        health: {
          score: Math.max(0, baseHealth - penalty),
          parts,
        },
      };
    });
  }
  reserveWarmup(now, healthy) {
    return this.transaction(() => {
      const pool = this.mailboxes().filter(
        (m) => m.warmup?.enabled && m.warmup.consent && healthy.has(m.id),
      );
      if (pool.length < 2) return null;
      const eligible = (m) => {
        const plan = warmupTargets(m.warmup);
        const current = new Date(now);
        const utcDayStart = Date.UTC(
          current.getUTCFullYear(),
          current.getUTCMonth(),
          current.getUTCDate(),
        );
        const program = this.db
          .prepare(
            `SELECT
              count(DISTINCT CASE WHEN status='sent' AND created>=? THEN strftime('%Y-%m-%d',created/1000.0,'unixepoch') END) activeDays,
              coalesce(sum(status='sent' AND created>=?),0) sentToday
            FROM messages
            WHERE mailbox_id=? AND kind='warmup' AND direction='out'`,
          )
          .get(m.warmup.since || now, utcDayStart, m.id);
        const day = Math.min(
          plan.length,
          Math.max(1, program.activeDays + (program.sentToday ? 0 : 1)),
        );
        const limit = plan[day - 1];
        const count = this.db
          .prepare(
            "SELECT count(*) n FROM messages WHERE mailbox_id=? AND kind='warmup' AND direction='out' AND created>?",
          )
          .get(m.id, now - 86400000).n;
        return count < limit && this.available(m.id, now, 30);
      };
      const waiting = this.db
        .prepare(
          "SELECT * FROM messages i WHERE i.kind='warmup' AND i.direction='in' AND i.created<? AND NOT EXISTS(SELECT 1 FROM messages o WHERE o.direction='out' AND o.mailbox_id=i.mailbox_id AND o.parent=i.message_id)",
        )
        .all(now - 1800000);
      for (const incoming of waiting) {
        const m = pool.find((m) => m.id === incoming.mailbox_id);
        const originalSender = pool.find(
          (peer) => peer.email === incoming.recipient,
        );
        if (
          m &&
          originalSender &&
          m.warmup.providers.includes(mailboxProvider(originalSender)) &&
          eligible(m)
        ) {
          const scenario = this.warmupScenarios.find(
            (item) => item.id === incoming.scenario_id,
          );
          const sourceRole = incoming.scenario_source_role || "sender";
          const nextStep = Number(incoming.scenario_step ?? 0) + 1;
          const content = scenario
            ? this.warmupScenarioMessage(
                scenario,
                nextStep,
                scenario.messages[nextStep]?.from,
                originalSender,
                m,
              )
            : null;
          if (content)
            return this.insertMessage(
              {
                mailbox_id: m.id,
                kind: "warmup",
                recipient: incoming.recipient,
                subject: content.subject,
                body: content.body,
                parent: incoming.message_id,
                scenario_id: scenario.id,
                scenario_step: nextStep,
                scenario_pair: incoming.scenario_pair,
                scenario_source_role: sourceRole,
              },
              now,
            );
          if (scenario) continue;
          return this.insertMessage(
            {
              mailbox_id: m.id,
              kind: "warmup",
              recipient: incoming.recipient,
              subject: `Re: ${incoming.subject}`,
              body: "Спасибо, письмо получил. Вернусь с ответом после проверки.",
              parent: incoming.message_id,
            },
            now,
          );
        }
      }
      for (const m of pool) {
        if (!eligible(m)) continue;
        const target = pool
          .filter(
            (peer) =>
              peer.id !== m.id &&
              m.warmup.providers.includes(mailboxProvider(peer)),
          )
          .sort((a, b) => this.load(a.id, now) - this.load(b.id, now))[0];
        if (!target) continue;
        const pairKey = this.warmupPairKey(m, target);
        const scenario = this.warmupScenarioForPair(pairKey);
        const sourceRole = scenario?.messages[0]?.from || "sender";
        const content = scenario
          ? this.warmupScenarioMessage(scenario, 0, sourceRole, m, target)
          : null;
        return this.insertMessage(
          {
            mailbox_id: m.id,
            kind: "warmup",
            recipient: target.email,
            subject:
              content?.subject || "Проверка почтового подключения Dmailio",
            body:
              content?.body ||
              "Контрольное письмо между подключёнными участниками прогрева Dmailio. Проверяем получение и возможность ответа.",
            scenario_id: scenario?.id,
            scenario_step: scenario ? 0 : null,
            scenario_pair: scenario ? pairKey : null,
            scenario_source_role: scenario ? sourceRole : null,
          },
          now,
        );
      }
      return null;
    });
  }
  warmupStats() {
    return this.db
      .prepare(
        "SELECT mailbox_id,direction,status,count(*) count FROM messages WHERE kind='warmup' GROUP BY mailbox_id,direction,status",
      )
      .all();
  }
}

import { randomUUID, createHash } from "node:crypto";
import sanitize from "sanitize-html";
import { convert } from "html-to-text";
import { email, escapeHTML, requireValue, render } from "./core.mjs";
import { contentFormat } from "./content.mjs";
import { analyzeDsnIncident } from "./diagnostics/analyzer.mjs";

const MAX_ATTACHMENTS = 20;
const MAX_BYTES = 8 * 1024 * 1024;
const json = JSON.stringify;
const parse = (v, fallback = {}) => (v ? JSON.parse(v) : fallback);
const header = (v, max = 1000) => {
  const value = String(v || "");
  requireValue(
    !/[\r\n\0]/.test(value) && value.length <= max,
    "Некорректный заголовок письма",
  );
  return value;
};
const safeHtml = (value) =>
  sanitize(String(value || "").slice(0, 200000), {
    allowedTags: [
      "p",
      "a",
      "br",
      "div",
      "span",
      "strong",
      "b",
      "em",
      "i",
      "u",
      "s",
      "blockquote",
      "pre",
      "code",
      "ul",
      "ol",
      "li",
      "table",
      "thead",
      "tbody",
      "tr",
      "th",
      "td",
      "h1",
      "h2",
      "h3",
      "hr",
    ],
    allowedAttributes: { a: ["href", "target", "rel"] },
    allowedSchemes: ["https", "http", "mailto"],
    allowProtocolRelative: false,
    transformTags: {
      a: sanitize.simpleTransform("a", {
        target: "_blank",
        rel: "noopener noreferrer",
      }),
    },
  });
function attachments(values = [], outgoing = false) {
  requireValue(
    Array.isArray(values) && values.length <= MAX_ATTACHMENTS,
    "Вложения: максимум 20 файлов",
  );
  let total = 0;
  return values.map((v) => {
    let data;
    if (outgoing) {
      requireValue(
        typeof v.data === "string" &&
          v.data.length <= Math.ceil(MAX_BYTES / 3) * 4 &&
          /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(
            v.data,
          ),
        "Некорректное вложение base64",
      );
      data = Buffer.from(v.data, "base64");
    } else {
      requireValue(Buffer.isBuffer(v.data), "Некорректное вложение");
      data = v.data;
    }
    total += data.length;
    requireValue(total <= MAX_BYTES, "Вложения: максимум 8 МБ");
    return {
      name: outgoing
        ? header(v.name || "attachment", 255)
        : String(v.name || "attachment")
            .replace(/[\r\n\0]/g, " ")
            .slice(0, 255),
      type: outgoing
        ? header(v.type || "application/octet-stream", 100)
        : String(v.type || "application/octet-stream")
            .replace(/[\r\n\0]/g, " ")
            .slice(0, 100),
      data,
    };
  });
}

const searchNeedle = (search) =>
  String(search || "")
    .trim()
    .toLowerCase()
    .slice(0, 1000);

/** Additive full mailbox storage. Ordinary sends remain in Store.messages for shared quota accounting. */
export const chatStatuses = [
  "new",
  "interested",
  "call",
  "later",
  "not_interested",
  "closed",
  "auto",
];
export class FullInboxStore {
  constructor(ownerStore) {
    this.owner = ownerStore;
    this.db = ownerStore.db;
    this.db.function("chat_lower", { deterministic: true }, (value) =>
      String(value || "").toLowerCase(),
    );
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS full_inbox_messages(id TEXT PRIMARY KEY,mailbox_id TEXT NOT NULL REFERENCES mailboxes(id),identity TEXT NOT NULL,subject TEXT NOT NULL,sender TEXT NOT NULL,created INTEGER NOT NULL,metadata TEXT NOT NULL,search_text TEXT NOT NULL,kind TEXT NOT NULL DEFAULT 'mail',campaign_id TEXT,legacy_id TEXT,read INTEGER NOT NULL DEFAULT 0,starred INTEGER NOT NULL DEFAULT 0,UNIQUE(mailbox_id,identity));
      CREATE INDEX IF NOT EXISTS full_inbox_created ON full_inbox_messages(created);
      CREATE TABLE IF NOT EXISTS full_inbox_locations(mailbox_id TEXT NOT NULL REFERENCES mailboxes(id),folder TEXT NOT NULL,validity TEXT NOT NULL,uid INTEGER NOT NULL,message_id TEXT NOT NULL REFERENCES full_inbox_messages(id) ON DELETE CASCADE,flags TEXT NOT NULL,PRIMARY KEY(mailbox_id,folder,validity,uid));
      CREATE INDEX IF NOT EXISTS full_inbox_message_locations ON full_inbox_locations(message_id);
      CREATE TABLE IF NOT EXISTS full_inbox_attachments(id TEXT PRIMARY KEY,message_id TEXT NOT NULL REFERENCES full_inbox_messages(id) ON DELETE CASCADE,name TEXT NOT NULL,type TEXT NOT NULL,data BLOB NOT NULL);
      CREATE INDEX IF NOT EXISTS full_inbox_attachment_message ON full_inbox_attachments(message_id);
      CREATE TABLE IF NOT EXISTS full_inbox_drafts(id TEXT PRIMARY KEY,mailbox_id TEXT NOT NULL REFERENCES mailboxes(id),input TEXT NOT NULL,created INTEGER NOT NULL,updated INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS full_draft_reply ON full_inbox_drafts(json_extract(input,'$.replyToId'));
      CREATE TABLE IF NOT EXISTS full_inbox_outgoing(message_id TEXT PRIMARY KEY REFERENCES messages(id),request_id TEXT NOT NULL UNIQUE,metadata TEXT NOT NULL,sent_copy_error TEXT,sent_copy_recorded INTEGER NOT NULL DEFAULT 0,attachment_count INTEGER NOT NULL DEFAULT 0);
      CREATE INDEX IF NOT EXISTS full_inbox_rfc_id ON full_inbox_messages(mailbox_id,json_extract(metadata,'$.messageId'));
      CREATE INDEX IF NOT EXISTS full_inbox_reply_parent ON full_inbox_outgoing(json_extract(metadata,'$.replyToId'));
      CREATE INDEX IF NOT EXISTS full_inbox_scheduled ON messages(created,mailbox_id) WHERE status='scheduled';
      CREATE TABLE IF NOT EXISTS full_inbox_chat_labels(message_id TEXT PRIMARY KEY, status TEXT NOT NULL, updated INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS full_inbox_local_flags(message_id TEXT PRIMARY KEY REFERENCES messages(id),read INTEGER NOT NULL DEFAULT 1,starred INTEGER NOT NULL DEFAULT 0);
    `);
    if (
      !this.db
        .prepare("PRAGMA table_info(full_inbox_outgoing)")
        .all()
        .some((v) => v.name === "attachment_count")
    )
      this.db.exec(
        "ALTER TABLE full_inbox_outgoing ADD COLUMN attachment_count INTEGER NOT NULL DEFAULT 0",
      );
    // Existing campaign conversations remain visible on rollout. Stable legacy identities
    // deliberately do not deduplicate new IMAP mail by Message-ID.
    this.db
      .prepare(
        `INSERT OR IGNORE INTO full_inbox_messages(id,mailbox_id,identity,subject,sender,created,metadata,search_text,kind,campaign_id,legacy_id)
      SELECT id,mailbox_id,'legacy:' || id,subject,recipient,created,json_object('messageId',message_id,'references',json('[]'),'to',json_array((SELECT email FROM mailboxes WHERE id=messages.mailbox_id)),'cc',json('[]'),'replyTo',json('[]'),'text',body,'html','','internalDate',created,'localFolders',json('["INBOX"]')),subject || char(10) || recipient || char(10) || body,CASE WHEN kind='warmup' THEN 'warmup' WHEN campaign_id IS NOT NULL THEN 'campaign' ELSE 'mail' END,campaign_id,id FROM messages WHERE direction='in' AND NOT EXISTS(SELECT 1 FROM full_inbox_messages f WHERE f.legacy_id=messages.id)`,
      )
      .run();
    this.db
      .exec(`UPDATE full_inbox_messages SET kind=(SELECT kind FROM messages WHERE id=legacy_id)
      WHERE kind IN ('mail','campaign') AND EXISTS(SELECT 1 FROM messages WHERE id=legacy_id AND kind IN ('reply','bounce','auto'));`);
  }
  capture(mailboxId, inbound, now = Date.now()) {
    requireValue(this.owner.mailbox(mailboxId), "Ящик не найден");
    const folder = String(inbound.folder || "INBOX").slice(0, 1000);
    const validity = String(inbound.validity || "0");
    const uid = Number(inbound.uid);
    requireValue(Number.isSafeInteger(uid) && uid > 0, "Некорректный UID");
    const files = attachments(inbound.attachments);
    const metadata = {
      messageId: String(inbound.messageId || "").slice(0, 1000),
      inReplyTo: String(inbound.inReplyTo || "").slice(0, 1000),
      references: (Array.isArray(inbound.references) ? inbound.references : [])
        .map((v) => String(v).slice(0, 1000))
        .slice(-100),
      to: (inbound.to || []).map(String),
      cc: (inbound.cc || []).map(String),
      replyTo: (inbound.replyTo || []).map(String),
      text: String(inbound.text || "").slice(0, 200000),
      html: safeHtml(inbound.html),
      internalDate: Number(inbound.internalDate) || now,
      type: inbound.type || "mail",
    };
    const identity = String(
      inbound.identity ||
        createHash("sha256")
          .update(
            json([
              metadata,
              inbound.from,
              inbound.subject,
              files.map((v) => [v.name, v.data.toString("base64")]),
            ]),
          )
          .digest("hex"),
    );
    return this.owner.transaction(() => {
      const location = this.db
        .prepare(
          "SELECT message_id id FROM full_inbox_locations WHERE mailbox_id=? AND folder=? AND validity=? AND uid=?",
        )
        .get(mailboxId, folder, validity, uid);
      let row =
        location ||
        this.db
          .prepare(
            "SELECT id FROM full_inbox_messages WHERE mailbox_id=? AND identity=?",
          )
          .get(mailboxId, identity);
      const fresh = !row;
      const flags = Array.isArray(inbound.flags)
        ? inbound.flags.map(String)
        : [];
      if (!row) {
        row = { id: randomUUID() };
        const subject = String(inbound.subject || "").slice(0, 1000),
          from = String(inbound.from || "").slice(0, 2000);
        this.db
          .prepare(
            "INSERT INTO full_inbox_messages(id,mailbox_id,identity,subject,sender,created,metadata,search_text,read,starred) VALUES(?,?,?,?,?,?,?,?,?,?)",
          )
          .run(
            row.id,
            mailboxId,
            identity,
            subject,
            from,
            metadata.internalDate,
            json(metadata),
            [subject, from, ...metadata.to, metadata.text].join("\n"),
            +flags.includes("\\Seen"),
            +flags.includes("\\Flagged"),
          );
        for (const file of files)
          this.db
            .prepare("INSERT INTO full_inbox_attachments VALUES(?,?,?,?,?)")
            .run(randomUUID(), row.id, file.name, file.type, file.data);
      }
      this.db
        .prepare(
          "INSERT INTO full_inbox_locations VALUES(?,?,?,?,?,?) ON CONFLICT(mailbox_id,folder,validity,uid) DO UPDATE SET flags=excluded.flags",
        )
        .run(mailboxId, folder, validity, uid, row.id, json(flags));
      const stored = this.db
        .prepare("SELECT metadata FROM full_inbox_messages WHERE id=?")
        .get(row.id);
      const pending = parse(stored.metadata);
      if (pending.localFolders?.includes(folder)) {
        pending.localFolders = pending.localFolders.filter((v) => v !== folder);
        this.db
          .prepare("UPDATE full_inbox_messages SET metadata=? WHERE id=?")
          .run(json(pending), row.id);
      }
      return { id: row.id, fresh };
    });
  }
  annotate(id, legacyMessage) {
    if (!legacyMessage) return;
    this.db
      .prepare(
        "UPDATE full_inbox_messages SET kind=?,campaign_id=?,legacy_id=? WHERE id=?",
      )
      .run(
        legacyMessage.kind === "warmup"
          ? "warmup"
          : ["reply", "bounce", "auto"].includes(legacyMessage.kind)
            ? legacyMessage.kind
            : legacyMessage.campaign_id
              ? "campaign"
              : "mail",
        legacyMessage.campaign_id || null,
        legacyMessage.id || null,
        id,
      );
  }
  isOutgoing(mailboxId, messageId) {
    return !!this.db
      .prepare(
        "SELECT 1 FROM messages WHERE mailbox_id=? AND message_id=? AND direction='out'",
      )
      .get(mailboxId, messageId);
  }
  updateLocationFlags(mailboxId, folder, validity, uid, flags) {
    return this.reconcileFolder(
      mailboxId,
      folder,
      validity,
      [{ uid, flags }],
      false,
    );
  }
  locations(mailboxId, folder, { limit = 200, afterUid = 0 } = {}) {
    return this.db
      .prepare(
        "SELECT message_id id,folder,validity,uid FROM full_inbox_locations WHERE mailbox_id=? AND folder=? AND uid>? ORDER BY uid LIMIT ?",
      )
      .all(mailboxId, folder, afterUid, Math.min(1000, Math.max(1, limit)));
  }
  removeLocations(mailboxId, folder, validity, uids) {
    return this.owner.transaction(() => {
      let count = 0;
      for (const uid of uids)
        count += this.db
          .prepare(
            "DELETE FROM full_inbox_locations WHERE mailbox_id=? AND folder=? AND validity=? AND uid=?",
          )
          .run(mailboxId, folder, String(validity), uid).changes;
      return count;
    });
  }
  reconcileFolder(mailboxId, folder, validity, observations, complete = false) {
    return this.owner.transaction(() => {
      for (const item of observations) {
        const loc = this.db
          .prepare(
            "SELECT message_id FROM full_inbox_locations WHERE mailbox_id=? AND folder=? AND validity=? AND uid=?",
          )
          .get(mailboxId, folder, String(validity), item.uid);
        if (!loc) continue;
        const flags = item.flags || [];
        this.db
          .prepare(
            "UPDATE full_inbox_locations SET flags=? WHERE mailbox_id=? AND folder=? AND validity=? AND uid=?",
          )
          .run(json(flags), mailboxId, folder, String(validity), item.uid);
        this.setLocalFlags(loc.message_id, {
          read: flags.includes("\\Seen"),
          starred: flags.includes("\\Flagged"),
        });
      }
      if (!complete) return 0;
      const keep = new Set(observations.map((v) => Number(v.uid)));
      let count = 0;
      for (const loc of this.db
        .prepare(
          "SELECT validity,uid FROM full_inbox_locations WHERE mailbox_id=? AND folder=?",
        )
        .all(mailboxId, folder)) {
        if (loc.validity !== String(validity) || !keep.has(loc.uid))
          count += this.db
            .prepare(
              "DELETE FROM full_inbox_locations WHERE mailbox_id=? AND folder=? AND validity=? AND uid=?",
            )
            .run(mailboxId, folder, loc.validity, loc.uid).changes;
      }
      return count;
    });
  }
  setLocalFlags(id, input) {
    const row = this.db
      .prepare("SELECT id FROM full_inbox_messages WHERE id=?")
      .get(id);
    if (!row && this.owner.message(id)?.direction === "out") {
      for (const name of ["read", "starred"])
        if (input[name] !== undefined)
          requireValue(typeof input[name] === "boolean", "Некорректный флаг");
      this.db
        .prepare(
          "INSERT OR IGNORE INTO full_inbox_local_flags(message_id) VALUES(?)",
        )
        .run(id);
      for (const name of ["read", "starred"])
        if (input[name] !== undefined)
          this.db
            .prepare(
              `UPDATE full_inbox_local_flags SET ${name}=? WHERE message_id=?`,
            )
            .run(+input[name], id);
      return this.get(id);
    }
    requireValue(row, "Письмо не найдено");
    for (const name of ["read", "starred"])
      if (input[name] !== undefined) {
        requireValue(typeof input[name] === "boolean", "Некорректный флаг");
        this.db
          .prepare(`UPDATE full_inbox_messages SET ${name}=? WHERE id=?`)
          .run(+input[name], id);
      }
    return this.get(id);
  }
  relocate(id, oldFolder, newFolder, remote = {}) {
    // IMAP MOVE assigns new UIDs: remove stale source UID immediately. Sync discovers target location.
    this.db
      .prepare(
        "DELETE FROM full_inbox_locations WHERE message_id=? AND folder=?",
      )
      .run(id, oldFolder);
    const row = this.db
      .prepare("SELECT mailbox_id,metadata FROM full_inbox_messages WHERE id=?")
      .get(id);
    requireValue(row, "Письмо не найдено");
    if (
      Number.isSafeInteger(Number(remote.uid)) &&
      Number(remote.uid) > 0 &&
      remote.validity
    )
      this.db
        .prepare(
          "INSERT OR REPLACE INTO full_inbox_locations VALUES(?,?,?,?,?,?)",
        )
        .run(
          row.mailbox_id,
          newFolder,
          String(remote.validity),
          Number(remote.uid),
          id,
          json(remote.flags || []),
        );
    else {
      const metadata = parse(row.metadata);
      metadata.localFolders = [
        ...new Set([
          ...(metadata.localFolders || []).filter((v) => v !== oldFolder),
          newFolder,
        ]),
      ];
      this.db
        .prepare("UPDATE full_inbox_messages SET metadata=? WHERE id=?")
        .run(json(metadata), id);
    }
    return this.get(id);
  }
  attachment(id) {
    const match = /^([a-f0-9-]{36}):(\d+)$/.exec(String(id));
    if (match) {
      const file = this.outgoing(match[1])?.attachments[Number(match[2])];
      return file
        ? { name: file.name, type: file.type, data: file.data }
        : null;
    }
    const row = this.db
      .prepare("SELECT name,type,data FROM full_inbox_attachments WHERE id=?")
      .get(id);
    return row ? { ...row, data: Buffer.from(row.data) } : null;
  }
  item(row) {
    const locations = this.db
      .prepare(
        "SELECT folder,validity,uid FROM full_inbox_locations WHERE message_id=? ORDER BY folder",
      )
      .all(row.id);
    return {
      id: row.id,
      mailboxId: row.mailbox_id,
      mailboxEmail: this.owner.mailbox(row.mailbox_id)?.email || "",
      from: row.sender,
      subject: row.subject,
      created: row.created,
      folders: [
        ...new Set([
          ...locations.map((v) => v.folder),
          ...(parse(row.metadata).localFolders || []),
        ]),
      ],
      kind: row.kind,
      campaignId: row.campaign_id || null,
      read: !!row.read,
      starred: !!row.starred,
      direction: "in",
      status: "received",
      attachments: this.db
        .prepare(
          "SELECT count(*) n FROM full_inbox_attachments WHERE message_id=?",
        )
        .get(row.id).n,
    };
  }
  get(id) {
    const row = this.db
      .prepare("SELECT * FROM full_inbox_messages WHERE id=?")
      .get(id);
    if (row) {
      const metadata = parse(row.metadata);
      let diagnostic =
        this.owner.diagnostics?.forFullInboxMessage?.(id) || null;
      if (
        !diagnostic &&
        this.owner.diagnostics &&
        (row.kind === "bounce" || metadata.type === "bounce")
      ) {
        try {
          const dsnAttachment = this.db
            .prepare(
              "SELECT data FROM full_inbox_attachments WHERE message_id=? AND lower(type)='message/delivery-status' LIMIT 1",
            )
            .get(id);
          const deliveryStatus = dsnAttachment?.data
            ? Buffer.from(dsnAttachment.data)
                .subarray(0, 65536)
                .toString("utf8")
            : "";
          const analyzed = analyzeDsnIncident({
            deliveryStatus,
            text: metadata.text || "",
            subject: row.subject || "",
            source: "dsn_bounce",
          });
          diagnostic = this.owner.diagnostics.record(
            {
              ...analyzed,
              mailboxId: row.mailbox_id,
              messageId: metadata.messageId || "",
              fullInboxId: id,
              campaignId: row.campaign_id || "",
              enrichmentState: "skipped",
            },
            row.created || Date.now(),
          );
        } catch {
          diagnostic = null;
        }
      }
      return {
        ...this.item(row),
        ...metadata,
        diagnostic,
        locations: this.db
          .prepare(
            "SELECT folder,validity,uid FROM full_inbox_locations WHERE message_id=? ORDER BY folder",
          )
          .all(id),
        attachments: this.db
          .prepare(
            "SELECT id,name,type,length(data) size FROM full_inbox_attachments WHERE message_id=?",
          )
          .all(id),
      };
    }
    const sent = this.owner.message(id);
    if (sent?.direction === "out") {
      const extra = this.outgoing(id) || {};
      const rendered = this.owner.rendered(sent);
      return {
        ...this.sentItem(sent),
        to: extra.to || [sent.recipient],
        cc: extra.cc || [],
        bcc: extra.bcc || [],
        replyTo: [],
        references: extra.references || [],
        messageId: sent.message_id,
        text: rendered.text,
        html: rendered.html,
        locations: [],
        attachments: (extra.attachments || []).map((v, i) => ({
          id: `${id}:${i}`,
          name: v.name,
          type: v.type,
          size: v.data.length,
        })),
        sentCopyError: extra.sentCopyError || null,
        deliveryWarning: extra.deliveryWarning || null,
        diagnostic: this.owner.diagnostics?.forLocalMessage?.(id) || null,
      };
    }
    return null;
  }
  // Build one lightweight index for both the chat list and detail. Message bodies
  // and files are fetched only when opening a conversation or searching its text.
  chatIndex() {
    const revision = this.db
      .prepare(
        "SELECT total_changes() changes, data_version version FROM pragma_data_version",
      )
      .get();
    if (
      this.cachedChats?.changes === revision.changes &&
      this.cachedChats.version === revision.version
    )
      return this.cachedChats;
    const rows = this.db
      .prepare(
        `WITH mail AS (
      SELECT f.id,f.mailbox_id,f.created,f.sender contact,f.subject,'in' direction,f.read,f.kind,f.campaign_id,m.lead_id,f.legacy_id,
        coalesce(nullif(json_extract(f.metadata,'$.messageId'),''),m.message_id) rfc,
        json_extract(f.metadata,'$.references') refs,json_extract(f.metadata,'$.inReplyTo') parent,m.parent legacy_parent,NULL explicit_parent,
        json_extract(f.metadata,'$.type') mail_type
        FROM full_inbox_messages f LEFT JOIN messages m ON m.id=f.legacy_id
      UNION ALL
      SELECT m.id,m.mailbox_id,m.created,m.recipient,m.subject,'out',1,m.kind,m.campaign_id,m.lead_id,NULL,m.message_id,
        json_extract(o.metadata,'$.references'),json_extract(o.metadata,'$.inReplyTo'),m.parent,json_extract(o.metadata,'$.replyToId'),NULL
        FROM messages m LEFT JOIN full_inbox_outgoing o ON o.message_id=m.id WHERE m.direction='out' AND m.status NOT IN ('scheduled','schedule_cancelled'))
      SELECT mail.*,n.updated note_updated,t.status legacy_label,s.status chat_label,s.updated label_time FROM mail
      LEFT JOIN conversation_notes n ON n.conversation_key=mail.id LEFT JOIN full_inbox_chat_labels s ON s.message_id=mail.id LEFT JOIN thread_status t ON t.lead_id=mail.lead_id ORDER BY created,id`,
      )
      .all();
    const owners = new Map(),
      missing = new Map(),
      leads = new Map();
    const parents = new Map(rows.map((r) => [r.id, r.id]));
    const root = (id) => {
      while (parents.get(id) !== id) {
        const next = parents.get(id);
        parents.set(id, parents.get(next));
        id = next;
      }
      return id;
    };
    const join = (a, b) => parents.set(root(a), root(b));
    const tokens = (value) =>
      String(value || "").match(/<[^<>\s]+>/g) || (value ? [value] : []);
    for (const r of rows) {
      for (const token of new Set([
        ...tokens(r.rfc),
        "local:" + r.id,
        ...(r.legacy_id ? ["local:" + r.legacy_id] : []),
      ])) {
        const key = r.mailbox_id + "|" + token;
        owners.set(key, owners.has(key) ? null : r.id);
      }
      if (r.lead_id) {
        if (leads.has(r.lead_id)) join(r.id, leads.get(r.lead_id));
        else leads.set(r.lead_id, r.id);
      }
    }
    for (const r of rows) {
      if (parents.has(r.explicit_parent)) join(r.id, r.explicit_parent);
      const refs = [
        ...parse(r.refs, []).flatMap(tokens),
        ...tokens(r.parent),
        ...tokens(r.legacy_parent),
      ];
      if (r.legacy_parent) refs.push("local:" + r.legacy_parent);
      for (const ref of refs) {
        const key = r.mailbox_id + "|" + ref;
        if (owners.get(key)) join(r.id, owners.get(key));
        else if (!owners.has(key)) {
          if (missing.has(key)) join(r.id, missing.get(key));
          else missing.set(key, r.id);
        }
      }
    }
    const threads = new Map(),
      byId = new Map();
    for (const row of rows) {
      const key = root(row.id);
      if (!threads.has(key)) threads.set(key, []);
      const group = threads.get(key);
      group.push(row);
      byId.set(row.id, group);
    }
    this.cachedChats = { ...revision, threads, byId };
    return this.cachedChats;
  }
  chatSummary(rows) {
    const incoming = rows.filter((r) => r.direction === "in"),
      last = rows.at(-1);
    const campaign = rows.find((r) => r.campaign_id);
    const explicit = rows.reduce(
      (best, r) =>
        r.chat_label && (!best || r.label_time >= best.label_time) ? r : best,
      null,
    );
    const peer = (incoming.at(-1) || last).contact || "";
    const contact = (peer.match(/<([^<>]+)>/)?.[1] || peer).trim();
    const automatic = incoming.some(
      (r) => r.kind === "auto" || r.mail_type === "auto",
    );
    const legacy = rows.find((r) => r.legacy_label)?.legacy_label;
    const unreadCount = incoming.reduce(
      (count, row) => count + (row.read ? 0 : 1),
      0,
    );
    return {
      id: (incoming.at(-1) || last).id,
      previewMessageId: last.id,
      participant: peer,
      contact,
      subject: last.subject,
      created: last.created,
      campaignId: campaign?.campaign_id || "",
      status: explicit?.chat_label || legacy || (automatic ? "auto" : "new"),
      unreadCount,
      read: unreadCount === 0,
      bucket:
        campaign &&
        incoming.some(
          (r) =>
            !["bounce", "warmup"].includes(r.kind) && r.mail_type !== "bounce",
        )
          ? "answers"
          : "other",
    };
  }
  chats(filters = {}) {
    const counts = { answers: 0, other: 0 },
      results = [];
    const needle = searchNeedle(filters.search);
    const matches = needle
      ? new Set(
          this.db
            .prepare(
              `SELECT id FROM full_inbox_messages WHERE instr(chat_lower(search_text),?)>0 UNION ALL SELECT id FROM messages WHERE direction='out' AND instr(chat_lower(body||char(10)||subject||char(10)||recipient),?)>0`,
            )
            .all(needle, needle)
            .map((r) => r.id),
        )
      : null;
    const boxes = String(filters.chatMailbox || "")
      .split(",")
      .filter(Boolean);
    const campaigns = String(filters.chatCampaign || "")
      .split(",")
      .filter(Boolean);
    const statuses = String(filters.status || "")
      .split(",")
      .filter(Boolean);
    for (const thread of this.chatIndex().threads.values()) {
      const rows = filters.mailboxId
        ? thread.filter((r) => r.mailbox_id === filters.mailboxId)
        : thread;
      if (!rows.some((r) => r.direction === "in")) continue;
      const chat = this.chatSummary(rows);
      chat.hasNote = thread.some((r) => r.note_updated != null);
      if (!chat.read) counts[chat.bucket]++;
      if (
        (boxes.length && !rows.some((r) => boxes.includes(r.mailbox_id))) ||
        (campaigns.length && !campaigns.includes(chat.campaignId)) ||
        (filters.unread === "1" && chat.read) ||
        (statuses.length && !statuses.includes(chat.status)) ||
        (matches && !rows.some((r) => matches.has(r.id)))
      )
        continue;
      if (
        filters.view === "all" ||
        chat.bucket === (filters.view === "other" ? "other" : "answers")
      )
        results.push(chat);
    }
    results.sort((a, b) => b.created - a.created || b.id.localeCompare(a.id));
    const pageSize = Math.min(
      100,
      Math.max(1, Math.trunc(Number(filters.pageSize)) || 50),
    );
    const page = Math.min(
      Math.max(1, Math.ceil(results.length / pageSize)),
      Math.max(1, Math.trunc(Number(filters.page)) || 1),
    );
    return {
      items: this.withMailPreviews(
        results.slice((page - 1) * pageSize, page * pageSize),
      ),
      total: results.length,
      page,
      pageSize,
      counts,
    };
  }
  withMailPreviews(items) {
    if (!items.length) return items;
    const ids = json(items.map((item) => item.previewMessageId || item.id));
    const rows = this.db
      .prepare(
        `
      WITH page AS (SELECT value AS id FROM json_each(?))
      SELECT f.id, substr(json_extract(f.metadata,'$.text'),1,512) AS text,
        CASE WHEN trim(coalesce(json_extract(f.metadata,'$.text'),''))=''
          THEN substr(json_extract(f.metadata,'$.html'),1,2048) END AS html,
        (SELECT json_group_array(name) FROM full_inbox_attachments WHERE message_id=f.id) AS files
      FROM full_inbox_messages f JOIN page ON page.id=f.id
      UNION ALL
      SELECT m.id, CASE WHEN m.format='plain' THEN substr(m.body,1,512) END,
        CASE WHEN m.format!='plain' THEN substr(m.body,1,2048) END,
        CASE WHEN o.attachment_count>0 THEN
          (SELECT json_group_array(json_extract(value,'$.name')) FROM json_each(o.metadata,'$.attachments')) END
      FROM messages m JOIN page ON page.id=m.id
      LEFT JOIN full_inbox_outgoing o ON o.message_id=m.id WHERE m.direction='out'
    `,
      )
      .all(ids);
    const previews = new Map(
      rows.map((row) => [
        row.id,
        {
          snippet: (row.text?.trim() || (row.html ? convert(row.html) : ""))
            .replace(/\s+/g, " ")
            .slice(0, 180),
          fileNames: parse(row.files, []),
        },
      ]),
    );
    return items.map((item) => ({
      ...item,
      ...previews.get(item.previewMessageId || item.id),
    }));
  }
  saveNote(id, value) {
    requireValue(
      typeof value === "string" && value.trim().length <= 4000,
      "Заметка должна быть строкой до 4000 символов",
    );
    const note = value.trim();
    return this.owner.transaction(() => {
      const rows = this.chatIndex().byId.get(id);
      if (!rows) return null;
      // Any message can open a thread. Consolidate notes when threads merge.
      this.db
        .prepare(
          "DELETE FROM conversation_notes WHERE conversation_key IN (SELECT value FROM json_each(?))",
        )
        .run(json(rows.map((r) => r.id)));
      const updated = note ? Date.now() : null;
      if (note)
        this.db
          .prepare("INSERT INTO conversation_notes VALUES(?,?,?)")
          .run(id, note, updated);
      return { ok: true, note, updated };
    });
  }
  changeChat(id, action, status, { fromTelegram = false } = {}) {
    const rows = this.chatIndex().byId.get(id);
    requireValue(rows, "Переписка не найдена");
    const chat = this.chatSummary(rows);
    if (action === "block") {
      this.owner.transaction(() => this.owner.suppress(chat.contact, "inbox"));
      return { blocked: true };
    }
    requireValue(
      action === "status" && chatStatuses.includes(status),
      "Неизвестный статус диалога",
    );
    this.owner.transaction(() => {
      this.db
        .prepare(
          "INSERT INTO full_inbox_chat_labels VALUES(?,?,?) ON CONFLICT(message_id) DO UPDATE SET status=excluded.status,updated=excluded.updated",
        )
        .run(id, status, Date.now());
      const lead = rows.find((r) => r.lead_id);
      if (lead) this.owner.label(lead.lead_id, status);
      if (chat.status !== status)
        this.owner.notify(
          ["interested", "call"].includes(status) ? "warm_lead" : "chat_status",
          {
            mailboxId: rows.find((r) => r.id === id).mailbox_id,
            conversationKey: id,
            email: chat.contact,
            subject: chat.subject,
            campaignId: chat.campaignId,
            status,
          },
          Date.now(),
          { skip: fromTelegram, threadIds: rows.map((r) => r.id) },
        );
    });
    return { status };
  }
  noteFields(thread) {
    const saved = this.db
      .prepare(
        "SELECT note,updated FROM conversation_notes WHERE conversation_key IN (SELECT value FROM json_each(?)) ORDER BY updated DESC LIMIT 1",
      )
      .get(json(thread.map((r) => r.id)));
    return { note: saved?.note ?? "", noteUpdated: saved?.updated ?? null };
  }
  conversation(id, mailboxId = "") {
    const thread = this.chatIndex().byId.get(id);
    if (!thread) return null;
    const rows = mailboxId
      ? thread.filter((r) => r.mailbox_id === mailboxId)
      : thread;
    const selected = rows.find((r) => r.id === id);
    if (!selected) return null;
    const chat = this.chatSummary(rows);
    const blocked = !!this.owner.checkSuppression(chat.contact.toLowerCase());
    return {
      ...this.noteFields(thread),
      selectedId: id,
      mailboxId: selected.mailbox_id,
      chat: { ...chat, blocked },
      items: rows.map((r) => this.get(r.id)),
      replyDrafts: this.db
        .prepare(
          "SELECT * FROM full_inbox_drafts WHERE json_extract(input,'$.replyToId') IN (SELECT value FROM json_each(?)) ORDER BY updated DESC, id",
        )
        .all(json(rows.map((row) => row.id)))
        .map((row) => this.draftItem(row)),
    };
  }
  sentItem(row) {
    const mailbox = this.owner.mailbox(row.mailbox_id);
    // Recompute on read so changing the limit immediately clears the warning.
    const limit =
      row.status === "scheduled" && mailbox
        ? this.owner.dispatch.dailyLimit(mailbox)
        : null;
    const extra = this.db
      .prepare(
        "SELECT attachment_count,sent_copy_error FROM full_inbox_outgoing WHERE message_id=?",
      )
      .get(row.id);
    const flags = this.db
      .prepare(
        "SELECT read,starred FROM full_inbox_local_flags WHERE message_id=?",
      )
      .get(row.id);
    return {
      id: row.id,
      mailboxId: row.mailbox_id,
      mailboxEmail: mailbox?.email || "",
      from: mailbox?.email || "",
      subject: row.subject,
      created: row.created,
      folders: row.status === "scheduled" ? [] : ["Sent"],
      ...(row.status === "scheduled"
        ? { participant: row.recipient, scheduledAt: row.created }
        : {}),
      kind: row.kind,
      campaignId: row.campaign_id || null,
      read: flags ? !!flags.read : true,
      starred: !!flags?.starred,
      direction: "out",
      status: row.status,
      attachments: extra?.attachment_count || 0,
      error:
        limit !== null && row.quota_units > limit
          ? `Число получателей (${row.quota_units}) превышает суточный лимит ящика (${limit}). Увеличьте лимит или верните письмо в черновики и сократите список получателей.`
          : row.error,
      sentCopyError: extra?.sent_copy_error || null,
    };
  }
  list(filters = {}) {
    const page = Math.max(
        1,
        Math.min(1000000, Math.floor(Number(filters.page) || 1)),
      ),
      pageSize = Math.max(
        1,
        Math.min(100, Math.floor(Number(filters.pageSize) || 50)),
      );
    const warnings = [];
    const mailboxes = this.db
      .prepare("SELECT email,cursor FROM mailboxes WHERE ?='' OR id=?")
      .all(filters.mailboxId || "", filters.mailboxId || "");
    for (const mailbox of mailboxes) {
      const cursor = parse(mailbox.cursor);
      for (const error of cursor.errors || [])
        warnings.push(typeof error === "string" ? error : json(error));
      if (cursor.since)
        warnings.push(
          `Сбор почты ${mailbox.email} начат ${new Date(cursor.since).toISOString()}; более ранние письма не загружаются.`,
        );
    }
    if (filters.view === "drafts") {
      let items = this.drafts().filter(
        (v) => !filters.mailboxId || v.mailboxId === filters.mailboxId,
      );
      if (filters.search)
        items = items.filter((v) =>
          [v.subject, v.body]
            .join("\n")
            .toLowerCase()
            .includes(String(filters.search).toLowerCase()),
        );
      return {
        items: items
          .slice((page - 1) * pageSize, page * pageSize)
          .map((draft) => ({
            ...draft,
            snippet: (draft.format === "plain"
              ? draft.body
              : convert(draft.body)
            )
              .replace(/\s+/g, " ")
              .slice(0, 180),
          })),
        total: items.length,
        page,
        pageSize,
        folders: [],
        warnings,
      };
    }
    const scheduled = filters.view === "scheduled";
    const sent = filters.view === "sent" || scheduled;
    const clauses = [],
      values = [];
    if (filters.mailboxId) {
      clauses.push("mailbox_id=?");
      values.push(filters.mailboxId);
    }
    if (filters.campaign) {
      clauses.push("campaign_id=?");
      values.push(filters.campaign);
    }
    if (filters.kind) {
      if (!sent && filters.kind === "campaign")
        clauses.push("campaign_id IS NOT NULL");
      else if (!sent && filters.kind === "bounce")
        clauses.push(
          "kind!='warmup' AND (kind='bounce' OR json_extract(metadata,'$.type')='bounce')",
        );
      else {
        clauses.push("kind=?");
        values.push(filters.kind);
      }
    }
    const needle = searchNeedle(filters.search);
    if (needle) {
      clauses.push(
        sent
          ? "instr(chat_lower(subject || char(10) || body || char(10) || recipient),?)>0"
          : "instr(chat_lower(search_text),?)>0",
      );
      values.push(needle);
    }
    if (sent)
      clauses.push(
        "direction='out'",
        scheduled
          ? "status='scheduled'"
          : "status NOT IN ('scheduled','schedule_cancelled')",
      );
    else if (filters.folder) {
      clauses.push(
        "(EXISTS(SELECT 1 FROM full_inbox_locations l WHERE l.message_id=full_inbox_messages.id AND l.folder=?) OR EXISTS(SELECT 1 FROM json_each(metadata,'$.localFolders') WHERE value=?))",
      );
      values.push(filters.folder, filters.folder);
    }
    const table = sent ? "messages" : "full_inbox_messages",
      where = clauses.length ? ` WHERE ${clauses.join(" AND ")}` : "";
    const total = this.db
      .prepare(`SELECT count(*) n FROM ${table}${where}`)
      .get(...values).n;
    const items = this.db
      .prepare(
        `SELECT * FROM ${table}${where} ORDER BY created ${scheduled ? "ASC" : "DESC"},id DESC LIMIT ? OFFSET ?`,
      )
      .all(...values, pageSize, (page - 1) * pageSize)
      .map((row) => (sent ? this.sentItem(row) : this.item(row)));
    const folders = this.db
      .prepare(
        `SELECT DISTINCT folder FROM full_inbox_locations${filters.mailboxId ? " WHERE mailbox_id=?" : ""}
         UNION SELECT value folder FROM full_inbox_messages,json_each(metadata,'$.localFolders')${filters.mailboxId ? " WHERE mailbox_id=?" : ""} ORDER BY folder`,
      )
      .all(...(filters.mailboxId ? [filters.mailboxId, filters.mailboxId] : []))
      .map((v) => v.folder);
    return {
      items: this.withMailPreviews(items),
      total,
      page,
      pageSize,
      folders,
      warnings,
    };
  }
  validateInput(input, sending = false) {
    requireValue(input && typeof input === "object", "Некорректное письмо");
    const mailbox = this.owner.mailbox(input.mailboxId);
    requireValue(mailbox, "Выберите ящик отправителя");
    const recipients = (values) => {
      requireValue(
        values === undefined || Array.isArray(values),
        "Получатели должны быть списком",
      );
      const addresses = (values || []).map((v) => header(v, 320));
      return [
        ...new Set(
          !sending && input.replyToId
            ? addresses
            : addresses.map((v) => email(v)),
        ),
      ];
    };
    const to = recipients(input.to),
      cc = recipients(input.cc),
      bcc = recipients(input.bcc);
    const reply = input.replyToId ? this.get(input.replyToId) : null;
    if (reply && input.to === undefined)
      to.push(
        ...recipients(
          reply.direction === "out"
            ? reply.to
            : reply.replyTo.length
              ? reply.replyTo
              : [reply.from],
        ),
      );
    if (reply && input.replyAll && input.cc === undefined) {
      const own = new Set([
        mailbox.email.toLowerCase(),
        reply.mailboxEmail?.toLowerCase(),
      ]);
      for (const address of recipients([...reply.to, ...reply.cc]))
        if (!own.has(address) && !to.includes(address) && !cc.includes(address))
          cc.push(address);
    }
    requireValue(
      to.length + cc.length + bcc.length <= 100 &&
        (!sending || to.length + cc.length + bcc.length > 0),
      "Укажите получателей (максимум 100)",
    );
    let body = String(input.body || "");
    requireValue(
      body.length <= 200000,
      "Текст письма: максимум 200000 символов",
    );
    let files = attachments(input.attachments, true);
    const uploadedCount = files.length;
    let forwardAttachmentIds;
    if (input.forwardId) {
      const source = this.get(input.forwardId);
      requireValue(source, "Исходное письмо не найдено");
      if (input.includeOriginal === true) {
        if (sending) {
          const text =
            source.text || convert(source.html || "", { wordwrap: false });
          const quote = `---------- Пересылаемое письмо ----------\nОт: ${source.from}\nТема: ${source.subject}\n\n${text}`;
          const original =
            input.format === "markdown"
              ? `<pre>${escapeHTML(quote)}</pre>`
              : quote;
          body = body.trim() ? body + "\n\n" + original : original;
        }
      } else if (!body)
        body = `---------- Forwarded message ----------\nFrom: ${source.from}\nSubject: ${source.subject}\n\n${source.text || ""}`;
      requireValue(
        body.length <= 200000,
        "Текст письма: максимум 200000 символов",
      );
      if (input.forwardAttachmentIds !== undefined) {
        requireValue(
          Array.isArray(input.forwardAttachmentIds) &&
            input.forwardAttachmentIds.every((id) =>
              source.attachments.some((file) => file.id === id),
            ),
          "Вложение исходного письма не найдено",
        );
        forwardAttachmentIds = [...new Set(input.forwardAttachmentIds)];
      }
      const originals = (source.attachments || [])
        .filter(
          (file) =>
            !forwardAttachmentIds || forwardAttachmentIds.includes(file.id),
        )
        .map((v) => this.attachment(v.id))
        .filter(Boolean);
      for (const original of originals)
        if (
          !files.some(
            (v) => v.name === original.name && v.data.equals(original.data),
          )
        )
          files.push(original);
      files = attachments(files);
      if (!sending && forwardAttachmentIds)
        files = files.slice(0, uploadedCount);
    }
    const value = {
      mailboxId: mailbox.id,
      to,
      cc,
      bcc,
      subject: header(input.subject, 1000),
      body,
      format: contentFormat(input.format || "plain"),
      attachments: files.map((v) => ({
        ...v,
        data: v.data.toString("base64"),
      })),
      replyToId: input.replyToId || null,
      forwardId: input.forwardId || null,
      ...(input.forwardId && input.includeOriginal === true && !sending
        ? { includeOriginal: true }
        : {}),
      ...(forwardAttachmentIds ? { forwardAttachmentIds } : {}),
      replyAll: !!input.replyAll,
      ...(!sending && Number.isSafeInteger(input.scheduledAt)
        ? { scheduledAt: input.scheduledAt }
        : {}),
    };
    for (const id of [value.replyToId, value.forwardId].filter(Boolean))
      requireValue(this.get(id), "Исходное письмо не найдено");
    return value;
  }
  saveDraft(input) {
    const value = this.validateInput(input);
    if (input.createId)
      requireValue(
        /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(input.createId),
        "Некорректный идентификатор черновика",
      );
    const id = input.id || input.draftId || input.createId || randomUUID(),
      now = Date.now();
    if (input.id || input.draftId)
      requireValue(
        this.db.prepare("SELECT id FROM full_inbox_drafts WHERE id=?").get(id),
        "Черновик не найден",
      );
    this.db
      .prepare(
        "INSERT INTO full_inbox_drafts VALUES(?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET mailbox_id=excluded.mailbox_id,input=excluded.input,updated=excluded.updated",
      )
      .run(id, value.mailboxId, json(value), now, now);
    return this.draftItem(
      this.db.prepare("SELECT * FROM full_inbox_drafts WHERE id=?").get(id),
    );
  }
  draftItem(v) {
    return {
      ...parse(v.input),
      id: v.id,
      created: v.created,
      updated: v.updated,
      direction: "out",
      status: "draft",
      kind: "mail",
      folders: ["Drafts"],
      mailboxEmail: this.owner.mailbox(v.mailbox_id)?.email || "",
    };
  }
  drafts() {
    return this.db
      .prepare("SELECT * FROM full_inbox_drafts ORDER BY updated DESC")
      .all()
      .map((row) => this.draftItem(row));
  }
  deleteDraft(id) {
    return (
      this.db.prepare("DELETE FROM full_inbox_drafts WHERE id=?").run(id)
        .changes > 0
    );
  }
  outgoingContent(mailbox, value) {
    return {
      body: value.body,
      format: value.format,
      signature:
        mailbox.signatureEnabled !== false
          ? render(mailbox.signature || "", {}, mailbox)
          : "",
      signature_format: mailbox.signatureFormat || "plain",
    };
  }
  reserveOutgoing(input, now = Date.now()) {
    const requestId = header(input.requestId, 200);
    requireValue(requestId, "requestId обязателен");
    return this.owner.transaction(() => {
      const existing = this.db
        .prepare(
          "SELECT message_id FROM full_inbox_outgoing WHERE request_id=?",
        )
        .get(requestId);
      if (existing)
        return {
          ...this.owner.message(existing.message_id),
          reservationFresh: false,
        };
      const value = this.validateInput(input, true);
      for (const addr of [...value.to, ...value.cc, ...value.bcc]) {
        const block = this.owner.checkSuppression(addr);
        requireValue(!block, "Получатель в стоп-листе: " + block?.entry);
      }
      const scheduledAt = input.scheduledAt;
      const scheduled = scheduledAt != null;
      if (scheduled)
        requireValue(
          Number.isSafeInteger(scheduledAt) &&
            scheduledAt > now &&
            scheduledAt <= 8640000000000000,
          "Выберите дату и время в будущем",
        );
      const mailbox = this.owner.mailbox(value.mailboxId);
      requireValue(
        mailbox.enabled && mailbox.verified && !mailbox.detached,
        "Подключите и проверьте ящик отправителя",
      );
      const units = value.to.length + value.cc.length + value.bcc.length;
      const budget = this.owner.dispatch.budget(value.mailboxId, now, 1, units);
      const budgetError =
        budget.reason === "SPAM_RBL_BLOCK"
          ? "Отправка с ящика приостановлена: IP в чёрном списке. Проверьте вкладку «Доставляемость»."
          : budget.reason === "POLICY_BLOCK"
            ? "Отправка с ящика приостановлена из-за спам-блокировки. Проверьте вкладку «Доставляемость»."
            : budget.reason === "AUTH_REQUIRED"
              ? "Требуется повторная проверка SMTP-авторизации ящика."
              : budget.reason === "RATE_LIMIT"
                ? "Временная пауза из-за ограничения скорости почтового провайдера."
                : "Лимит или интервал отправки ящика исчерпан";
      requireValue(
        scheduled
          ? units <= budget.limit &&
              !["SPAM_RBL_BLOCK", "POLICY_BLOCK", "AUTH_REQUIRED"].includes(
                budget.reason,
              )
          : budget.available,
        budgetError,
      );
      if (input.draftId)
        requireValue(
          this.db
            .prepare("SELECT id FROM full_inbox_drafts WHERE id=?")
            .get(input.draftId),
          "Черновик не найден",
        );
      const parent = value.replyToId ? this.get(value.replyToId) : null;
      const messageId =
        parent?.messageId && !/[\r\n\0]/.test(parent.messageId)
          ? parent.messageId
          : null;
      const references = (parent?.references || [])
        .filter((v) => typeof v === "string" && !/[\r\n\0]/.test(v))
        .slice(-50);
      if (messageId) references.push(messageId);
      const content = this.outgoingContent(mailbox, value);
      this.owner.rendered(content);
      const row = this.owner.insertMessage(
        {
          ...content,
          mailbox_id: mailbox.id,
          kind: "mail",
          recipient: [...value.to, ...value.cc, ...value.bcc].join(", "),
          subject: value.subject,
          parent: messageId,
        },
        scheduled ? scheduledAt : now,
      );
      this.db
        .prepare("UPDATE messages SET quota_units=?,status=? WHERE id=?")
        .run(units, scheduled ? "scheduled" : "sending", row.id);
      this.db
        .prepare(
          "INSERT INTO full_inbox_outgoing(message_id,request_id,metadata,attachment_count) VALUES(?,?,?,?)",
        )
        .run(
          row.id,
          requestId,
          json({ ...value, inReplyTo: messageId, references }),
          value.attachments.length,
        );
      if (input.draftId) this.deleteDraft(input.draftId);
      return { ...this.owner.message(row.id), reservationFresh: true };
    });
  }
  claimScheduled(now) {
    return this.owner.transaction(() => {
      // Keep due order among letters that fit each mailbox's current budget.
      const budgets = new Map();
      const due = this.db
        .prepare(
          `SELECT id,mailbox_id,quota_units,recipient FROM messages
           WHERE status='scheduled' AND created<=? ORDER BY created,id`,
        )
        .iterate(now);
      for (const row of due) {
        if (
          row.recipient
            .split(",")
            .some((addr) => this.owner.checkSuppression(addr))
        ) {
          this.db
            .prepare(
              "UPDATE messages SET status='schedule_cancelled',error='Получатель в стоп-листе' WHERE id=? AND status='scheduled'",
            )
            .run(row.id);
          continue;
        }
        if (!budgets.has(row.mailbox_id))
          budgets.set(
            row.mailbox_id,
            this.owner.dispatch.budget(row.mailbox_id, now),
          );
        const budget = budgets.get(row.mailbox_id);
        if (!budget.available || row.quota_units > budget.remaining) continue;
        const claimed = this.db
          .prepare(
            "UPDATE messages SET status='sending',created=? WHERE id=? AND status='scheduled'",
          )
          .run(now, row.id);
        if (claimed.changes) return this.owner.message(row.id);
      }
      return null;
    });
  }
  cancelScheduled(id) {
    return this.owner.transaction(() => {
      const changed = this.db
        .prepare(
          "UPDATE messages SET status='schedule_cancelled' WHERE id=? AND status='scheduled'",
        )
        .run(id);
      requireValue(
        changed.changes,
        "Письмо уже вышло из очереди. Обновите список.",
      );
      const row = this.db
        .prepare("SELECT metadata FROM full_inbox_outgoing WHERE message_id=?")
        .get(id);
      // Forwarded text and files are already included in this frozen envelope.
      const draft = { ...parse(row.metadata), forwardId: null };
      delete draft.forwardAttachmentIds;
      const draftId = randomUUID(),
        now = Date.now();
      this.db
        .prepare("INSERT INTO full_inbox_drafts VALUES(?,?,?,?,?)")
        .run(draftId, draft.mailboxId, json(draft), now, now);
      return { draftId };
    });
  }
  outgoing(messageId) {
    const row = this.db
      .prepare("SELECT * FROM full_inbox_outgoing WHERE message_id=?")
      .get(messageId);
    if (!row) return null;
    const value = parse(row.metadata);
    return {
      ...value,
      attachments: value.attachments.map((v) => ({
        ...v,
        data: Buffer.from(v.data, "base64"),
      })),
      sentCopyError: row.sent_copy_error || null,
      sentCopyRecorded: !!row.sent_copy_recorded,
    };
  }
  recordSentCopy(messageId, error) {
    this.db
      .prepare(
        "UPDATE full_inbox_outgoing SET sent_copy_error=?,sent_copy_recorded=1 WHERE message_id=? AND sent_copy_recorded=0",
      )
      .run(
        error ? String(error.message || error).slice(0, 2000) : "",
        messageId,
      );
  }
  recordDeliveryWarning(messageId, warning) {
    this.db
      .prepare(
        "UPDATE full_inbox_outgoing SET metadata=json_set(metadata,'$.deliveryWarning',?) WHERE message_id=?",
      )
      .run(String(warning || "").slice(0, 2000), messageId);
  }
}

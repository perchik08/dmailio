import { randomUUID } from "node:crypto";

const EXCERPT_TTL_MS = 14 * 24 * 60 * 60 * 1000;
const PRUNE_INTERVAL_MS = 60 * 60 * 1000;

const parseJson = (raw, fallback) => {
  try {
    return raw ? JSON.parse(raw) : fallback;
  } catch {
    return fallback;
  }
};

export class DiagnosticsStore {
  constructor(owner) {
    this.owner = owner;
    this.db = owner.db;
    this.lastPrunedAt = 0;
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS delivery_diagnostics(
        id TEXT PRIMARY KEY,
        mailbox_id TEXT NOT NULL REFERENCES mailboxes(id),
        observer_mailbox TEXT NOT NULL DEFAULT '',
        message_id TEXT NOT NULL DEFAULT '',
        local_message_id TEXT NOT NULL DEFAULT '',
        full_inbox_id TEXT NOT NULL DEFAULT '',
        campaign_id TEXT NOT NULL DEFAULT '',
        lead_id TEXT NOT NULL DEFAULT '',
        source TEXT NOT NULL,
        category TEXT NOT NULL,
        severity TEXT NOT NULL,
        confidence TEXT NOT NULL,
        provider TEXT NOT NULL DEFAULT 'other',
        smtp_code TEXT NOT NULL DEFAULT '',
        enhanced_status TEXT NOT NULL DEFAULT '',
        rbl_name TEXT NOT NULL DEFAULT '',
        sender_ip TEXT NOT NULL DEFAULT '',
        remote_mta TEXT NOT NULL DEFAULT '',
        recipient TEXT NOT NULL DEFAULT '',
        suppressed_lead INTEGER NOT NULL DEFAULT 0,
        summary_ru TEXT NOT NULL,
        findings_json TEXT NOT NULL,
        meta_json TEXT NOT NULL DEFAULT '{}',
        raw_excerpt TEXT NOT NULL DEFAULT '',
        enrichment_state TEXT NOT NULL DEFAULT 'skipped',
        resolved_at INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_diag_mailbox_time
        ON delivery_diagnostics(mailbox_id, created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_diag_message
        ON delivery_diagnostics(message_id);
      CREATE INDEX IF NOT EXISTS idx_diag_full_inbox
        ON delivery_diagnostics(full_inbox_id);
      CREATE INDEX IF NOT EXISTS idx_diag_enrichment
        ON delivery_diagnostics(enrichment_state, created_at);
      CREATE INDEX IF NOT EXISTS idx_diag_recipient_time
        ON delivery_diagnostics(lower(recipient), created_at DESC);
      CREATE TABLE IF NOT EXISTS dns_reputation_cache(
        cache_key TEXT PRIMARY KEY,
        result_json TEXT NOT NULL,
        checked_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL
      );
    `);
  }

  hydrate(row) {
    if (!row) return null;
    const meta = parseJson(row.meta_json, {});
    return {
      id: row.id,
      mailboxId: row.mailbox_id,
      observerMailbox: row.observer_mailbox || "",
      messageId: row.message_id || "",
      localMessageId: row.local_message_id || "",
      fullInboxId: row.full_inbox_id || "",
      campaignId: row.campaign_id || "",
      leadId: row.lead_id || "",
      source: row.source,
      category: row.category,
      severity: row.severity,
      confidence: row.confidence,
      provider: row.provider || "other",
      smtpCode: row.smtp_code || "",
      enhancedStatus: row.enhanced_status || "",
      rblName: row.rbl_name || "",
      senderIp: row.sender_ip || "",
      remoteMta: row.remote_mta || "",
      recipient: row.recipient || "",
      suppressedLead: Boolean(row.suppressed_lead),
      summaryRu: row.summary_ru,
      findings: parseJson(row.findings_json, []),
      authSummary: meta.authSummary || null,
      dns: meta.dns || null,
      enrichmentHints: meta.enrichmentHints || null,
      rawExcerpt: row.raw_excerpt || "",
      enrichmentState: row.enrichment_state,
      resolvedAt: row.resolved_at || 0,
      createdAt: row.created_at,
    };
  }

  record(input, now = Date.now()) {
    if (!input?.mailboxId) return null;
    // Deduplicate repeated sync observations for the same message/source
    if (input.fullInboxId) {
      const existing = this.db
        .prepare(
          "SELECT * FROM delivery_diagnostics WHERE mailbox_id=? AND full_inbox_id=? AND source=?",
        )
        .get(input.mailboxId, input.fullInboxId, input.source);
      if (existing) return this.hydrate(existing);
    } else if (input.messageId && input.source === "warmup_spam") {
      const existing = this.db
        .prepare(
          "SELECT * FROM delivery_diagnostics WHERE mailbox_id=? AND message_id=? AND source='warmup_spam' AND observer_mailbox=?",
        )
        .get(input.mailboxId, input.messageId, input.observerMailbox || "");
      if (existing) return this.hydrate(existing);
    }

    const id = randomUUID();
    const suppressedLead =
      input.category === "hard_bounce" &&
      input.recipient &&
      this.owner.checkSuppression(input.recipient);
    const hints = input.enrichmentHints || {};
    const needsEnrichment =
      input.enrichmentState ||
      (input.category !== "hard_bounce" &&
      (hints.senderIp || hints.domain || hints.dkimSelector)
        ? "pending"
        : "skipped");

    const meta = {
      ...(input.authSummary ? { authSummary: input.authSummary } : {}),
      ...(input.dns ? { dns: input.dns } : {}),
      ...(hints.senderIp || hints.domain || hints.dkimSelector
        ? { enrichmentHints: hints }
        : {}),
    };

    this.db
      .prepare(
        `INSERT INTO delivery_diagnostics(
          id, mailbox_id, observer_mailbox, message_id, local_message_id, full_inbox_id,
          campaign_id, lead_id, source, category, severity, confidence, provider,
          smtp_code, enhanced_status, rbl_name, sender_ip, remote_mta, recipient,
          suppressed_lead, summary_ru, findings_json, meta_json, raw_excerpt,
          enrichment_state, resolved_at, created_at
        ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,0,?)`,
      )
      .run(
        id,
        input.mailboxId,
        String(input.observerMailbox || ""),
        String(input.messageId || "").slice(0, 998),
        String(input.localMessageId || ""),
        String(input.fullInboxId || ""),
        String(input.campaignId || ""),
        String(input.leadId || ""),
        String(input.source || "dsn_bounce"),
        String(input.category || "reputation_signal"),
        String(input.severity || "info"),
        String(input.confidence || "likely"),
        String(input.provider || "other"),
        String(input.smtpCode || "").slice(0, 16),
        String(input.enhancedStatus || "").slice(0, 32),
        String(input.rblName || "").slice(0, 100),
        String(input.senderIp || "").slice(0, 64),
        String(input.remoteMta || "").slice(0, 255),
        String(input.recipient || "").slice(0, 320),
        suppressedLead ? 1 : 0,
        String(input.summaryRu || "").slice(0, 1000),
        JSON.stringify(Array.isArray(input.findings) ? input.findings : []),
        JSON.stringify(meta),
        String(input.rawExcerpt || "").slice(0, 8192),
        needsEnrichment,
        now,
      );

    return this.get(id);
  }

  get(id) {
    const row = this.db
      .prepare("SELECT * FROM delivery_diagnostics WHERE id=?")
      .get(id);
    return this.hydrate(row);
  }

  forFullInboxMessage(fullInboxId) {
    if (!fullInboxId) return null;
    const row = this.db
      .prepare(
        "SELECT * FROM delivery_diagnostics WHERE full_inbox_id=? ORDER BY created_at DESC LIMIT 1",
      )
      .get(fullInboxId);
    return this.hydrate(row);
  }

  forLocalMessage(localMessageId) {
    if (!localMessageId) return null;
    const row = this.db
      .prepare(
        "SELECT * FROM delivery_diagnostics WHERE local_message_id=? ORDER BY created_at DESC LIMIT 1",
      )
      .get(localMessageId);
    return this.hydrate(row);
  }

  recentPolicyCount(mailboxId, since) {
    const row = this.db
      .prepare(
        `SELECT count(*) AS n FROM delivery_diagnostics
         WHERE mailbox_id=? AND source != 'inbox_junk'
           AND category IN ('rbl_block','policy_spam','auth_fail')
           AND resolved_at=0 AND created_at>=?`,
      )
      .get(mailboxId, since);
    return Number(row?.n || 0);
  }

  hasUnresolvedSpamBlock(mailboxId) {
    return Boolean(
      this.db
        .prepare(
          `SELECT 1 FROM delivery_diagnostics
           WHERE mailbox_id=? AND source != 'inbox_junk' AND resolved_at=0
             AND (severity='critical' OR category IN ('rbl_block','policy_spam','auth_fail'))
           LIMIT 1`,
        )
        .get(mailboxId),
    );
  }

  activeAlertsSummary(mailboxId, now = Date.now()) {
    const since7d = now - 7 * 86400000;
    const openRow = this.db
      .prepare(
        `SELECT
          coalesce(sum(severity='critical'), 0) AS critical,
          coalesce(sum(severity='warning'), 0) AS warning,
          coalesce(sum(category='rbl_block'), 0) AS rbl
        FROM delivery_diagnostics
        WHERE mailbox_id=? AND source != 'inbox_junk' AND resolved_at=0`,
      )
      .get(mailboxId);
    const windowRow = this.db
      .prepare(
        `SELECT
          coalesce(sum(source='warmup_spam'), 0) AS spamPlacements7d,
          coalesce(sum(category IN ('rbl_block','policy_spam','auth_fail')), 0) AS spamRejects7d,
          coalesce(sum(category='hard_bounce'), 0) AS hardBounces7d
        FROM delivery_diagnostics
        WHERE mailbox_id=? AND source != 'inbox_junk' AND created_at>=?`,
      )
      .get(mailboxId, since7d);
    const latestCritical = this.db
      .prepare(
        `SELECT id, category, rbl_name, sender_ip, provider, summary_ru, created_at
         FROM delivery_diagnostics
         WHERE mailbox_id=? AND source != 'inbox_junk' AND severity='critical' AND resolved_at=0
         ORDER BY created_at DESC LIMIT 1`,
      )
      .get(mailboxId);
    return {
      critical: Number(openRow?.critical || 0),
      warning: Number(openRow?.warning || 0),
      rbl: Number(openRow?.rbl || 0),
      spamPlacements7d: Number(windowRow?.spamPlacements7d || 0),
      spamRejects7d: Number(windowRow?.spamRejects7d || 0),
      hardBounces7d: Number(windowRow?.hardBounces7d || 0),
      latestCritical: latestCritical
        ? {
            id: latestCritical.id,
            category: latestCritical.category,
            rblName: latestCritical.rbl_name,
            senderIp: latestCritical.sender_ip,
            provider: latestCritical.provider,
            summaryRu: latestCritical.summary_ru,
            createdAt: latestCritical.created_at,
          }
        : null,
    };
  }

  forMailbox(mailboxId, { limit = 50, now = Date.now() } = {}) {
    const cap = Math.max(1, Math.min(200, Number(limit) || 50));
    const since30d = now - 30 * 86400000;
    const rows = this.db
      .prepare(
        `SELECT * FROM delivery_diagnostics
         WHERE mailbox_id=? AND source != 'inbox_junk' ORDER BY created_at DESC LIMIT ?`,
      )
      .all(mailboxId, cap)
      .map((r) => this.hydrate(r));

    const providerRows = this.db
      .prepare(
        `SELECT provider,
          count(*) AS total,
          coalesce(sum(category IN ('rbl_block','policy_spam','auth_fail')), 0) AS blocked,
          coalesce(sum(source='warmup_spam'), 0) AS spamFolder,
          coalesce(sum(category='hard_bounce'), 0) AS hardBounce,
          coalesce(sum(category='soft_bounce'), 0) AS softBounce
        FROM delivery_diagnostics
        WHERE mailbox_id=? AND source != 'inbox_junk' AND created_at>=?
        GROUP BY provider ORDER BY total DESC`,
      )
      .all(mailboxId, since30d);

    const policy = this.owner.dispatch.policy(mailboxId);
    const alerts = this.activeAlertsSummary(mailboxId, now);
    const { trackingSince } = this.db
      .prepare(
        "SELECT min(created_at) AS trackingSince FROM delivery_diagnostics WHERE mailbox_id=?",
      )
      .get(mailboxId);

    return {
      mailboxId,
      trackingSince,
      policy: {
        blocked: policy.blocked,
        pausedUntil: policy.pausedUntil,
        reason: policy.reason,
        checkedAt: policy.checkedAt,
      },
      alerts,
      providers: providerRows.map((p) => ({
        provider: p.provider,
        total: Number(p.total || 0),
        blocked: Number(p.blocked || 0),
        spamFolder: Number(p.spamFolder || 0),
        hardBounce: Number(p.hardBounce || 0),
        softBounce: Number(p.softBounce || 0),
      })),
      incidents: rows,
    };
  }

  resolveMailboxAlerts(mailboxId, now = Date.now()) {
    return this.owner.transaction(() => {
      this.db
        .prepare(
          "UPDATE delivery_diagnostics SET resolved_at=? WHERE mailbox_id=? AND source != 'inbox_junk' AND resolved_at=0",
        )
        .run(now, mailboxId);
      this.owner.dispatch.clearDiagnosticBlock(mailboxId, now);
      return this.forMailbox(mailboxId, { now });
    });
  }

  pendingEnrichments(limit = 5) {
    return this.db
      .prepare(
        `SELECT * FROM delivery_diagnostics
         WHERE enrichment_state='pending'
         ORDER BY created_at DESC LIMIT ?`,
      )
      .all(Math.max(1, Math.min(20, Number(limit) || 5)))
      .map((r) => this.hydrate(r));
  }

  applyEnrichment(id, merged) {
    const existing = this.db
      .prepare("SELECT meta_json FROM delivery_diagnostics WHERE id=?")
      .get(id);
    if (!existing) return null;
    const meta = parseJson(existing.meta_json, {});
    if (merged.dns) meta.dns = merged.dns;
    this.db
      .prepare(
        `UPDATE delivery_diagnostics
         SET findings_json=?, severity=?, rbl_name=?, category=?, summary_ru=coalesce(?,summary_ru), meta_json=?, enrichment_state='done'
         WHERE id=?`,
      )
      .run(
        JSON.stringify(merged.findings || []),
        merged.severity,
        merged.rblName || "",
        merged.category,
        merged.summaryRu?.slice(0, 1000) || null,
        JSON.stringify(meta),
        id,
      );
    return this.get(id);
  }

  markEnrichmentSkipped(id) {
    this.db
      .prepare(
        "UPDATE delivery_diagnostics SET enrichment_state='skipped' WHERE id=?",
      )
      .run(id);
  }

  getCache(key, now = Date.now()) {
    const row = this.db
      .prepare(
        "SELECT result_json, expires_at FROM dns_reputation_cache WHERE cache_key=?",
      )
      .get(key);
    if (!row || row.expires_at <= now) return null;
    const value = parseJson(row.result_json, null);
    return value ? { value, expiresAt: row.expires_at } : null;
  }

  setCache(key, value, now = Date.now(), ttlMs = 30 * 60 * 1000) {
    this.db
      .prepare(
        `INSERT INTO dns_reputation_cache(cache_key, result_json, checked_at, expires_at)
         VALUES(?,?,?,?)
         ON CONFLICT(cache_key) DO UPDATE SET
           result_json=excluded.result_json,
           checked_at=excluded.checked_at,
           expires_at=excluded.expires_at`,
      )
      .run(key, JSON.stringify(value), now, now + ttlMs);
  }

  prune(now = Date.now()) {
    if (now - this.lastPrunedAt < PRUNE_INTERVAL_MS) return;
    this.lastPrunedAt = now;
    this.db
      .prepare("DELETE FROM dns_reputation_cache WHERE expires_at <= ?")
      .run(now);
    this.db
      .prepare(
        "UPDATE delivery_diagnostics SET raw_excerpt='' WHERE raw_excerpt!='' AND created_at < ?",
      )
      .run(now - EXCERPT_TTL_MS);
  }
}

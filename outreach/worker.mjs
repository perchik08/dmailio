import { randomUUID } from "node:crypto";
import {
  analyzeDsnIncident,
  mergeDnsEnrichment,
} from "./diagnostics/analyzer.mjs";
import { createDnsReputationService } from "./diagnostics/dns-reputation.mjs";
import { smtpReply } from "./diagnostics/dsn-parser.mjs";
import { TelegramAutomation } from "./telegram-automation.mjs";

export class Worker {
  constructor(store, gateway, options = {}) {
    this.store = store;
    this.automation = new TelegramAutomation(store);
    this.gateway = gateway;
    this.running = false;
    this.inFlight = false;
    this.intervalMs = options.intervalMs ?? 60000;
    this.startedAt =
      this.lastTickAt =
      this.lastSuccessAt =
      this.lastDurationMs =
      this.lastErrorAt =
        null;
    this.consecutiveErrors = 0;
    this.owner = randomUUID();
    this.lastError = "";
    this.dnsReputation =
      options.dnsReputation ||
      createDnsReputationService({ diagnosticsStore: store.diagnostics });
  }
  lease(now = Date.now()) {
    this.store.db
      .prepare(
        `INSERT INTO runtime_lock VALUES(1,?,?) ON CONFLICT(id) DO UPDATE SET owner=excluded.owner,expires=excluded.expires WHERE runtime_lock.expires<? OR runtime_lock.owner=?`,
      )
      .run(this.owner, now + 300000, now, this.owner);
    return (
      this.store.db.prepare("SELECT owner FROM runtime_lock WHERE id=1").get()
        .owner === this.owner
    );
  }
  recordSmtpFailures(message, result) {
    // Nodemailer returns per-RCPT errors on both partial success and total
    // rejection. The aggregate error only describes the last SMTP reply.
    const errors = result.rejectedErrors?.length
      ? result.rejectedErrors
      : [result];
    const rejected = (result.rejected || []).map((address) =>
      address.toLowerCase(),
    );
    const accepted = (result.accepted || []).map((address) =>
      address.toLowerCase(),
    );
    const envelope = message.recipient
      .split(",")
      .map((address) => address.trim().toLowerCase());
    for (const [index, error] of errors.entries()) {
      try {
        this.store.dispatch.fail(message.mailbox_id, error);
        const candidate =
          error.recipient?.toLowerCase() ||
          (rejected.length === errors.length ? rejected[index] : "") ||
          (envelope.length === 1 ? envelope[0] : "");
        const recipient =
          envelope.includes(candidate) &&
          !accepted.includes(candidate) &&
          (!rejected.length || rejected.includes(candidate))
            ? candidate
            : "";
        const diag = analyzeDsnIncident({
          smtpError: smtpReply(error),
          recipient,
          source: "smtp_reject",
        });
        if (!diag.smtpCode && !diag.enhancedStatus) continue;
        if (
          recipient &&
          diag.recommendedPolicy.suppressLead &&
          error.code !== "EAUTH" &&
          (!error.command || error.command === "RCPT TO")
        )
          this.store.suppressBounce(message, recipient);
        const mb = this.store.mailbox(message.mailbox_id);
        diag.enrichmentHints.domain =
          mb?.email?.split("@")[1]?.toLowerCase() || "";
        diag.enrichmentHints.dkimSelector = mb?.dkimSelector || "";
        this.store.diagnostics?.record({
          ...diag,
          mailboxId: message.mailbox_id,
          messageId: message.message_id || "",
          localMessageId: message.id,
          campaignId: message.campaign_id || "",
          leadId: message.lead_id || "",
        });
      } catch {
        /* Diagnostics must not change SMTP acceptance or mask a delivery error. */
      }
    }
  }
  async deliver(message) {
    try {
      const result = await this.gateway.send(
        this.store.mailbox(message.mailbox_id, true),
        message,
      );
      if (
        result?.rejectedErrors?.length ||
        (result?.rejected?.length && Number(result.responseCode) >= 400)
      )
        this.recordSmtpFailures(message, result);
      this.store.finish(message.id, "sent");
    } catch (e) {
      const receipt = this.store.campaignDelivery?.get(message.id);
      if (receipt?.acceptedAt) {
        if (this.store.message(message.id).status === "sending")
          this.store.finish(message.id, "sent", receipt.acceptedAt);
        return this.store.message(message.id);
      }
      this.recordSmtpFailures(message, e);
      this.store.finish(
        message.id,
        e.definitive ? "failed" : "unknown",
        Date.now(),
        e.definitive
          ? "SMTP отклонил письмо. Проверьте подключение или адрес."
          : "Результат отправки неизвестен. Проверьте папку отправленных; автоматического повтора не будет.",
      );
    }
    return this.store.message(message.id);
  }

  start() {
    if (this.running) return;
    this.running = true;
    this.startedAt = Date.now();
    this.timer = setInterval(() => this.tick(), this.intervalMs);
    this.timer.unref();
  }
  stop() {
    clearInterval(this.timer);
    this.running = false;
  }
  health(now = Date.now()) {
    const {
      running,
      inFlight,
      lastTickAt,
      lastSuccessAt,
      lastDurationMs,
      lastError,
      lastErrorAt,
      consecutiveErrors,
    } = this;
    return {
      running,
      inFlight,
      lastTickAt,
      lastSuccessAt,
      lastDurationMs,
      lastError: lastError || null,
      lastErrorAt,
      consecutiveErrors,
      stale:
        running &&
        now - Math.max(lastTickAt || 0, this.startedAt || 0) >
          Math.max(this.intervalMs * 5, 300000),
    };
  }
  async tick(now = Date.now()) {
    if (this.inFlight) {
      const health = this.health();
      if (health.stale) this.automation.tick(now, health).catch(() => {});
      return;
    }
    this.inFlight = true;
    const start = Date.now();
    const previous = this.health(start);
    let leased = false;
    this.lastTickAt = start;
    try {
      if (!this.lease()) return;
      leased = true;
      try {
        await this.runCycle(now);
      } finally {
        this.store.db
          .prepare("DELETE FROM runtime_lock WHERE id=1 AND owner=?")
          .run(this.owner);
      }
      this.lastSuccessAt = Date.now();
      this.consecutiveErrors = 0;
      this.lastError = "";
    } catch {
      this.lastError = "Ошибка обработки очереди";
      this.lastErrorAt = Date.now();
      this.consecutiveErrors++;
    } finally {
      if (leased)
        this.automation
          .tick(now, { ...this.health(), stale: previous.stale })
          .catch(() => {
            /* Telegram outages must not interrupt delivery. */
          });
      this.inFlight = false;
      this.lastDurationMs = Date.now() - start;
    }
  }
  async runCycle(now) {
    this.store.recover(now);
    const healthy = new Set();
    for (const m of this.store
      .mailboxes()
      .filter((m) => m.enabled && m.verified)) {
      if (!this.lease()) return;
      try {
        const cursor = await this.gateway.sync(
          this.store.mailbox(m.id, true),
          (incoming) => this.store.ingestAll(m.id, incoming),
        );
        this.store.synced(m.id, cursor, Date.now(), m.connectionRevision);
        try {
          const known = this.store.pendingPlacementMessageIds(m.id);
          if (known.size && this.gateway.inspectWarmupPlacement)
            await this.gateway.inspectWarmupPlacement(
              this.store.mailbox(m.id, true),
              known,
              (event) => this.store.recordPlacement(m.id, event),
              (folder) => this.store.placementCursor(m.id, folder),
              (folder, next) =>
                this.store.savePlacementCursor(m.id, folder, next),
            );
        } catch {
          // Placement diagnostics must never block inbox sync or delivery.
        }
        if (cursor.caughtUp !== false) healthy.add(m.id);
      } catch {
        this.store.syncError(m.id, m.connectionRevision);
      }
    }
    if (this.gateway.restoreCampaignCopy) {
      for (const copy of this.store.campaignDelivery.pendingCopies(healthy)) {
        if (!healthy.has(copy.mailbox_id)) continue;
        if (!this.lease()) return;
        await this.gateway.restoreCampaignCopy(
          this.store.mailbox(copy.mailbox_id, true),
          this.store.message(copy.id),
        );
        break; // At most one copy retry per tick; SMTP is never used here.
      }
    }
    for (let i = 0; i < 25; i++) {
      if (!this.lease()) return;
      const message =
        this.store.fullInbox.claimScheduled(now) ||
        this.store.reserve(now, healthy) ||
        this.store.reserveWarmup(now, healthy);
      if (!message) break;
      // Recheck immediately before SMTP: reply/opt-out/pause may have arrived after reservation.
      if (message.kind === "campaign") {
        const c = this.store.campaign(message.campaign_id);
        const l = c.leads.find((x) => x.id === message.lead_id);
        if (
          c.status !== "active" ||
          l.status !== "sending" ||
          this.store.mailbox(message.mailbox_id).manualPaused
        ) {
          this.store.cancelReservation(message.id);
          continue;
        }
      }
      await this.deliver(message);
    }
    await this.enrichDiagnostics(now);
  }
  async enrichDiagnostics(now = Date.now()) {
    if (!this.store.diagnostics || !this.dnsReputation) return;
    try {
      this.store.diagnostics.prune(now);
      const pending = this.store.diagnostics.pendingEnrichments(5);
      if (!pending.length) return;
      const deadline = Date.now() + 4000;
      for (const item of pending) {
        if (Date.now() >= deadline) break;
        const hints = item.enrichmentHints || {};
        if (!hints.domain && !hints.senderIp && !hints.dkimSelector) {
          this.store.diagnostics.markEnrichmentSkipped(item.id);
          continue;
        }
        try {
          const dnsResult = await this.dnsReputation.inspect(hints, { now });
          const merged = mergeDnsEnrichment(item, dnsResult);
          this.store.diagnostics.applyEnrichment(item.id, merged);
        } catch {
          this.store.diagnostics.markEnrichmentSkipped(item.id);
        }
      }
    } catch {
      // Enrichment must never disrupt worker cycles.
    }
  }
}

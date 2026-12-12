import { randomUUID } from "node:crypto";
import {
  analyzeDsnIncident,
  mergeDnsEnrichment,
} from "./diagnostics/analyzer.mjs";
import { createDnsReputationService } from "./diagnostics/dns-reputation.mjs";

export class Worker {
  constructor(store, gateway, options = {}) {
    this.store = store;
    this.gateway = gateway;
    this.running = false;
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
  async deliver(message) {
    try {
      await this.gateway.send(
        this.store.mailbox(message.mailbox_id, true),
        message,
      );
      this.store.finish(message.id, "sent");
    } catch (e) {
      const receipt = this.store.campaignDelivery?.get(message.id);
      if (receipt?.acceptedAt) {
        if (this.store.message(message.id).status === "sending")
          this.store.finish(message.id, "sent", receipt.acceptedAt);
        return this.store.message(message.id);
      }
      this.store.dispatch.fail(message.mailbox_id, e);
      if (Number(e.responseCode) >= 400 && this.store.diagnostics) {
        try {
          const diag = analyzeDsnIncident({
            smtpError: `${e.responseCode} ${e.response || e.message || ""}`,
            recipient: message.recipient || "",
            source: "smtp_reject",
          });
          const mb = this.store.mailbox(message.mailbox_id);
          diag.enrichmentHints.domain =
            mb?.email?.split("@")[1]?.toLowerCase() || "";
          diag.enrichmentHints.dkimSelector = mb?.dkimSelector || "";
          this.store.diagnostics.record({
            ...diag,
            mailboxId: message.mailbox_id,
            messageId: message.message_id || "",
            localMessageId: message.id,
            campaignId: message.campaign_id || "",
            leadId: message.lead_id || "",
          });
        } catch {
          /* Never mask delivery error handling. */
        }
      }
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
  async tick(now = Date.now()) {
    if (this.running || !this.lease()) return;
    this.running = true;
    try {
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
          if (c.status !== "active" || l.status !== "sending") {
            this.store.cancelReservation(message.id);
            continue;
          }
        }
        await this.deliver(message);
      }
      await this.enrichDiagnostics(now);
      this.lastError = "";
    } catch {
      this.lastError = "Ошибка обработки очереди";
    } finally {
      this.running = false;
      this.store.db
        .prepare("DELETE FROM runtime_lock WHERE id=1 AND owner=?")
        .run(this.owner);
    }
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

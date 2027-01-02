import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { Store } from "../store.mjs";
import { MailGateway } from "../mail.mjs";
import { Worker } from "../worker.mjs";
import { createDnsReputationService } from "../diagnostics/dns-reputation.mjs";

const SAFE_TENANT_ID = /^[a-f0-9-]{8,64}$/i;

export class TenantManager {
  constructor({
    dataDir,
    key,
    publicURL,
    authStore,
    maxOpen = 50,
    gatewayFactory = (store, url) => new MailGateway(store, url),
    workerFactory = (store, gateway) => new Worker(store, gateway),
    mxResolver,
  }) {
    this.dataDir = dataDir;
    this.tenantsDir = join(dataDir, "tenants");
    mkdirSync(this.tenantsDir, { recursive: true });
    this.key = key;
    this.publicURL = publicURL;
    this.authStore = authStore;
    this.maxOpen = Math.max(2, Number(maxOpen) || 50);
    this.gatewayFactory = gatewayFactory;
    this.workerFactory = workerFactory;
    this.mxResolver = mxResolver;
    this.open = new Map();
    this.timer = null;
    this.inFlight = false;
  }

  tenantDbPath(userId) {
    if (!SAFE_TENANT_ID.test(String(userId || ""))) {
      throw Object.assign(new Error("Некорректный идентификатор кабинета"), {
        status: 400,
      });
    }
    return join(this.tenantsDir, `${userId}.sqlite`);
  }

  attachRouteHooks(userId, store) {
    const authStore = this.authStore;
    if (!authStore) return;

    const origInsert = store.insertMessage.bind(store);
    store.insertMessage = (...args) => {
      const msg = origInsert(...args);
      if (msg?.token) {
        try {
          authStore.registerRoute("message", msg.token, userId);
        } catch {}
      }
      return msg;
    };

    const origTracked = store.trackedLink.bind(store);
    store.trackedLink = (...args) => {
      const url = origTracked(...args);
      const m = String(url || "").match(/\/click\/([a-f0-9]{48})$/);
      if (m) {
        try {
          authStore.registerRoute("click", m[1], userId);
        } catch {}
      }
      return url;
    };

    const origNotifSave = store.notifications.save.bind(store.notifications);
    store.notifications.save = (...args) => {
      const out = origNotifSave(...args);
      try {
        const cfg = store.notifications.settings();
        if (cfg.telegram?.webhookSecret) {
          const secret = store.unseal(cfg.telegram.webhookSecret);
          if (secret) authStore.registerRoute("telegram", secret, userId);
        }
      } catch {}
      return out;
    };
  }

  evictIfNeeded() {
    if (this.open.size < this.maxOpen) return;
    let oldestKey = "";
    let oldestAt = Infinity;
    for (const [id, entry] of this.open) {
      if (entry.worker?.inFlight) continue;
      if (entry.lastUsedAt < oldestAt) {
        oldestAt = entry.lastUsedAt;
        oldestKey = id;
      }
    }
    if (oldestKey) {
      const entry = this.open.get(oldestKey);
      this.open.delete(oldestKey);
      try {
        entry.store.close();
      } catch {}
    }
  }

  get(userId) {
    const existing = this.open.get(userId);
    if (existing) {
      existing.lastUsedAt = Date.now();
      return existing;
    }
    const dbPath = this.tenantDbPath(userId);
    this.evictIfNeeded();
    const store = new Store(dbPath, this.key);
    this.attachRouteHooks(userId, store);
    const gateway = this.gatewayFactory(store, this.publicURL);
    const worker = this.workerFactory(store, gateway);
    const dnsReputation =
      worker?.dnsReputation ||
      createDnsReputationService({
        diagnosticsStore: store.diagnostics,
        resolver: this.mxResolver,
      });
    const entry = {
      userId,
      store,
      gateway,
      worker,
      dnsReputation,
      lastUsedAt: Date.now(),
    };
    this.open.set(userId, entry);
    return entry;
  }

  resolvePublic(kind, token) {
    if (!token) return null;
    const userId = this.authStore?.resolveRoute(kind, token);
    if (userId && existsSync(this.tenantDbPath(userId))) {
      return this.get(userId);
    }
    return null;
  }

  resolveTelegramWebhook(secret) {
    if (!secret) return null;
    const direct = this.resolvePublic("telegram", secret);
    if (direct && direct.store.notifications.telegramBot.authorized(secret)) {
      return direct;
    }
    for (const entry of this.open.values()) {
      if (entry.store.notifications.telegramBot.authorized(secret)) {
        return entry;
      }
    }
    return null;
  }

  async tickAll(now = Date.now()) {
    if (this.inFlight) return;
    this.inFlight = true;
    try {
      this.authStore?.prune(now);
      const users = this.authStore?.listUsers() || [];
      for (const user of users) {
        const dbPath = this.tenantDbPath(user.id);
        if (!existsSync(dbPath)) continue;
        try {
          const tenant = this.get(user.id);
          await tenant.worker.tick(now);
        } catch {
          // One tenant's error must never block other tenants' workers.
        }
      }
    } finally {
      this.inFlight = false;
    }
  }

  start(intervalMs = 60000) {
    if (this.timer) return;
    this.timer = setInterval(() => {
      this.tickAll().catch(() => {});
    }, intervalMs);
    this.timer.unref?.();
  }

  stop() {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  async closeAll() {
    this.stop();
    while (this.inFlight) {
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    for (const entry of this.open.values()) {
      try {
        entry.store.close();
      } catch {}
    }
    this.open.clear();
  }
}

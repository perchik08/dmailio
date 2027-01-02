import { systemHealth } from "./system-health.mjs";
import {
  overviewRange,
  analyticsOverview,
  exportResponders,
} from "./analytics-overview.mjs";
import * as suppressions from "./suppressions.mjs";
import { campaignScore, leadsHealth } from "./campaign-checks.mjs";
import { createServer } from "node:http";
import { randomBytes, createHash, timingSafeEqual } from "node:crypto";
import { readFile, mkdir } from "node:fs/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { dirname, join } from "node:path";
import { Store } from "./store.mjs";
import { MailGateway } from "./mail.mjs";
import { Worker } from "./worker.mjs";
import { checkDomainDNS } from "./dns.mjs";
import { parseContacts, requireValue, render } from "./core.mjs";
import {
  MAX_IMPORT_REQUEST_BYTES,
  listXlsxSheets,
  parseCsvTable,
  parseXlsxSheet,
} from "./import-table.mjs";
import {
  applyEmailCorrections,
  previewImport,
  selectedImportContacts,
  suggestColumnMappings,
} from "./import.mjs";
import { handleFullInbox } from "./full-inbox-api.mjs";
import {
  activityReport,
  activityJournal,
  reportRange,
} from "./activity-report.mjs";
import { createDeliverabilityScorer } from "./deliverability.mjs";
import { createDnsReputationService } from "./diagnostics/dns-reputation.mjs";
import { analyticsWorkbook } from "./analytics-workbook.mjs";
import { Senders } from "./marketing/senders.mjs";
import { MarketingTransport } from "./marketing/transport.mjs";
import { MarketingAPI } from "./marketing/api.mjs";
import { errorBody, MarketingError } from "./marketing/contracts.mjs";
import { configuredMarketing } from "./marketing/config.mjs";
import { CountdownCache } from "./marketing/countdown.mjs";
import { loadAuthConfig } from "./auth/config.mjs";
import { AuthStore } from "./auth/store.mjs";
import { TenantManager } from "./auth/tenant-manager.mjs";
import {
  exchangeVkCode,
  exchangeYandexCode,
  generatePkce,
  sendOtpEmail,
  vkAuthorizeUrl,
  yandexAuthorizeUrl,
} from "./auth/providers.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const hash = (s) => createHash("sha256").update(String(s)).digest();
const sample =
  '\uFEFFemail,name,company,Тема цепочки,Письмо 1,Письмо 2,Письмо 3\r\ndemo@example.com,Иван,Пример,Вопрос для {{company}},"{{name}}, добрый день! Меня зовут {{Имя Отправителя}}.","Возвращаюсь к вопросу, {{name}}.",Подскажите пожалуйста актуально ли предложение?\r\n';
function verificationError(error) {
  const protocol = ["SMTP", "IMAP"].includes(error.protocol)
    ? error.protocol
    : "SMTP/IMAP";
  if (error.code === "MAILBOX_DETACHED")
    return "Подключение изменилось или почта отключена. Выполните проверку нового подключения.";
  if (
    error.code === "EAUTH" ||
    error.authenticationFailed ||
    error.responseCode === 535
  )
    return `${protocol}: провайдер отклонил вход. Проверьте пароль приложения и разрешение доступа почтовым программам.`;
  if (
    [
      "ETIMEDOUT",
      "ETIMEOUT",
      "ECONNECTION",
      "ECONNREFUSED",
      "ENOTFOUND",
      "EAI_AGAIN",
    ].includes(error.code)
  )
    return `${protocol}: не удалось связаться с сервером. Проверьте адрес, порт и доступность сервера.`;
  return `${protocol}: проверка подключения не пройдена. Проверьте сервер, порт и настройки доступа у провайдера.`;
}
async function verifyMailbox(store, gateway, id) {
  const snapshot = store.mailbox(id, true);
  try {
    const cursor = await gateway.verify(snapshot);
    store.assertMailboxConnection(snapshot);
    store.markMailbox(id, true, "", snapshot.connectionRevision);
    if (!snapshot.cursor.validity && !snapshot.cursor.since && cursor)
      store.synced(id, cursor, Date.now(), snapshot.connectionRevision);
    return store.mailbox(id);
  } catch (error) {
    const message = verificationError(error);
    store.markMailbox(id, false, message, snapshot.connectionRevision);
    throw Object.assign(new Error(message), {
      status: error.status,
      code: error.code,
    });
  }
}
function bindTelegramBot(store, gateway, worker) {
  if (!store?.notifications?.telegramBot) return;
  store.notifications.telegramBot.verifyMailbox = (id) =>
    verifyMailbox(store, gateway, id);
  store.notifications.telegramBot.worker = worker;
  store.notifications.telegramBot.getHealth = () =>
    systemHealth(store, worker, false, false, (data) => data);
}
export function createApp({
  store: defaultStore,
  password,
  publicURL,
  gateway: defaultGateway,
  worker: defaultWorker,
  dnsChecker = checkDomainDNS,
  mxResolver,
  marketing = new MarketingAPI(),
  accounts = null,
}) {
  const multiTenant = Boolean(accounts?.authStore && accounts?.tenants);
  const passwordEnabled = typeof password === "string" && password.length >= 16;
  if (!multiTenant) {
    requireValue(passwordEnabled, "DMAILIO_PASSWORD: минимум 16 символов");
  }
  const authConfig =
    accounts?.config ||
    loadAuthConfig(
      { DMAILIO_PASSWORD: passwordEnabled ? password : "" },
      publicURL,
    );
  const sendOtp = accounts?.sendOtpImpl || sendOtpEmail;
  const authFetch = accounts?.fetchImpl || fetch;
  if (defaultStore) {
    bindTelegramBot(defaultStore, defaultGateway, defaultWorker);
  }
  const scoreDeliverability = createDeliverabilityScorer({
    dnsChecker,
    mxResolver,
  });
  const defaultDnsReputation = defaultStore
    ? defaultWorker?.dnsReputation ||
      createDnsReputationService({
        diagnosticsStore: defaultStore.diagnostics,
        resolver: mxResolver,
      })
    : null;
  if (defaultStore) {
    marketing.senders = new Senders(defaultStore, defaultGateway);
    marketing.transport = new MarketingTransport(
      defaultStore,
      defaultGateway,
      marketing.senders,
    );
    if (marketing.letters) marketing.letters.senders = marketing.senders;
  }
  const origin = new URL(publicURL).origin;
  const secure = origin.startsWith("https:");
  const sessions = new Map();
  const countdowns = new CountdownCache();
  const attempts = new Map();
  const setSessionCookie = (res, token, maxAgeSec = 14 * 86400) => {
    res.setHeader(
      "Set-Cookie",
      `dmailio=${token}; HttpOnly; SameSite=${multiTenant ? "Lax" : "Strict"}; Path=/; Max-Age=${maxAgeSec}${secure ? "; Secure" : ""}`,
    );
  };
  const trustProxy = Boolean(authConfig.trustProxy);
  const clientIp = (req) => {
    if (trustProxy) {
      const realIp = String(req.headers["x-real-ip"] || "").trim();
      if (realIp && realIp.length <= 64) return realIp;
      const fwd = String(req.headers["x-forwarded-for"] || "")
        .split(",")[0]
        .trim();
      if (fwd && fwd.length <= 64) return fwd;
    }
    return String(req.socket.remoteAddress || "");
  };
  const checkRateLimit = (ip, max = 15) => {
    const a = attempts.get(ip) || { count: 0, until: 0 };
    if (a.until < Date.now()) {
      a.count = 0;
      a.until = Date.now() + 900000;
    }
    a.count++;
    attempts.set(ip, a);
    return a.count <= max;
  };
  const redirectWithAuthError = (res, message) => {
    res.writeHead(302, {
      Location: `/?auth_error=${encodeURIComponent(String(message || "Ошибка авторизации").slice(0, 200))}`,
    });
    res.end();
  };
  return createServer(async (req, res) => {
    let store = defaultStore;
    let gateway = defaultGateway;
    let worker = defaultWorker;
    let dnsReputation = defaultDnsReputation;
    let currentUser = null;
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Referrer-Policy", "no-referrer");
    res.setHeader("Cache-Control", "no-store");
    res.setHeader(
      "Content-Security-Policy",
      "default-src 'self'; img-src 'self' https:; style-src 'self' 'unsafe-inline'; script-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
    );
    const send = (
      data,
      status = 200,
      type = "application/json; charset=utf-8",
    ) => {
      res.writeHead(status, { "Content-Type": type });
      res.end(
        type.startsWith("application/json") ? JSON.stringify(data) : data,
      );
    };
    try {
      const url = new URL(req.url, origin);
      const path = url.pathname;
      const method = req.method;
      const health = (details) => {
        if (!store) return send({ ok: true, status: "ok", multiTenant: true });
        return systemHealth(
          store,
          worker,
          details,
          url.searchParams.get("strict") === "1",
          send,
        );
      };
      if (path === "/healthz") return health(false);
      if (path.startsWith("/marketing-countdown/") && method === "GET") {
        try {
          const image = countdowns.get(path);
          if (!image) return send({ error: "Таймер не найден" }, 404);
          res.setHeader("Cache-Control", "public, max-age=10");
          return send(image, 200, "image/gif");
        } catch (error) {
          if (error.status === 429) res.setHeader("Retry-After", "1");
          return send(errorBody(error), error.status || 503);
        }
      }
      const marketingImage = path.match(/^\/marketing-media\/([a-f\d]{64})$/);
      if (marketingImage && method === "GET") {
        if (!marketing.assets)
          return send(
            errorBody(
              new MarketingError(
                "MARKETING_UNAVAILABLE",
                "Картинки временно недоступны",
                503,
              ),
            ),
            503,
          );
        try {
          const asset = await marketing.assets.get(marketingImage[1]);
          res.setHeader("Cache-Control", "public, max-age=31536000, immutable");
          return send(asset.data, 200, asset.mime);
        } catch (error) {
          return send(
            errorBody(error),
            error instanceof MarketingError ? error.status : 503,
          );
        }
      }
      const link = path.match(/^\/click\/([a-f0-9]{48})$/);
      if (link && method === "GET") {
        const targetStore =
          (multiTenant
            ? accounts.tenants.resolvePublic("click", link[1])?.store
            : null) || store;
        const target = targetStore?.followLink(link[1]);
        if (!target) return send({ error: "Ссылка не найдена" }, 404);
        res.writeHead(302, { Location: target });
        return res.end();
      }
      const opt = path.match(/^\/unsubscribe\/([a-f0-9]{48})$/);
      if (opt) {
        if (method === "POST") {
          const targetStore =
            (multiTenant
              ? accounts.tenants.resolvePublic("message", opt[1])?.store
              : null) || store;
          requireValue(targetStore, "Ссылка не найдена");
          targetStore.unsubscribe(opt[1]);
          return send(
            "Вы отписались от рассылки.",
            200,
            "text/plain; charset=utf-8",
          );
        }
        if (method === "GET")
          return send(
            '<!doctype html><meta charset="utf-8"><title>Отписка</title><h1>Отписаться от рассылки</h1><form method="post"><button>Подтвердить отписку</button></form>',
            200,
            "text/html; charset=utf-8",
          );
      }
      const pixel = path.match(/^\/open\/([a-f0-9]{48})\.gif$/);
      if (pixel && method === "GET") {
        const targetStore =
          (multiTenant
            ? accounts.tenants.resolvePublic("message", pixel[1])?.store
            : null) || store;
        targetStore?.track(pixel[1]);
        return send(
          Buffer.from(
            "R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7",
            "base64",
          ),
          200,
          "image/gif",
        );
      }
      const telegramWebhook =
        method === "POST" && path === "/api/telegram/webhook";
      const secret = req.headers["x-telegram-bot-api-secret-token"];
      let webhookStore = store;
      if (telegramWebhook) {
        if (multiTenant) {
          const resolved = accounts.tenants.resolveTelegramWebhook(secret);
          if (resolved) {
            bindTelegramBot(resolved.store, resolved.gateway, resolved.worker);
            webhookStore = resolved.store;
          } else if (!store?.notifications?.telegramBot?.authorized(secret)) {
            return send({ ok: false, error: "Forbidden" }, 403);
          }
        } else if (!store.notifications.telegramBot.authorized(secret)) {
          return send({ ok: false, error: "Forbidden" }, 403);
        }
      }
      if (
        !telegramWebhook &&
        !["GET", "HEAD"].includes(method) &&
        req.headers.origin !== origin
      )
        return send(
          path.startsWith("/api/marketing/")
            ? errorBody(
                new MarketingError(
                  "FORBIDDEN_ORIGIN",
                  "Запрос должен исходить из интерфейса Dmailio",
                  403,
                ),
              )
            : { error: "Запрос должен исходить из интерфейса Dmailio" },
          403,
        );
      let data = {};
      if (!["GET", "HEAD"].includes(method)) {
        let size = 0;
        const importRoute =
          path === "/api/import/preview" ||
          /^\/api\/lead-lists\/[^/]+\/import$/.test(path) ||
          path === "/api/marketing/imports/preview" ||
          path === "/api/marketing/imports" ||
          /\/api\/campaigns\/[^/]+\/import$/.test(path);
        const maxRequestBytes = telegramWebhook
          ? 256 * 1024
          : importRoute
            ? MAX_IMPORT_REQUEST_BYTES
            : path.startsWith("/api/mailbox/")
              ? 12_500_000
              : 11_000_000;
        const chunks = [];
        for await (const chunk of req) {
          size += chunk.length;
          if (size > maxRequestBytes) {
            send({ error: "Файл слишком большой" }, 413);
            if (!telegramWebhook) req.destroy();
            return;
          }
          chunks.push(chunk);
        }
        const raw = Buffer.concat(chunks).toString();
        if (telegramWebhook) {
          const update = JSON.parse(raw);
          await webhookStore.notifications.telegramBot.receive(update, secret);
          return send({ ok: true });
        }
        data = raw ? JSON.parse(raw) : {};
      }
      // Public auth discovery & OAuth / Email OTP routes
      if (path === "/api/auth/providers" && method === "GET") {
        return send({
          multiTenant,
          emailOtp: Boolean(multiTenant && authConfig.emailOtp?.enabled),
          yandex: Boolean(multiTenant && authConfig.yandex?.enabled),
          vk: Boolean(multiTenant && authConfig.vk?.enabled),
          password: passwordEnabled,
        });
      }
      if (
        multiTenant &&
        path === "/api/auth/email/request" &&
        method === "POST"
      ) {
        if (!authConfig.emailOtp?.enabled)
          return send({ error: "Вход по коду на Email не настроен" }, 503);
        const ip = clientIp(req);
        if (!checkRateLimit(`otp:${ip}`, 10))
          return send(
            { error: "Слишком много запросов. Повторите через 15 минут." },
            429,
          );
        const issued = accounts.authStore.issueEmailOtp(data.email);
        await sendOtp(authConfig.emailOtp.smtp, {
          to: issued.email,
          code: issued.code,
        });
        return send({
          ok: true,
          email: issued.email,
          cooldownSeconds: issued.cooldownSeconds,
        });
      }
      if (
        multiTenant &&
        path === "/api/auth/email/verify" &&
        method === "POST"
      ) {
        if (!authConfig.emailOtp?.enabled)
          return send({ error: "Вход по коду на Email не настроен" }, 503);
        const ip = clientIp(req);
        if (!checkRateLimit(`otp-verify:${ip}`, 20))
          return send(
            { error: "Слишком много попыток. Повторите через 15 минут." },
            429,
          );
        const user = accounts.authStore.verifyEmailOtp(data.email, data.code);
        if (data.name && !user.name) {
          accounts.authStore.updateProfile(user.id, { name: data.name });
        }
        const session = accounts.authStore.createSession(user.id, {
          ip,
          userAgent: req.headers["user-agent"] || "",
        });
        accounts.tenants.get(user.id);
        setSessionCookie(res, session.token);
        return send({ ok: true, user: accounts.authStore.getUser(user.id) });
      }
      if (
        multiTenant &&
        path === "/api/auth/yandex/start" &&
        method === "GET"
      ) {
        if (!authConfig.yandex?.enabled)
          return redirectWithAuthError(res, "Вход через Яндекс ID не настроен");
        const state = accounts.authStore.createOAuthState("yandex", {
          nextPath: url.searchParams.get("next") || "/",
        });
        res.writeHead(302, {
          Location: yandexAuthorizeUrl({
            clientId: authConfig.yandex.clientId,
            redirectUri: authConfig.yandex.redirectUri,
            state,
          }),
        });
        return res.end();
      }
      if (
        multiTenant &&
        path === "/api/auth/yandex/callback" &&
        method === "GET"
      ) {
        if (!authConfig.yandex?.enabled)
          return redirectWithAuthError(res, "Вход через Яндекс ID не настроен");
        const errParam = url.searchParams.get("error");
        if (errParam)
          return redirectWithAuthError(
            res,
            url.searchParams.get("error_description") ||
              "Яндекс ID отменил вход",
          );
        const saved = accounts.authStore.consumeOAuthState(
          "yandex",
          url.searchParams.get("state"),
        );
        const code = url.searchParams.get("code");
        if (!saved || !code)
          return redirectWithAuthError(
            res,
            "Сессия входа устарела. Попробуйте войти снова.",
          );
        try {
          const profile = await exchangeYandexCode(
            {
              clientId: authConfig.yandex.clientId,
              clientSecret: authConfig.yandex.clientSecret,
              code,
              redirectUri: authConfig.yandex.redirectUri,
            },
            { fetchImpl: authFetch },
          );
          const user = accounts.authStore.findOrCreateUser(profile);
          const session = accounts.authStore.createSession(user.id, {
            ip: clientIp(req),
            userAgent: req.headers["user-agent"] || "",
          });
          accounts.tenants.get(user.id);
          setSessionCookie(res, session.token);
          res.writeHead(302, { Location: saved.nextPath || "/" });
          return res.end();
        } catch (err) {
          return redirectWithAuthError(res, err.message);
        }
      }
      if (multiTenant && path === "/api/auth/vk/start" && method === "GET") {
        if (!authConfig.vk?.enabled)
          return redirectWithAuthError(res, "Вход через VK ID не настроен");
        const { codeVerifier, codeChallenge } = generatePkce();
        const state = accounts.authStore.createOAuthState("vk", {
          codeVerifier,
          nextPath: url.searchParams.get("next") || "/",
        });
        res.writeHead(302, {
          Location: vkAuthorizeUrl({
            clientId: authConfig.vk.clientId,
            redirectUri: authConfig.vk.redirectUri,
            state,
            codeChallenge,
          }),
        });
        return res.end();
      }
      if (multiTenant && path === "/api/auth/vk/callback" && method === "GET") {
        if (!authConfig.vk?.enabled)
          return redirectWithAuthError(res, "Вход через VK ID не настроен");
        const errParam = url.searchParams.get("error");
        if (errParam)
          return redirectWithAuthError(
            res,
            url.searchParams.get("error_description") || "VK ID отменил вход",
          );
        const stateVal = url.searchParams.get("state");
        const saved = accounts.authStore.consumeOAuthState("vk", stateVal);
        const code = url.searchParams.get("code");
        const deviceId = url.searchParams.get("device_id") || "";
        if (!saved || !code)
          return redirectWithAuthError(
            res,
            "Сессия входа устарела. Попробуйте войти снова.",
          );
        try {
          const profile = await exchangeVkCode(
            {
              clientId: authConfig.vk.clientId,
              clientSecret: authConfig.vk.clientSecret,
              code,
              deviceId,
              codeVerifier: saved.codeVerifier,
              redirectUri: authConfig.vk.redirectUri,
              state: stateVal,
            },
            { fetchImpl: authFetch },
          );
          const user = accounts.authStore.findOrCreateUser(profile);
          const session = accounts.authStore.createSession(user.id, {
            ip: clientIp(req),
            userAgent: req.headers["user-agent"] || "",
          });
          accounts.tenants.get(user.id);
          setSessionCookie(res, session.token);
          res.writeHead(302, { Location: saved.nextPath || "/" });
          return res.end();
        } catch (err) {
          return redirectWithAuthError(res, err.message);
        }
      }
      for (const [key, value] of sessions)
        if (value < Date.now()) sessions.delete(key);
      if (path === "/api/login" && method === "POST") {
        if (!passwordEnabled)
          return send({ error: "Вход по паролю отключён" }, 403);
        const ip = clientIp(req);
        if (!checkRateLimit(ip, 15))
          return send(
            { error: "Слишком много попыток. Повторите через 15 минут." },
            429,
          );
        if (!timingSafeEqual(hash(data.password || ""), hash(password)))
          return send({ error: "Неверный пароль" }, 401);
        attempts.delete(ip);
        const token = randomBytes(32).toString("hex");
        sessions.set(token, Date.now() + 12 * 3600000);
        setSessionCookie(res, token, 43200);
        return send({ ok: true });
      }
      const token = req.headers.cookie?.match(
        /(?:^|;\s*)dmailio=([a-f0-9]{64})(?:;|$)/,
      )?.[1];
      let authenticated = false;
      if (multiTenant && token) {
        const dbSession = accounts.authStore.getSession(token);
        if (dbSession) {
          authenticated = true;
          currentUser = dbSession.user;
          const tenant = accounts.tenants.get(dbSession.userId);
          bindTelegramBot(tenant.store, tenant.gateway, tenant.worker);
          store = tenant.store;
          gateway = tenant.gateway;
          worker = tenant.worker;
          dnsReputation = tenant.dnsReputation;
        }
      }
      if (
        !authenticated &&
        passwordEnabled &&
        sessions.has(token) &&
        defaultStore
      ) {
        authenticated = true;
        currentUser = {
          id: "admin",
          email: "",
          name: "Администратор",
          role: "admin",
          onboardingCompleted: true,
          providers: ["password"],
        };
      }
      if (path.startsWith("/api/") && !authenticated)
        return send(
          path.startsWith("/api/marketing/")
            ? errorBody(
                new MarketingError("UNAUTHENTICATED", "Войдите в Dmailio", 401),
              )
            : { error: "Войдите в Dmailio" },
          401,
        );
      if (path === "/api/auth/me" && method === "GET") {
        return send({ user: currentUser, multiTenant });
      }
      if (path === "/api/auth/profile" && method === "POST") {
        requireValue(
          multiTenant && currentUser?.id && currentUser.id !== "admin",
          "Профиль доступен только для личных кабинетов",
        );
        const updated = accounts.authStore.updateProfile(currentUser.id, data);
        return send({ ok: true, user: updated });
      }
      if (path === "/api/logout" && method === "POST") {
        sessions.delete(token);
        if (multiTenant) accounts.authStore.deleteSession(token);
        setSessionCookie(res, "", 0);
        return send({ ok: true });
      }
      if (path === "/api/system/health" && method === "GET")
        return health(true);
      if (path === "/api/snippets" && method === "GET")
        return send({ items: store.snippets() });
      const snippet = path.match(/^\/api\/snippets\/([^/]+)$/);
      if (
        (path === "/api/snippets" && method === "POST") ||
        (snippet && method === "PUT")
      ) {
        const item = store.saveSnippet(data, snippet?.[1]);
        return item
          ? send({ ok: true, item })
          : send({ error: "Шаблон не найден" }, 404);
      }
      if (snippet && method === "DELETE")
        return send({ ok: true, removed: store.removeSnippet(snippet[1]) });
      const alerts = store.notifications;
      if (path === "/api/telegram/connection" && method === "POST")
        return send(await alerts.telegramBot.connection(data));
      if (path === "/api/notifications") {
        if (method === "GET")
          return send({ config: alerts.config(), log: alerts.log() });
        if (method === "PUT")
          return send({ ok: true, config: alerts.save(data) });
      }
      if (path === "/api/notifications/test" && method === "POST")
        return send({
          ...(await alerts.test(data?.channel)),
          log: alerts.log(),
        });
      if (path === "/api/state" && method === "GET")
        return send({
          mailboxes: store.mailboxOverview(),
          campaigns: store.campaigns(),
          leadLists: store.leadLists(),
          workerError: worker?.lastError || "",
        });
      if (
        path.startsWith("/api/marketing/") &&
        multiTenant &&
        currentUser?.role !== "admin"
      )
        return send(
          errorBody(
            new MarketingError(
              "FORBIDDEN",
              "Массовые рассылки доступны только администратору",
              403,
            ),
          ),
          403,
        );
      if (
        await marketing.handle({
          path,
          method,
          url,
          data,
          send,
          res,
          publicURL,
        })
      )
        return;
      if (
        await handleFullInbox({
          path,
          method,
          url,
          data,
          send,
          res,
          store,
          gateway,
          worker,
          scoreDeliverability,
        })
      )
        return;
      if (path === "/api/mailboxes" && method === "GET")
        return send(store.mailboxOverview());
      if (path === "/api/mailboxes" && method === "POST") {
        const saved = store.saveMailbox(data);
        if (data.verify === true) {
          try {
            await verifyMailbox(store, gateway, saved.id);
          } catch {
            /* Connection stays saved for correction/retry. */
          }
        }
        return send(store.mailbox(saved.id), 201);
      }
      const disconnect = path.match(/^\/api\/mailboxes\/([^/]+)\/disconnect$/);
      if (disconnect && method === "POST") {
        const mailbox = store.disconnectMailbox(disconnect[1]);
        gateway.closeMailboxClients?.(mailbox.id);
        return send(mailbox);
      }
      if (path === "/api/mailboxes/warmup/bulk" && method === "POST") {
        store.bulkWarmup(data.ids, data.enabled);
        return send(store.mailboxOverview());
      }
      const mailboxPage = path.match(
        /^\/api\/mailboxes\/([^/]+)\/(detail|dns|settings|diagnostics|manual-pause)$/,
      );
      if (mailboxPage) {
        const [, id, action] = mailboxPage;
        if (action === "manual-pause" && method === "POST")
          return send(
            store.setManualPause(id, data.paused, data.expectedRevision),
          );
        if (action === "detail" && method === "GET")
          return send(store.mailboxDetail(id));
        if (action === "settings" && method === "POST")
          return send(store.saveMailboxSettings(id, data));
        if (action === "diagnostics" && method === "GET") {
          store.mailbox(id);
          return send(
            store.diagnostics.forMailbox(id, {
              limit: url.searchParams.get("limit"),
            }),
          );
        }
        if (action === "dns" && method === "GET") {
          const mailbox = store.mailbox(id);
          const selectors = mailbox.dkimSelector
            ? [mailbox.dkimSelector]
            : undefined;
          return send(
            await dnsChecker(
              mailbox.email,
              selectors ? { selectors } : undefined,
            ),
          );
        }
      }
      const diagAction = path.match(
        /^\/api\/mailboxes\/([^/]+)\/diagnostics\/(resolve|recheck)$/,
      );
      if (diagAction && method === "POST") {
        const [, id, action] = diagAction;
        const mailbox = store.mailbox(id);
        if (action === "resolve") {
          const resolved = store.diagnostics.resolveMailboxAlerts(id);
          return send({
            diagnostics: resolved,
            mailbox: store.mailboxOverview().find((row) => row.id === id),
          });
        }
        if (action === "recheck") {
          const current = store.diagnostics.forMailbox(id, { limit: 10 });
          const latestIp =
            current.incidents.find((item) => item.senderIp)?.senderIp || "";
          const domain = mailbox.email.split("@")[1]?.toLowerCase() || "";
          const check = await dnsReputation.inspect(
            {
              domain,
              dkimSelector: mailbox.dkimSelector || "",
              senderIp: latestIp,
            },
            { bypassCache: true },
          );
          return send({
            domain,
            senderIp: latestIp,
            checkedAt: Date.now(),
            ...check,
          });
        }
      }
      const singleDiag = path.match(/^\/api\/diagnostics\/([^/]+)$/);
      if (singleDiag && method === "GET") {
        const item = store.diagnostics.get(singleDiag[1]);
        if (!item) return send({ error: "Запись диагностики не найдена" }, 404);
        return send(item);
      }
      if (path === "/api/images" && method === "POST") {
        requireValue(
          typeof data.base64 === "string" &&
            data.base64.length <= 2_700_000 &&
            /^[A-Za-z0-9+/]*={0,2}$/.test(data.base64),
          "Некорректная картинка или превышен размер 2 МБ",
        );
        return send(
          store.saveImage(Buffer.from(data.base64, "base64"), data.mime),
          201,
        );
      }
      const image = path.match(/^\/api\/images\/([a-f0-9]{32})$/);
      if (image && method === "GET") {
        const asset = store.image(image[1]);
        if (!asset) return send({ error: "Картинка не найдена" }, 404);
        return send(Buffer.from(asset.data), 200, asset.mime);
      }
      if (path === "/api/content/preview" && method === "POST") {
        requireValue(typeof data.body === "string", "Введите текст");
        let signature = "",
          signature_format = "plain";
        if (data.mailboxId && data.includeSignature !== false) {
          const m = store.mailbox(data.mailboxId);
          if (m.signatureEnabled !== false)
            signature = render(m.signature || "", {}, m);
          signature_format = m.signatureFormat || "plain";
        }
        const formatted = store.rendered({
          body: data.body,
          format: data.format,
          signature,
          signature_format,
        });
        return send({ html: formatted.html, text: formatted.text });
      }
      const mailbox = path.match(
        /^\/api\/mailboxes\/([^/]+)\/(verify|warmup|signature)$/,
      );
      if (mailbox && method === "POST") {
        if (mailbox[2] === "signature")
          return send(store.saveSignature(mailbox[1], data));
        if (mailbox[2] === "warmup")
          return send(store.warmup(mailbox[1], data));
        return send(await verifyMailbox(store, gateway, mailbox[1]));
      }
      if (path === "/api/lead-lists" && method === "POST")
        return send(store.createLeadList(data.name), 201);
      const listRoute = path.match(
        /^\/api\/lead-lists\/([^/]+)(\/import|\/contacts)?$/,
      );
      if (listRoute) {
        const id = listRoute[1];
        if (!listRoute[2] && method === "GET") {
          const offset = Number(url.searchParams.get("offset") || 0);
          requireValue(
            Number.isSafeInteger(offset) && offset >= 0,
            "Некорректная страница",
          );
          return send({
            ...store.leadList(id),
            contacts: store.listContacts(id, 50, offset),
            offset,
          });
        }
        if (listRoute[2] === "/contacts" && method === "POST")
          return send(store.addListContact(id, data.email, data.fields));
        if (listRoute[2] === "/import" && method === "POST") {
          const source = await readImportTable(data);
          const preview = mappedImport(store, source, data, {
            targetListId: id,
          });
          return send(store.addListContacts(id, preview));
        }
      }
      if (path === "/api/import/preview" && method === "POST") {
        if (typeof data.csv === "string") return send(parseContacts(data.csv));
        const source =
          data.sourceListId && !data.format
            ? null
            : await readImportTable(data);
        const tableInfo = source
          ? {
              format: source.format,
              sheetId: source.sheetId,
              sheetName: source.sheetName,
              sheets: source.sheets,
              columns: source.columns,
              suggestedMappings: suggestColumnMappings(source.columns),
              total: source.total,
            }
          : { columns: [], suggestedMappings: [], total: 0 };
        if (!Array.isArray(data.mappings)) return send(tableInfo);
        const preview = mappedImport(store, source, data, {
          campaignId: data.campaignId,
          targetListId: data.targetListId,
        });
        if (data.campaignId && !data.targetListId) {
          const addresses = new Set(
            [...preview.contacts, ...preview.skipped].map((row) => row.email),
          );
          preview.overlapEmails = store.overlapEmails(data.campaignId, [
            ...addresses,
          ]);
        }
        return send({ ...tableInfo, preview });
      }
      if (path === "/api/suppressions") {
        if (method === "GET")
          return send(suppressions.list(store, url.searchParams));
        if (method === "POST") return send(suppressions.add(store, data));
      }
      if (path === "/api/suppressions/export.csv" && method === "GET") {
        res.setHeader(
          "Content-Disposition",
          'attachment; filename="suppressions.csv"',
        );
        return send(suppressions.csv(store), 200, "text/csv; charset=utf-8");
      }
      const removal = path.match(/^\/api\/suppressions\/([^/]+)$/);
      if (removal && method === "DELETE") {
        const key = suppressions.normalizeEntry(decodeURIComponent(removal[1]));
        return send({
          ok: true,
          removed: !!store.db
            .prepare("DELETE FROM suppressions WHERE email=?")
            .run(key).changes,
        });
      }
      const checks = path.match(
        /^\/api\/campaigns\/([^/]+)\/(deliverability|leads-health)$/,
      );
      if (checks?.[2] === "deliverability" && method === "POST")
        return send(
          await campaignScore(store, checks[1], data, scoreDeliverability),
        );
      if (checks?.[2] === "leads-health" && method === "GET")
        return send(
          await leadsHealth(
            store,
            checks[1],
            url.searchParams.get("checkDns") === "1",
            scoreDeliverability,
          ),
        );
      if (path === "/api/template.csv" && method === "GET") {
        res.setHeader(
          "Content-Disposition",
          'attachment; filename="dmailio-sequence.csv"',
        );
        return send(sample, 200, "text/csv; charset=utf-8");
      }
      if (path === "/api/campaigns/draft" && method === "POST")
        return send(store.createCampaignDraft(data.name), 201);
      if (path === "/api/campaigns/progress" && method === "GET")
        return send({ campaigns: store.campaignProgress() });
      if (path === "/api/campaigns" && method === "POST")
        return send(store.saveCampaign(data), 201);
      const leads = path.match(/^\/api\/campaigns\/([^/]+)\/leads$/);
      const overlap = path.match(
        /^\/api\/campaigns\/([^/]+)\/recipient-campaigns$/,
      );
      if (overlap && method === "GET")
        return send(
          store.recipientCampaigns(
            overlap[1],
            url.searchParams.get("email"),
            Number(url.searchParams.get("offset") || 0),
          ),
        );
      if (leads && method === "POST")
        return send(store.leadPage(leads[1], data));
      const variable = path.match(
        /^\/api\/campaigns\/([^/]+)\/leads\/([^/]+)\/variable$/,
      );
      if (variable && method === "POST")
        return send(store.updateLeadVariable(variable[1], variable[2], data));
      const identity = path.match(
        /^\/api\/campaigns\/([^/]+)\/leads\/([^/]+)\/identity$/,
      );
      if (identity && method === "POST")
        return send(store.updateLeadIdentity(identity[1], identity[2], data));
      const overview = path.match(
        /^\/api\/campaigns\/([^/]+)\/subject-overview$/,
      );
      if (overview && method === "POST")
        return send(store.subjectOverview(overview[1], data));
      const audienceList = path.match(
        /^\/api\/campaigns\/([^/]+)\/audience-list$/,
      );
      if (audienceList && method === "POST")
        return send(
          store.saveAudienceList(audienceList[1], data.name, data.selection),
          201,
        );
      const check = path.match(
        /^\/api\/campaigns\/([^/]+)\/personalization-check$/,
      );
      if (check && method === "POST")
        return send(store.checkPersonalization(check[1], data));
      const retryLead = path.match(
        /^\/api\/campaigns\/([^/]+)\/leads\/([^/]+)\/retry$/,
      );
      if (retryLead && method === "POST")
        return send(store.retryBlockedLead(retryLead[1], retryLead[2]));
      const toggle = path.match(
        /^\/api\/campaigns\/([^/]+)\/steps\/([^/]+)\/variants\/([^/]+)$/,
      );
      if (toggle && method === "PATCH")
        return send(
          store.setVariantEnabled(
            toggle[1],
            /^\d+$/.test(toggle[2]) ? Number(toggle[2]) : -1,
            toggle[3],
            data?.enabled,
          ),
        );
      const stats = path.match(/^\/api\/campaigns\/([^/]+)\/ab-stats$/);
      if (stats && method === "GET") return send(store.abStats(stats[1]));
      const campaign = path.match(
        /^\/api\/campaigns\/([^/]+)(?:\/(import|name|status|preview|autosave))?$/,
      );
      if (campaign) {
        const [, id, action] = campaign;
        if (method === "GET" && !action) return send(store.campaign(id));
        if (method === "POST") {
          if (action === "autosave")
            return send(
              store.saveCampaign({ ...data, id }, { draftPatch: true }),
            );
          if (action === "name")
            return send(store.renameCampaignDraft(id, data.name));
          if (action === "import") {
            if (typeof data.csv === "string") {
              const parsed = parseContacts(data.csv);
              requireValue(
                !parsed.errors.length,
                "Исправьте ошибки CSV перед импортом",
              );
              return send(store.importContacts(id, parsed.contacts));
            }
            const source =
              data.sourceListId && !data.format
                ? null
                : await readImportTable(data);
            const preview = mappedImport(store, source, data, {
              campaignId: id,
            });
            const contacts = selectedImportContacts(
              preview.contacts,
              data.selectedEmails,
            );
            const deferred = preview.contacts.length - contacts.length;
            if (
              !preview.importable &&
              preview.skippedCount &&
              !preview.errorCount
            ) {
              requireValue(
                store.campaignConfig(id).status === "draft",
                "Импорт доступен только в черновик",
              );
              return send({
                added: 0,
                duplicates: preview.skippedCount,
                errors: 0,
              });
            }
            requireValue(
              preview.importable > 0,
              "Нет контактов для импорта после проверки ошибок и дублей",
            );
            const result = store.importContacts(id, contacts);
            return send({
              ...result,
              duplicates: result.duplicates + preview.skippedCount,
              errors: preview.errorCount,
              ...(deferred && { deferred }),
            });
          }
          if (action === "status")
            return send(
              store.setCampaignStatus(id, data.status, data.expectedStatus),
            );
          if (action === "preview")
            return send(
              store.preview(
                id,
                data.leadId,
                data.mailboxId,
                Number(data.step) || 0,
                data.variantId,
              ),
            );
        }
      }
      if (path === "/api/inbox" && method === "GET")
        return send(store.inbox(url.searchParams.get("campaign") || ""));
      const resolution = path.match(/^\/api\/messages\/([^/]+)\/resolve$/);
      if (resolution && method === "POST")
        return send(store.resolve(resolution[1], data.outcome));
      const thread = path.match(
        /^\/api\/threads\/([^/]+)(?:\/(reply|label))?$/,
      );
      if (thread) {
        const [, id, action] = thread;
        if (method === "GET" && !action)
          return send(
            store
              .thread(id)
              .map((m) => ({ ...m, html: store.rendered(m).html })),
          );
        if (method === "POST" && action === "label") {
          store.label(id, data.status);
          return send({ ok: true });
        }
        if (method === "POST" && action === "reply") {
          const msg = store.reserveReply(id, data.body, Date.now(), data);
          return send(await worker.deliver(msg));
        }
      }
      if (
        [
          "/api/analytics",
          "/api/analytics.xlsx",
          "/api/analytics/journal",
          "/api/analytics/overview",
          "/api/analytics/responders.csv",
          "/api/analytics/responders.xlsx",
        ].includes(path) &&
        method === "GET"
      ) {
        const since = Number(url.searchParams.get("since") || 0);
        requireValue(Number.isFinite(since) && since >= 0, "Некорректная дата");
        const days = Number(url.searchParams.get("days") || 30);
        requireValue(
          [7, 30].includes(days),
          "Период должен быть 7 или 30 дней",
        );
        const campaign = url.searchParams.get("campaign") || "";
        const params = url.searchParams;
        const ranged =
          params.has("from") ||
          params.has("to") ||
          params.has("period") ||
          (campaign && params.get("scope") === "all");
        const range = overviewRange(store, params, reportRange(params));
        if (path.endsWith("/overview") || path.includes("/responders.")) {
          if (!ranged && since) {
            requireValue(since < range.until, "Некорректная дата");
            range.since = since;
            range.days = Math.ceil((range.until - since) / 86400000);
          }
          const args = { campaign, since: range.since, until: range.until };
          if (path.endsWith("/overview"))
            return send(analyticsOverview(store, args, range.days, range));
          const ext = path.endsWith(".csv") ? "csv" : "xlsx";
          const data = await exportResponders(
            store,
            args,
            params.get("status") || "all",
            ext,
          );
          res.setHeader(
            "Content-Disposition",
            'attachment; filename="dmailio-responders.' + ext + '"',
          );
          return send(
            data,
            200,
            ext === "csv"
              ? "text/csv; charset=utf-8"
              : "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
          );
        }
        if (path.endsWith("/journal"))
          return send(activityJournal(store, campaign, range, params));
        const report = ranged
          ? activityReport(store, campaign, range)
          : store.analytics(campaign, since, days);
        if (path.endsWith(".xlsx")) {
          const name = campaign
            ? store.campaign(campaign).name
            : "Все кампании";
          const buffer = await analyticsWorkbook(report, name);
          res.setHeader(
            "Content-Disposition",
            'attachment; filename="dmailio-analytics.xlsx"',
          );
          return send(
            buffer,
            200,
            "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
          );
        }
        return send(report);
      }
      if (path.startsWith("/api/"))
        return send({ error: "Метод не найден" }, 404);
      const font = path.match(
        /^\/fonts\/(onest|inter)-(latin|cyrillic)\.woff2$/,
      );
      if (font && method === "GET")
        return send(
          await readFile(
            join(
              here,
              "node_modules",
              "@fontsource-variable",
              font[1],
              "files",
              `${font[1]}-${font[2]}-wght-normal.woff2`,
            ),
          ),
          200,
          "font/woff2",
        );
      const icon = path.match(/^\/icons\/([a-z][a-z0-9-]*)\.svg$/);
      if (icon && method === "GET")
        return send(
          await readFile(join(here, "public", "icons", `${icon[1]}.svg`)),
          200,
          "image/svg+xml",
        );
      if (method === "GET" && ["/quill.js", "/quill.snow.css"].includes(path)) {
        const name = path.slice(1);
        return send(
          await readFile(join(here, "node_modules", "quill", "dist", name)),
          200,
          name.endsWith(".js")
            ? "text/javascript; charset=utf-8"
            : "text/css; charset=utf-8",
        );
      }
      if (
        method === "GET" &&
        [
          "/",
          "/app.js",
          "/editor.js",
          "/leads.js",
          "/draft-review.js",
          "/importer.js",
          "/sequence.js",
          "/campaign-draft.js",
          "/activity-journal.js",
          "/full-inbox.js",
          "/full-inbox.css",
          "/style.css",
          "/marketing/index.js",
          "/marketing/common.js",
          "/marketing/contacts.js",
          "/marketing/lists.js",
          "/marketing/marketing.css",
          "/marketing/import.js",
          "/marketing/letters.js",
          "/marketing/editor-preview.js",
          "/marketing/editor-builder.js",
          "/marketing/settings.js",
          "/marketing/builder.html",
          "/marketing/builder-dist/builder.js",
          "/marketing/builder-dist/email-builder.css",
        ].includes(path)
      ) {
        const name = path === "/" ? "index.html" : path.slice(1);
        if (path === "/marketing/builder.html")
          res.setHeader(
            "Content-Security-Policy",
            "default-src 'self'; img-src 'self' https:; style-src 'self' 'unsafe-inline'; script-src 'self'; frame-ancestors 'self'; base-uri 'none'; form-action 'none'",
          );
        return send(
          await readFile(join(here, "public", name)),
          200,
          name.endsWith(".js")
            ? "text/javascript; charset=utf-8"
            : name.endsWith(".css")
              ? "text/css; charset=utf-8"
              : "text/html; charset=utf-8",
        );
      }
      return send({ error: "Не найдено" }, 404);
    } catch (e) {
      if (!res.headersSent && req.url.startsWith("/api/marketing/")) {
        const failure =
          e instanceof SyntaxError
            ? new MarketingError("INVALID_JSON", "Некорректный JSON", 400)
            : e;
        return send(
          errorBody(failure),
          failure instanceof MarketingError ? failure.status : 503,
        );
      }
      if (!res.headersSent)
        send(
          {
            ...([
              "REVISION_CONFLICT",
              "MAILBOX_BUSY",
              "WEBHOOK_CONFLICT",
              "TELEGRAM_ERROR",
            ].includes(e.code)
              ? { code: e.code }
              : {}),
            ...(e.missingVariable
              ? { missingVariable: e.missingVariable }
              : {}),
            ...(e.editableVariable
              ? { editableVariable: e.editableVariable }
              : {}),
            error: e.code?.includes("SQLITE")
              ? "Не удалось сохранить: проверьте уникальность и связанные данные"
              : e instanceof SyntaxError
                ? "Некорректный JSON"
                : e.message || "Ошибка запроса",
          },
          e.code === "TELEGRAM_ERROR"
            ? 502
            : [401, 403, 404, 409, 429, 502, 503].includes(e.status)
              ? e.status
              : 400,
        );
    }
  });
}

function mappedImport(store, source, data, { campaignId, targetListId }) {
  const list = data.sourceListId ? store.leadList(data.sourceListId) : null;
  const target = targetListId ? store.leadList(targetListId) : null;
  const skipExisting = !target && data.skipExisting !== false;
  return previewImport(source?.table, data.mappings, {
    skipExisting,
    targetList: Boolean(target),
    existingEmails: skipExisting ? store.existingLeadEmails() : [],
    campaignEmails: target
      ? store.listEmails(target.id)
      : campaignId
        ? store.campaignLeadEmails(campaignId)
        : [],
    listContacts: list ? store.listContacts(list.id) : [],
    listVariables: list?.variables,
  });
}
async function readImportTable(data) {
  const source = await readSourceTable(data);
  applyEmailCorrections(source.table, data.mappings, data.emailEdits);
  return source;
}
async function readSourceTable(data) {
  const format = String(data.format || "").toLowerCase();
  if (format === "csv") {
    requireValue(typeof data.content === "string", "Загрузите CSV-файл");
    const table = parseCsvTable(data.content, {
      headers: data.headers !== false,
    });
    return { ...table, table, total: table.rows.length };
  }
  if (format === "xlsx") {
    requireValue(
      typeof data.content === "string" &&
        data.content.length <= 34_000_000 &&
        /^[A-Za-z0-9+/]*={0,2}$/.test(data.content),
      "Файл Excel прочитать не удалось",
    );
    const buffer = Buffer.from(data.content, "base64");
    requireValue(
      buffer.toString("base64").replace(/=+$/, "") ===
        data.content.replace(/=+$/, ""),
      "Файл Excel прочитать не удалось",
    );
    const sheets = await listXlsxSheets(buffer);
    if (!data.sheetId) {
      const first = await parseXlsxSheet(buffer, sheets[0].id);
      return { ...first, table: first, sheets, total: first.rows.length };
    }
    const table = await parseXlsxSheet(buffer, data.sheetId);
    return { ...table, table, sheets, total: table.rows.length };
  }
  if (format === "xls")
    throw new Error(
      "Формат .xls не поддерживается. Сохраните книгу как .xlsx и загрузите снова.",
    );
  throw new Error("Поддерживаются файлы CSV и .xlsx");
}
if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  const dataDir = process.env.DMAILIO_DATA || join(here, "data");
  await mkdir(dataDir, { recursive: true });
  const port = Number(process.env.PORT || 9100);
  const publicURL =
    process.env.DMAILIO_PUBLIC_URL || `http://localhost:${port}`;
  const authConfig = loadAuthConfig(process.env, publicURL);
  const marketing = await configuredMarketing();
  let store = null;
  let gateway = null;
  let worker = null;
  let accounts = null;
  if (authConfig.multiTenant) {
    const authStore = new AuthStore(
      join(dataDir, "auth.sqlite"),
      process.env.DMAILIO_KEY,
    );
    const tenants = new TenantManager({
      dataDir,
      key: process.env.DMAILIO_KEY,
      publicURL,
      authStore,
    });
    accounts = { config: authConfig, authStore, tenants };
    tenants.start();
    if (authConfig.passwordEnabled) {
      store = new Store(
        join(dataDir, "outreach.sqlite"),
        process.env.DMAILIO_KEY,
      );
      gateway = new MailGateway(store, publicURL);
      worker = new Worker(store, gateway);
      worker.start();
    }
  } else {
    store = new Store(
      join(dataDir, "outreach.sqlite"),
      process.env.DMAILIO_KEY,
    );
    gateway = new MailGateway(store, publicURL);
    worker = new Worker(store, gateway);
    worker.start();
  }
  const app = createApp({
    store,
    gateway,
    worker,
    publicURL,
    password: process.env.DMAILIO_PASSWORD,
    marketing,
    accounts,
  });
  app.listen(port, process.env.HOST || "127.0.0.1", () =>
    console.log(
      `Dmailio outreach (${authConfig.multiTenant ? "multi-tenant" : "single-tenant"}): ${publicURL}`,
    ),
  );
  const stop = () => {
    worker?.stop();
    accounts?.tenants?.stop();
    app.close(async () => {
      while (worker?.inFlight)
        await new Promise((resolve) => setTimeout(resolve, 100));
      await accounts?.tenants?.closeAll();
      accounts?.authStore?.close();
      store?.close();
      await marketing.close?.();
      process.exit(0);
    });
  };
  process.on("SIGTERM", stop);
  process.on("SIGINT", stop);
}

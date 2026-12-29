import { test, expect } from "@playwright/test";
import { tmpdir } from "node:os";
import { join } from "node:path";

const password = "fixture-password-only";
for (const width of [1440, 390]) {
  test.describe("Telegram " + width, () => {
    test.use({ viewport: { width, height: 900 } });
    let errors;
    test.beforeEach(async ({ page, baseURL }, info) => {
      errors = [];
      page.on("pageerror", (err) => errors.push(err.message));
      page.on("console", (msg) => {
        if (
          msg.type() === "error" &&
          !/^Failed to load resource: .*\b(401|404|409)\b/.test(msg.text())
        )
          errors.push(msg.text());
      });
      if (!info.title.includes("login"))
        expect(
          (
            await page.request.post("/api/login", {
              headers: { Origin: baseURL },
              data: { password },
            })
          ).ok(),
        ).toBeTruthy();
    });
    test.afterEach(() => expect(errors).toEqual([]));
    async function inspect(page, name) {
      await page.evaluate(() => document.fonts.ready);
      expect(
        await page.evaluate(() => document.documentElement.scrollWidth),
      ).toBe(width);
      if (process.env.SPRINT_SCREENSHOTS)
        await page.screenshot({
          path: join(tmpdir(), `tg1-${name}-${width}.png`),
          fullPage: true,
        });
    }
    test("login restores off-page thread, history, missing message and warm leads", async ({
      page,
    }) => {
      const writes = [],
        filters = [];
      page.on("request", (r) => {
        if (r.method() !== "GET" && r.url().includes("/api/mailbox/"))
          writes.push(r.url());
      });
      await page.route("**/api/mailbox/conversations?*", (r) => {
        const status = new URL(r.request().url()).searchParams.get("status");
        filters.push(status);
        return r.fulfill({ json: { items: [], total: 0 } });
      });
      await page.route("**/api/mailbox/conversations/*", (r) => {
        const id = r.request().url().split("/").pop();
        if (id === "missing")
          return r.fulfill({ status: 404, json: { error: "Нет письма" } });
        const item = {
          id,
          subject: "Письмо " + id,
          from: "buyer@example.test",
          direction: "in",
          created: Date.now(),
          read: false,
          text: "Ответ по проекту",
        };
        return r.fulfill({
          json: {
            items: [item],
            chat: { contact: item.from, status: "new" },
            replyDrafts: [],
          },
        });
      });
      await page.goto("/#inbox?thread=abc");
      await page.getByLabel("Пароль").fill(password);
      await page.getByRole("button", { name: "Войти" }).click();
      const subject = (id) => page.getByText("Письмо " + id, { exact: true });
      await expect(subject("abc")).toBeVisible();
      await expect(page).toHaveURL(/#inbox\?thread=abc$/);
      await page.reload();
      await expect(subject("abc")).toBeVisible();
      await inspect(page, "thread");
      await page.goto("/#inbox?thread=xyz");
      await expect(subject("xyz")).toBeVisible();
      await page.goBack();
      await expect(subject("abc")).toBeVisible();
      await page.goForward();
      await expect(subject("xyz")).toBeVisible();
      await page.goto("/#inbox?thread=missing");
      await expect(page.getByText("Переписка недоступна")).toBeVisible();
      await page.getByText("Вернуться к списку", { exact: true }).click();
      await expect(page).toHaveURL(/#inbox$/);
      await expect(page.locator("[data-detail] .empty")).toContainText(
        "Выберите",
      );
      await page.goto("/#inbox?status=interested,call");
      await expect(
        page.getByText("Все тёплые сейчас", { exact: false }),
      ).toBeVisible();
      await expect.poll(() => filters.at(-1)).toBe("interested,call");
      await expect(
        page.locator('[data-status-filter][aria-pressed="true"]'),
      ).toHaveCount(2);
      await inspect(page, "warm");
      await page.getByText("Сбросить фильтр", { exact: true }).click();
      await expect.poll(() => filters.at(-1)).toBe("");
      expect(writes).toEqual([]);
    });
    test("mailbox and campaign details, return links and 404", async ({
      page,
      baseURL,
    }) => {
      const headers = { Origin: baseURL };
      const box = await (
        await page.request.post("/api/mailboxes", {
          headers,
          data: {
            email: "tg" + width + "@example.test",
            limit: 30,
            smtp: { host: "smtp.example.test", port: 465, password },
            imap: { host: "imap.example.test", port: 993, password },
          },
        })
      ).json();
      const campaign = await (
        await page.request.post("/api/campaigns/draft", {
          headers,
          data: { name: "Запуск " + width },
        })
      ).json();
      await page.goto("/#mailboxes/" + box.id);
      await expect(page.locator("#mailbox-detail-content")).toBeVisible();
      await expect(page.locator("main")).toContainText(box.email);
      const pause = page.getByRole("button", {
        name: "Поставить на паузу",
        exact: true,
      });
      await pause.press("Enter");
      const badge = page.getByText("На ручной паузе", { exact: true });
      await expect(badge).toBeVisible();
      await inspect(page, "paused");
      await page.reload();
      await expect(badge).toBeVisible();
      await page
        .getByRole("button", { name: "Снять с паузы", exact: true })
        .click();
      await expect(pause).toBeVisible();
      await expect(badge).toHaveCount(0);
      await page.locator("#mailbox-back").click();
      await expect(page).toHaveURL(/#mailboxes$/);
      await page.goto("/#campaigns/" + campaign.id);
      await expect(page.locator("#campaign-title")).toHaveText(campaign.name);
      await page.reload();
      await expect(page.locator("#campaign-title")).toHaveText(campaign.name);
      await page.locator("#back").click();
      await expect(page).toHaveURL(/#campaigns$/);
      for (const [section, path, label] of [
        ["campaigns", "campaigns/gone", "К списку кампаний"],
        ["mailboxes", "mailboxes/gone/detail", "К списку почт"],
      ]) {
        await page.route("**/api/" + path, (r) =>
          r.fulfill({ status: 404, json: { error: "Нет данных" } }),
        );
        await page.goto("/#" + section + "/gone");
        await expect(page.getByRole("alert")).toContainText("не найден");
        await page.getByText(label).click();
        await expect(page).toHaveURL(new RegExp("#" + section + "$"));
      }
    });
    test("first analytics and overview requests respect the link", async ({
      page,
      baseURL,
    }) => {
      const campaign = await (
        await page.request.post("/api/campaigns/draft", {
          headers: { Origin: baseURL },
          data: { name: "Аналитика " + width },
        })
      ).json();
      const queries = new Map();
      page.on("request", (r) => {
        const url = new URL(r.url());
        if (
          ["/api/analytics", "/api/analytics/overview"].includes(url.pathname)
        )
          if (!queries.has(url.pathname))
            queries.set(url.pathname, Object.fromEntries(url.searchParams));
      });
      for (const expected of [
        { from: "2026-10-01", to: "2026-10-07", tz: "Europe/Moscow" },
        { campaign: campaign.id, scope: "all" },
        { campaign: campaign.id, scope: "all", tz: "Asia/Tokyo" },
        { tz: "Europe/Moscow" },
        { period: "preset" },
      ]) {
        queries.clear();
        await page.goto(
          "/#analytics" +
            (expected.period ? "" : "?" + new URLSearchParams(expected)),
        );
        await expect.poll(() => queries.size).toBe(2);
        expect(queries.get("/api/analytics")).toMatchObject(expected);
        expect(queries.get("/api/analytics/overview")).toMatchObject(
          expected.period ? { campaign: "", days: "30" } : expected,
        );
        if (expected.scope)
          expect(queries.get("/api/analytics")).not.toHaveProperty("days");
        if (expected.period) {
          for (const q of queries.values()) {
            expect(q).not.toHaveProperty("scope");
            expect(q).not.toHaveProperty("tz");
          }
        }
        await expect(page.locator(".response-funnel")).toBeVisible();
      }
    });
    test("connection lifecycle, conflict, privacy and independent event settings", async ({
      page,
    }) => {
      const actions = [],
        saves = [];
      let config = {
        telegramEnabled: true,
        hasTelegramToken: true,
        telegramChatId: "686698100",
        webhookEnabled: false,
        webhookUrl: "",
        hasWebhookSecret: false,
        events: { newReply: true, warmLead: true, mailboxAlert: true },
        telegram: {
          interactiveEnabled: false,
          hideBody: false,
          webhookState: "inactive",
          botUsername: "Dmailio_bot",
          lastOutboundAt: 1798000000000,
          lastInboundAt: null,
          events: {
            newReply: true,
            warmLead: true,
            authRequired: true,
            spamRblBlock: true,
            policyBlock: true,
          },
          digest: {
            weekday: 1,
            time: "09:00",
            timezone: "Europe/Moscow",
            empty: "skip",
          },
        },
      };
      await page.route("**/api/notifications", (r) => {
        if (r.request().method() === "PUT") {
          const data = r.request().postDataJSON();
          saves.push(data);
          config = {
            ...config,
            ...data,
            telegram: { ...config.telegram, ...data.telegram },
          };
        }
        return r.fulfill({
          json: {
            ok: true,
            config,
            log: [
              ...[
                "campaign_completed",
                "warmup_complete",
                "sync_error",
                "bounce_spike",
                "spam_spike",
                "worker_health",
                "tg_reply_sent",
                "tg_action",
                "inbox_incoming",
              ].map((event) => ({
                channel: "telegram",
                event,
                ok: true,
                created: 1798000000000,
                detail: "Отправлено",
              })),
              {
                channel: "telegram",
                event: "weekly_digest",
                ok: true,
                created: 1798000000000,
                detail: "Отправлено",
              },
            ],
          },
        });
      });
      const lastInboundAt = Date.UTC(2026, 11, 26, 12);
      const lastOutboundAt = Date.UTC(2026, 11, 25, 12);
      await page.route("**/api/telegram/connection", (r) => {
        const { action } = r.request().postDataJSON();
        actions.push(action);
        if (actions.length === 4)
          return r.fulfill({
            status: 409,
            json: {
              code: "WEBHOOK_CONFLICT",
              error: "Webhook занят другим сервисом",
            },
          });
        Object.assign(config.telegram, {
          lastInboundAt,
          lastOutboundAt,
          webhookState: action === "remove" ? "inactive" : "active",
          interactiveEnabled: action === "register",
        });
        return r.fulfill({
          json: {
            ok: true,
            ...(action === "check" ? {} : { config }),
            chatAccessible: true,
            botUsername: "Dmailio_bot",
            webhookState: config.telegram.webhookState,
            detail: "Связь проверена",
          },
        });
      });
      await page.goto("/#notifications");
      const host = page.locator(".notifications");
      const click = (name) =>
        host.getByRole("button", { name, exact: true }).click();
      await expect(host.locator("tbody")).toContainText("Еженедельный отчёт");
      for (const label of [
        "Кампания завершена",
        "Прогрев от 14 дней",
        "Сбой синхронизации IMAP",
        "Рост отказов",
        "Попадания в спам",
        "Сбой воркера",
        "Ответ из Telegram",
        "Действие в Telegram",
        "Входящее в Инбокс",
      ])
        await expect(
          host.getByRole("cell", { name: label, exact: true }),
        ).toBeVisible();
      await page.locator("[name=telegramChatId]").focus();
      await page.keyboard.press("Tab");
      await expect(host.locator(":focus-visible")).toHaveCount(1);
      const status = host.locator("[data-connection-status]");
      await expect(status).toContainText(
        "Последний входящий сигнал от бота · —",
      );
      await click("Проверить связь");
      await expect(host.getByText("Связь проверена")).toBeVisible();
      const [inbound, outbound] = await page.evaluate(
        (values) => values.map((t) => new Date(t).toLocaleString("ru-RU")),
        [lastInboundAt, lastOutboundAt],
      );
      await expect(status).toContainText(
        "Последний входящий сигнал от бота · " + inbound,
      );
      await expect(status).toContainText("Последняя отправка · " + outbound);
      await expect(host.locator("[data-webhook]")).toHaveText("Активен");
      await expect(
        host.locator('[name="interactiveEnabled"]'),
      ).not.toBeChecked();
      await expect(
        host.getByRole("button", { name: "Подключить Webhook" }),
      ).toBeVisible();
      await inspect(page, "reconnect");
      await click("Подключить Webhook");
      await expect(host.locator("[data-webhook]")).toHaveText("Активен");
      await inspect(page, "notifications");
      await click("Отключить Webhook");
      await expect(host.locator("[data-webhook]")).toHaveText("Не подключён");
      await click("Подключить Webhook");
      await expect(host.locator("[data-webhook]")).toHaveText("Конфликт");
      await expect(
        host.getByText("Webhook занят другим сервисом"),
      ).toBeVisible();
      expect(actions).toEqual(["check", "register", "remove", "register"]);
      const field = (name) => host.locator('[name="' + name + '"]');
      for (const key of [
        "interactiveEnabled",
        "hideBody",
        "tg-weeklyDigest",
        "tg-workerHealth",
        "tg-inboxIncoming",
      ])
        await field(key).check();
      await field("tg-newReply").uncheck();
      await field("weekday").selectOption("7");
      await field("time").fill("13:20");
      await field("timezone").selectOption("Asia/Tokyo");
      await field("empty").selectOption("compact");
      await click("Сохранить настройки");
      await expect(host.locator(".notify-save output")).toContainText(
        "сохранены",
      );
      expect(saves[0]).toMatchObject({
        events: { newReply: true },
        telegram: {
          interactiveEnabled: true,
          hideBody: true,
          events: {
            newReply: false,
            inboxIncoming: true,
            weeklyDigest: true,
            workerHealth: true,
          },
          digest: {
            weekday: 7,
            time: "13:20",
            timezone: "Asia/Tokyo",
            empty: "compact",
          },
        },
      });
      expect(Object.keys(saves[0].telegram.events)).toHaveLength(13);
      await expect(field("time")).toHaveValue("13:20");
    });
  });
}

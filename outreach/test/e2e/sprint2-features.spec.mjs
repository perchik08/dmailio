import { test, expect } from "@playwright/test";
import { join } from "node:path";
import { tmpdir } from "node:os";
for (const width of [1440, 390]) {
  test.describe("Sales inbox " + width, () => {
    test.use({ viewport: { width, height: 900 } });
    let errors;
    test.beforeEach(async ({ page, baseURL }) => {
      errors = [];
      page.on("pageerror", (error) => errors.push(error.message));
      page.on("console", (msg) => {
        if (msg.type() === "error") errors.push(msg.text());
      });
      expect(
        (
          await page.request.post("/api/login", {
            headers: { Origin: baseURL },
            data: { password: "fixture-password-only" },
          })
        ).ok(),
      ).toBeTruthy();
    });
    test.afterEach(() => expect(errors).toEqual([]));
    async function inspect(page, name) {
      await page.evaluate(() => document.fonts.ready);
      if (process.env.SPRINT_SCREENSHOTS)
        await page.screenshot({
          path: join(tmpdir(), `s2-${name}-${width}.png`),
          fullPage: name === "notifications",
        });
      expect(
        await page.evaluate(() => document.documentElement.scrollWidth),
      ).toBe(width);
    }
    test("filters, statuses, notes and unread alignment", async ({ page }) => {
      let note = "",
        status = "new";
      const item = {
        id: "lead",
        created: Date.now(),
        subject: "Обсуждение проекта",
        from: "client@example.test",
        contact: "client@example.test",
        direction: "in",
        read: true,
        text: "Предлагаю обсудить условия.",
      };
      await page.route("**/api/mailbox/conversations?*", (r) =>
        r.fulfill({
          json: {
            items: [
              { ...item, status, hasNote: !!note, unreadCount: 1 },
              {
                ...item,
                id: "other",
                status: "later",
                hasNote: true,
                unreadCount: 99,
                created: 1,
              },
            ],
          },
        }),
      );
      const statusRequests = [];
      page.on("request", (request) => {
        const path = new URL(request.url()).pathname;
        if (
          request.method() === "POST" &&
          path.startsWith("/api/mailbox/conversations/")
        )
          statusRequests.push(path);
      });
      await page.route("**/api/mailbox/conversations/lead", (r) => {
        if (r.request().method() === "GET")
          return r.fulfill({
            json: {
              items: [item],
              chat: { ...item, status },
              replyDrafts: [],
              note,
              noteUpdated: null,
            },
          });
        expect(r.request().method()).toBe("POST");
        const data = r.request().postDataJSON();
        expect(data.action).toBe("status");
        status = data.status;
        return r.fulfill({ json: { status } });
      });
      await page.route("**/api/mailbox/conversations/lead/note", (r) => {
        expect(r.request().method()).toBe("PUT");
        note = r.request().postDataJSON().note;
        return r.fulfill({ json: { ok: true, note, updated: Date.now() } });
      });
      await page.goto("/#inbox");
      const badges = page.locator(".chat-unread-count");
      await expect(badges).toHaveCount(2);
      await inspect(page, "list");
      const edges = await badges.evaluateAll((nodes) =>
        nodes.map((node) => {
          const { left, right } = node.getBoundingClientRect();
          return [left, right];
        }),
      );
      expect(edges[0]).toEqual(edges[1]);
      const toggle = page.locator("[data-filters-toggle]");
      if (width === 390) await toggle.click();
      for (const key of ["call", "later"]) {
        const filter = page.locator(`[data-status-filter="${key}"]`);
        const sent = page.waitForRequest(
          (r) => new URL(r.url()).searchParams.get("status") === key,
        );
        await filter.click();
        await sent;
        await filter.click();
      }
      if (width === 390) await toggle.click();
      await page.locator('[data-message="lead"]').click();
      const select = page.locator("[data-chat-label]");
      for (const key of ["call", "later"]) {
        await select.selectOption(key);
        await expect.poll(() => status).toBe(key);
        await expect(select).toBeEnabled();
      }
      expect(statusRequests).toEqual([
        "/api/mailbox/conversations/lead",
        "/api/mailbox/conversations/lead",
      ]);
      const bar = page.locator(".chat-note");
      for (const value of ["Созвон в пятницу", "В 15:00", ""]) {
        await bar.getByRole("button").click();
        await bar.locator("textarea").fill(value);
        await bar.getByText("Сохранить").click();
        await expect(bar).toContainText(value || "Добавить заметку");
        expect(note).toBe(value);
        await expect(
          page.locator('[data-message="lead"] .note-marker'),
        ).toHaveCount(value ? 1 : 0);
        if (value === "В 15:00") await inspect(page, "note");
      }
      await page.locator("[data-turn-reply]").first().click();
      await expect(
        page.locator(".full-mail-inline-reply [data-snippets-btn]"),
      ).toBeVisible();
      await page.route("**/api/notifications", (r) =>
        r.fulfill({ json: { config: { events: {} }, log: [] } }),
      );
      await expect(page.locator("#notice")).toHaveText("Заметка удалена");
      if (width === 390) await page.locator(".outreach-menu").click();
      await page.locator('[data-nav="notifications"]').click();
      await expect(page.locator(".notifications form")).toBeVisible();
      await expect(page.locator("#notice")).toBeEmpty({ timeout: 1000 });
    });

    test("snippet CRUD, insertion at caret and deliverability", async ({
      page,
    }) => {
      let items = [];
      await page.route("**/api/mailbox/conversations?*", (r) =>
        r.fulfill({ json: { items: [] } }),
      );
      await page.route("**/api/snippets**", (r) => {
        const req = r.request();
        if (req.method() === "GET") return r.fulfill({ json: { items } });
        if (req.method() === "DELETE") {
          items = [];
          return r.fulfill({ json: { ok: true, removed: true } });
        }
        expect(req.method()).toBe(items.length ? "PUT" : "POST");
        items = [{ id: "sample", ...req.postDataJSON() }];
        return r.fulfill({ json: { ok: true, item: items[0] } });
      });
      await page.route("**/api/mailbox/deliverability", (r) =>
        r.fulfill({ json: { score: 90, level: "high", label: "Высокая" } }),
      );
      await page.goto("/#inbox");
      await page.locator("[data-new]").click();
      const editor = page.locator(".ql-editor");
      await editor.fill("АБ");
      await editor.press("End");
      await editor.press("ArrowLeft");
      const button = page.locator("[data-snippets-btn]");
      const picker = page.locator("#snippet-picker");
      await button.click();
      await picker.getByText("Создать первый шаблон").click();
      const dialog = page.locator(".snippet-dialog");
      await dialog.getByLabel("Название").fill("Встреча");
      await dialog.getByLabel("Короткая метка").fill("demo");
      await dialog.getByLabel("Текст шаблона").fill("В пятницу");
      await dialog.getByText("Сохранить", { exact: true }).click();
      await dialog.getByText("Изменить").click();
      await dialog.getByLabel("Текст шаблона").fill("В четверг");
      await dialog.getByText("Сохранить", { exact: true }).click();
      await expect.poll(() => items[0]?.body).toBe("В четверг");
      await inspect(page, "dialog");
      await page.keyboard.press("Escape");
      await expect(dialog).toBeHidden();
      await button.click();
      await picker.getByRole("searchbox").fill("demo");
      await expect(picker).toContainText("В четверг");
      await inspect(page, "picker");
      const box = await picker.boundingBox(),
        dock = await page.locator("[data-deliverability]").boundingBox();
      expect(
        box.y + box.height <= dock.y || box.y >= dock.y + dock.height,
      ).toBeTruthy();
      const scored = page.waitForRequest(
        (r) =>
          r.url().endsWith("/deliverability") &&
          r.postDataJSON().body.includes("В четверг"),
      );
      await picker.getByText("Встреча").click();
      await expect(editor).toHaveText("АВ четвергБ");
      await expect(editor).toBeFocused();
      await expect(page.locator('textarea[name="body"]')).toHaveValue(
        /АВ четвергБ/,
      );
      await scored;
      await button.click();
      await picker.getByRole("searchbox").press("Escape");
      await expect(picker).toBeHidden();
      await button.click();
      await picker.getByText("Управление шаблонами").click();
      page.once("dialog", (d) => d.accept());
      await dialog.getByText("Удалить").click();
      await expect(dialog).toContainText("Шаблон удалён");
      await page.mouse.click(2, 2);
      await expect(dialog).toBeHidden();
    });

    test("notifications save, tests, log and explicit secret removal", async ({
      page,
    }) => {
      let config = {
        telegramEnabled: false,
        hasTelegramToken: false,
        telegramChatId: "",
        webhookEnabled: false,
        hasWebhookSecret: false,
        webhookUrl: "",
        events: { newReply: false, warmLead: false, mailboxAlert: false },
      };
      const log = [],
        saves = [];
      await page.route("**/api/notifications", (r) => {
        if (r.request().method() === "GET")
          return r.fulfill({ json: { config, log } });
        expect(r.request().method()).toBe("PUT");
        const data = r.request().postDataJSON();
        saves.push(data);
        const {
          telegramBotToken,
          webhookSecret,
          clearTelegramToken,
          clearWebhookSecret,
          ...rest
        } = data;
        config = {
          ...rest,
          hasTelegramToken:
            !clearTelegramToken &&
            (!!telegramBotToken || config.hasTelegramToken),
          hasWebhookSecret:
            !clearWebhookSecret && (!!webhookSecret || config.hasWebhookSecret),
        };
        return r.fulfill({ json: { ok: true, config } });
      });
      await page.route("**/api/notifications/test", (r) => {
        expect(r.request().method()).toBe("POST");
        const { channel } = r.request().postDataJSON();
        const ok = channel === "telegram",
          detail = ok ? "Сообщение принято" : "Ошибка отправки (HTTP 503)";
        log.unshift({
          id: log.length,
          channel,
          event: "test",
          created: Date.now(),
          detail,
          ok,
        });
        return r.fulfill({ json: { ok, detail, log } });
      });
      await page.goto("/");
      if (width === 390) await page.locator(".outreach-menu").click();
      await page.locator('[data-nav="notifications"]').click();
      await expect(page).toHaveURL(/#notifications$/);
      const host = page.locator(".notifications");
      await expect(host).toContainText("Отправок пока нет");
      for (const field of await host.locator('input[type="checkbox"]').all())
        await field.check();
      const values = {
        telegramBotToken: "123:abc",
        telegramChatId: "-100123",
        webhookUrl: "https://example.test/hook",
        webhookSecret: " secret ",
      };
      for (const [name, value] of Object.entries(values))
        await host.locator(`[name="${name}"]`).fill(value);
      const save = host.getByText("Сохранить настройки");
      await save.click();
      await expect(host.getByPlaceholder(/Токен сохранён/)).toHaveValue("");
      expect(saves[0]).toEqual({
        ...values,
        telegramEnabled: true,
        webhookEnabled: true,
        events: { newReply: true, warmLead: true, mailboxAlert: true },
      });
      for (const channel of ["telegram", "webhook"]) {
        await host.locator(`[data-test-channel="${channel}"]`).click();
        await expect(host.locator("tbody")).toContainText(
          channel === "telegram" ? "Доставлено" : "HTTP 503",
        );
      }
      await expect(
        host.locator('[data-test-channel="webhook"] + output'),
      ).toHaveText("Ошибка отправки (HTTP 503)");
      await expect(host.locator("tbody tr")).toHaveCount(2);
      await inspect(page, "notifications");
      await host.getByText("Очистить токен").click();
      await host.getByText("Очистить", { exact: true }).click();
      await host.locator('[name="telegramEnabled"]').uncheck();
      await save.click();
      await expect.poll(() => saves.length).toBe(2);
      expect(saves[1]).toMatchObject({
        clearTelegramToken: true,
        clearWebhookSecret: true,
      });
      expect(saves[1]).not.toHaveProperty("telegramBotToken");
      expect(saves[1]).not.toHaveProperty("webhookSecret");
    });

    test("late settings response cannot replace another screen", async ({
      page,
    }) => {
      const pending = Promise.withResolvers();
      await page.route("**/api/notifications", (r) => pending.resolve(r));
      await page.goto("/#notifications");
      const route = await pending.promise;
      if (width === 390) await page.locator(".outreach-menu").click();
      await page.locator('[data-nav="suppressions"]').click();
      await expect(page.locator(".stop-results")).toBeVisible();
      await route.fulfill({ json: { config: { events: {} }, log: [] } });
      await expect(page.locator("h1")).toHaveText("Стоп-лист");
    });
  });
}

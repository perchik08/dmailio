import { test, expect } from "@playwright/test";
import { join } from "node:path";
import { tmpdir } from "node:os";
for (const width of [1440, 390]) {
  test.describe("Outreach " + width, () => {
    test.use({ viewport: { width, height: 900 } });
    let errors;
    test.beforeEach(async ({ page, baseURL }) => {
      errors = [];
      page.on("pageerror", (e) => errors.push(e.message));
      page.on("console", (m) => {
        if (m.type() === "error") errors.push(m.text());
      });
      page.on("response", (r) => {
        if (r.status() >= 400) errors.push(r.url());
      });
      const login = await page.request.post("/api/login", {
        headers: { Origin: baseURL },
        data: { password: "fixture-password-only" },
      });
      expect(login.ok()).toBeTruthy();
    });
    test.afterEach(() => expect(errors).toEqual([]));
    async function inspect(page, name) {
      await page.evaluate(() => document.fonts.ready);
      if (process.env.SPRINT_SCREENSHOTS)
        await page.screenshot({
          path: join(tmpdir(), `outreach-${name}-${width}.png`),
        });
      expect(
        await page.evaluate(() => document.documentElement.scrollWidth),
      ).toBe(width);
    }
    test("stop list filters, partial import and deletion", async ({ page }) => {
      let items = [];
      await page.route("**/api/suppressions**", async (route) => {
        const req = route.request(),
          url = new URL(req.url());
        if (req.method() === "POST") {
          const { entries, note, reason } = req.postDataJSON();
          expect(entries).toEqual(["@company.ru", "wrong"]);
          items = [
            {
              entry: entries[0],
              scope: "domain",
              reason,
              note,
              created: Date.now(),
            },
          ];
          return route.fulfill({
            json: { ok: true, added: 1, skipped: 0, invalid: ["wrong"], items },
          });
        }
        if (req.method() === "DELETE") {
          expect(url.pathname).toBe("/api/suppressions/%40company.ru");
          items = [];
          return route.fulfill({ json: { ok: true, removed: true } });
        }
        const n = items.length;
        return route.fulfill({
          json: {
            items,
            total: n,
            counts: {
              all: n,
              email: 0,
              domain: n,
              bounce: 0,
              unsubscribe: 0,
              manual: n,
            },
          },
        });
      });
      await page.goto("/");
      if (width === 390) await page.locator(".outreach-menu").click();
      await page.locator('[data-nav="suppressions"]').click();
      await expect(page).toHaveURL(/#suppressions$/);
      await expect(page.locator(".stop-results")).toContainText("пуст");
      await page.locator(".stop-add textarea").fill("@company.ru\nwrong");
      await page.locator(".stop-add input").fill("Конкурент");
      await page.locator(".stop-add button").click();
      await expect(page.locator("output")).toContainText("wrong");
      await expect(page.locator(".stop-results")).toContainText("Конкурент");
      await inspect(page, "list");
      const filtered = page.waitForRequest(
        (r) =>
          r.url().includes("scope=domain") && r.url().includes("q=company"),
      );
      await page.locator(".stop-list input").fill("company");
      await page.locator('[data-key="scope"][value="domain"]').click();
      await filtered;
      let confirmation;
      page.once("dialog", (d) => {
        confirmation = d.message();
        return d.accept();
      });
      await page.locator("[data-remove]").click();
      expect(confirmation).toContain(
        "уже отписанные контакты и блокировки по домену не изменятся",
      );
      await expect(page.locator(".stop-results")).toContainText(
        "Нет совпадений",
      );
    });
    test("thread menu closes and blocks external contact", async ({ page }) => {
      const message = {
        id: "contact",
        direction: "out",
        created: Date.now(),
        to: ["person@company.ru"],
        from: "me@example.test",
        read: true,
        subject: "Встреча",
        status: "new",
      };
      await page.route("**/api/mailbox/conversations?*", (r) =>
        r.fulfill({ json: { items: [message] } }),
      );
      await page.route("**/api/mailbox/conversations/contact", (r) =>
        r.fulfill({ json: { items: [message], replyDrafts: [] } }),
      );
      const domain = width === 390;
      await page.route("**/api/suppressions", (r) => {
        expect(r.request().postDataJSON()).toEqual({
          entry: domain ? "@company.ru" : message.to[0],
          reason: "manual",
        });
        return r.fulfill({
          json: { ok: true, added: 1, skipped: 0, invalid: [], items: [] },
        });
      });
      await page.goto("/#inbox");
      await page.locator("[data-message]").click();
      const button = page.locator(".stop-trigger"),
        menu = page.locator("#stop-menu");
      await button.click();
      await page.keyboard.press("Escape");
      await expect(menu).toBeHidden();
      await button.click();
      await page.mouse.click(2, 2);
      await expect(menu).toBeHidden();
      await button.click();
      await expect(menu).toBeVisible();
      await inspect(page, "thread");
      await menu
        .getByText(domain ? /весь домен/ : /Заблокировать адрес/)
        .click();
      await expect(button).toHaveText("В стоп-листе");
    });
    test("lead checks, unsaved sequence and domain cap", async ({
      page,
      baseURL,
    }) => {
      const post = async (path, data) =>
        (
          await page.request.post("/api/" + path, {
            headers: { Origin: baseURL },
            data,
          })
        ).json();
      const c = await post("campaigns/draft", {
        name: "Проверка базы " + width,
      });
      const email = "info" + width + "@company.ru";
      await post("campaigns/" + c.id + "/import", { csv: "email\n" + email });
      await page.route("**/leads-health?*", (r) => {
        const dns = r.request().url().endsWith("=1");
        return r.fulfill({
          json: {
            total: 6,
            checkedDns: dns,
            checkedDomains: dns ? 5 : 0,
            truncatedDomains: false,
            counts: {
              healthy: dns ? 0 : 3,
              suppressed: 1,
              role: 1,
              noMx: Number(dns),
              nullMx: Number(dns),
              implicitMx: Number(dns),
              dnsUnavailable: Number(dns),
            },
            issues: [
              {
                email,
                flags: dns ? ["role", "no_mx"] : ["role"],
                severity: dns ? "critical" : "warn",
                detail: "Общий ящик",
              },
              {
                email: "blocked@example.test",
                flags: ["suppressed"],
                severity: "critical",
                detail: "Адрес заблокирован",
              },
              {
                email: "invalid-email",
                flags: ["invalid"],
                severity: "critical",
                detail: "Некорректный email",
              },
              ...(dns
                ? [
                    {
                      email: "contact@null.test",
                      flags: ["null_mx"],
                      severity: "critical",
                      detail: "Домен не принимает почту",
                    },
                    {
                      email: "contact@implicit.test",
                      flags: ["implicit_mx"],
                      severity: "warn",
                      detail: "Используется адрес домена",
                    },
                    {
                      email: "contact@offline.test",
                      flags: ["dns_unavailable"],
                      severity: "info",
                      detail: "Повторите проверку позже",
                    },
                  ]
                : []),
            ],
          },
        });
      });
      let payload;
      await page.route("**/campaigns/*/deliverability", (r) => {
        payload = r.request().postDataJSON();
        return r.fulfill({
          json: {
            ready: true,
            score: 84,
            level: "high",
            summary: "Можно отправлять",
            senders: [{ email: "sales@company.ru", ok: true, issues: [] }],
            steps: [
              {
                index: 0,
                subject: payload.steps[0].subject,
                score: 84,
                level: "high",
                factors: [
                  {
                    label: "Ссылки",
                    severity: "warn",
                    detail: "Много ссылок",
                    delta: -16,
                  },
                ],
              },
            ],
            factors: [
              {
                label: "Null MX",
                severity: "error",
                detail: "Домен не принимает почту",
                delta: -75,
              },
            ],
          },
        });
      });
      await page.goto("/");
      await page.locator(`[data-campaign="${c.id}"]`).click();
      const panel = page.locator(".campaign-audit");
      await expect(panel).toContainText("Ролевые: 1");
      await panel.getByText("Проверить MX доменов").click();
      await expect(panel).toContainText("Нет MX / Null MX: 2");
      await panel.locator("summary").click();
      await expect(panel.locator("details .badge")).toHaveText([
        "Ролевой адрес",
        "Нет MX",
        "В стоп-листе",
        "Некорректный адрес",
        "Null MX",
        "Без MX (есть A)",
        "DNS недоступен",
      ]);
      await expect(panel).toContainText("Общий ящик");
      await inspect(page, "leads");
      await page.locator('[data-tab="sequence"]').click();
      await expect(panel).toContainText("84%");
      await page.locator("#subject").fill("Встреча");
      await expect.poll(() => payload.steps[0].subject).toBe("Встреча");
      expect(payload.mailboxes).toEqual(c.mailboxIds);
      await panel.locator("summary").click();
      await expect(
        panel.getByText("Много ссылок", { exact: false }).last(),
      ).toBeVisible();
      await expect(panel.getByText("Null MX (-75)", { exact: true })).toHaveCSS(
        "color",
        "rgb(174, 64, 73)",
      );
      await inspect(page, "score");
      await page.locator('[data-tab="settings"]').click();
      const cap = page.locator("#domainCap");
      await expect(cap).toHaveValue("0");
      await cap.fill("3");
      await page.locator("#cap-help").scrollIntoViewIfNeeded();
      await expect(page.locator("#cap-help")).toHaveCSS("font-size", "12px");
      await inspect(page, "settings");
      await page.route("**/api/campaigns", (r) =>
        r.fulfill({ json: r.request().postDataJSON() }),
      );
      const save = page.waitForRequest("**/api/campaigns");
      await page.locator("#save").click();
      expect((await save).postDataJSON().schedule.domainCap).toBe(3);
      await expect(page.locator("#notice")).toContainText("Кампания сохранена");
      await expect(cap).toHaveValue("3");
    });
  });
}

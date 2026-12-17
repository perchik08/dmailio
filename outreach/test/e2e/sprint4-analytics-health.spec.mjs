import { test, expect } from "@playwright/test";
import { join } from "node:path";
import { tmpdir } from "node:os";

for (const width of [1440, 390]) {
  test(
    "analytics funnel, exports and worker " + width,
    async ({ page, baseURL }) => {
      await page.setViewportSize({ width, height: 900 });
      const errors = [];
      page.on("pageerror", (e) => errors.push(e.message));
      page.on("console", (m) => {
        if (m.type() === "error") errors.push(m.text());
      });
      async function post(path, data) {
        const response = await page.request.post("/api/" + path, {
          headers: { Origin: baseURL },
          data,
        });
        expect(response.ok()).toBeTruthy();
        return response.json();
      }
      await post("login", { password: "fixture-password-only" });
      const name = "Знакомство с продуктом " + width;
      const { id } = await post("campaigns/draft", { name });
      const box = {
        id: "box",
        email: "outreach-team@example.test",
        verified: true,
        enabled: true,
        blocked: true,
        blockedReason: "SPAM_RBL_BLOCK",
      };
      let degraded = false;
      let running = true;
      await page.route("**/api/system/health", (route) =>
        route.fulfill({
          json: {
            ok: !degraded,
            status: degraded ? "degraded" : "ok",
            worker: { running, stale: degraded, lastTickAt: Date.now() },
            mailboxes: {
              active: degraded ? 0 : 1,
              total: 1,
              blocked: degraded ? 1 : 0,
              paused: 0,
            },
            mailboxesList: [
              {
                ...box,
                blocked: degraded,
                blockedReason: degraded ? box.blockedReason : null,
                lastSyncAt: Date.now(),
                lastError: degraded ? "AUTH_REQUIRED" : null,
              },
            ],
          },
        }),
      );
      await page.route("**/api/analytics/overview?*", (route) => {
        const params = new URL(route.request().url()).searchParams;
        const sent = params.has("from") ? 50 : 100;
        const stats = {
          sent,
          delivered: sent - 2,
          bounced: 2,
          replied: 10,
          warm: 5,
          bounceRate: 200 / sent,
          replyRate: Math.round(10000 / (sent - 2)) / 10,
          warmRate: Math.round(5000 / (sent - 2)) / 10,
        };
        return route.fulfill({
          json: {
            funnel: { ...stats, interested: 3, call: 2 },
            byCampaign: [{ id, name, status: "draft", ...stats }],
            byMailbox: [{ ...box, ...stats }],
          },
        });
      });
      await page.goto("/#analytics");
      const funnel = page.locator(".response-funnel");
      const health = page.locator(".system-health");
      const tables = page.locator(".breakdown");
      await expect(funnel.locator(".funnel-row")).toHaveText([
        /Отправлено.*100/s,
        /Доставлено.*98.*Отказы: 2/s,
        /Ответили.*10/s,
        /Тёплые лиды.*5.*Интересно: 3 · Созвон: 2/s,
      ]);
      const bars = funnel.locator("progress");
      for (const [i, rate] of [100, 98, 10.2, 5.1].entries()) {
        await expect(bars.nth(i)).toHaveJSProperty("max", 100);
        await expect(bars.nth(i)).toHaveJSProperty("value", rate);
        await expect(funnel.locator("progress + span").nth(i)).toHaveText(
          rate + "%",
        );
      }
      async function exportsFor(status, filters) {
        for (const ext of ["csv", "xlsx"]) {
          const link = funnel.getByRole("link", {
            name: "Экспорт " + ext.toUpperCase(),
          });
          const url = new URL(await link.getAttribute("href"), baseURL);
          expect(url.pathname).toBe("/api/analytics/responders." + ext);
          expect(Object.fromEntries(url.searchParams)).toEqual({
            ...filters,
            status,
          });
        }
      }
      await exportsFor("all", { campaign: "", days: "30" });
      await funnel.locator("select").selectOption("warm");
      await exportsFor("warm", { campaign: "", days: "30" });
      await expect(tables.first()).toContainText(name);
      await expect(tables.last()).toContainText("Заблокирован");
      await expect(tables.last()).toContainText(box.email);
      await expect(health).toContainText("Воркер активен");
      await health.locator("summary").click();
      running = false;
      await health.getByRole("button").click();
      await expect(health.locator(".health-line.warning")).toContainText(
        "Воркер остановлен",
      );
      await expect(health).not.toContainText("Воркер активен");
      running = true;
      degraded = true;
      await health.getByRole("button").click();
      await expect(health.locator("summary")).toContainText(
        "Заблокировано ящиков: 1",
      );
      await expect(health).toContainText("Спам-блокировка (RBL)");
      await expect(health).toContainText("Ошибка авторизации");
      await expect(health).not.toContainText(box.blockedReason);
      await page.evaluate(() => document.fonts.ready);
      if (process.env.SPRINT_SCREENSHOTS)
        await page.screenshot({
          fullPage: true,
          path: join(tmpdir(), "s4-" + width + ".png"),
        });
      expect(
        await page.evaluate(
          () => document.documentElement.scrollWidth - innerWidth,
        ),
      ).toBe(0);
      await page.locator(".range-trigger").click();
      await page.getByText("Последние 7 дней", { exact: true }).click();
      await page.locator("[data-apply]").click();
      await expect(funnel.locator("strong").first()).toHaveText("50");
      for (const table of await tables.all())
        await expect(table.locator("td").nth(2)).toHaveText("50");
      const day = (n) =>
        new Date(Date.now() - n * 86400000).toISOString().slice(0, 10);
      const range = { from: day(7), to: day(1) };
      await exportsFor("warm", { campaign: "", ...range });
      await page.locator("#analytics-filter .campaign-filter-trigger").click();
      await page.locator('[data-filter-value="' + id + '"]').click();
      await expect(tables).toHaveCount(1);
      await expect(tables).toContainText("По почтовым ящикам");
      await exportsFor("warm", { campaign: id, ...range });
      await page.locator(".range-trigger").click();
      await page.getByText("Последние 90 дней", { exact: true }).click();
      await page.locator("[data-apply]").click();
      await expect(funnel.locator("[data-format=csv]")).toHaveAttribute(
        "href",
        new RegExp("from=" + day(90)),
      );
      await exportsFor("warm", { campaign: id, from: day(90), to: day(1) });
      expect(errors).toEqual([]);
    },
  );
}

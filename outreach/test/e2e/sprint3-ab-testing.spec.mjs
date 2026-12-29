import { test, expect } from "@playwright/test";
import { tmpdir } from "node:os";
import { join } from "node:path";

for (const width of [1440, 390]) {
  test.describe("A/B " + width, () => {
    test.use({ viewport: { width, height: 900 } });
    test("separate letters, preview, analytics and variant controls", async ({
      page,
      baseURL,
    }) => {
      const errors = [];
      page.on("pageerror", (e) => errors.push(e.message));
      page.on("console", (m) => {
        if (m.type() === "error") errors.push(m.text());
      });
      async function inspect(name, locator) {
        await locator.evaluate((el) => el.scrollIntoView({ block: "center" }));
        await page.evaluate(() => document.fonts.ready);
        if (process.env.SPRINT_SCREENSHOTS)
          await page.screenshot({
            path: join(tmpdir(), `s3-${name}-${width}.png`),
          });
        expect(
          await page.evaluate(() => document.documentElement.scrollWidth),
        ).toBe(width);
        expect(
          await locator.evaluate((el) => el.scrollWidth <= el.clientWidth),
        ).toBe(true);
      }
      async function post(path, data) {
        const response = await page.request.post("/api/" + path, {
          headers: { Origin: baseURL },
          data,
        });
        expect(response.ok()).toBeTruthy();
        return response.json();
      }
      await post("login", { password: "fixture-password-only" });
      await post("mailboxes", {
        email: `ab-${width}@example.test`,
        verify: true,
        limit: 30,
        smtp: {
          host: "smtp.example.test",
          port: 465,
          password: "fixture-only",
        },
        imap: {
          host: "imap.example.test",
          port: 993,
          password: "fixture-only",
        },
      });
      const { id } = await post("campaigns/draft", {
        name: "Сравнение тем " + width,
      });
      const path = "/api/campaigns/" + id;
      await post("campaigns/" + id + "/import", {
        csv: "email\nlead" + width + "@example.test",
      });
      const campaign = await (await page.request.get(path)).json();
      await page.route("**" + path, (r) => r.fulfill({ json: campaign }));
      await page.route("**" + path + "/autosave", (r) => {
        Object.assign(campaign, r.request().postDataJSON());
        return r.fulfill({ json: { ok: true } });
      });
      await page.route("**" + path + "/deliverability", (r) => {
        const { steps } = r.request().postDataJSON();
        return r.fulfill({
          json: {
            score: 90,
            level: "high",
            summary: "Готово",
            senders: [],
            factors: [],
            steps: steps.map((s) => ({
              ...s,
              factors: [],
              variants: s.variants?.map((v) => ({
                ...v,
                score: v.id === "B" ? 87 : 93,
                level: "high",
              })),
            })),
          },
        });
      });
      const overviews = [];
      await page.route("**" + path + "/subject-overview", (r) => {
        expect(r.request().method()).toBe("POST");
        const { variantId, step, offset } = r.request().postDataJSON();
        overviews.push(variantId);
        const v = campaign.steps[step].variants.find(
          (item) => item.id === variantId,
        );
        return r.fulfill({
          json: {
            offset,
            size: 10,
            total: 1,
            rows: [
              {
                ...campaign.leads[0],
                subject: v.subject,
                snippet: v.body.replace(/<[^>]*>/g, ""),
              },
            ],
          },
        });
      });
      const previews = [];
      await page.route("**" + path + "/preview", (r) => {
        const { variantId, step } = r.request().postDataJSON();
        previews.push(variantId);
        const v = campaign.steps[step].variants.find(
          (item) => item.id === variantId,
        );
        return r.fulfill({ json: { subject: v.subject, html: v.body } });
      });
      await page.route("**" + path + "/ab-stats", (r) =>
        r.fulfill({
          json: {
            steps: [
              {
                step: 0,
                variants: campaign.steps[0].variants.map((v) => ({
                  ...v,
                  subject: v.subject + " — приглашение на встречу".repeat(6),
                  sent: 20,
                  opens: 10,
                  openRate: 50,
                  replies: 2,
                  replyRate: 10,
                  bounced: 1,
                  clicks: 3,
                  isWinner: v.id === "A",
                })),
              },
            ],
          },
        }),
      );
      const changes = [];
      await page.route("**" + path + "/steps/0/variants/B", (r) => {
        expect(r.request().method()).toBe("PATCH");
        const data = r.request().postDataJSON();
        changes.push(data);
        const { variants } = campaign.steps[0];
        variants[1].enabled = data.enabled;
        return r.fulfill({ json: { ok: true, step: 0, variants } });
      });
      await page.goto("/");
      await page.locator(`[data-campaign="${id}"]`).click();
      await page.locator("[data-tab=sequence]").click();
      const subject = page.locator("#subject"),
        body = page.locator(".ql-editor"),
        bar = page.locator(".ab-variants-bar");
      const tab = (id) => bar.locator(`[data-variant="${id}"]`);
      await subject.fill("Встреча в июне");
      await body.fill("Текст первого письма");
      await bar.getByText("+ Добавить вариант B (A/B-тест)").click();
      await expect(tab("B")).toHaveAttribute("aria-pressed", "true");
      await expect(page.locator(".sequence-card-title")).toContainText("A/B");
      await expect(body).toHaveText("Текст первого письма");
      await subject.fill("Приглашение на встречу");
      await body.fill("Второе письмо");
      await tab("A").click();
      await expect(subject).toHaveValue("Встреча в июне");
      await expect(body).toHaveText("Текст первого письма");
      await tab("B").click();
      await expect(subject).toHaveValue("Приглашение на встречу");
      await expect(body).toHaveText("Второе письмо");
      await bar.getByText("+ Вариант", { exact: true }).click();
      await expect(tab("C")).toHaveAttribute("aria-pressed", "true");
      await bar.getByText("+ Вариант", { exact: true }).click();
      await expect(tab("D")).toHaveAttribute("aria-pressed", "true");
      await expect(bar.locator("[data-add]")).toHaveCount(0);
      await bar.getByText("Удалить вариант").click();
      await tab("C").focus();
      await page.keyboard.press("Enter");
      await expect(tab("C")).toHaveAttribute("aria-pressed", "true");
      await bar.getByText("Удалить вариант").click();
      await expect(tab("C")).toHaveCount(0);
      await tab("B").click();
      await bar.getByText("Выключить").click();
      await expect(tab("B")).toContainText("Выкл");
      await tab("A").click();
      await expect(bar.getByText("Выключить")).toBeDisabled();
      await tab("B").click();
      await bar.getByText("Включить").click();
      const sidebar = page.locator(".sequence-card.selected .sequence-subject");
      await expect(sidebar).toHaveText("A: Встреча в июне");
      await tab("A").click();
      await bar.getByText("Выключить").click();
      await expect(sidebar).toHaveText("B: Приглашение на встречу");
      await bar.getByText("Включить").click();
      await tab("B").click();
      await expect(sidebar).toHaveText("A: Встреча в июне");
      await inspect("editor", bar);
      await expect(page.locator(".campaign-audit details")).toContainText(
        "87%",
      );
      await page.locator("#preview").click();
      await expect(page.locator("#preview-text h3")).toHaveText(
        "Приглашение на встречу",
      );
      expect(campaign.steps[0].subject).toBe("Встреча в июне");
      expect(campaign.steps[0].body).toContain("Текст первого письма");
      const overview = page.locator("#subject-overview");
      const summary = overview.locator("summary");
      await summary.click();
      await expect(overview.locator("strong")).toHaveText(
        "Приглашение на встречу",
      );
      await page.locator(".ab-preview [data-variant=A]").click();
      await expect(page.locator("#preview-text h3")).toHaveText(
        "Встреча в июне",
      );
      await expect(overview.locator("strong")).toHaveText("Встреча в июне");
      await expect(overview.locator("li span")).toHaveText(
        "Текст первого письма",
      );
      await inspect("overview", overview);
      await summary.click();
      await page.locator(".ab-preview [data-variant=B]").click();
      await expect(page.locator("#preview-text h3")).toHaveText(
        "Приглашение на встречу",
      );
      expect(overviews).toEqual(["B", "A"]);
      await summary.click();
      await expect(overview.locator("li span")).toHaveText("Второе письмо");
      expect(overviews).toEqual(["B", "A", "B"]);
      expect(previews).toEqual(["B", "A", "B"]);
      await page.keyboard.press("Escape");
      await page.locator("[data-tab=results]").click();
      const card = page.locator(".ab-results");
      await expect(card.getByText("Лидер")).toBeVisible();
      await expect(card).toContainText("10 (50%)");
      await inspect("results", card);
      const a = card.locator("[data-toggle-variant=A]"),
        b = card.locator("[data-toggle-variant=B]");
      await b.click();
      await expect(b).toHaveText("Включить");
      await expect(a).toBeDisabled();
      await b.click();
      await expect(a).toBeEnabled();
      expect(changes).toEqual([{ enabled: false }, { enabled: true }]);
      await page.locator("[data-tab=sequence]").click();
      await expect(body).toHaveText("Второе письмо");
      await bar.getByText("Удалить вариант").click();
      await expect(bar.locator("[data-add]")).toBeVisible();
      await expect(sidebar).toHaveText("Встреча в июне");
      await expect(body).toHaveText("Текст первого письма");
      await expect.poll(() => campaign.steps[0].variants).toBeUndefined();
      expect(errors).toEqual([]);
    });
  });
}

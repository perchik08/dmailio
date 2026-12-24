import { expect, test } from "@playwright/test";

for (const width of [1440, 390]) {
  test(
    "mailbox directory deep link, navigation and history at " + width,
    async ({ page, baseURL }) => {
      await page.setViewportSize({ width, height: 900 });
      const headers = { Origin: baseURL };
      const login = await page.request.post("/api/login", {
        headers,
        data: { password: "fixture-password-only" },
      });
      expect(login.ok()).toBe(true);
      const created = await page.request.post("/api/mailboxes", {
        headers,
        data: {
          email: "navigation-" + width + "@example.test",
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
        },
      });
      expect(created.ok()).toBe(true);
      const mailbox = await created.json();
      const directory = page.getByRole("heading", {
        name: "Почты",
        exact: true,
      });
      const campaigns = page
        .getByRole("heading", { name: "Кампании", exact: true })
        .first();
      const nav = page.locator('[data-nav="mailboxes"]');

      await page.goto("/#mailboxes");
      await expect(directory).toBeVisible();
      await expect(nav).toHaveAttribute("aria-current", "page");
      await page.reload();
      await expect(directory).toBeVisible();
      await page
        .locator(".mailbox-name")
        .filter({ hasText: mailbox.email })
        .click();
      await expect(page.locator("#mailbox-detail-content")).toBeVisible();
      await page.locator('[data-detail-tab="settings"]').click();
      await expect(page.locator("#mailbox-detail-content")).toHaveAttribute(
        "data-view",
        "settings",
      );
      await page.locator("#mailbox-back").click();
      await expect(directory).toBeVisible();
      await expect(page).toHaveURL(/\/#mailboxes$/);

      await page.goto("/#campaigns");
      await expect(campaigns).toBeVisible();
      if (width === 390)
        await page.getByRole("button", { name: "Меню", exact: true }).click();
      await nav.click();
      await expect(page).toHaveURL(/\/#mailboxes$/);
      await expect(directory).toBeVisible();
      await page.goBack();
      await expect(campaigns).toBeVisible();
      await page.goForward();
      await expect(directory).toBeVisible();
    },
  );
}

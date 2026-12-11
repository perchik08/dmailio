import { expect, test } from "@playwright/test";

for (const width of [1440, 390]) {
  test(`mailbox skeleton reserves the loaded layout at ${width}px`, async ({
    page,
    baseURL,
  }) => {
    await page.setViewportSize({ width, height: 900 });
    await page.emulateMedia({ reducedMotion: "reduce" });
    await page.goto("/");
    await page.getByLabel("Пароль").fill("fixture-password-only");
    await page.getByRole("button", { name: "Войти", exact: true }).click();
    await expect(
      page.getByRole("heading", { name: "Кампании", exact: true }).first(),
    ).toBeVisible();
    const result = await page.request.post("/api/mailboxes", {
      headers: { Origin: baseURL },
      data: {
        email: `layout-${width}@example.test`,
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
    expect(result.ok()).toBe(true);
    await page.reload();
    await expect(
      page.getByRole("heading", { name: "Кампании", exact: true }).first(),
    ).toBeVisible();
    await page.evaluate(() => document.fonts.ready);

    const pending = Promise.withResolvers();
    await page.route(
      "**/api/state",
      async (route) => {
        await pending.promise;
        await route.continue();
      },
      { times: 1 },
    );
    const geometry = (scope) =>
      scope.evaluate((root) =>
        [
          ".top",
          ".mailbox-summary",
          ".warmup-note",
          ".mailbox-toolbar",
          "tbody tr",
        ].map((selector) => {
          const { x, y, width, height } = root
            .querySelector(selector)
            .getBoundingClientRect();
          return [x, y, width, height].map(Math.round);
        }),
      );
    let loading;
    try {
      if (width < 500)
        await page.getByRole("button", { name: "Меню", exact: true }).click();
      await page.getByRole("button", { name: "Почты", exact: true }).click();
      const skeleton = page.locator('screen-skeleton[layout="mailboxes"]');
      await expect(skeleton).toBeVisible();
      loading = await geometry(skeleton);
    } finally {
      pending.resolve();
    }
    await expect(page.locator("#add-mailbox")).toBeVisible();
    expect(await geometry(page.locator("main"))).toEqual(loading);
  });
}

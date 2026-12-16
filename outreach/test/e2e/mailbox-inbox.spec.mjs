import { expect, test } from "@playwright/test";

test.describe("unread message counts", () => {
  test.use({ timezoneId: "UTC" });

  test("badges share both edges across date formats and inbox widths", async ({
    page,
    baseURL,
  }) => {
    await page.setViewportSize({ width: 1440, height: 920 });
    await page.clock.setFixedTime(new Date("2026-12-15T12:00:00Z"));
    const examples = [
      ["2026-12-15T08:29:00Z", "08:29", 1],
      ["2026-12-10T12:00:00Z", "10 дек.", 99],
      ["2026-12-09T12:00:00Z", "9 дек.", 12],
      ["2026-09-24T12:00:00Z", "24 сент.", 1],
      ["2025-11-24T12:00:00Z", "24.11.2025", 99],
    ];
    const items = examples.map(([timestamp, , unreadCount], i) => ({
      id: "thread-" + i,
      contact: "sender" + i + "@example.test",
      subject: "Переписка " + (i + 1),
      snippet: "Фрагмент письма",
      status: "new",
      read: false,
      created: Date.parse(timestamp),
      unreadCount,
    }));
    await page.route("**/api/mailbox/conversations?*", (route) =>
      route.fulfill({
        json: {
          items,
          total: items.length,
          counts: { answers: 0, other: items.length },
        },
      }),
    );
    const login = await page.request.post("/api/login", {
      headers: { Origin: baseURL },
      data: { password: "fixture-password-only" },
    });
    expect(login.ok()).toBe(true);
    await page.goto("/#inbox");
    const list = page.locator("#inbox-directory [data-list]");
    const badges = list.locator("button[data-message] .chat-unread-count");
    await expect(badges).toHaveText(
      examples.map(([, , count]) => String(count)),
    );
    await page.evaluate(() => document.fonts.ready);
    const listWidth = () => list.evaluate((el) => el.clientWidth);
    const divider = page.getByRole("separator", {
      name: "Ширина списка переписок",
    });
    for (const width of [470, 469, 390]) {
      await test.step("alignment at " + width + "px", async () => {
        if (width === 390) {
          await page.setViewportSize({ width, height: 844 });
          await expect(divider).toBeHidden();
          expect(await listWidth()).toBeLessThan(470);
          const first = await list
            .locator("[data-message]")
            .first()
            .boundingBox();
          expect(first.y).toBeLessThan(360);
          const compose = await page.locator("[data-new]").boundingBox();
          expect(compose.width).toBeGreaterThanOrEqual(width - 24);
          expect(
            await page.evaluate(() => document.documentElement.scrollWidth),
          ).toBe(width);
        } else {
          const delta = width - (await listWidth());
          const box = await divider.boundingBox();
          const x = box.x + box.width / 2,
            y = box.y + 40;
          await page.mouse.move(x, y);
          await page.mouse.down();
          await page.mouse.move(x + delta, y, { steps: 5 });
          await page.mouse.up();
          await expect.poll(listWidth).toBe(width);
        }
        const rects = await badges.evaluateAll((elements) =>
          elements.map((badge) => {
            const { left, right } = badge.getBoundingClientRect();
            return { left, right };
          }),
        );
        for (const edge of ["left", "right"]) {
          const positions = rects.map((rect) => rect[edge]);
          expect(
            Math.max(...positions) - Math.min(...positions),
            edge + " edge",
          ).toBe(0);
        }
        await expect(list.locator("button[data-message] time")).toHaveText(
          examples.map(([, label]) => label),
        );
      });
    }
  });
});

test("inbox column widths persist after dragging and keyboard resizing", async ({
  page,
  baseURL,
}) => {
  await page.setViewportSize({ width: 1440, height: 920 });
  const login = await page.request.post("/api/login", {
    headers: { Origin: baseURL },
    data: { password: "fixture-password-only" },
  });
  expect(login.ok()).toBe(true);
  await page.goto("/#inbox");
  const filters = page.getByRole("separator", {
    name: "Ширина панели фильтров",
  });
  const directory = page.getByRole("separator", {
    name: "Ширина списка переписок",
  });
  await expect(filters).toHaveAttribute("aria-valuenow", /\d+/);
  const width = async (selector) =>
    Math.round((await page.locator(selector).boundingBox()).width);
  const before = await width(".chat-filters");
  const handle = await filters.boundingBox();
  const x = handle.x + handle.width / 2,
    y = handle.y + 40;
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x + 40, y, { steps: 5 });
  await page.mouse.up();
  await expect.poll(() => width(".chat-filters")).toBe(before + 40);
  const middle = await width(".chat-directory");
  await directory.focus();
  await directory.press("ArrowRight");
  await expect.poll(() => width(".chat-directory")).toBe(middle + 16);
  await page.reload();
  await expect(filters).toHaveAttribute("aria-valuenow", String(before + 40));
  await expect(directory).toHaveAttribute("aria-valuenow", String(middle + 16));
  await expect(page.locator("[data-list-title]")).toHaveText("Все переписки");
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(filters).toBeHidden();
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(
    390,
  );
});

test("a scheduled inbox message survives reload and cancellation restores its draft", async ({
  page,
  baseURL,
}) => {
  const headers = { Origin: baseURL };
  const login = await page.request.post("/api/login", {
    headers,
    data: { password: "fixture-password-only" },
  });
  expect(login.ok()).toBe(true);
  const box = await page.request.post("/api/mailboxes", {
    headers,
    data: {
      email: "scheduled-inbox@example.test",
      limit: 30,
      verify: true,
      smtp: { host: "smtp.example.test", port: 465, password: "fixture-only" },
      imap: { host: "imap.example.test", port: 993, password: "fixture-only" },
    },
  });
  expect(box.ok()).toBe(true);
  const { id: mailboxId } = await box.json();
  await page.goto("/#inbox");
  await page.getByRole("button", { name: "Написать письмо" }).click();
  const form = page.locator(".full-mail-compose");
  await form.getByLabel("Отправитель").selectOption(mailboxId);
  const address = form.getByLabel("Кому", { exact: true });
  await address.fill("recipient@example.test");
  await address.press("Enter");
  await form
    .getByLabel("Тема", { exact: true })
    .fill("Inbox scheduling fixture");
  await form.locator(".ql-editor").fill("Проверка планирования");
  const sendTime = form.locator("[data-send-time]");
  await expect(sendTime).toBeDisabled();
  await form.locator("[data-save]").click();
  await expect(page.locator("#notice")).toContainText("Черновик сохранён");
  await expect(form.locator("[data-save]")).toBeEnabled();
  await expect(sendTime).toBeDisabled();
  await form.getByRole("button", { name: "Отложить отправку" }).click();
  await expect(sendTime).toBeEnabled();
  await form.locator("[data-now]").click();
  await expect(sendTime).toBeDisabled();
  await form.locator("[data-clock]").click();
  await form.getByRole("button", { name: "Завтра в 09:00" }).click();
  const submission = page.waitForResponse(
    (r) =>
      new URL(r.url()).pathname === "/api/mailbox/schedule" &&
      r.request().method() === "POST",
  );
  await form.locator("[data-send]").click();
  const response = await submission;
  expect(response.ok()).toBe(true);
  const scheduled = await response.json();
  expect(scheduled.status).toBe("scheduled");
  await expect(page.locator('[data-view="scheduled"]')).toHaveAttribute(
    "aria-pressed",
    "true",
  );
  await page.reload();
  const scheduledView = page.locator('[data-view="scheduled"]');
  await scheduledView.click();
  const message = page
    .locator("[data-message]")
    .filter({ hasText: "Inbox scheduling fixture" });
  await expect(message.locator(".mail-list-snippet")).toContainText(
    "Проверка планирования",
  );
  await message.click();
  const cancellation = page.waitForResponse(
    (r) =>
      new URL(r.url()).pathname ===
        `/api/mailbox/scheduled/${scheduled.id}/cancel` &&
      r.request().method() === "POST",
  );
  await page
    .getByRole("button", { name: "Отменить и вернуть в черновики" })
    .click();
  const result = await cancellation;
  expect(result.ok()).toBe(true);
  const { draftId } = await result.json();
  await expect(page.locator('[data-view="drafts"]')).toHaveAttribute(
    "aria-pressed",
    "true",
  );
  const drafts = await (await page.request.get("/api/mailbox/drafts")).json();
  expect(drafts.find((d) => d.id === draftId)).toMatchObject({
    subject: "Inbox scheduling fixture",
    to: ["recipient@example.test"],
  });
  const queue = await (
    await page.request.get("/api/mailbox/messages?view=scheduled")
  ).json();
  expect(queue.items.some((m) => m.id === scheduled.id)).toBe(false);
});

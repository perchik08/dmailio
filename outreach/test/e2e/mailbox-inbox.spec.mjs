import { expect, test } from "@playwright/test";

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
  await form.getByRole("button", { name: "Отложить отправку" }).click();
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

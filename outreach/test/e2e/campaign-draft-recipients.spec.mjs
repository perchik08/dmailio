import { test, expect } from "@playwright/test";

test("edit from a recipient preview, scan personalization, repair email and use fallback variables", async ({
  page,
}) => {
  await page.goto("/");
  await page.getByLabel("Пароль").fill("fixture-password-only");
  await page.getByRole("button", { name: "Войти", exact: true }).click();
  const stamp = Date.now();
  const mailbox = await page.request.post("/api/mailboxes", {
    headers: { Origin: "http://127.0.0.1:19100" },
    data: {
      email: `preview-${stamp}@example.test`,
      verify: true,
      limit: 30,
      smtp: { host: "smtp.example.test", port: 465, password: "fixture-only" },
      imap: { host: "imap.example.test", port: 993, password: "fixture-only" },
    },
  });
  expect(mailbox.ok()).toBe(true);
  await page.reload();
  await page.locator("#new").click();
  const anna = `anna-${stamp}@example.test`;
  const boris = `boris-${stamp}@example.test`;
  const ira = `ira-${stamp}@example.test`;
  await page.locator("#import-file").setInputFiles({
    name: "contacts.csv",
    mimeType: "text/csv",
    buffer: Buffer.from(
      `Рабочая почта,Имя,Компания\n${anna},Анна,Маяк\n${boris},Борис,Контур\n${anna},Анна,Маяк\nira@@example.test,Ирина,`,
    ),
  });
  const emailMapping = page.locator("[data-import-map]").first();
  await emailMapping.selectOption("skip");
  await expect(page.locator("#mapping-email-error")).toBeVisible();
  await expect(page.locator("#import-preview")).toBeDisabled();
  await emailMapping.selectOption("email");
  await page.locator("#import-preview").click();
  await page.locator('[data-repair-row="5"]').click();
  await page.locator('#repair-address [name="address"]').fill(ira);
  await page.locator("#repair-address button.primary").click();
  await page.locator("#import-confirm").click();
  await expect(page.locator(".import-receipt")).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(page.locator("#import-open-letter")).toBeFocused();
  await page.keyboard.press("Enter");
  const subject = page.locator("#subject");
  const body = "Здравствуйте, {{Имя}}! Команда {{Компания ?? вашего проекта}}.";
  await expect(subject).toBeFocused();
  await subject.fill("Для {{Компания ?? команды}}");
  await page.locator(".ql-editor").fill(body);
  await page.locator("#preview").click();
  const title = page.locator("#preview-text h3");
  await expect(title).toHaveText("Для Маяк");
  await page.locator("#scan-leads").click();
  await expect(page.locator("#scan-status")).toContainText(
    "Без ошибок: 3. С ошибкой: 0.",
  );
  await page.locator("#preview-next").click();
  await expect(title).toHaveText("Для Контур");
  await page.locator("#preview-next").click();
  await expect(title).toHaveText("Для команды");
  await expect(page.locator(".preview-fallback-note")).toContainText(
    "Использован запасной текст для «Компания»",
  );
  await page.keyboard.press("Escape");
  await page.locator("[data-tab=leads]").click();
  await page
    .getByRole("button", { name: "Открыть письмо 1 для " + boris })
    .click();
  await page.locator("#preview-edit").click();
  await expect(subject).toBeFocused();
  await subject.fill("Встреча · {{Имя}}");
  await page.locator("#preview").click();
  await expect(title).toHaveText("Встреча · Борис");
  await expect(page.locator(".mail-preview")).toContainText(
    "Здравствуйте, Борис!",
  );
});

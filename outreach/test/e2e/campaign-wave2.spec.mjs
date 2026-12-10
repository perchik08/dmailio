import { test, expect } from "@playwright/test";

test("wave-2 workflow: recipient selection, audience list, prepared letter, reorder, calendar, preview edits and sequence copy", async ({
  page,
}) => {
  await page.goto("/");
  await page.getByLabel("Пароль").fill("fixture-password-only");
  await page.getByRole("button", { name: "Войти", exact: true }).click();
  const stamp = Date.now();
  const mailbox = await page.request.post("/api/mailboxes", {
    headers: { Origin: "http://127.0.0.1:19100" },
    data: {
      email: `wave2-${stamp}@example.test`,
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
  const skipMe = `skip-${stamp}@example.test`;
  await page.locator("#import-file").setInputFiles({
    name: "wave2.csv",
    mimeType: "text/csv",
    buffer: Buffer.from(
      `Рабочая почта,Имя,Компания,Повод\n${anna},Анна,Маяк,форум\n${boris},Борис,,\n${skipMe},Лишний,Тест,офис`,
    ),
  });
  await page.locator("#import-preview").click();
  await page.locator("#save-mapping").click();
  await expect(page.locator(".mapping-preset")).toContainText("сохранено");

  // Round 33: deselect one recipient before commit
  await page.locator("#import-choose").click();
  await page
    .locator("#choose-recipients input[type=checkbox]")
    .nth(2)
    .uncheck();
  await page.locator("#choose-recipients [data-apply]").click();
  await expect(page.locator(".import-counts")).toContainText(
    "Отложено вручную: 1",
  );
  await page.locator("#import-confirm").click();
  await expect(page.locator(".import-receipt")).toContainText(
    "Отложено вручную: 1",
  );

  // Rounds 28 + 41: save filtered lead selection as list
  await page.locator("#lead-search").fill("Анна");
  await expect(page.locator("#lead-total")).toHaveText("1 из 2");
  await page.locator("#save-audience summary").click();
  await page
    .locator('#save-audience input[name="name"]')
    .fill(`Список-${stamp}`);
  await page.locator("#save-audience button").click();
  await expect(page.locator("#save-audience [role=status]")).toContainText(
    "Контактов: 1",
  );

  // Round 34: paste prepared letter, add step 2, reorder (Round 44), check calendar (Round 51)
  await page.locator("[data-tab=sequence]").click();
  await page.locator("#prepared-letter summary").click();
  await page
    .locator("#prepared-letter textarea")
    .fill("Тема: Для {{Компания}}\nЗдравствуйте, {{Имя}}! Повод: {{Повод}}.");
  await page.locator("#prepared-letter button").click();
  await expect(page.locator("#subject")).toHaveValue("Для {{Компания}}");
  await page.locator("#add-step").click();
  await page.locator("#subject").fill("Второе письмо");
  await page.locator(".ql-editor").fill("Напоминаю про {{Повод}}.");
  await page.locator("#sequence-calendar summary").click();
  await expect(page.locator("#sequence-calendar ol li")).toHaveCount(2);
  await page.locator('[data-move-step="-1"]').click();
  await expect(page.locator(".sequence-card.selected")).toContainText(
    "Второе письмо",
  );
  await page.locator('[data-move-step="1"]').click();
  await page.locator('[data-step="0"]').click();

  // Rounds 10, 23, 35, 38, 39: preview contact fields, inline identity & variable edit, overview & sequence
  await page.locator("#preview").click();
  await expect(page.locator("[data-contact-name]")).toHaveText("Анна");
  await expect(page.locator("[data-contact-company]")).toHaveText("Маяк");
  await page.locator("#subject-overview summary").click();
  await expect(page.locator("#subject-overview li")).toHaveCount(2);
  await page.locator("#sequence-preview summary").click();
  await expect(page.locator("#sequence-preview li")).toHaveCount(2);

  // Switch to Boris (missing Company & Повод) and fix inline
  await page.locator("#preview-next").click();
  await page.locator("#edit-identity").click();
  await page.locator("#identity-company").fill("Контур");
  await page.locator("#save-identity").click();
  await expect(page.locator("[data-contact-company]")).toHaveText("Контур");
  await page.locator('[data-lead-variable="Повод"]').click();
  await page.locator("#lead-variable-value").fill("вебинар");
  await page.locator("#save-identity").click();
  await expect(page.locator("#preview-text h3")).toHaveText("Для Контур");
  await expect(page.locator(".mail-preview")).toContainText("вебинар");
  await page.keyboard.press("Escape");

  // Round 29: copy sequence into a new empty draft
  await page.locator("#back").click();
  await page.locator("#new").click();
  await page.locator("[data-tab=sequence]").click();
  await page.locator("#copy-sequence").click();
  await page.locator("#apply-copy").click();
  await expect(page.locator("#subject")).toHaveValue("Для {{Компания}}");
});

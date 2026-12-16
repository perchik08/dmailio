import { expect, test } from "@playwright/test";

test.use({ reducedMotion: "reduce" });

async function login(page, baseURL) {
  const headers = { Origin: baseURL };
  const response = await page.request.post("/api/login", {
    headers,
    data: { password: "fixture-password-only" },
  });
  expect(response.ok()).toBe(true);
  return headers;
}

async function createMailbox(page, baseURL, name) {
  const headers = await login(page, baseURL);
  const response = await page.request.post("/api/mailboxes", {
    headers,
    data: {
      email: `${name}@example.test`,
      limit: 30,
      verify: true,
      smtp: { host: "smtp.example.test", port: 465, password: "fixture-only" },
      imap: { host: "imap.example.test", port: 993, password: "fixture-only" },
    },
  });
  expect(response.ok()).toBe(true);
  return response.json();
}

test("mobile inbox keeps filters optional, counted and usable with the keyboard", async ({
  page,
  baseURL,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await login(page, baseURL);
  await page.route("**/api/state", async (route) => {
    const response = await route.fetch();
    const state = await response.json();
    state.campaigns = [{ id: "demo", name: "Тестовая кампания" }];
    await route.fulfill({ response, json: state });
  });
  await page.goto("/#inbox");
  const views = page.locator("[data-view-toggle]");
  const filters = page.locator("[data-filters-toggle]");
  const count = filters.locator("[data-filter-count]");
  const unread = page.locator('[data-status-filter="unread"]');
  await expect(views).toHaveText("Все переписки");
  await expect(unread).toBeHidden();
  await filters.press("Enter");
  await unread.click();
  await page.locator("[data-chat-choices] summary").click();
  await page.getByRole("checkbox", { name: "Тестовая кампания" }).check();
  await expect(count).toHaveText("2");
  await filters.click();
  await expect(unread).toBeHidden();
  const search = page.getByRole("searchbox", { name: "Поиск по перепискам" });
  const request = page.waitForRequest((r) => {
    const url = new URL(r.url());
    return (
      ["/api/mailbox/conversations", "/api/mailbox/chats"].includes(
        url.pathname,
      ) && url.searchParams.get("search") === "клиент"
    );
  });
  await search.fill("клиент");
  const query = new URL((await request).url()).searchParams;
  expect(query.get("unread")).toBe("1");
  expect(query.get("chatCampaign")).toBe("demo");
  await views.click();
  await page.locator('[data-view="inbox"]').click();
  await expect(views).toHaveText("Полученные");
  await expect(views).toHaveAttribute("aria-expanded", "false");
  await expect(count).toBeEmpty();
  await filters.click();
  await expect(page.locator("[data-archive-choices]")).toContainText(
    "Кампания",
  );
  await page.locator('[data-filter="kind"]').selectOption("bounce");
  await filters.press("Escape");
  await expect(filters).toBeFocused();
  await expect(filters).toHaveAttribute("aria-expanded", "false");
  await expect(count).toHaveText("1");
  await views.click();
  await page.locator('[data-view="all"]').click();
  await expect(search).toHaveValue("");
  await expect(count).toBeEmpty();
  await page.setViewportSize({ width: 1440, height: 920 });
  await expect(views).toBeHidden();
  await expect(unread).toBeVisible();
  await expect(unread).toHaveAttribute("aria-pressed", "false");
});

for (const width of [1440, 390]) {
  test(`compose scores an uncommitted address, retries and stays below Quill at ${width}px`, async ({
    page,
    baseURL,
  }) => {
    await page.setViewportSize({ width, height: width === 390 ? 844 : 920 });
    const box = await createMailbox(page, baseURL, `score-${width}`);
    const email = "prospective-customer-with-a-long-address@example.test";
    const badge = "Блокировок и недавних отказов доставки не обнаружено";
    let fail = true;
    await page.route("**/api/mailbox/deliverability", async (route) => {
      const { to } = route.request().postDataJSON();
      if (!to.includes(email))
        return route.fulfill({
          json: {
            ready: false,
            blacklistCheck: { label: "Укажите получателя" },
          },
        });
      if (fail)
        return route.fulfill({
          status: 503,
          json: { error: "Проверка временно недоступна" },
        });
      await route.fulfill({
        json: {
          ready: true,
          score: 88,
          level: "high",
          label: "Высокая",
          recipients: [{ email, badge }],
          blacklistCheck: { state: "no_known_blocks", label: badge },
        },
      });
    });
    await page.goto("/#inbox");
    await page.locator("[data-new]").click();
    const form = page.locator(".full-mail-compose");
    await form.getByLabel("Отправитель").selectOption(box.id);
    const editor = form.locator(".ql-editor");
    await editor.fill("Первая строка\nВторая строка\nПоследняя строка");
    const toggle = form.locator("[data-score-toggle]");
    await expect(toggle).toContainText("Укажите получателя");
    const address = form.getByLabel("Кому", { exact: true });
    await address.fill(email);
    const error = form.locator(".compose-score-card.tone-warn");
    await expect(error).toContainText("Проверка временно недоступна");
    await expect(address).toBeFocused();
    await expect(form.locator("[data-send]")).toBeEnabled();
    fail = false;
    await error.getByRole("button", { name: "Повторить" }).click();
    await expect(toggle).toContainText("88%");
    await expect(toggle).toBeFocused();
    await page.evaluate(() => document.fonts.ready);
    const barTop = (await toggle.boundingBox()).y;
    await toggle.press("Enter");
    await expect(toggle).toHaveAttribute("aria-expanded", "true");
    const details = form.locator("[data-score-details]");
    await expect(details).toContainText(email);
    const bar = await toggle.boundingBox();
    expect(bar.y).toBeCloseTo(barTop, 0);
    expect((await details.boundingBox()).y).toBeGreaterThanOrEqual(
      bar.y + bar.height,
    );
    expect(
      await details.evaluate((el) => el.scrollWidth <= el.clientWidth),
    ).toBe(true);
    const text = await editor.boundingBox();
    expect(text.y + text.height).toBeLessThanOrEqual(bar.y);
    for (const picker of [
      "header",
      "font",
      "size",
      "background",
      "color",
      "align",
    ]) {
      const label = form.locator(`.ql-picker.ql-${picker} .ql-picker-label`);
      await label.click();
      const options = form.locator(".ql-expanded .ql-picker-options");
      await expect(options).toBeVisible();
      const menu = await options.boundingBox();
      expect(menu.y).toBeGreaterThanOrEqual(
        await form
          .locator(".ql-toolbar button, .ql-picker-label")
          .evaluateAll((controls) =>
            Math.max(
              ...controls.map((el) => el.getBoundingClientRect().bottom),
            ),
          ),
      );
      expect(menu.y + menu.height).toBeLessThanOrEqual(
        (await editor.boundingBox()).y,
      );
      expect(menu.x).toBeGreaterThanOrEqual(0);
      expect(menu.x + menu.width).toBeLessThanOrEqual(width);
      await label.click();
    }
    await editor.fill("Строка письма\n".repeat(24) + "Подпись");
    const longText = await editor.boundingBox();
    expect(longText.y + longText.height).toBeLessThanOrEqual(
      (await toggle.boundingBox()).y,
    );
    expect(
      await page.evaluate(() => document.documentElement.scrollWidth),
    ).toBe(width);
  });
}

test("a mobile thread shows each delivery alert once and wraps the diagnostic tag", async ({
  page,
  baseURL,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await login(page, baseURL);
  const email =
    "long-recipient-address-without-any-spaces@long-domain-name.example.test";
  const message = {
    id: "failed-message",
    direction: "out",
    created: Date.now(),
    to: [email],
    from: "from@example.test",
    read: true,
    subject: "Тест",
    status: "unknown",
    sentCopyError: "Ошибка копирования",
    deliveryWarning: "Отклонён адрес",
    diagnostic: {
      recipient: email,
      summaryRu: "Проверка доставки",
      severity: "warning",
    },
  };
  await page.route("**/api/mailbox/conversations?*", (r) =>
    r.fulfill({ json: { items: [{ ...message, status: "new" }] } }),
  );
  await page.route("**/api/mailbox/conversations/failed-message", (r) =>
    r.fulfill({ json: { items: [message], replyDrafts: [] } }),
  );
  await page.goto("/#inbox");
  await page.locator("[data-message]").click();
  const thread = page.locator(".chat-thread");
  const tag = thread.locator(".inbox-diag-tag");
  await expect(tag).toBeVisible();
  for (const text of [
    "Результат SMTP неизвестен",
    message.sentCopyError,
    message.deliveryWarning,
  ]) {
    await expect(thread.getByText(text, { exact: false })).toHaveCount(1);
  }
  expect(
    await tag.evaluate(
      (el) =>
        el.scrollWidth <= el.clientWidth &&
        el.getBoundingClientRect().right <= window.innerWidth,
    ),
  ).toBe(true);
});

test("mobile scheduled mail flags the affected row and shows the full quota warning", async ({
  page,
  baseURL,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await login(page, baseURL);
  const message = {
    id: "quota",
    created: Date.now(),
    scheduledAt: Date.now() + 3600000,
    mailboxEmail: "from@example.test",
    to: ["one@example.test", "two@example.test"],
    status: "scheduled",
    subject: "Согласование встречи",
    error:
      'Число получателей (2) превышает суточный лимит ящика "Отдел <from@example.test>" (1).',
  };
  await page.route("**/api/mailbox/messages?*", (route) =>
    route.fulfill({
      json: { items: [message, { ...message, id: "other", error: "" }] },
    }),
  );
  await page.route("**/api/mailbox/messages/quota", (route) =>
    route.fulfill({ json: message }),
  );
  await page.goto("/#inbox");
  await page.locator("[data-view-toggle]").click();
  await page.locator('[data-view="scheduled"]').click();
  const row = page.locator('[data-message="quota"]');
  const warning = row.locator(".mail-list-warning");
  await expect(warning).toBeVisible();
  await expect(warning).toHaveText(message.error);
  await expect(warning).toHaveAttribute("title", message.error);
  await expect(
    page.locator('[data-message="other"] .mail-list-warning'),
  ).toHaveCount(0);
  expect(
    await warning.evaluate((el) => el.getBoundingClientRect().right),
  ).toBeLessThanOrEqual(390);
  await row.click();
  const alert = page.locator(".scheduled-letter").getByRole("alert");
  await expect(alert).toHaveText(message.error);
  await expect(alert).toBeVisible();
  await expect(page.locator("[data-cancel-schedule]")).toBeEnabled();
});

async function blockMailbox(page, id, reason) {
  const path = `**/api/mailboxes/${id}`;
  const blocked = {
    dispatchPolicy: { blocked: true, reason },
    diagnostics: { critical: 1 },
  };
  let details = 0;
  await page.route("**/api/state", async (route) => {
    const response = await route.fetch();
    const state = await response.json();
    Object.assign(
      state.mailboxes.find((box) => box.id === id),
      blocked,
    );
    await route.fulfill({ response, json: state });
  });
  await page.route(path + "/detail", async (route) => {
    details++;
    const response = await route.fetch();
    const data = await response.json();
    Object.assign(data.mailbox, blocked);
    await route.fulfill({ response, json: data });
  });
  await page.route(path + "/diagnostics?*", async (route) => {
    const response = await route.fetch();
    const data = await response.json();
    data.policy = blocked.dispatchPolicy;
    data.alerts.critical = 1;
    await route.fulfill({ response, json: data });
  });
  return () => details;
}

for (const [reason, label, detail] of [
  [
    "AUTH_REQUIRED",
    "На паузе: ошибка авторизации",
    "Ошибка подключения SMTP/IMAP",
  ],
  ["POLICY_BLOCK", "На паузе: спам-блокировка", "Спам-блокировка (5.7.x)"],
]) {
  test(`mailbox pause actions match ${reason} in diagnostics and the banner`, async ({
    page,
    baseURL,
  }) => {
    const { id } = await createMailbox(page, baseURL, reason.toLowerCase());
    await blockMailbox(page, id, reason);
    await page.goto("/");
    await page.locator('[data-nav="mailboxes"]').click();
    const pill = page.locator(`button.diag-pill[data-mailbox-detail="${id}"]`);
    await expect(pill).toHaveText(label);
    await pill.click();
    const pane = page.locator("#mailbox-detail-content");
    const status = pane.locator(".detail-metric").first();
    await expect(status).toContainText(detail);
    const auth = reason === "AUTH_REQUIRED";
    await expect(page.locator("#diag-resolve")).toHaveCount(auth ? 0 : 1);
    if (auth) await expect(status).toContainText("на вкладке «Настройки»");
    await page.locator('[data-detail-tab="stats"]').click();
    await expect(page.locator("#banner-resolve-diagnostics")).toHaveCount(
      auth ? 0 : 1,
    );
    if (auth) {
      const banner = page.locator(".diag-banner");
      await expect(banner).toContainText(label);
      await expect(banner).toContainText("на вкладке «Настройки»");
      await page.locator('[data-detail-tab="settings"]').click();
      await expect(page.locator("#connection-settings")).toBeVisible();
    }
  });
}

test("both diagnostic actions report the provider deadline returned by resolve", async ({
  page,
  baseURL,
}) => {
  const { id } = await createMailbox(page, baseURL, "provider-pause");
  await blockMailbox(page, id, "POLICY_BLOCK");
  let pausedUntil = Date.now() + 15 * 60000;
  await page.route(
    `**/api/mailboxes/${id}/diagnostics/resolve`,
    async (route) => {
      const response = await route.fetch();
      const data = await response.json();
      data.diagnostics.policy = {
        blocked: false,
        reason: "RATE_LIMIT",
        pausedUntil,
      };
      await route.fulfill({ response, json: data });
    },
  );
  await page.goto("/");
  await page.locator('[data-nav="mailboxes"]').click();
  await page
    .locator(`button.mailbox-name[data-mailbox-detail="${id}"]`)
    .click();
  for (const [tab, button] of [
    ["stats", "#banner-resolve-diagnostics"],
    ["diagnostics", "#diag-resolve"],
  ]) {
    pausedUntil += 60000;
    const deadline = await page.evaluate(
      (t) => new Date(t).toLocaleString("ru-RU"),
      pausedUntil,
    );
    await page.locator(`[data-detail-tab="${tab}"]`).click();
    const resolved = page.waitForResponse((r) =>
      r.url().endsWith(`/mailboxes/${id}/diagnostics/resolve`),
    );
    await page.locator(button).click();
    await resolved;
    await expect(page.locator("#notice")).toHaveText(
      `Предупреждения сняты. Отправка возобновится ${deadline}.`,
    );
  }
});

test("mailbox alerts open diagnostics directly, ignore stale loads and recover after errors", async ({
  page,
  baseURL,
}) => {
  const { id } = await createMailbox(page, baseURL, "alerts");
  const path = `**/api/mailboxes/${id}`;
  const detailLoads = await blockMailbox(page, id, "SPAM_RBL_BLOCK");
  const journal = path + "/diagnostics?*";
  await page.route(
    journal,
    (route) =>
      route.fulfill({ status: 503, json: { error: "Диагностика недоступна" } }),
    { times: 1 },
  );
  await page.goto("/");
  const sidebar = page.locator(".sidebar-toggle");
  await page.locator("main").click({ position: { x: 10, y: 10 } });
  await expect(sidebar).toHaveAttribute("aria-expanded", "true");
  await sidebar.click();
  await expect(sidebar).toHaveAttribute("aria-expanded", "false");
  await sidebar.click();
  await page.locator('[data-nav="mailboxes"]').click();
  const pill = page.locator(`button.diag-pill[data-mailbox-detail="${id}"]`);
  await expect(pill).toHaveText("На паузе: IP в чёрном списке");
  await pill.press("Enter");
  const tab = page.locator('[data-detail-tab="diagnostics"]');
  const pane = page.locator("#mailbox-detail-content");
  await expect(tab).toHaveAttribute("aria-pressed", "true");
  await expect(tab.locator(".tab-badge")).toHaveText("1");
  await expect(page.locator(".diag-banner")).toBeHidden();
  await expect(pane.getByRole("alert")).toHaveText("Диагностика недоступна");
  await pane.getByRole("button", { name: "Повторить" }).click();
  await expect(pane).toContainText(
    "В журнале диагностики отказов и спам-инцидентов пока нет",
  );
  await expect(pane).not.toContainText("За последние 30 дней");
  await expect(pane).toContainText("IP в чёрном списке (RBL)");
  await expect(page.locator("#diag-resolve")).toBeVisible();
  const stats = page.locator('[data-detail-tab="stats"]');
  await stats.click();
  const pending = Promise.withResolvers();
  await page.route(
    journal,
    async (route) => {
      await pending.promise;
      await route.fulfill({
        status: 503,
        json: { error: "Запоздалая ошибка" },
      });
    },
    { times: 1 },
  );
  const delayed = page.waitForRequest(journal);
  await page.locator("#banner-open-diagnostics").click();
  await delayed;
  const oldResult = page.waitForResponse(
    (response) =>
      response.url().includes("/diagnostics?") && response.status() === 503,
  );
  try {
    await expect(pane).toHaveAttribute("aria-busy", "true");
    await stats.click();
    await page.route(
      journal,
      async (route) => {
        const response = await route.fetch();
        const data = await response.json();
        data.trackingSince = "2026-12-01T12:00:00Z";
        data.policy.blocked = true;
        await route.fulfill({ response, json: data });
      },
      { times: 1 },
    );
    await tab.click();
    await expect(pane).toContainText(
      "Первый зарегистрированный инцидент: 01.12.2026.",
    );
  } finally {
    pending.resolve();
  }
  await oldResult;
  await expect(pane).toContainText(
    "Первый зарегистрированный инцидент: 01.12.2026.",
  );
  await expect(page.locator(".diag-banner")).toBeHidden();
  await expect(
    page.getByRole("button", { name: "Я исправил, продолжить" }),
  ).toHaveCount(1);
  expect(detailLoads()).toBe(1);
  const check = path + "/diagnostics/recheck";
  const button = page.locator("#diag-recheck");
  const result = page.locator("#diag-recheck-result");
  const failure = Promise.withResolvers();
  await page.route(
    check,
    async (route) => {
      await failure.promise;
      await route.fulfill({
        status: 503,
        json: { error: "Ошибка провайдера" },
      });
    },
    { times: 1 },
  );
  await button.click();
  try {
    await expect(button).toBeDisabled();
    await expect(result).toContainText("Выполняем проверку");
  } finally {
    failure.resolve();
  }
  await expect(result).toContainText("Ошибка провайдера");
  await expect(button).toBeEnabled();
  await page.route(check, (r) =>
    r.fulfill({
      json: {
        spf: { status: "ok", lookups: 3 },
        dkim: { status: "missing", selector: "demo" },
        ptr: { status: "unavailable" },
        dnsbl: { status: "incomplete" },
      },
    }),
  );
  await button.click();
  await expect(result.locator(".diag-chip")).toHaveText([
    "SPF: ок · DNS-запросы 3/10",
    "DKIM (demo): не найден",
    "PTR: недоступно",
    "DNSBL: проверка неполная",
  ]);
  await expect(button).toBeEnabled();
});

test("SPF recheck shows details and counts only for evaluated records", async ({
  page,
  baseURL,
}) => {
  const { id } = await createMailbox(page, baseURL, "spf-check");
  await page.goto("/");
  await page.locator('[data-nav="mailboxes"]').click();
  await page
    .locator(`button.mailbox-name[data-mailbox-detail="${id}"]`)
    .click();
  await page.locator('[data-detail-tab="diagnostics"]').click();
  const check = `**/api/mailboxes/${id}/diagnostics/recheck`;
  const result = page.locator("#diag-recheck-result");
  const detail =
    "Нет ответа на запрос <include>. Число запросов может быть больше.";
  for (const [spf, label] of [
    [
      { status: "incomplete", lookups: 4, detail },
      "проверка неполная · DNS-запросы 4/10",
    ],
    [{ status: "missing", lookups: 0 }, "не найден"],
    [{ status: "unavailable", lookups: 0 }, "недоступно"],
    [
      { status: "permerror", lookups: 11, exceeded: true },
      "превышен лимит · DNS-запросы 11/10",
    ],
  ]) {
    await page.route(check, (r) => r.fulfill({ json: { spf } }), { times: 1 });
    await page.locator("#diag-recheck").click();
    await expect(result.locator(".diag-chip")).toHaveText(`SPF: ${label}`);
    if (spf.detail)
      await expect(result.locator(".diag-recheck-box + p")).toHaveText(detail);
    else await expect(result.locator("p")).toHaveCount(0);
  }
});

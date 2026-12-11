import test from "node:test";
import assert from "node:assert/strict";
import ExcelJS from "exceljs";
import { Store } from "../store.mjs";
import { createApp } from "../server.mjs";

test("saved Excel contacts combine with CSV, preserve fields and never duplicate a lead in a campaign", async () => {
  const store = new Store(":memory:", "a".repeat(64));
  const origin = "http://localhost:9100";
  const app = createApp({
    store,
    publicURL: origin,
    password: "test-password-long",
    gateway: {},
    worker: {},
  });
  await new Promise((done) => app.listen(0, "127.0.0.1", done));
  const base = "http://127.0.0.1:" + app.address().port + "/api";
  let cookie = "";
  const request = async (path, body) => {
    const response = await fetch(base + path, {
      method: body ? "POST" : "GET",
      headers: { cookie, origin, "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    if (response.headers.has("set-cookie"))
      cookie = response.headers.get("set-cookie").split(";")[0];
    const result = await response.json();
    assert.ok(response.ok, JSON.stringify(result));
    return result;
  };
  try {
    await request("/login", { password: "test-password-long" });
    const { id } = await request("/lead-lists", { name: "Участники" });
    const book = new ExcelJS.Workbook();
    book.addWorksheet("Контакты").addRows([
      ["email", "Проект", "Письмо 1"],
      ["one@example.com", "А", "Привет"],
      ["TWO@example.com", "Б", "Добрый день"],
    ]);
    const file = {
      format: "xlsx",
      content: Buffer.from(await book.xlsx.writeBuffer()).toString("base64"),
    };
    file.mappings = (await request("/import/preview", file)).suggestedMappings;
    assert.equal(
      (await request("/lead-lists/" + id + "/import", file)).added,
      2,
    );
    assert.equal(
      (await request("/lead-lists/" + id + "/import", file)).duplicates,
      2,
    );
    const mixed = {
      format: "csv",
      content: "email,Проект\n TWO@example.com ,В\nthree@example.com,Г",
      sourceListId: id,
    };
    mixed.mappings = (
      await request("/import/preview", mixed)
    ).suggestedMappings;
    const c = await request("/campaigns/draft", { name: "Смешанный импорт" });
    const { preview } = await request("/import/preview", {
      ...mixed,
      campaignId: c.id,
    });
    assert.deepEqual([preview.importable, preview.skippedCount], [3, 1]);
    assert.equal(preview.skipped[0].email, "two@example.com");
    const path = "/campaigns/" + c.id + "/import";
    assert.deepEqual(await request(path, mixed), {
      added: 3,
      duplicates: 1,
      errors: 0,
    });
    assert.equal(
      (await request(path, { ...mixed, skipExisting: false })).added,
      0,
    );
    const leads = (await request("/campaigns/" + c.id)).leads;
    assert.equal(leads.length, 3);
    assert.equal(
      leads.find((l) => l.email === "two@example.com").fields["Письмо 1"],
      "Добрый день",
    );
    assert.equal(
      leads.find((l) => l.email === "two@example.com").fields["Проект"],
      "В",
    );
    assert.equal(
      leads.find((l) => l.email === "one@example.com").fields["Письмо 1"],
      "Привет",
    );
    const second = await request("/campaigns/draft", { name: "Только список" });
    const listOnly = { sourceListId: id, mappings: [], skipExisting: false };
    assert.equal(
      (
        await request("/import/preview", {
          ...listOnly,
          campaignId: second.id,
          skipExisting: true,
        })
      ).preview.skippedCount,
      2,
    );
    assert.equal(
      (await request("/campaigns/" + second.id + "/import", listOnly)).added,
      2,
    );
    const list = await request("/lead-lists/" + id);
    assert.equal(
      list.contacts.find((c) => c.email === "two@example.com").fields["Проект"],
      "Б",
    );
    assert.ok(list.variables.includes("Письмо 1"));
  } finally {
    await new Promise((done) => app.close(done));
    store.close();
  }
});

test("manual list contacts preserve variables for campaigns and reject repeated addresses without changing the original", (t) => {
  const store = new Store(":memory:", "a".repeat(64));
  t.after(() => store.close());
  const { id } = store.createLeadList("Партнёры");
  const fields = { Имя: "Анна", Отрасль: "Дизайн", Telegram: "@example" };
  assert.equal(store.addListContact(id, " Anna@Example.org ", fields).added, 1);
  assert.deepEqual(
    store.addListContact(id, "anna@example.org", { "Новый атрибут": "Б" }),
    { added: 0, duplicates: 1 },
  );
  assert.throws(() => store.addListContact(id, "invalid", {}));
  assert.throws(() =>
    store.addListContact(id, "other@example.org", { constructor: "invalid" }),
  );
  assert.deepEqual(store.listContacts(id), [
    {
      email: "anna@example.org",
      fields: {
        email: "anna@example.org",
        Email: "anna@example.org",
        ...fields,
      },
    },
  ]);
  assert.deepEqual(store.leadList(id).variables, [
    "Email",
    ...Object.keys(fields),
  ]);
});

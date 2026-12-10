import test from "node:test";
import assert from "node:assert/strict";
import * as module from "../store.mjs";
import { defaultSchedule } from "../core.mjs";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
test("legacy database migration preserves messages and adds plain defaults idempotently", () => {
  const dir = mkdtempSync(join(tmpdir(), "dmailio-migrate-"));
  let s;
  try {
    s = new module.Store(join(dir, "old.sqlite"), "a".repeat(64));
    const m = s.saveMailbox(mailbox);
    const msg = s.insertMessage(
      {
        mailbox_id: m.id,
        kind: "manual",
        recipient: "a@example.com",
        subject: "Old",
        body: "**literal**",
      },
      Date.now(),
    );
    for (const column of [
      "format",
      "signature",
      "signature_format",
      "signature_marker",
    ])
      s.db.exec(`ALTER TABLE messages DROP COLUMN ${column}`);
    s.close();
    s = new module.Store(join(dir, "old.sqlite"), "a".repeat(64));
    assert.equal(s.message(msg.id).body, "**literal**");
    assert.equal(s.message(msg.id).format, "plain");
    assert.equal(s.message(msg.id).signature, "");
    s.close();
    s = new module.Store(join(dir, "old.sqlite"), "a".repeat(64));
    assert.equal(s.message(msg.id).format, "plain");
  } finally {
    s?.close();
    rmSync(dir, { recursive: true });
  }
});
test("manual reply snapshots Markdown signature and supports disabling it", () => {
  const { s, m } = setup(),
    now = new Date("2026-09-21T12:00:00Z").getTime();
  const first = s.reserve(now, new Set([m.id]));
  s.finish(first.id, "sent", now);
  s.saveSignature(m.id, {
    body: "**Иван**",
    format: "markdown",
    enabled: true,
  });
  const reply = s.reserveReply(first.lead_id, "**Ответ**", now + 120000, {
    format: "markdown",
  });
  assert.equal(reply.format, "markdown");
  assert.equal(reply.signature, "**Иван**");
  assert.match(s.rendered(reply).html, /<strong>Ответ<\/strong>/);
  s.finish(reply.id, "failed", now + 120000);
  const noSignature = s.reserveReply(first.lead_id, "Hello", now + 240000, {
    format: "markdown",
    includeSignature: false,
  });
  assert.equal(noSignature.signature, "");
  s.close();
});
const mailbox = {
  email: "sender@example.com",
  name: "Даниил",
  limit: 2,
  smtp: {
    host: "smtp.example.com",
    port: 465,
    secure: true,
    user: "sender@example.com",
    password: "smtp-secret",
  },
  imap: {
    host: "imap.example.com",
    port: 993,
    secure: true,
    user: "sender@example.com",
    password: "imap-secret",
  },
};
function setup() {
  assert.equal(typeof module.Store, "function");
  const s = new module.Store(":memory:", "a".repeat(64));
  const m = s.saveMailbox(mailbox);
  s.markMailbox(m.id, true);
  const c = s.saveCampaign({
    name: "Test",
    mailboxIds: [m.id],
    schedule: {
      ...defaultSchedule,
      days: [0, 1, 2, 3, 4, 5, 6],
      start: "00:00",
      end: "23:59",
      interval: 1,
    },
    steps: [
      { subject: "Тема", body: "{{name}}", delay: 0 },
      { subject: "", body: "Пинг", delay: 3 },
    ],
  });
  s.importContacts(c.id, [
    { email: "lead@example.com", fields: { name: "Иван" } },
  ]);
  s.setCampaignStatus(c.id, "active");
  return { s, m, c };
}

test("draft identity and personal variable edits enforce conflicts and draft scope", () => {
  const { s, m, c } = setup();
  try {
    const draft = s.createCampaignDraft("Draft review");
    draft.steps[0] = {
      subject: "Для {{Компания}}",
      body: "{{Имя}} · {{Повод}}",
      delay: 0,
    };
    s.saveCampaign(draft);
    s.importContacts(draft.id, [
      {
        email: "anna@example.test",
        fields: { Имя: "Анна", Компания: "Маяк", Повод: "форум" },
      },
      { email: "boris@example.test", fields: { Имя: "Борис" } },
    ]);
    const [anna, boris] = s.campaign(draft.id).leads;
    const previous = { Имя: "Борис", Компания: "" };
    s.updateLeadIdentity(draft.id, boris.id, {
      previous,
      changes: { Компания: "Контур" },
    });
    s.updateLeadIdentity(draft.id, boris.id, {
      previous,
      changes: { Имя: "Боря" },
    });
    assert.throws(
      () =>
        s.updateLeadIdentity(draft.id, boris.id, {
          previous,
          changes: { Компания: "Другое" },
        }),
      /изменились/,
    );
    assert.throws(
      () => s.preview(draft.id, boris.id, m.id, 0),
      (err) => err.editableVariable === "Повод",
    );
    s.updateLeadVariable(draft.id, boris.id, {
      name: "Повод",
      value: "вебинар",
      previous: "",
    });
    const sample = s.preview(draft.id, boris.id, m.id, 0);
    assert.equal(sample.text, "Боря · вебинар");
    assert.deepEqual(sample.personalVariables, ["Повод"]);
    const overview = s.subjectOverview(draft.id, { mailboxId: m.id, step: 0 });
    assert.equal(overview.total, 2);
    assert.equal(overview.rows[0].email, anna.email);
    assert.equal(overview.rows[1].subject, "Для Контур");
    const foreign = s.campaign(c.id).leads[0].id;
    assert.throws(
      () =>
        s.updateLeadIdentity(c.id, foreign, {
          previous,
          changes: { Имя: "Имя" },
        }),
      /черновике/,
    );
  } finally {
    s.close();
  }
});

test("saveAudienceList snapshots full campaign or filtered selection and rejects stale filters", () => {
  const { s } = setup();
  try {
    const draft = s.createCampaignDraft("Аудитория");
    s.importContacts(draft.id, [
      { email: "anna@example.test", fields: { Имя: "Анна", Компания: "Маяк" } },
      {
        email: "boris@example.test",
        fields: { Имя: "Борис", Компания: "Контур" },
      },
    ]);
    const all = s.saveAudienceList(draft.id, "Вся база");
    assert.equal(all.count, 2);
    const filters = {
      search: "Контур",
      actions: [],
      excluded: [],
      fields: [],
      page: 1,
    };
    const page = s.leadPage(draft.id, filters);
    assert.equal(page.total, 1);
    assert.ok(page.selectionVersion);
    const filtered = s.saveAudienceList(draft.id, "Только Контур", {
      filters,
      version: page.selectionVersion,
    });
    assert.equal(filtered.count, 1);
    assert.deepEqual(s.listEmails(filtered.id), ["boris@example.test"]);
    assert.throws(
      () =>
        s.saveAudienceList(draft.id, "Устаревший", {
          filters,
          version: "wrong-hash",
        }),
      /изменился/,
    );
  } finally {
    s.close();
  }
});

test("sequence checks locate the failing recipient and step and reject a changed chain between batches", () => {
  const { s, m, c } = setup();
  try {
    const draft = s.createCampaignDraft("Вся цепочка");
    const id = draft.id;
    draft.steps = [
      { subject: "Тема", body: "Добрый день", delay: 0 },
      { subject: "", body: "{{Повод}}", delay: 2 },
    ];
    s.saveCampaign(draft);
    s.importContacts(id, [
      { email: "a@example.test", fields: { Повод: "офис" } },
      { email: "b@example.test", fields: {} },
    ]);
    const [a, b] = s.campaign(id).leads;
    assert.deepEqual(
      s.checkPersonalization(id, {
        leadIds: [a.id, b.id],
        mailboxId: m.id,
        step: 0,
      }),
      {
        checked: 2,
        issues: [],
      },
    );
    const request = {
      step: 0,
      scope: "sequence",
      stepCount: 2,
      audienceSize: 2,
      mailboxId: m.id,
      leadIds: [a.id, b.id],
    };
    const batch = s.checkPersonalization(id, request);
    assert.equal(batch.checked, 4);
    assert.deepEqual(batch.issues, [
      {
        id: b.id,
        email: b.email,
        step: 1,
        reason: "Не заполнена переменная: Повод",
      },
    ]);
    const foreign = s.campaign(c.id).leads[0].id;
    assert.throws(
      () => s.checkPersonalization(id, { ...request, leadIds: [foreign] }),
      /Состав/,
    );
    draft.steps[1].body = "Другая версия";
    s.saveCampaign(draft);
    assert.throws(
      () =>
        s.checkPersonalization(id, { ...request, revision: batch.revision }),
      /изменились/,
    );
    assert.throws(
      () => s.checkPersonalization(id, { ...request, audienceSize: 3 }),
      /Состав/,
    );
  } finally {
    s.close();
  }
});

test("overlap inspection excludes the current roster, pages other campaigns and counts confirmed deliveries", () => {
  const { s, m } = setup();
  try {
    const now = Date.parse("2026-09-21T12:00Z");
    const message = s.reserve(now, new Set([m.id]));
    s.finish(message.id, "sent", now);
    const draft = s.createCampaignDraft("Проверка");
    const address = "lead@example.com";
    s.importContacts(draft.id, [{ email: "local@example.test", fields: {} }]);
    for (let i = 1; i <= 20; i++) {
      const other = s.createCampaignDraft("Черновик " + i);
      s.importContacts(other.id, [{ email: address, fields: {} }]);
    }
    assert.deepEqual(
      s.overlapEmails(draft.id, [address.toUpperCase(), "local@example.test"]),
      [address],
    );
    const first = s.recipientCampaigns(draft.id, address.toUpperCase(), 0);
    const last = s.recipientCampaigns(draft.id, address, 20);
    assert.equal(first.more, true);
    assert.equal(last.more, false);
    const entries = [...first.campaigns, ...last.campaigns];
    assert.equal(new Set(entries.map((row) => row.name)).size, 21);
    assert.equal(entries.find((row) => row.status === "active").sent, 1);
    assert.equal(
      entries
        .filter((row) => row.status === "draft")
        .every((row) => row.sent === 0),
      true,
    );
  } finally {
    s.close();
  }
});

test("the preview and reserved outgoing letter use the same fallback without writing into the contact", () => {
  const { s, m, c } = setup();
  try {
    s.setCampaignStatus(c.id, "paused");
    const draft = s.saveCampaign({
      name: "Запасной текст",
      mailboxIds: [m.id],
      schedule: c.schedule,
      steps: [
        {
          subject: "{{Событие ?? Встреча}}",
          body: "{{Имя}}, обсудим {{Событие ?? партнёрство}}.",
          delay: 0,
        },
      ],
    });
    s.importContacts(draft.id, [
      { email: "boris@example.test", fields: { Имя: "Борис" } },
    ]);
    const lead = s.campaign(draft.id).leads[0];
    const sample = s.preview(draft.id, lead.id, m.id, 0);
    assert.deepEqual(sample.fallbackVariables, ["Событие"]);
    assert.equal(sample.subject, "Встреча");
    assert.equal(sample.body, "Борис, обсудим партнёрство.");
    s.setCampaignStatus(draft.id, "active");
    const reserved = s.reserve(
      Date.parse("2026-09-21T12:00Z"),
      new Set([m.id]),
    );
    assert.equal(reserved.body, sample.body);
    assert.equal(reserved.subject, sample.subject);
    assert.equal(
      Object.hasOwn(s.campaign(draft.id).leads[0].fields, "Событие"),
      false,
    );
  } finally {
    s.close();
  }
});

test("new campaigns track opens by default and preserve an explicit opt-out", () => {
  const { s, c } = setup();
  try {
    assert.equal(c.trackOpens, true);
    const draft = s.createCampaignDraft("Новая кампания");
    assert.equal(draft.trackOpens, true);
    const settings = { ...draft, trackOpens: false };
    assert.equal(s.saveCampaign(settings).trackOpens, false);
    delete settings.trackOpens;
    assert.equal(s.saveCampaign(settings).trackOpens, false);
  } finally {
    s.close();
  }
});

test("live settings preserve progress and apply a replacement sender and interval", () => {
  const { s, m, c } = setup();
  const now = Date.parse("2026-09-21T12:00:00Z");
  try {
    const first = s.reserve(now, new Set([m.id]));
    s.finish(first.id, "sent", now);
    const next = s.saveMailbox({
      ...mailbox,
      email: "new@example.com",
      limit: 50,
    });
    s.markMailbox(next.id, true);
    const before = s.campaign(c.id);
    const updated = s.saveCampaign({
      ...before,
      name: "Updated",
      mailboxIds: [next.id],
      schedule: { ...before.schedule, interval: 10 },
      trackOpens: true,
      trackClicks: true,
    });
    assert.equal(updated.status, "active");
    assert.deepEqual(updated.leads, before.leads);
    assert.equal(updated.name, "Updated");
    assert.equal(updated.trackClicks, true);
    const due = updated.leads[0].due;
    const followup = s.reserve(due, new Set([m.id, next.id]));
    assert.equal(followup.mailbox_id, next.id);
    assert.equal(followup.step, 1);
    assert.equal(s.message(first.id).mailbox_id, m.id);
    s.finish(followup.id, "sent", due);
    assert.equal(s.campaign(c.id).status, "completed");
  } finally {
    s.close();
  }
});

test("live settings validate atomically and retain paused status and pinned selected senders", () => {
  const { s, m, c } = setup();
  try {
    const before = s.campaign(c.id);
    assert.throws(
      () => s.saveCampaign({ ...before, name: "Bad", mailboxIds: [] }),
      /ящик/,
    );
    assert.equal(s.campaign(c.id).name, before.name);
    s.setCampaignStatus(c.id, "paused");
    const updated = s.saveCampaign({
      ...s.campaign(c.id),
      name: "Paused edit",
      dailyLimit: 12,
    });
    assert.equal(updated.status, "paused");
    assert.equal(updated.dailyLimit, 12);
    assert.deepEqual(updated.mailboxIds, [m.id]);
  } finally {
    s.close();
  }
});

test("live interval, daily cap and schedule updates govern the next reservation", () => {
  const { s, m, c } = setup();
  const now = Date.parse("2026-09-21T12:00:00Z");
  try {
    s.db
      .prepare("INSERT INTO leads(id,campaign_id,email,fields) VALUES(?,?,?,?)")
      .run(
        "second-live",
        c.id,
        "second@example.com",
        JSON.stringify({ name: "Second" }),
      );
    const first = s.reserve(now, new Set([m.id]));
    s.finish(first.id, "sent", now);
    let cfg = s.campaign(c.id);
    s.saveCampaign({ ...cfg, dailyLimit: 1 });
    assert.equal(s.reserve(now + 120000, new Set([m.id])), null);
    s.saveCampaign({
      ...cfg,
      dailyLimit: 3,
      schedule: { ...cfg.schedule, interval: 10 },
    });
    assert.equal(s.reserve(now + 120000, new Set([m.id])), null);
    s.saveCampaign({
      ...cfg,
      dailyLimit: 3,
      schedule: {
        ...cfg.schedule,
        interval: 1,
        start: "18:00",
        end: "19:00",
        timezone: "UTC",
      },
    });
    assert.equal(s.reserve(now + 120000, new Set([m.id])), null);
    s.saveCampaign({ ...cfg, dailyLimit: 3 });
    const second = s.reserve(now + 120000, new Set([m.id]));
    assert.ok(second);
    assert.notEqual(second.lead_id, first.lead_id);
    assert.equal(second.mailbox_id, m.id);
    assert.throws(() => s.saveCampaign({ ...cfg, dailyLimit: -1 }), /Лимит/);
    assert.throws(() => s.saveCampaign({ ...cfg, steps: [] }), /Цепочка/);
  } finally {
    s.close();
  }
});

test("live settings accept legacy sequence defaults without rewriting progress", () => {
  const { s, c } = setup();
  try {
    const cfg = s.campaign(c.id);
    cfg.steps.forEach((step) => {
      delete step.format;
      delete step.includeSignature;
    });
    s.db
      .prepare("UPDATE campaigns SET config=? WHERE id=?")
      .run(JSON.stringify(cfg), c.id);
    const saved = s.saveCampaign({
      ...s.campaign(c.id),
      name: "Legacy settings",
    });
    assert.equal(saved.status, "active");
    assert.equal(saved.name, "Legacy settings");
    assert.deepEqual(saved.leads, cfg.leads);
  } finally {
    s.close();
  }
});

test("rotation preview and reserved rich-signature emails share one selected body", () => {
  const { s, m, c } = setup();
  try {
    s.saveSignature(m.id, {
      body: "**Подпись**",
      format: "markdown",
      enabled: true,
    });
    const campaign = s.campaign(c.id);
    campaign.steps[0].body = "{Первый|Второй} {{Подпись Отправителя}}";
    const lead = campaign.leads[0];
    for (let i = 0; i < 20; i++) {
      const preview = s.compose(campaign, lead, s.mailbox(m.id), 0);
      const word = preview.text.split(" ")[0];
      assert.match(preview.text, /^(Первый|Второй) \*\*Подпись\*\*$/);
      assert.ok(preview.body.startsWith(word + " "));
      assert.ok(preview.plainText.startsWith(word));
      assert.equal((preview.plainText.match(/Подпись/g) || []).length, 1);
    }
  } finally {
    s.close();
  }
});

test("rotation is frozen in reserved messages and preserved by recovery", () => {
  const { s, m, c } = setup();
  const now = new Date("2026-09-21T12:00:00Z").getTime();
  try {
    const campaign = s.campaign(c.id);
    campaign.steps[0].body = "{{name}}, {привет|здравствуйте}!";
    s.db
      .prepare("UPDATE campaigns SET config=? WHERE id=?")
      .run(JSON.stringify({ ...campaign, status: undefined }), c.id);
    const message = s.reserve(now, new Set([m.id]));
    assert.match(message.body, /^Иван, (привет|здравствуйте)!$/);
    s.recover(now + 600000);
    assert.equal(s.message(message.id).body, message.body);
    assert.equal(s.reserve(now + 600000, new Set([m.id])), null);
  } finally {
    s.close();
  }
});

test("campaign activation rejects errors in any rotation branch on any step", () => {
  const { s, m, c } = setup();
  try {
    s.setCampaignStatus(c.id, "paused");
    const campaign = s.campaign(c.id);
    for (const invalid of [
      "{Привет|}",
      "{Привет|{{missing}}}",
      "{Привет|здравствуйте",
    ]) {
      campaign.steps[1].body = invalid;
      s.db
        .prepare("UPDATE campaigns SET config=? WHERE id=?")
        .run(JSON.stringify({ ...campaign, status: undefined }), c.id);
      assert.throws(() => s.setCampaignStatus(c.id, "active"));
      assert.equal(s.campaign(c.id).status, "paused");
    }
    campaign.steps[1].body = "{Пинг|Напоминание}";
    campaign.steps[0].subject = "{Очень длинная тема|{{bad}}}";
    campaign.leads[0].fields.bad = "x\ny";
    s.db
      .prepare("UPDATE leads SET fields=? WHERE id=?")
      .run(JSON.stringify(campaign.leads[0].fields), campaign.leads[0].id);
    s.db
      .prepare("UPDATE campaigns SET config=? WHERE id=?")
      .run(JSON.stringify({ ...campaign, status: undefined }), c.id);
    assert.throws(() => s.setCampaignStatus(c.id, "active"), /Тема/);
    campaign.steps[0].subject = "Тема";
    s.db
      .prepare("UPDATE campaigns SET config=? WHERE id=?")
      .run(JSON.stringify({ ...campaign, status: undefined }), c.id);
    assert.equal(s.setCampaignStatus(c.id, "active").status, "active");
    const preview = s.preview(c.id, undefined, m.id, 1);
    assert.match(preview.body, /^(Пинг|Напоминание)$/);
  } finally {
    s.close();
  }
});

test("preview rejects an explicitly selected recipient missing from the campaign", () => {
  const { s, m, c } = setup();
  try {
    assert.throws(
      () => s.preview(c.id, "removed-lead", m.id),
      /Получатель больше не входит в кампанию/,
    );
  } finally {
    s.close();
  }
});

test("follow-up without a subject inherits the saved rotated subject", () => {
  const { s, m, c } = setup();
  const now = new Date("2026-09-21T12:00:00Z").getTime();
  try {
    const campaign = s.campaign(c.id);
    campaign.steps[0].subject = "{Вопрос|Предложение}";
    campaign.steps[1].delay = 0;
    s.db
      .prepare("UPDATE campaigns SET config=? WHERE id=?")
      .run(JSON.stringify({ ...campaign, status: undefined }), c.id);
    const first = s.reserve(now, new Set([m.id]));
    s.finish(first.id, "sent", now);
    // Use a saved first-step subject distinct from both source alternatives.
    s.db
      .prepare("UPDATE messages SET subject=? WHERE id=?")
      .run("Зафиксированная тема", first.id);
    const followup = s.reserve(now + 120000, new Set([m.id]));
    assert.equal(followup.subject, "Зафиксированная тема");
  } finally {
    s.close();
  }
});
test("rotation preflight ignores disabled signatures and checks images in every branch", () => {
  const { s, m, c } = setup();
  try {
    const campaign = s.campaign(c.id);
    const mailbox = {
      ...s.mailbox(m.id),
      signature: "{{missing}}",
      signatureFormat: "markdown",
      signatureEnabled: false,
    };
    campaign.steps[0].includeSignature = false;
    assert.doesNotThrow(() =>
      s.compose(campaign, campaign.leads[0], mailbox, 0, true),
    );
    campaign.steps[0].format = "markdown";
    campaign.steps[0].body = `{${"x".repeat(100)}|<img src="/api/images/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa">}`;
    assert.throws(
      () => s.compose(campaign, campaign.leads[0], mailbox, 0, true),
      /Картинка/,
    );
  } finally {
    s.close();
  }
});
test("new campaign drafts appear in the list immediately and can be renamed", () => {
  const s = new module.Store(":memory:", "a".repeat(64));
  const draft = s.createCampaignDraft("Подбор партнёров");
  assert.equal(draft.status, "draft");
  assert.equal(draft.name, "Подбор партнёров");
  assert.equal(draft.steps.length, 1);
  assert.equal(draft.steps[0].subject, "");
  assert.equal(draft.steps[0].body, "");
  assert.throws(
    () => s.setCampaignStatus(draft.id, "active"),
    /Заполните тему первого письма и текст каждого письма/,
  );
  assert.deepEqual(
    s.campaigns().map(({ id, name, status }) => ({ id, name, status })),
    [{ id: draft.id, name: "Подбор партнёров", status: "draft" }],
  );

  const renamed = s.renameCampaignDraft(draft.id, "Партнёры — осень");
  assert.equal(renamed.name, "Партнёры — осень");
  assert.equal(s.campaigns()[0].name, "Партнёры — осень");
  assert.throws(
    () => s.renameCampaignDraft(draft.id, "   "),
    /Введите название кампании/,
  );
  s.close();
});
test("signature editing preserves verification and snapshots formatted signature for queued mail", () => {
  const { s, m, c } = setup();
  s.saveSignature(m.id, {
    body: "С уважением, **{{Имя Отправителя}}**",
    format: "markdown",
    enabled: true,
  });
  assert.equal(s.mailbox(m.id).verified, true);
  const msg = s.reserve(
    new Date("2026-09-21T12:00:00Z").getTime(),
    new Set([m.id]),
  );
  assert.equal(msg.signature, "С уважением, **Даниил**");
  assert.equal(msg.signature_format, "markdown");
  s.saveSignature(m.id, {
    body: "Новая подпись",
    format: "plain",
    enabled: true,
  });
  assert.equal(s.message(msg.id).signature, "С уважением, **Даниил**");
  s.close();
});
test("signature inside a nested CSV field is not appended twice", () => {
  const { s, m, c } = setup();
  s.saveSignature(m.id, { body: "Подпись", format: "markdown", enabled: true });
  const cfg = s.campaign(c.id);
  cfg.steps[0].body = "{{Письмо 1}}";
  const lead = {
    email: "lead@example.com",
    fields: { "Письмо 1": "Привет {{Подпись Отправителя}}" },
  };
  const p = s.compose(cfg, lead, s.mailbox(m.id), 0);
  assert.equal(p.text, "Привет Подпись");
  assert.equal(p.plainText, "Привет Подпись");
  assert.equal(p.html.match(/Подпись/g).length, 1);
  s.close();
});
test("connection settings cannot erase separately saved signature", () => {
  const { s, m } = setup();
  s.saveSignature(m.id, {
    body: "**Подпись**",
    format: "markdown",
    enabled: false,
  });
  s.saveMailboxSettings(m.id, {
    name: m.name,
    surname: m.surname,
    limit: m.limit,
    dkimSelector: "mail",
  });
  s.saveMailbox({ ...mailbox, id: m.id });
  assert.equal(s.mailbox(m.id).signature, "**Подпись**");
  assert.equal(s.mailbox(m.id).signatureEnabled, false);
  assert.equal(s.mailbox(m.id).dkimSelector, "mail");
  s.close();
});

test("mailbox profile save keeps verified connection and secrets", () => {
  const s = new module.Store(":memory:", "a".repeat(64));
  const m = s.saveMailbox(mailbox);
  s.markMailbox(m.id, true);
  const before = s.mailbox(m.id, true);
  const saved = s.saveMailboxSettings(m.id, {
    name: "Анна",
    surname: "Иванова",
    limit: 30,
    dkimSelector: "mail",
  });
  assert.equal(saved.verified, true);
  assert.equal(saved.name, "Анна");
  assert.equal(saved.surname, "Иванова");
  assert.equal(saved.limit, 30);
  assert.equal(saved.dkimSelector, "mail");
  assert.equal(s.mailbox(m.id, true).smtp.password, before.smtp.password);
  assert.equal(s.mailbox(m.id, true).imap.password, before.imap.password);
  s.close();
});
test("encrypted secrets never appear in mailbox API and stored ciphertext", () => {
  const { s, m } = setup();
  assert.equal(JSON.stringify(s.mailboxes()).includes("smtp-secret"), false);
  assert.equal(
    s.db
      .prepare("select secrets from mailboxes")
      .get()
      .secrets.includes("smtp-secret"),
    false,
  );
  assert.equal(s.mailbox(m.id, true).smtp.password, "smtp-secret");
  s.close();
});
test("reservation is exclusive, successful send advances a stable-sender chain", () => {
  const { s, m, c } = setup();
  const now = Date.now();
  const a = s.reserve(now, new Set([m.id]));
  assert.ok(a);
  assert.equal(s.reserve(now, new Set([m.id])), null);
  s.finish(a.id, "sent", now);
  const lead = s.campaign(c.id).leads[0];
  assert.equal(lead.step, 1);
  assert.equal(lead.mailbox_id, m.id);
  assert.equal(lead.due, now + 3 * 86400000);
  s.close();
});
test("campaign completes only after the last contact finishes every step", () => {
  const { s, m, c } = setup();
  const now = Date.now();
  s.db.prepare("UPDATE campaigns SET status='draft' WHERE id=?").run(c.id);
  s.importContacts(c.id, [
    { email: "second@example.com", fields: { name: "Анна" } },
  ]);
  s.setCampaignStatus(c.id, "active");
  const healthy = new Set([m.id]);
  try {
    const first = s.reserve(now, healthy);
    s.finish(first.id, "sent", now);
    assert.equal(s.campaign(c.id).status, "active");
    const second = s.reserve(now + 120000, healthy);
    s.finish(second.id, "sent", now + 120000);
    const followupTime = now + 4 * 86400000;
    const followup = s.reserve(followupTime, healthy);
    s.finish(followup.id, "sent", followupTime);
    assert.equal(s.campaign(c.id).status, "active");
    const last = s.reserve(followupTime + 120000, healthy);
    s.finish(last.id, "sent", followupTime + 120000);
    assert.equal(s.campaign(c.id).status, "completed");
    assert.ok(s.campaign(c.id).leads.every((l) => l.status === "completed"));
    assert.equal(s.reserve(followupTime + 240000, healthy), null);
    assert.throws(() => s.setCampaignStatus(c.id, "active"), /завершена/);
  } finally {
    s.close();
  }
});

test("correlated reply stops followup and duplicate inbound is idempotent", () => {
  const { s, m, c } = setup();
  const now = Date.now();
  const a = s.reserve(now, new Set([m.id]));
  s.finish(a.id, "sent", now);
  const reply = {
    remoteId: "u1",
    messageId: "<reply@example.com>",
    references: [a.message_id],
    from: "lead@example.com",
    subject: "Re: Тема",
    text: "Да",
    type: "reply",
  };
  s.ingest(m.id, reply, now + 100);
  s.ingest(m.id, reply, now + 200);
  assert.equal(s.campaign(c.id).leads[0].status, "replied");
  assert.equal(s.inbox().length, 1);
  assert.equal(s.reserve(now + 4 * 86400000, new Set([m.id])), null);
  s.close();
});
test("ambiguous send is blocked, not automatically retried", () => {
  const { s, m, c } = setup();
  const now = Date.now();
  const a = s.reserve(now, new Set([m.id]));
  s.finish(a.id, "unknown", now, "connection lost");
  assert.equal(s.campaign(c.id).leads[0].status, "uncertain");
  assert.equal(s.reserve(now + 4 * 86400000, new Set([m.id])), null);
  s.close();
});
test("operator can confirm uncertain delivery without resending the same step", () => {
  const { s, m, c } = setup();
  const now = Date.now();
  const a = s.reserve(now, new Set([m.id]));
  s.finish(a.id, "unknown", now);
  s.resolve(a.id, "sent", now + 1000);
  assert.equal(s.campaign(c.id).leads[0].step, 1);
  assert.equal(s.message(a.id).status, "sent");
  assert.throws(() => s.resolve(a.id, "sent"), /неизвестным/);
  s.close();
});
test("operator cancellation terminates uncertain chain without retry", () => {
  const { s, m, c } = setup();
  const now = Date.now();
  const a = s.reserve(now, new Set([m.id]));
  s.finish(a.id, "unknown", now);
  s.resolve(a.id, "cancel", now + 1000);
  assert.equal(s.campaign(c.id).leads[0].status, "stopped");
  assert.equal(s.reserve(now + 4 * 86400000, new Set([m.id])), null);
  s.close();
});
test("duplicate contact imports do not overwrite campaign state", () => {
  const { s, c } = setup();
  assert.throws(
    () =>
      s.importContacts(c.id, [
        { email: "other@example.com", fields: { name: "X" } },
      ]),
    /черновик/,
  );
  s.close();
});
test("existing lead email lookup covers every campaign and normalizes case", () => {
  const { s, c, m } = setup();
  s.db.prepare("UPDATE campaigns SET status='draft' WHERE id=?").run(c.id);
  s.importContacts(c.id, [
    { email: "Lead@Example.com", fields: { name: "X" } },
  ]);
  const another = s.saveCampaign({
    name: "Another",
    mailboxIds: [m.id],
    schedule: s.campaign(c.id).schedule,
    steps: [{ subject: "Hello", body: "Hi", delay: 0 }],
  });
  s.importContacts(another.id, [{ email: "second@example.com", fields: {} }]);
  assert.deepEqual(s.existingLeadEmails().sort(), [
    "lead@example.com",
    "second@example.com",
  ]);
  s.close();
});
test("failed contact batch rolls back every lead row", () => {
  const { s, c } = setup();
  s.db.prepare("UPDATE campaigns SET status='draft' WHERE id=?").run(c.id);
  assert.throws(
    () =>
      s.importContacts(c.id, [
        { email: "valid@example.com", fields: { name: "Valid" } },
        { email: "not-an-email", fields: { name: "Invalid" } },
      ]),
    /email/i,
  );
  assert.deepEqual(
    s.campaign(c.id).leads.map((lead) => lead.email),
    ["lead@example.com"],
  );
  s.close();
});
test("credentials persist across restart and wrong encryption key fails closed", () => {
  const dir = mkdtempSync(join(tmpdir(), "dmailio-test-"));
  let s;
  try {
    s = new module.Store(join(dir, "test.sqlite"), "a".repeat(64));
    const m = s.saveMailbox(mailbox);
    s.close();
    s = new module.Store(join(dir, "test.sqlite"), "a".repeat(64));
    assert.equal(s.mailbox(m.id, true).smtp.password, "smtp-secret");
    s.close();
    s = new module.Store(join(dir, "test.sqlite"), "b".repeat(64));
    assert.throws(() => s.mailbox(m.id, true));
  } finally {
    s?.close();
    rmSync(dir, { recursive: true });
  }
});
test("opt-out and bounce suppression span campaigns; auto replies do not stop chains", () => {
  const { s, m, c } = setup();
  const now = Date.now();
  const a = s.reserve(now, new Set([m.id]));
  s.finish(a.id, "sent", now);
  s.ingest(
    m.id,
    {
      remoteId: "auto",
      messageId: "<auto@example.com>",
      references: [a.message_id],
      from: "lead@example.com",
      subject: "Away",
      text: "OOO",
      type: "auto",
    },
    now + 1,
  );
  assert.equal(s.campaign(c.id).leads[0].status, "pending");
  s.unsubscribe(a.token);
  assert.equal(s.campaign(c.id).leads[0].status, "unsubscribed");
  assert.equal(s.reserve(now + 4 * 86400000, new Set([m.id])), null);
  s.close();
});
test("unhealthy large campaign does not starve a later healthy campaign", () => {
  const { s, m, c } = setup();
  s.db.prepare("UPDATE campaigns SET status='draft' WHERE id=?").run(c.id);
  s.importContacts(
    c.id,
    Array.from({ length: 1001 }, (_, i) => ({
      email: `lead${i}@example.com`,
      fields: { name: "Lead" },
    })),
  );
  s.setCampaignStatus(c.id, "active");
  const other = s.saveMailbox({ ...mailbox, email: "other@example.com" });
  s.markMailbox(other.id, true);
  const next = s.saveCampaign({
    name: "Later",
    mailboxIds: [other.id],
    schedule: s.campaign(c.id).schedule,
    steps: [{ subject: "Hi", body: "Hello", delay: 0 }],
  });
  s.importContacts(next.id, [{ email: "last@example.com", fields: {} }]);
  s.setCampaignStatus(next.id, "active");
  assert.equal(
    s.reserve(new Date("2026-09-21T12:00:00Z").getTime(), new Set([other.id]))
      ?.campaign_id,
    next.id,
  );
  s.close();
});

test("mailbox overview reports warmup status, totals and transparent technical health", () => {
  const s = new module.Store(":memory:", "a".repeat(64));
  const now = new Date("2026-09-21T12:00:00Z").getTime();
  const first = s.saveMailbox(mailbox);
  const second = s.saveMailbox({
    ...mailbox,
    email: "second@example.com",
    smtp: { ...mailbox.smtp, user: "second@example.com" },
    imap: { ...mailbox.imap, user: "second@example.com" },
  });
  for (const m of [first, second]) {
    s.markMailbox(m.id, true);
    s.synced(m.id, { validity: 1 }, now - 60_000);
    s.warmup(
      m.id,
      { enabled: true, consent: true, start: 2, increase: 1, max: 10 },
      now,
    );
  }
  const fresh = s.mailboxOverview(now).find((m) => m.id === first.id);
  assert.equal(fresh.health.score, 65);
  assert.equal(fresh.health.parts.sending, 0);
  assert.equal(fresh.health.parts.receiving, 0);
  assert.equal(fresh.warmupProgress.score, 0);
  assert.equal(fresh.warmupProgress.label, "Старт");
  assert.equal(fresh.warmupProgress.day, 1);
  assert.equal(fresh.currentWarmupLimit, 2);
  const outgoing = s.insertMessage(
    {
      mailbox_id: first.id,
      kind: "warmup",
      recipient: second.email,
      subject: "Проверка",
      body: "Тест",
    },
    now - 30_000,
  );
  s.finish(outgoing.id, "sent", now - 20_000);
  s.ingest(
    second.id,
    {
      remoteId: "warmup-delivery-1",
      messageId: outgoing.message_id,
      references: [],
      from: first.email,
      subject: "Проверка",
      text: "Тест",
      type: "reply",
    },
    now - 15_000,
  );
  s.ingest(
    first.id,
    {
      remoteId: "warmup-reply-1",
      messageId: "<reply@example.com>",
      references: [outgoing.message_id],
      from: second.email,
      subject: "Re: Проверка",
      text: "Получено",
      type: "reply",
    },
    now - 10_000,
  );

  const row = s.mailboxOverview(now).find((m) => m.id === first.id);
  assert.equal(row.warmupStatus, "warming");
  assert.equal(row.warmupStats.sent, 1);
  assert.equal(row.warmupStats.replies, 1);
  assert.equal(row.warmupStats.sent24h, 1);
  assert.equal(row.health.score, 100);
  assert.deepEqual(row.health.parts, {
    connection: 40,
    sync: 25,
    sending: 20,
    receiving: 15,
  });
  assert.equal(
    s.mailboxOverview(now).find((m) => m.id === second.id).warmupStats.replies,
    0,
  );
  s.close();
});

test("automatic warmup follows a fixed fourteen-day progression", () => {
  const s = new module.Store(":memory:", "a".repeat(64));
  const started = new Date("2026-09-01T00:00:00Z").getTime();
  const first = s.saveMailbox(mailbox);
  const second = s.saveMailbox({
    ...mailbox,
    email: "second@example.com",
    smtp: { ...mailbox.smtp, user: "second@example.com" },
    imap: { ...mailbox.imap, user: "second@example.com" },
  });
  for (const m of [first, second]) {
    s.markMailbox(m.id, true);
    s.warmup(m.id, { enabled: true, consent: true }, started);
  }

  const plan = [2, 2, 3, 3, 4, 4, 5, 5, 6, 7, 8, 9, 10, 10];
  for (let day = 0; day < plan.length; day++) {
    const row = s
      .mailboxOverview(started + day * 86400000)
      .find((m) => m.id === first.id);
    assert.equal(row.warmupProgress.day, day + 1);
    assert.equal(row.currentWarmupLimit, plan[day]);
    const message = s.insertMessage(
      {
        mailbox_id: first.id,
        kind: "warmup",
        recipient: second.email,
        subject: `Активный день ${day + 1}`,
        body: "Тест",
      },
      started + day * 86400000,
    );
    s.finish(message.id, "sent", started + day * 86400000 + 1);
  }
  assert.equal(
    s.mailboxOverview(started + 30 * 86400000).find((m) => m.id === first.id)
      .warmupProgress.day,
    14,
  );
  s.close();
});

test("custom warmup follows its formula and reset keeps earned history", () => {
  const s = new module.Store(":memory:", "a".repeat(64));
  const started = new Date("2026-09-01T00:00:00Z").getTime();
  const m = s.saveMailbox(mailbox);
  s.markMailbox(m.id, true);
  s.warmup(
    m.id,
    {
      enabled: true,
      consent: true,
      mode: "custom",
      start: 4,
      increase: 2,
      max: 20,
      providers: ["google"],
    },
    started,
  );
  for (let day = 0; day < 2; day++) {
    const message = s.insertMessage(
      {
        mailbox_id: m.id,
        kind: "warmup",
        recipient: "peer@example.com",
        subject: `День ${day + 1}`,
        body: "Тест",
      },
      started + day * 86400000,
    );
    s.finish(message.id, "sent", started + day * 86400000 + 1);
  }
  const custom = s.mailboxOverview(started + 2 * 86400000)[0];
  assert.equal(custom.warmupProgress.day, 3);
  assert.equal(custom.currentWarmupLimit, 8);
  const earned = custom.warmupProgress.score;
  s.warmup(m.id, { enabled: false, consent: true }, started + 3 * 86400000);

  const reset = s.warmup(
    m.id,
    { reset: true, enabled: false, consent: true },
    started + 10 * 86400000,
  );
  assert.deepEqual(
    {
      mode: reset.warmup.mode,
      start: reset.warmup.start,
      increase: reset.warmup.increase,
      max: reset.warmup.max,
      providers: reset.warmup.providers,
    },
    {
      mode: "automatic-v1",
      start: 2,
      increase: 1,
      max: 10,
      providers: ["google", "yandex", "mailru", "other"],
    },
  );
  assert.equal(reset.warmup.since, started);
  const after = s.mailboxOverview(started + 10 * 86400000)[0];
  assert.equal(after.warmupProgress.day, 3);
  assert.ok(after.warmupProgress.score >= earned);
  s.close();
});

test("placement observations are idempotent and preserve rescued time", () => {
  const s = new module.Store(":memory:", "a".repeat(64));
  const m = s.saveMailbox(mailbox);
  const event = {
    messageId: "<warmup@example.com>",
    provider: "google",
    placement: "spam",
    folder: "[Gmail]/Spam",
    observedAt: 1000,
    rescuedAt: 1100,
  };
  s.recordPlacement(m.id, event);
  s.recordPlacement(m.id, { ...event, observedAt: 1200, rescuedAt: 1300 });
  const rows = s.db.prepare("SELECT * FROM warmup_placement").all();
  assert.equal(rows.length, 1);
  assert.equal(rows[0].rescued_at, 1100);
  s.close();
});

test("placement folder cursors persist independently from inbox sync", () => {
  const dir = mkdtempSync(join(tmpdir(), "dmailio-placement-"));
  const path = join(dir, "placement.sqlite");
  let s;
  try {
    s = new module.Store(path, "a".repeat(64));
    const m = s.saveMailbox(mailbox);
    s.synced(m.id, { validity: "inbox", uid: 7, caughtUp: true });
    s.savePlacementCursor(m.id, "INBOX", { validity: "one", uid: 10 });
    s.savePlacementCursor(m.id, "Junk", { validity: "two", uid: 20 });
    s.close();
    s = new module.Store(path, "a".repeat(64));
    assert.deepEqual(s.placementCursor(m.id, "INBOX"), {
      validity: "one",
      uid: 10,
    });
    assert.deepEqual(s.placementCursor(m.id, "Junk"), {
      validity: "two",
      uid: 20,
    });
    assert.equal(s.mailbox(m.id, true).cursor.uid, 7);
    s.savePlacementCursor(m.id, "Junk", { validity: "changed", uid: 3 });
    assert.deepEqual(s.placementCursor(m.id, "Junk"), {
      validity: "changed",
      uid: 3,
    });
  } finally {
    s?.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("mailbox detail aggregates thirty real days and latest provider placement", () => {
  const s = new module.Store(":memory:", "a".repeat(64));
  const now = new Date("2026-09-21T12:00:00Z").getTime();
  const m = s.saveMailbox(mailbox);
  const sent = s.insertMessage(
    {
      mailbox_id: m.id,
      kind: "warmup",
      recipient: "peer@example.com",
      subject: "Тест",
      body: "Тест",
    },
    now - 86400000,
  );
  s.finish(sent.id, "sent", now - 86400000 + 1);
  s.recordPlacement(m.id, {
    messageId: "<one@example.com>",
    provider: "google",
    placement: "inbox",
    folder: "INBOX",
    observedAt: now - 86400000,
  });
  s.recordPlacement(m.id, {
    messageId: "<two@example.com>",
    provider: "google",
    placement: "spam",
    folder: "[Gmail]/Spam",
    observedAt: now - 3600000,
    rescuedAt: now - 3500000,
  });
  s.recordPlacement(m.id, {
    messageId: "<two@example.com>",
    provider: "google",
    placement: "inbox",
    folder: "INBOX",
    observedAt: now - 3400000,
  });

  const detail = s.mailboxDetail(m.id, now);
  assert.equal(detail.activity.length, 30);
  assert.equal(detail.summary.sent, 1);
  assert.equal(detail.summary.rescued, 1);
  assert.equal(detail.activity.at(-1).spam, 1);
  assert.equal(detail.activity.at(-1).rescued, 1);
  assert.deepEqual(detail.providers, [
    {
      provider: "google",
      inbox: 2,
      spam: 0,
      promotions: 0,
      unknown: 0,
      rescued: 1,
      total: 2,
    },
  ]);
  assert.equal(
    detail.activity.reduce((sum, day) => sum + day.inbox, 0),
    2,
  );
  s.close();
});

test("waiting for a healthy peer does not advance the automatic plan", () => {
  const s = new module.Store(":memory:", "a".repeat(64));
  const started = new Date("2026-09-01T00:00:00Z").getTime();
  const m = s.saveMailbox(mailbox);
  s.markMailbox(m.id, true);
  s.warmup(m.id, { enabled: true, consent: true }, started);

  const row = s.mailboxOverview(started + 30 * 86400000)[0];
  assert.equal(row.warmupStatus, "waiting");
  assert.equal(row.warmupProgress.day, 1);
  assert.equal(row.currentWarmupLimit, 2);
  assert.equal(row.warmupProgress.score, 0);
  s.close();
});

test("a connection error does not erase earned warmup progress", () => {
  const s = new module.Store(":memory:", "a".repeat(64));
  const started = new Date("2026-09-01T00:00:00Z").getTime();
  const m = s.saveMailbox(mailbox);
  s.markMailbox(m.id, true);
  s.warmup(m.id, { enabled: true, consent: true }, started);
  const message = s.insertMessage(
    {
      mailbox_id: m.id,
      kind: "warmup",
      recipient: "peer@example.com",
      subject: "Активный день",
      body: "Тест",
    },
    started,
  );
  s.finish(message.id, "sent", started + 1);
  const earned = s.mailboxOverview(started + 3600000)[0].warmupProgress.score;
  assert.ok(earned > 0);

  s.markMailbox(m.id, false, "Нет подключения");
  const disconnected = s.mailboxOverview(started + 7200000)[0];
  assert.equal(disconnected.warmupStatus, "unverified");
  assert.equal(disconnected.warmupProgress.score, earned);
  assert.equal(disconnected.health.score, 0);
  s.close();
});

test("warmup percentage reaches 100 only after fourteen active planned days", () => {
  const s = new module.Store(":memory:", "a".repeat(64));
  const started = new Date("2026-09-01T00:00:00Z").getTime();
  const first = s.saveMailbox(mailbox);
  const second = s.saveMailbox({
    ...mailbox,
    email: "second@example.com",
    smtp: { ...mailbox.smtp, user: "second@example.com" },
    imap: { ...mailbox.imap, user: "second@example.com" },
  });
  for (const m of [first, second]) {
    s.markMailbox(m.id, true);
    s.synced(m.id, { validity: 1 }, started + 14 * 86400000);
    s.warmup(m.id, { enabled: true, consent: true }, started);
  }
  const plan = [2, 2, 3, 3, 4, 4, 5, 5, 6, 7, 8, 9, 10, 10];
  for (let day = 0; day < plan.length; day++) {
    let firstMessage;
    for (let n = 0; n < plan[day]; n++) {
      const message = s.insertMessage(
        {
          mailbox_id: first.id,
          kind: "warmup",
          recipient: second.email,
          subject: `День ${day + 1}`,
          body: "Тест",
        },
        started + day * 86400000 + n * 60000,
      );
      s.finish(message.id, "sent", started + day * 86400000 + n * 60000 + 1);
      firstMessage ||= message;
    }
    s.ingest(
      first.id,
      {
        remoteId: `reply-${day}`,
        messageId: `<reply-${day}@example.com>`,
        references: [firstMessage.message_id],
        from: second.email,
        subject: `Re: День ${day + 1}`,
        text: "Получено",
        type: "reply",
      },
      started + day * 86400000 + 3600000,
    );
  }

  const progress = s
    .mailboxOverview(started + 14 * 86400000)
    .find((m) => m.id === first.id).warmupProgress;
  assert.equal(progress.score, 100);
  assert.equal(progress.label, "Высокий прогрев");
  assert.deepEqual(progress.parts, {
    duration: 40,
    plan: 25,
    sending: 20,
    receiving: 15,
  });
  s.close();
});

test("pausing automatic warmup freezes its program day", () => {
  const s = new module.Store(":memory:", "a".repeat(64));
  const started = new Date("2026-09-01T00:00:00Z").getTime();
  const m = s.saveMailbox(mailbox);
  s.markMailbox(m.id, true);
  s.warmup(m.id, { enabled: true, consent: true }, started);
  for (let day = 0; day < 3; day++) {
    const message = s.insertMessage(
      {
        mailbox_id: m.id,
        kind: "warmup",
        recipient: "peer@example.com",
        subject: `День ${day + 1}`,
        body: "Тест",
      },
      started + day * 86400000,
    );
    s.finish(message.id, "sent", started + day * 86400000 + 1);
  }
  const beforePause = s.mailboxOverview(started + 3 * 86400000)[0];
  s.warmup(m.id, { enabled: false, consent: true }, started + 3 * 86400000);
  const paused = s.mailboxOverview(started + 10 * 86400000)[0];
  assert.equal(paused.warmupProgress.day, 4);
  assert.equal(paused.warmupProgress.score, beforePause.warmupProgress.score);
  s.warmup(m.id, { enabled: true, consent: true }, started + 10 * 86400000);
  assert.equal(
    s.mailboxOverview(started + 11 * 86400000)[0].warmupProgress.day,
    4,
  );
  assert.equal(
    s.mailboxOverview(started + 11 * 86400000)[0].warmup.since,
    started,
  );
  s.close();
});

test("legacy paused warmup keeps its history boundary and resumes at the real active day", () => {
  const s = new module.Store(":memory:", "a".repeat(64));
  const started = new Date("2026-08-01T00:00:00Z").getTime();
  const resumed = new Date("2026-09-01T00:00:00Z").getTime();
  const m = s.saveMailbox(mailbox);
  s.markMailbox(m.id, true);
  const row = s.db.prepare("SELECT config FROM mailboxes WHERE id=?").get(m.id);
  const config = JSON.parse(row.config);
  config.warmup = {
    enabled: false,
    consent: true,
    start: 2,
    increase: 1,
    max: 10,
    since: started,
  };
  s.db
    .prepare("UPDATE mailboxes SET config=? WHERE id=?")
    .run(JSON.stringify(config), m.id);

  assert.equal(s.mailboxOverview(resumed)[0].warmupProgress.day, 1);
  s.warmup(m.id, { enabled: true, consent: true }, resumed);
  const after = s.mailboxOverview(resumed + 86400000)[0];
  assert.equal(after.warmup.since, started);
  assert.equal(after.warmupProgress.day, 1);
  s.close();
});

test("mailbox overview upgrades legacy configs without warmup settings", () => {
  const s = new module.Store(":memory:", "a".repeat(64));
  const m = s.saveMailbox(mailbox);
  const row = s.db.prepare("SELECT config FROM mailboxes WHERE id=?").get(m.id);
  const config = JSON.parse(row.config);
  delete config.warmup;
  s.db
    .prepare("UPDATE mailboxes SET config=? WHERE id=?")
    .run(JSON.stringify(config), m.id);

  const overview = s.mailboxOverview(1000);
  assert.equal(overview[0].warmupStatus, "unverified");
  assert.deepEqual(overview[0].warmup, {
    enabled: false,
    consent: false,
    start: 2,
    increase: 1,
    max: 10,
    since: 0,
    pausedAt: 0,
    mode: "automatic-v1",
    providers: ["google", "yandex", "mailru", "other"],
    planCredit: 0,
  });
  s.close();
});

test("bulk warmup starts verified mailboxes together and pauses selected rows", () => {
  const s = new module.Store(":memory:", "a".repeat(64));
  const first = s.saveMailbox(mailbox);
  const second = s.saveMailbox({
    ...mailbox,
    email: "second@example.com",
    smtp: { ...mailbox.smtp, user: "second@example.com" },
    imap: { ...mailbox.imap, user: "second@example.com" },
  });
  s.markMailbox(first.id, true);
  s.markMailbox(second.id, true);

  s.bulkWarmup([first.id, second.id], true, 1000);
  assert.equal(s.mailbox(first.id).warmup.enabled, true);
  assert.equal(s.mailbox(second.id).warmup.consent, true);
  assert.equal(
    s.mailboxOverview(1000).filter((m) => m.warmupStatus === "warming").length,
    2,
  );

  s.bulkWarmup([first.id], false, 2000);
  assert.equal(s.mailbox(first.id).warmup.enabled, false);
  assert.equal(s.mailbox(first.id).warmup.consent, true);
  assert.equal(
    s.mailboxOverview(2000).find((m) => m.id === first.id).warmupStatus,
    "paused",
  );
  s.close();
});

test("bulk warmup refuses a pool with fewer than two verified mailboxes", () => {
  const s = new module.Store(":memory:", "a".repeat(64));
  const first = s.saveMailbox(mailbox);
  s.markMailbox(first.id, true);
  assert.throws(
    () => s.bulkWarmup([first.id], true, 1000),
    /минимум два проверенных ящика/,
  );
  assert.equal(s.mailbox(first.id).warmup.enabled, false);
  s.close();
});

test("warmup sends only to selected recipient providers and waits without one", () => {
  const s = new module.Store(":memory:", "a".repeat(64));
  const source = s.saveMailbox({
    ...mailbox,
    email: "a-source@example.com",
    imap: {
      ...mailbox.imap,
      host: "imap.example.com",
      user: "a-source@example.com",
    },
    smtp: { ...mailbox.smtp, user: "a-source@example.com" },
  });
  const google = s.saveMailbox({
    ...mailbox,
    email: "google@example.com",
    imap: {
      ...mailbox.imap,
      host: "imap.gmail.com",
      user: "google@example.com",
    },
    smtp: { ...mailbox.smtp, user: "google@example.com" },
  });
  const yandex = s.saveMailbox({
    ...mailbox,
    email: "yandex@example.com",
    imap: {
      ...mailbox.imap,
      host: "imap.yandex.ru",
      user: "yandex@example.com",
    },
    smtp: { ...mailbox.smtp, user: "yandex@example.com" },
  });
  for (const item of [source, google, yandex]) {
    s.markMailbox(item.id, true);
    s.warmup(item.id, { enabled: true, consent: true }, 1000);
  }
  s.warmup(source.id, {
    enabled: true,
    consent: true,
    mode: "custom",
    start: 2,
    increase: 1,
    max: 10,
    providers: ["google"],
  });
  const message = s.reserveWarmup(
    2000000,
    new Set([source.id, google.id, yandex.id]),
  );
  assert.equal(message.mailbox_id, source.id);
  assert.equal(message.recipient, google.email);
  s.finish(message.id, "sent", 2000001);
  s.warmup(source.id, {
    enabled: true,
    consent: true,
    mode: "custom",
    start: 2,
    increase: 1,
    max: 10,
    providers: ["mailru"],
  });
  assert.equal(
    s.mailboxOverview(4000000).find((item) => item.id === source.id)
      .warmupStatus,
    "waiting",
  );
  s.close();
});

import test from "node:test";
import assert from "node:assert/strict";
import { Store } from "../store.mjs";
import { createApp } from "../server.mjs";
import {
  analyzeMessageContent,
  classifyDeliveryFailure,
  createDeliverabilityScorer,
} from "../deliverability.mjs";

const sampleMailbox = {
  email: "sales@acme.test",
  name: "Анна",
  limit: 100,
  smtp: {
    host: "smtp.acme.test",
    port: 465,
    secure: true,
    user: "sales@acme.test",
    password: "secret",
  },
  imap: {
    host: "imap.acme.test",
    port: 993,
    secure: true,
    user: "sales@acme.test",
    password: "secret",
  },
};

const healthyDns = async (address) => ({
  domain: address.split("@")[1],
  checkedAt: Date.now(),
  mx: { status: "ok", values: ["10 mx.acme.test"], error: "" },
  spf: {
    status: "ok",
    values: ["v=spf1 include:_spf.acme.test ~all"],
    error: "",
  },
  dmarc: { status: "ok", values: ["v=DMARC1; p=quarantine"], error: "" },
  dkim: {
    status: "ok",
    values: ["v=DKIM1; p=abc"],
    error: "",
    selector: "mail",
  },
});

const missingDns = async (address) => ({
  domain: address.split("@")[1],
  checkedAt: Date.now(),
  mx: { status: "missing", values: [], error: "" },
  spf: { status: "missing", values: [], error: "" },
  dmarc: { status: "missing", values: [], error: "" },
  dkim: { status: "missing", values: [], error: "", selector: "" },
});

test("classifyDeliveryFailure distinguishes policy blocks, unknown users, and soft bounces", () => {
  assert.equal(
    classifyDeliveryFailure("550 5.7.1 Message rejected due to spam policy")
      .code,
    "policy_block",
  );
  assert.equal(
    classifyDeliveryFailure("550 5.1.1 The email account does not exist").code,
    "user_unknown",
  );
  assert.equal(
    classifyDeliveryFailure("452 4.2.2 Mailbox full, try again later").code,
    "soft_bounce",
  );
  assert.equal(classifyDeliveryFailure("Delivery failed").code, "bounce");
});

test("analyzeMessageContent penalizes shorteners, spam triggers, caps, and dangerous attachments", () => {
  const result = analyzeMessageContent({
    subject: "СРОЧНО ВЫ ВЫИГРАЛИ!!!",
    body: "Перейдите прямо сейчас http://bit.ly/demo — гарантированный доход без вложений!",
    format: "plain",
    attachments: [{ name: "invoice.exe", size: 12000 }],
    senderDomain: "acme.test",
  });
  const ids = new Set(result.factors.map((f) => f.id));
  assert.ok(ids.has("subject_caps"));
  assert.ok(ids.has("subject_punctuation"));
  assert.ok(ids.has("url_shortener"));
  assert.ok(ids.has("http_link"));
  assert.ok(ids.has("spam_phrases"));
  assert.ok(ids.has("dangerous_attachment"));
});

test("scorer reports high deliverability for healthy sender, valid MX recipient, and clean text", async () => {
  const store = new Store(":memory:", "a".repeat(64));
  try {
    const mb = store.saveMailbox(sampleMailbox);
    store.markMailbox(mb.id, true);
    const sent = store.insertMessage(
      {
        mailbox_id: mb.id,
        kind: "manual",
        recipient: "other@partner.test",
        subject: "Привет",
        body: "Текст",
      },
      Date.now(),
    );
    store.finish(sent.id, "sent");

    let mxCalls = 0;
    const scorer = createDeliverabilityScorer({
      dnsChecker: healthyDns,
      mxResolver: {
        resolveMx: async (domain) => {
          mxCalls++;
          assert.equal(domain, "gmail.com");
          return [{ priority: 5, exchange: "gmail-smtp-in.l.google.com" }];
        },
      },
    });

    const input = {
      mailboxId: mb.id,
      to: ["client@gmail.com"],
      subject: "Встреча по проекту на следующей неделе",
      body: "Добрый день! Подскажите, удобно ли созвониться во вторник в 15:00?",
      format: "plain",
    };
    const first = await scorer(store, input);
    assert.equal(first.ready, true);
    assert.equal(first.level, "high");
    assert.ok(first.score >= 88, `expected score >= 88, got ${first.score}`);
    assert.equal(first.blacklistCheck.state, "no_known_blocks");
    assert.equal(first.blacklistCheck.knownBlock, false);
    assert.equal(first.recipients[0].provider, "Google / Gmail");

    // Second call uses MX cache
    await scorer(store, input);
    assert.equal(mxCalls, 1);
  } finally {
    store.close();
  }
});

test("scorer flags local suppression, historical 5.7.x bounce, and missing recipient MX as blocked", async () => {
  const store = new Store(":memory:", "a".repeat(64));
  try {
    const mb = store.saveMailbox(sampleMailbox);
    store.markMailbox(mb.id, true);
    store.suppress("blocked@client.test", "inbox");

    // Record a 5.7.1 bounce for another contact
    const bouncedOut = store.insertMessage(
      {
        mailbox_id: mb.id,
        kind: "manual",
        recipient: "filtered@corp.test",
        subject: "Предложение",
        body: "Здравствуйте",
      },
      Date.now() - 3600000,
    );
    store.finish(
      bouncedOut.id,
      "failed",
      Date.now(),
      "550 5.7.1 Blocked by recipient spam policy",
    );

    const scorer = createDeliverabilityScorer({
      dnsChecker: healthyDns,
      mxResolver: {
        resolveMx: async (domain) => {
          if (domain === "nomx.invalid") {
            throw Object.assign(new Error("ENOTFOUND"), { code: "ENOTFOUND" });
          }
          return [{ priority: 10, exchange: "mx.yandex.net" }];
        },
      },
    });

    const suppressed = await scorer(store, {
      mailboxId: mb.id,
      to: ["blocked@client.test"],
      subject: "Вопрос",
      body: "Добрый день, пишу по поводу сотрудничества.",
    });
    assert.equal(suppressed.blacklistCheck.knownBlock, true);
    assert.equal(suppressed.blacklistCheck.state, "blocked");
    assert.equal(suppressed.level, "low");
    assert.ok(suppressed.score <= 8);

    const rejected = await scorer(store, {
      mailboxId: mb.id,
      to: ["filtered@corp.test"],
      subject: "Вопрос",
      body: "Добрый день, пишу по поводу сотрудничества.",
    });
    assert.equal(rejected.blacklistCheck.knownBlock, true);
    assert.equal(rejected.recipients[0].status, "policy_block");
    assert.ok(rejected.score <= 8);

    const noMx = await scorer(store, {
      mailboxId: mb.id,
      to: ["user@nomx.invalid"],
      subject: "Вопрос",
      body: "Добрый день, пишу по поводу сотрудничества.",
    });
    assert.equal(noMx.blacklistCheck.knownBlock, true);
    assert.equal(noMx.recipients[0].status, "no_mx");
    assert.ok(noMx.score <= 5);
  } finally {
    store.close();
  }
});

test("scorer rewards engaged recipients and warns on repeated unanswered outreach and missing sender DNS", async () => {
  const store = new Store(":memory:", "a".repeat(64));
  try {
    const mb = store.saveMailbox(sampleMailbox);
    store.markMailbox(mb.id, true);

    // Incoming personal reply captured in full inbox
    store.fullInbox.capture(mb.id, {
      identity: "reply-from-engaged",
      uid: 10,
      folder: "INBOX",
      validity: "1",
      messageId: "<engaged@partner.test>",
      from: "Иван <engaged@partner.test>",
      to: [mb.email],
      subject: "Re: Проект",
      text: "Да, давайте созвонимся!",
    });

    // 3 unanswered outgoing emails to silent@partner.test
    for (let i = 0; i < 3; i++) {
      const msg = store.insertMessage(
        {
          mailbox_id: mb.id,
          kind: "manual",
          recipient: "silent@partner.test",
          subject: `Письмо ${i + 1}`,
          body: "Здравствуйте",
        },
        Date.now() - (i + 1) * 86400000,
      );
      store.finish(msg.id, "sent");
    }

    const scorerOkDns = createDeliverabilityScorer({
      dnsChecker: healthyDns,
      mxResolver: {
        resolveMx: async () => [{ priority: 10, exchange: "mx.yandex.ru" }],
      },
    });
    const engagedRes = await scorerOkDns(store, {
      mailboxId: mb.id,
      to: ["engaged@partner.test"],
      subject: "Продолжение разговора",
      body: "Иван, отправляю детали по встрече как договаривались.",
    });
    assert.equal(engagedRes.blacklistCheck.state, "engaged");
    assert.equal(engagedRes.recipients[0].engaged, true);
    assert.ok(engagedRes.factors.some((f) => f.id === "recipient_engaged"));
    assert.ok(engagedRes.score >= 95);

    const silentRes = await scorerOkDns(store, {
      mailboxId: mb.id,
      to: ["silent@partner.test"],
      subject: "Напоминание",
      body: "Добрый день, возвращаюсь с вопросом.",
    });
    assert.equal(silentRes.blacklistCheck.state, "risk");
    assert.equal(silentRes.recipients[0].status, "no_response");

    const scorerBadDns = createDeliverabilityScorer({
      dnsChecker: missingDns,
      mxResolver: {
        resolveMx: async () => [{ priority: 10, exchange: "mx.yandex.ru" }],
      },
    });
    const badDnsRes = await scorerBadDns(store, {
      mailboxId: mb.id,
      to: ["fresh@partner.test"],
      subject: "Знакомство",
      body: "Добрый день, хочу обсудить проект.",
    });
    const ids = new Set(badDnsRes.factors.map((f) => f.id));
    assert.ok(ids.has("sender_spf_missing"));
    assert.ok(ids.has("sender_dkim_missing"));
    assert.ok(ids.has("sender_dmarc_missing"));
    assert.ok(badDnsRes.score < 60);
  } finally {
    store.close();
  }
});

test("POST /api/mailbox/deliverability enforces auth/origin and returns live scoring", async () => {
  const store = new Store(":memory:", "a".repeat(64));
  const mb = store.saveMailbox(sampleMailbox);
  store.markMailbox(mb.id, true);
  const app = createApp({
    store,
    password: "test-password-long",
    publicURL: "http://localhost:9100",
    gateway: {},
    worker: {},
    dnsChecker: healthyDns,
    mxResolver: {
      resolveMx: async () => [{ priority: 10, exchange: "mxs.mail.ru" }],
    },
  });
  await new Promise((resolve) => app.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${app.address().port}`;
  try {
    assert.equal(
      (
        await fetch(base + "/api/mailbox/deliverability", {
          method: "POST",
          headers: { origin: "http://localhost:9100" },
          body: "{}",
        })
      ).status,
      401,
    );
    const login = await fetch(base + "/api/login", {
      method: "POST",
      headers: { origin: "http://localhost:9100" },
      body: JSON.stringify({ password: "test-password-long" }),
    });
    const cookie = login.headers.get("set-cookie").split(";")[0];

    assert.equal(
      (
        await fetch(base + "/api/mailbox/deliverability", {
          method: "POST",
          headers: { cookie, origin: "http://evil.test" },
          body: "{}",
        })
      ).status,
      403,
    );

    const res = await fetch(base + "/api/mailbox/deliverability", {
      method: "POST",
      headers: {
        cookie,
        origin: "http://localhost:9100",
        "content-type": "application/json",
      },
      body: JSON.stringify({
        mailboxId: mb.id,
        to: ["ivan@mail.ru"],
        subject: "Детали по сделке",
        body: "Здравствуйте, Иван! Направляю уточнённые сроки.",
      }),
    });
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.equal(data.ready, true);
    assert.equal(data.level, "high");
    assert.equal(data.recipients[0].provider, "Mail.ru");
    assert.equal(data.blacklistCheck.state, "no_known_blocks");
  } finally {
    await new Promise((resolve) => app.close(resolve));
    store.close();
  }
});

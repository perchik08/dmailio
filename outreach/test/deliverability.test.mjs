import test from "node:test";
import assert from "node:assert/strict";
import { Store } from "../store.mjs";
import { createApp } from "../server.mjs";
import { Worker } from "../worker.mjs";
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

test("SMTP classification ignores port numbers and HTTP codes in permanent failures", () => {
  for (const [sample, code] of [
    ["550 5.1.1 No such user (port 465)", "user_unknown"],
    ["550 5.7.1 Blocked by policy, URL returned 404", "policy_block"],
    [
      "Status: 5.1.1\nDiagnostic-Code: smtp; 550 Unknown user (HTTP 400)",
      "user_unknown",
    ],
    ["Connection failed on port 465", "bounce"],
  ]) {
    const failure = classifyDeliveryFailure(sample);
    assert.equal(failure.code, code, sample);
    assert.equal(failure.hard, true, sample);
  }
  for (const sample of [
    "421 Service unavailable",
    "Diagnostic-Code: smtp;451 Temporary policy deferral",
    "454 Authentication temporarily blocked",
  ]) {
    assert.equal(classifyDeliveryFailure(sample).code, "soft_bounce", sample);
  }
});

test("plain text keeps angle-bracket URLs, mailto links and addresses", () => {
  for (const body of [
    "<https://bit.ly/abc>",
    "<mailto:user@example.org>",
    "<a@b.c>",
  ]) {
    const result = analyzeMessageContent({
      subject: "Контакт",
      format: "plain",
      body,
    });
    assert.equal(result.stats.bodyLength, body.length);
    assert.ok(!result.factors.some((f) => f.id === "empty_body"));
    if (body.startsWith("<https:")) {
      assert.equal(result.stats.linkCount, 1);
      assert.ok(result.factors.some((f) => f.id === "url_shortener"));
    }
  }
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

test("Quill links, HTML entities, surrounding text and business abbreviations are scored as displayed", () => {
  for (const format of ["markdown", "html", "plain"]) {
    const url = "https://example.test/offer?x=1&y=2";
    const result = analyzeMessageContent({
      format,
      subject: "КП по SEO/PPC",
      body: '<p><a href="https://EXAMPLE.test/offer?x=1&amp;y=2"><span style="color:blue">https://example.test/offer?x=1&amp;y=2</span></a></p>',
    });
    assert.equal(result.stats.bodyLength, url.length);
    assert.equal(result.stats.linkCount, 1);
    assert.deepEqual(
      result.factors.map((f) => f.id),
      ["link_only_body"],
    );
  }
  for (const subject of ["КП: CRM / ERP", "ООО «РОМАШКА» НДС"]) {
    const result = analyzeMessageContent({
      subject,
      body: '<p><span style="font-family:Arial">&#1044;оговор &amp; смета</span></p>',
      format: "markdown",
    });
    assert.equal(result.stats.bodyLength, "Договор & смета".length);
    assert.deepEqual(result.factors, []);
  }
  const caps = analyzeMessageContent({
    subject: "Проект",
    body:
      "<style>p { color: red }</style><p>" +
      '<span style="font-family:arial">АБВГД</span>'.repeat(10) +
      "</p>",
    format: "html",
  });
  assert.equal(caps.stats.bodyLength, 50);
  assert.ok(caps.factors.some((f) => f.id === "body_caps"));
  const links = analyzeMessageContent({
    body: '<p><a href="https://a.ru">https://a.ru</a> https://a.ru/ https://b.ru</p>',
  });
  assert.equal(links.stats.linkCount, 2);
  assert.ok(!links.factors.some((f) => f.id === "many_links"));
  const adjacent = analyzeMessageContent({
    format: "markdown",
    body: '<a href="https://a.ru">https://a.ru</a>'.repeat(4),
  });
  assert.equal(adjacent.stats.linkCount, 1);
});

test("empty compose is neutral, missing subject on a filled draft and sender caps remain explicit", async (t) => {
  const store = new Store(":memory:", "a".repeat(64));
  t.after(() => store.close());
  const scorer = createDeliverabilityScorer({ dnsChecker: healthyDns });
  const empty = { format: "markdown", body: "<p>&nbsp;<br></p>" };
  assert.equal((await scorer(store, empty)).ready, false);
  const mb = store.saveMailbox(sampleMailbox);
  store.markMailbox(mb.id, true);
  const result = await scorer(store, { ...empty, mailboxId: mb.id });
  assert.equal(result.level, "high");
  for (const id of ["empty_subject", "empty_body"]) {
    const factor = result.factors.find((f) => f.id === id);
    assert.equal(factor.severity, "info");
    assert.equal(factor.delta, 0);
  }
  const filled = analyzeMessageContent({
    body: "Добрый день, предлагаю созвониться.",
  });
  assert.equal(filled.factors.find((f) => f.id === "empty_subject").delta, -12);
  store.dispatch.fail(mb.id, { code: "EAUTH" });
  const blocked = await scorer(store, {
    mailboxId: mb.id,
    subject: "Расчёт",
    body: "Добрый день",
  });
  assert.equal(blocked.score, 15);
  assert.match(
    blocked.factors.find((f) => f.id === "sender_policy_block").detail,
    /ограничена 15%/,
  );
});

test("recipient DNS distinguishes implicit A/AAAA, explicit Null MX, missing and transient errors", async (t) => {
  const store = new Store(":memory:", "a".repeat(64));
  t.after(() => store.close());
  const addressLookups = [];
  const scorer = createDeliverabilityScorer({
    mxResolver: {
      async resolveMx(domain) {
        if (domain === "null.test") return [{ priority: 0, exchange: "." }];
        if (domain === "root.test") return [{ priority: 0, exchange: "" }];
        if (domain === "timeout.test")
          throw Object.assign(Error(), { code: "ETIMEOUT" });
        if (domain === "ipv4.test")
          throw Object.assign(Error(), { code: "ENODATA" });
        return [];
      },
      async resolve4(domain) {
        addressLookups.push(domain);
        if (domain === "partial.test")
          throw Object.assign(Error(), { code: "ESERVFAIL" });
        return domain === "ipv4.test" ? ["192.0.2.1"] : [];
      },
      async resolve6(domain) {
        addressLookups.push(domain);
        return domain === "ipv6.test" ? ["2001:db8::1"] : [];
      },
    },
  });
  const evaluate = (domain) =>
    scorer(store, {
      to: ["reader@" + domain],
      subject: "Встреча",
      body: "Добрый день!",
    });
  for (const domain of ["ipv4.test", "ipv6.test"]) {
    const result = await evaluate(domain);
    assert.equal(result.recipients[0].mxStatus, "implicit");
    assert.equal(result.blacklistCheck.knownBlock, false);
    assert.ok(result.score > 75);
    assert.match(result.recipients[0].detail, /Доставка возможна/);
    assert.equal(
      result.factors.find((f) => f.id === "recipient_implicit_mx").severity,
      "warn",
    );
  }
  for (const domain of ["null.test", "root.test"]) {
    const result = await evaluate(domain);
    assert.equal(result.recipients[0].mxStatus, "null_mx");
    assert.equal(result.blacklistCheck.knownBlock, true);
    assert.equal(result.score, 5);
    assert.match(result.recipients[0].detail, /Null MX/);
    assert.ok(!addressLookups.includes(domain));
  }
  for (const domain of ["timeout.test", "partial.test"]) {
    const result = await evaluate(domain);
    assert.equal(result.recipients[0].status, "dns_unavailable");
    assert.equal(result.blacklistCheck.knownBlock, false);
    assert.equal(
      result.factors.find((f) => f.id === "recipient_dns_unavailable").delta,
      0,
    );
  }
  assert.ok(!addressLookups.includes("timeout.test"));
  assert.equal(
    (await evaluate("absent.test")).recipients[0].mxStatus,
    "missing",
  );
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

test("scorer uses the stored 451 reply instead of treating a failed send as a permanent block", async (t) => {
  const store = new Store(":memory:", "a".repeat(64));
  t.after(() => store.close());
  const mb = store.saveMailbox(sampleMailbox);
  store.markMailbox(mb.id, true);
  const input = {
    mailboxId: mb.id,
    requestId: "deferred",
    to: ["client@example.test"],
    subject: "Детали",
    body: "По вашему запросу",
  };
  const message = store.fullInbox.reserveOutgoing(input);
  const worker = new Worker(store, {
    async send() {
      throw Object.assign(Error("Deferred"), {
        definitive: true,
        responseCode: 451,
        response: "451 4.7.1 Blocked by temporary policy",
      });
    },
  });
  await worker.deliver(message);
  const score = createDeliverabilityScorer({
    dnsChecker: healthyDns,
    mxResolver: {
      resolveMx: async () => [{ priority: 10, exchange: "mx.example.test" }],
    },
  });
  const result = await score(store, input);
  assert.equal(result.recipients[0].status, "soft_bounce");
  assert.equal(result.blacklistCheck.knownBlock, false);
  assert.equal(result.sender.budgetReason, "RATE_LIMIT");
});

test("scorer rewards replies, treats silence neutrally and warns on missing sender DNS", async () => {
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
    assert.equal(silentRes.blacklistCheck.state, "no_known_blocks");
    assert.equal(silentRes.recipients[0].status, "no_response");
    assert.equal(silentRes.recipients[0].blacklistState, "no_known_blocks");
    const silence = silentRes.factors.find(
      (f) => f.id === "recipient_no_response",
    );
    assert.equal(silence.severity, "info");
    assert.equal(silence.delta, 0);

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
    const emptyHtml = await fetch(base + "/api/mailbox/deliverability", {
      method: "POST",
      headers: {
        cookie,
        origin: "http://localhost:9100",
        "content-type": "application/json",
      },
      body: JSON.stringify({ format: "html", body: "&nbsp;" }),
    });
    assert.equal(emptyHtml.status, 200);
    assert.equal((await emptyHtml.json()).ready, false);
  } finally {
    await new Promise((resolve) => app.close(resolve));
    store.close();
  }
});

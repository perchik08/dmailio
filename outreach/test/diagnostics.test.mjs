import test from "node:test";
import assert from "node:assert/strict";
import { simpleParser } from "mailparser";
import { Store } from "../store.mjs";
import { MailGateway, classify } from "../mail.mjs";
import { Worker } from "../worker.mjs";
import { createApp } from "../server.mjs";
import { TelegramAutomation } from "../telegram-automation.mjs";
import { parseDsn } from "../diagnostics/dsn-parser.mjs";
import { analyzeHeaders } from "../diagnostics/header-analyzer.mjs";
import {
  analyzeDsnIncident,
  analyzeSpamPlacementIncident,
  auditOutboundContent,
  mergeDnsEnrichment,
} from "../diagnostics/analyzer.mjs";
import {
  checkDkimSelector,
  checkIpDnsbl,
  checkPtrRecord,
  createDnsReputationService,
  inspectSpfLookups,
} from "../diagnostics/dns-reputation.mjs";

const KEY = "a".repeat(64);
const PASSWORD = "correct-horse-battery-staple";

const baseMailbox = {
  email: "sender@winsolutions.ru",
  name: "Георгий",
  surname: "Сафин",
  limit: 100,
  smtp: {
    host: "mx.winsolutions.ru",
    port: 587,
    secure: false,
    user: "sender@winsolutions.ru",
    password: "secret",
  },
  imap: {
    host: "mx.winsolutions.ru",
    port: 993,
    secure: true,
    user: "sender@winsolutions.ru",
    password: "secret",
  },
};

const SPAMHAUS_DELIVERY_STATUS = [
  "Reporting-MTA: dns;mx.winsolutions.ru",
  "Arrival-Date: Wed, 2 Dec 2026 13:56:08 +0000",
  "",
  "Final-Recipient: rfc822;panina@gravion.ru",
  "Action: failed",
  "Status: 5.7.1",
  "Diagnostic-Code: smtp;550 Service unavailable, Client host [176.108.243.114] blocked using Spamhaus. To request removal from this list see https://www.spamhaus.org/query/ip/176.108.243.114 AS(1450) [MI3PEPF0000855B.eurprd05.prod.outlook.com 2026-12-02T13:56:11.918Z 08DF4B6E22738354]",
  "Remote-MTA: dns;gravion-ru.mail.protection.outlook.com",
].join("\r\n");

test("parseDsn accurately diagnoses Microsoft 550 5.7.1 Spamhaus rejection and preserves valid recipient", () => {
  const result = parseDsn({
    deliveryStatus: SPAMHAUS_DELIVERY_STATUS,
    subject: "Failed to deliver message",
  });
  assert.equal(result.category, "rbl_block");
  assert.equal(result.severity, "critical");
  assert.equal(result.confidence, "confirmed");
  assert.equal(result.provider, "microsoft");
  assert.equal(result.smtpCode, "550");
  assert.equal(result.enhancedStatus, "5.7.1");
  assert.equal(result.rblName, "Spamhaus");
  assert.equal(result.senderIp, "176.108.243.114");
  assert.equal(result.remoteMta, "gravion-ru.mail.protection.outlook.com");
  assert.equal(result.finalRecipient, "panina@gravion.ru");
  assert.equal(result.suppressLead, false);
  assert.equal(result.pauseMailbox, "block");
  assert.equal(result.policyReason, "SPAM_RBL_BLOCK");
  assert.equal(
    result.delistUrl,
    "https://www.spamhaus.org/query/ip/176.108.243.114",
  );
});

test("parseDsn strips untrusted phishing links from Diagnostic-Code", () => {
  const result = parseDsn({
    deliveryStatus: [
      "Final-Recipient: rfc822;client@example.com",
      "Action: failed",
      "Status: 5.7.1",
      "Diagnostic-Code: smtp;550 Blocked by custom blacklist see https://evil-phishing.example/steal?ip=1.2.3.4",
    ].join("\r\n"),
  });
  assert.equal(result.category, "rbl_block");
  assert.equal(result.delistUrl, "");
});

test("parseDsn distinguishes hard bounce 5.1.1, auth fail 5.7.26, and rate limit 4.7.1", () => {
  const hard = parseDsn({
    deliveryStatus:
      "Final-Recipient: rfc822;missing@example.com\r\nAction: failed\r\nStatus: 5.1.1\r\nDiagnostic-Code: smtp;550 5.1.1 User unknown",
  });
  assert.equal(hard.category, "hard_bounce");
  assert.equal(hard.suppressLead, true);
  assert.equal(hard.pauseMailbox, "none");

  const auth = parseDsn({
    deliveryStatus:
      "Final-Recipient: rfc822;user@gmail.com\r\nAction: failed\r\nStatus: 5.7.26\r\nDiagnostic-Code: smtp;550-5.7.26 This mail has been blocked because the sender is unauthenticated (DMARC fail)",
  });
  assert.equal(auth.category, "auth_fail");
  assert.equal(auth.authIssue, "DMARC");
  assert.equal(auth.suppressLead, false);
  assert.equal(auth.pauseMailbox, "block");

  const soft = parseDsn({
    deliveryStatus:
      "Final-Recipient: rfc822;user@yandex.ru\r\nAction: delayed\r\nStatus: 4.7.1\r\nDiagnostic-Code: smtp;421 4.7.1 Too many messages, rate limit exceeded",
  });
  assert.equal(soft.category, "soft_bounce");
  assert.equal(soft.suppressLead, false);
  assert.equal(soft.pauseMailbox, "pause");
  assert.equal(soft.policyReason, "RATE_LIMIT");
});

test("temporary SMTP replies override policy wording, expire and survive alert acknowledgement", (t) => {
  const s = new Store(":memory:", KEY);
  t.after(() => s.close());
  const m = s.saveMailbox(baseMailbox);
  s.markMailbox(m.id, true);
  const now = Date.now();
  for (const error of [
    { responseCode: 451, response: "451 4.7.1 Temporary policy deferral" },
    {
      responseCode: 454,
      code: "EAUTH",
      response: "Authentication temporarily blocked",
    },
    { response: "4.7.1 Temporarily blocked using Spamhaus" },
    { response: "432 Spam policy" },
  ]) {
    s.dispatch.fail(m.id, error, now);
    const budget = s.dispatch.budget(m.id, now);
    assert.equal(budget.reason, "RATE_LIMIT");
    assert.ok(budget.nextAvailableAt > now);
    assert.equal(s.dispatch.policy(m.id).blocked, false);
    s.diagnostics.resolveMailboxAlerts(m.id, now + 1);
    assert.equal(
      s.dispatch.budget(m.id, now + 1).nextAvailableAt,
      budget.nextAvailableAt,
    );
    assert.equal(
      s.dispatch.budget(m.id, budget.nextAvailableAt).available,
      true,
    );
    s.markMailbox(m.id, true);
  }
  assert.equal(
    parseDsn({ smtpError: "451 4.7.1 Temporarily blocked using Spamhaus" })
      .category,
    "soft_bounce",
  );
});

test("synchronous RBL rejection uses the same mailbox block as a correlated DSN", (t) => {
  const s = new Store(":memory:", KEY);
  t.after(() => s.close());
  const m = s.saveMailbox(baseMailbox);
  s.markMailbox(m.id, true);
  s.dispatch.fail(m.id, {
    responseCode: 550,
    response: "550 5.7.1 Client host blocked using Spamhaus",
  });
  const { policy } = s.diagnostics.forMailbox(m.id);
  assert.equal(policy.blocked, true);
  assert.equal(policy.reason, "SPAM_RBL_BLOCK");
  assert.equal(s.dispatch.budget(m.id).reason, "SPAM_RBL_BLOCK");
  assert.equal(s.diagnostics.resolveMailboxAlerts(m.id).policy.blocked, false);
});

test("trackingSince is the mailbox's first recorded incident, regardless of limits and resolution", (t) => {
  const s = new Store(":memory:", KEY);
  t.after(() => s.close());
  const m = s.saveMailbox(baseMailbox);
  const other = s.saveMailbox({
    ...baseMailbox,
    email: "other@winsolutions.ru",
  });
  const now = Date.now(),
    first = now - 40 * 86400000;
  s.diagnostics.record({ mailboxId: other.id }, first - 1000);
  assert.equal(s.diagnostics.forMailbox(m.id).trackingSince, null);
  s.diagnostics.record({ mailboxId: m.id }, first);
  s.diagnostics.resolveMailboxAlerts(m.id, first + 1000);
  s.diagnostics.record({ mailboxId: m.id }, now);
  const data = s.diagnostics.forMailbox(m.id, { limit: 1, now });
  assert.equal(data.incidents[0].createdAt, now);
  assert.equal(data.trackingSince, first);
});

test("resolving diagnostics clears warnings and preserves the provider deadline", (t) => {
  const s = new Store(":memory:", KEY);
  t.after(() => s.close());
  const m = s.saveMailbox(baseMailbox);
  const now = Date.now();
  s.diagnostics.record({ mailboxId: m.id, severity: "critical" }, now);
  s.dispatch.fail(m.id, { responseCode: 451 }, now);
  const before = s.diagnostics.forMailbox(m.id, { now });
  assert.equal(before.alerts.critical, 1);
  assert.equal(before.policy.reason, "RATE_LIMIT");
  assert.ok(before.policy.pausedUntil > now);
  const after = s.diagnostics.resolveMailboxAlerts(m.id, now + 1000);
  assert.equal(after.alerts.critical, 0);
  assert.deepEqual(after.policy, before.policy);
});

test("resolving diagnostic blocks never verifies a connection or clears AUTH_REQUIRED", (t) => {
  const s = new Store(":memory:", KEY);
  t.after(() => s.close());
  const m = s.saveMailbox(baseMailbox);
  s.markMailbox(m.id, true);
  const checked = s.dispatch.policy(m.id).checkedAt;
  const now = checked + 60000;
  s.dispatch.fail(m.id, { response: "550 5.7.1 Rejected by policy" }, now);
  assert.equal(s.dispatch.policy(m.id).reason, "POLICY_BLOCK");
  s.diagnostics.resolveMailboxAlerts(m.id, now);
  assert.equal(s.dispatch.policy(m.id).blocked, false);
  assert.equal(s.dispatch.policy(m.id).checkedAt, checked);
  s.dispatch.fail(m.id, { code: "EAUTH", responseCode: 535 }, now);
  const auth = s.dispatch.policy(m.id);
  assert.equal(auth.reason, "AUTH_REQUIRED");
  s.diagnostics.resolveMailboxAlerts(m.id, now);
  assert.deepEqual(s.dispatch.policy(m.id), auth);
  s.diagnostics.record({
    mailboxId: m.id,
    category: "rbl_block",
    severity: "critical",
  });
  s.dispatch.recordAsyncPolicyEvent(m.id, {
    pauseMailbox: "block",
    policyReason: "SPAM_RBL_BLOCK",
  });
  s.dispatch.fail(m.id, { responseCode: 451 }, now);
  assert.equal(
    s.diagnostics.resolveMailboxAlerts(m.id, now).alerts.critical,
    0,
  );
  assert.deepEqual(s.dispatch.policy(m.id), auth);
});

test("SMTP 5.1.1 suppresses a campaign recipient and records the actual suppression", async (t) => {
  const s = new Store(":memory:", KEY);
  t.after(() => s.close());
  const m = s.saveMailbox(baseMailbox);
  s.markMailbox(m.id, true);
  const c = s.saveCampaign({
    name: "Direct rejection",
    mailboxIds: [m.id],
    schedule: {
      days: [0, 1, 2, 3, 4, 5, 6],
      start: "00:00",
      end: "23:59",
      timezone: "UTC",
      interval: 1,
    },
    steps: [{ subject: "Проект", body: "Предлагаю обсудить сроки", delay: 0 }],
  });
  const recipient = "missing@example.test";
  s.importContacts(c.id, [{ email: recipient, fields: {} }]);
  s.setCampaignStatus(c.id, "active");
  const message = s.reserve(
    Date.parse("2026-12-14T12:00:00Z"),
    new Set([m.id]),
  );
  const response = "550 5.1.1 No such user";
  const parsed = analyzeDsnIncident({ smtpError: response, recipient });
  assert.equal(parsed.recommendedPolicy.suppressLead, true);
  assert.equal(parsed.suppressedLead, false);
  assert.doesNotMatch(parsed.findings[0].detail, /добавлен в стоп-лист/);
  const g = new MailGateway(s, "https://example.test");
  g.transport = () => ({
    close() {},
    async sendMail() {
      throw Object.assign(new Error("Rejected"), {
        responseCode: 550,
        response,
      });
    },
  });
  const result = await new Worker(s, g).deliver(message);
  assert.equal(result.status, "failed");
  assert.equal(s.campaign(c.id).leads[0].status, "bounced");
  assert.equal(
    s.db.prepare("SELECT reason FROM suppressions WHERE email=?").get(recipient)
      .reason,
    "bounce",
  );
  const diag = s.diagnostics.forLocalMessage(message.id);
  assert.equal(diag.category, "hard_bounce");
  assert.equal(diag.suppressedLead, true);
  assert.equal(s.dispatch.policy(m.id).blocked, false);
});

for (const partial of [true, false]) {
  test(`SMTP ${partial ? "partial" : "total"} rejection suppresses only the permanent per-recipient error`, async (t) => {
    const s = new Store(":memory:", KEY);
    t.after(() => s.close());
    const m = s.saveMailbox(baseMailbox);
    s.markMailbox(m.id, true);
    const good = "good@example.test",
      soft = "wait@example.test",
      hard = "gone@example.test";
    const message = s.fullInbox.reserveOutgoing({
      requestId: "mixed",
      mailboxId: m.id,
      to: partial ? [good] : [soft],
      cc: partial ? [soft] : [],
      bcc: [hard],
      subject: "Сроки",
      body: "Обновление",
    });
    const g = new MailGateway(s, "https://example.test");
    g.transport = () => ({
      close() {},
      async sendMail() {
        const rejection = {
          rejected: [soft, hard],
          rejectedErrors: [
            {
              recipient: soft,
              command: "RCPT TO",
              responseCode: 451,
              response: "451 4.7.1 Temporary policy deferral",
            },
            {
              recipient: hard,
              command: "RCPT TO",
              responseCode: 550,
              response: "550 5.1.1 User unknown",
            },
          ],
        };
        if (partial) return { accepted: [good], ...rejection };
        throw Object.assign(
          new Error("Rejected"),
          {
            code: "EENVELOPE",
            responseCode: 550,
            response: "550 5.1.1 User unknown",
          },
          rejection,
        );
      },
    });
    g.imap = () => ({
      connect: async () => {},
      list: async () => [],
      close() {},
    });
    const result = await new Worker(s, g).deliver(message);
    assert.equal(result.status, partial ? "sent" : "failed");
    if (partial)
      assert.match(s.fullInbox.get(message.id).deliveryWarning, /gone@example/);
    assert.deepEqual(
      s.db
        .prepare("SELECT email FROM suppressions")
        .all()
        .map((row) => row.email),
      [hard],
    );
    const { incidents } = s.diagnostics.forMailbox(m.id);
    assert.equal(incidents.length, 2);
    assert.equal(
      incidents.find((d) => d.recipient === hard).suppressedLead,
      true,
    );
    const temporary = incidents.find((d) => d.recipient === soft);
    assert.equal(temporary.category, "soft_bounce");
    assert.equal(temporary.suppressedLead, false);
    assert.equal(s.dispatch.policy(m.id).reason, "RATE_LIMIT");
  });
}

test("ambiguous and policy rejections do not suppress recipients", async (t) => {
  const s = new Store(":memory:", KEY);
  t.after(() => s.close());
  const m = s.saveMailbox(baseMailbox);
  for (const [recipient, response] of [
    ["a@example.test, b@example.test", "550 5.1.1 No such user"],
    ["a@example.test", "550 5.7.1 Recipient address rejected by policy"],
    ["a@example.test", "550 Unspecified error"],
  ]) {
    const message = s.insertMessage(
      {
        mailbox_id: m.id,
        kind: "manual",
        recipient,
        subject: "Hi",
        body: "Hi",
      },
      Date.now(),
    );
    const worker = new Worker(s, {
      async send() {
        throw Object.assign(new Error("Rejected"), {
          definitive: true,
          responseCode: 550,
          response,
        });
      },
    });
    await worker.deliver(message);
    assert.equal(
      s.diagnostics.forLocalMessage(message.id).suppressedLead,
      false,
    );
  }
  assert.equal(
    s.db.prepare("SELECT count(*) AS n FROM suppressions").get().n,
    0,
  );
});

test("classify catches non-standard mailer-daemon NDR without multipart/report", async () => {
  const raw = [
    "From: Mail Delivery Subsystem <mailer-daemon@mx.winsolutions.ru>",
    "Return-Path: <>",
    "Subject: Failed to deliver message",
    "Content-Type: text/plain; charset=utf-8",
    "",
    "Final-Recipient: rfc822;panina@gravion.ru",
    "Status: 5.7.1",
    "Diagnostic-Code: smtp;550 Service unavailable, Client host [176.108.243.114] blocked using Spamhaus",
  ].join("\r\n");
  const parsed = await simpleParser(raw);
  assert.equal(classify(parsed), "bounce");
});

test("header analyzer trusts only the topmost Authentication-Results (anti-spoofing) and parses provider verdicts", () => {
  const rawHeaders = [
    "Authentication-Results: mx.yandex.ru; spf=fail (sender IP is 176.108.243.114) smtp.mailfrom=winsolutions.ru; dkim=fail header.d=winsolutions.ru header.s=mail; dmarc=fail header.from=winsolutions.ru",
    "X-Yandex-Spam: 4",
    "Received: from mx.winsolutions.ru ([176.108.243.114]) by mx.yandex.ru with ESMTPS (TLSv1.3)",
    "Authentication-Results: spoofed.attacker; spf=pass; dkim=pass; dmarc=pass",
    "From: Georgy <sender@winsolutions.ru>",
    "Return-Path: <bounce@other-relay.example>",
    "DKIM-Signature: v=1; a=rsa-sha256; d=winsolutions.ru; s=mail; bh=abc; b=xyz",
  ].join("\r\n");

  const parsed = analyzeHeaders(rawHeaders);
  assert.equal(parsed.auth.spf.result, "fail");
  assert.equal(parsed.auth.dkim.result, "fail");
  assert.equal(parsed.auth.dkim.selector, "mail");
  assert.equal(parsed.auth.dmarc.result, "fail");
  assert.equal(parsed.senderIp, "176.108.243.114");
  assert.equal(parsed.hasTls, true);
  assert.equal(parsed.spamVerdict.engine, "yandex");
  assert.equal(parsed.spamVerdict.yandexLevel, 4);
  assert.equal(parsed.spamVerdict.flagged, true);
});

test("analyzeSpamPlacementIncident reports honest reputation signal when SPF/DKIM/DMARC all pass", () => {
  const cleanHeaders = [
    "Authentication-Results: mx.google.com; dkim=pass header.d=winsolutions.ru header.s=mail; spf=pass smtp.mailfrom=winsolutions.ru; dmarc=pass (p=QUARANTINE) header.from=winsolutions.ru",
    "From: Georgy <sender@winsolutions.ru>",
    "Return-Path: <sender@winsolutions.ru>",
    "List-Unsubscribe: <https://winsolutions.ru/unsub>",
  ].join("\r\n");

  const diag = analyzeSpamPlacementIncident({
    headers: cleanHeaders,
    provider: "google",
    placement: "spam",
    folder: "[Gmail]/Spam",
    senderEmail: "sender@winsolutions.ru",
    subject: "Уточнение по проекту",
    text: "Добрый день! Подскажите, актуален ли расчёт стоимости на этой неделе?",
    kind: "warmup",
  });
  assert.equal(diag.confidence, "hypothesis");
  assert.equal(diag.authSummary.spf, "pass");
  assert.equal(diag.authSummary.dkim, "pass");
  assert.equal(diag.authSummary.dmarc, "pass");
  assert.match(diag.findings[0].title, /SPF\/DKIM\/DMARC pass/);
});

test("auditOutboundContent flags tracking domain mismatch and phishing link mismatch", () => {
  const findings = auditOutboundContent({
    subject: "Предложение",
    text: "Посмотрите детали",
    html: '<p>Смотрите <a href="https://tracker.other-domain.io/c/1">https://winsolutions.ru/offer</a></p><img src="cid:1">',
    senderEmail: "sender@winsolutions.ru",
    publicURL: "https://mailer.shared-service.io",
    trackClicks: true,
    kind: "campaign",
    hasListUnsubscribe: false,
  });
  const codes = new Set(findings.map((f) => f.code));
  assert.ok(codes.has("tracking_domain_mismatch"));
  assert.ok(!codes.has("image_heavy_html"));
  assert.ok(codes.has("link_href_mismatch"));
  assert.ok(codes.has("missing_list_unsubscribe"));
});

test("HTML-only diagnostics retain href targets, From fallback and distinct actionable fixes", () => {
  const diag = analyzeSpamPlacementIncident({
    headers: "From: Sender <sender@company.test>",
    subject: "Итоги",
    html: '<p><a href="https://bit.ly/agenda">Повестка</a> и <a href="http://192.0.2.1/doc">документы</a></p>',
    publicURL: "https://tracker.external.test",
    trackOpens: true,
  });
  const codes = diag.findings.map((f) => f.code);
  for (const code of [
    "content_url_shortener",
    "content_ip_url",
    "content_http_link",
    "tracking_domain_mismatch",
  ])
    assert.ok(codes.includes(code), code);
  for (const factor of diag.findings.filter((f) =>
    f.code.startsWith("content_"),
  )) {
    assert.ok(factor.fix);
    assert.notEqual(factor.detail, factor.fix);
  }
});

test("one signature logo plus tracking pixels is not image-heavy, but a gallery or image-only mail is", () => {
  const heavy = (html) =>
    auditOutboundContent({ subject: "График", html }).some(
      (f) => f.code === "image_heavy_html",
    );
  const logo = '<img src="cid:logo">';
  const pixels = '<img width="1" height="1"><img style="width:1px;height:1px">';
  assert.equal(heavy("<p>До завтра!</p>" + pixels), false);
  assert.equal(heavy("<p>До завтра!</p>" + logo + pixels), false);
  assert.equal(heavy("<p>До завтра!</p>" + logo.repeat(3)), true);
  assert.equal(heavy(logo), true);
});

test("DNS enrichment replaces stale summaries only when severity or category changes", () => {
  const diag = analyzeSpamPlacementIncident({ placement: "promotions" });
  assert.equal(mergeDnsEnrichment(diag, {}).summaryRu, diag.summaryRu);
  const spf = mergeDnsEnrichment(diag, {
    spf: { exceeded: true, lookups: 12 },
  });
  assert.equal(spf.severity, "critical");
  assert.match(spf.summaryRu, /SPF.*12/);
  const rbl = mergeDnsEnrichment(spf, {
    dnsbl: {
      status: "listed",
      ip: "192.0.2.42",
      listed: [{ name: "Spamhaus" }],
    },
  });
  assert.equal(rbl.category, "rbl_block");
  assert.match(rbl.summaryRu, /192\.0\.2\.42.*Spamhaus/);
});

test("SPF nested timeouts and temporary failures are incomplete, not an all-clear", async () => {
  for (const code of ["ETIMEOUT", "ESERVFAIL"]) {
    const resolver = {
      async resolveTxt(domain) {
        if (domain === "parent.test")
          return [["v=spf1 include:nested.test mx -all"]];
        if (domain === "nested.test")
          return [["v=spf1 include:timeout.test ~all"]];
        if (code === "ETIMEOUT") return new Promise(() => {});
        throw Object.assign(Error(), { code });
      },
    };
    const spf = await inspectSpfLookups("parent.test", {
      resolver,
      timeoutMs: 10,
    });
    assert.equal(spf.status, "incomplete");
    assert.equal(spf.lookups, 3);
    assert.equal(spf.exceeded, false);
    assert.match(spf.detail, /DNS.*вложенной/);
    const result = mergeDnsEnrichment({ severity: "info" }, { spf });
    assert.equal(result.severity, "warning");
    assert.equal(result.findings[0].code, "dns_spf_incomplete");
  }
});

test("correlated Spamhaus 5.7.1 bounce does NOT suppress valid lead and automatically pauses mailbox; hard 5.1.1 bounce still suppresses", () => {
  const s = new Store(":memory:", KEY);
  const m = s.saveMailbox(baseMailbox);
  s.markMailbox(m.id, true);
  const c = s.saveCampaign({
    name: "Gravion Outreach",
    mailboxIds: [m.id],
    schedule: {
      timezone: "UTC",
      days: [0, 1, 2, 3, 4, 5, 6],
      start: "00:00",
      end: "23:59",
      interval: 1,
    },
    steps: [{ subject: "Стоимость сделки", body: "Добрый день", delay: 0 }],
  });
  s.importContacts(c.id, [
    { email: "panina@gravion.ru", fields: {} },
    { email: "nonexistent@gravion.ru", fields: {} },
  ]);
  s.setCampaignStatus(c.id, "active");

  const now = Date.now();
  const msg1 = s.reserve(now, new Set([m.id]));
  s.finish(msg1.id, "sent", now);
  const msg2 = s.reserve(now + 120000, new Set([m.id]));
  s.finish(msg2.id, "sent", now + 120000);

  // 1. Hard bounce 5.1.1 for nonexistent@gravion.ru -> MUST suppress, MUST NOT block mailbox
  const targetHard = msg1.recipient === "nonexistent@gravion.ru" ? msg1 : msg2;
  const targetRbl = msg1.recipient === "panina@gravion.ru" ? msg1 : msg2;

  s.ingestAll(
    m.id,
    {
      uid: 101,
      validity: "1",
      folder: "INBOX",
      remoteId: "INBOX:1:101",
      messageId: "<bounce-hard@mx.winsolutions.ru>",
      references: [targetHard.message_id],
      from: "mailer-daemon@mx.winsolutions.ru",
      to: [m.email],
      subject: "Undelivered Mail Returned to Sender",
      text: "550 5.1.1 User unknown",
      deliveryStatus:
        "Final-Recipient: rfc822;nonexistent@gravion.ru\r\nAction: failed\r\nStatus: 5.1.1\r\nDiagnostic-Code: smtp;550 5.1.1 User unknown",
      type: "bounce",
      internalDate: now + 150000,
    },
    now + 150000,
  );

  assert.ok(
    s.db
      .prepare("SELECT reason FROM suppressions WHERE email=?")
      .get("nonexistent@gravion.ru"),
    "Hard bounce 5.1.1 must suppress invalid recipient",
  );
  assert.equal(s.dispatch.policy(m.id).blocked, false);

  // 2. Spamhaus 5.7.1 bounce for panina@gravion.ru -> MUST NOT suppress, MUST block mailbox
  const captured = s.ingestAll(
    m.id,
    {
      uid: 102,
      validity: "1",
      folder: "INBOX",
      remoteId: "INBOX:1:102",
      messageId: "<bounce-rbl@mx.winsolutions.ru>",
      references: [targetRbl.message_id],
      from: "mailer-daemon@mx.winsolutions.ru",
      to: [m.email],
      subject: "Failed to deliver message",
      text: SPAMHAUS_DELIVERY_STATUS,
      deliveryStatus: SPAMHAUS_DELIVERY_STATUS,
      type: "bounce",
      internalDate: now + 160000,
    },
    now + 160000,
  );

  assert.equal(
    s.db
      .prepare("SELECT reason FROM suppressions WHERE email=?")
      .get("panina@gravion.ru"),
    undefined,
    "Spamhaus 5.7.1 must NOT suppress valid recipient",
  );
  const paninaLead = s
    .campaign(c.id)
    .leads.find((l) => l.email === "panina@gravion.ru");
  assert.equal(paninaLead.status, "failed");
  assert.match(paninaLead.preparation_error, /Spamhaus/);

  const policy = s.dispatch.policy(m.id);
  assert.equal(policy.blocked, true);
  assert.equal(policy.reason, "SPAM_RBL_BLOCK");
  assert.equal(s.dispatch.budget(m.id, now + 170000).available, false);
  assert.equal(s.dispatch.budget(m.id, now + 170000).reason, "SPAM_RBL_BLOCK");

  // Full Inbox message detail carries the structured diagnostic card
  const inboxMsg = s.fullInbox.get(captured.id);
  assert.equal(inboxMsg.diagnostic.category, "rbl_block");
  assert.equal(inboxMsg.diagnostic.rblName, "Spamhaus");
  assert.equal(inboxMsg.diagnostic.suppressedLead, false);

  // Resolving alerts lifts mailbox block
  s.diagnostics.resolveMailboxAlerts(m.id, now + 180000);
  assert.equal(s.dispatch.policy(m.id).blocked, false);
  assert.equal(s.dispatch.budget(m.id, now + 250000).available, true);
  s.close();
});

test("uncorrelated spoofed Spamhaus bounce records UI diagnostic but NEVER blocks mailbox", () => {
  const s = new Store(":memory:", KEY);
  const m = s.saveMailbox(baseMailbox);
  s.markMailbox(m.id, true);

  const captured = s.ingestAll(m.id, {
    uid: 201,
    validity: "1",
    folder: "INBOX",
    remoteId: "INBOX:1:201",
    messageId: "<spoofed-bounce@evil.test>",
    references: ["<non-existent-message-id@evil.test>"],
    from: "mailer-daemon@evil.test",
    to: [m.email],
    subject: "Failed to deliver message",
    text: SPAMHAUS_DELIVERY_STATUS,
    deliveryStatus: SPAMHAUS_DELIVERY_STATUS,
    type: "bounce",
    internalDate: Date.now(),
  });

  assert.equal(s.dispatch.policy(m.id).blocked, false);
  const inboxMsg = s.fullInbox.get(captured.id);
  assert.equal(inboxMsg.diagnostic.category, "rbl_block");
  s.close();
});

test("inspectWarmupPlacement fetches headers only for spam/promotions and attributes diagnostic to sending mailbox", async () => {
  const s = new Store(":memory:", KEY);
  const sender = s.saveMailbox(baseMailbox);
  const receiver = s.saveMailbox({
    ...baseMailbox,
    email: "peer@yandex.ru",
    smtp: {
      ...baseMailbox.smtp,
      host: "smtp.yandex.ru",
      user: "peer@yandex.ru",
    },
    imap: {
      ...baseMailbox.imap,
      host: "imap.yandex.ru",
      user: "peer@yandex.ru",
    },
  });
  s.markMailbox(sender.id, true);
  s.markMailbox(receiver.id, true);

  const now = Date.now();
  const sent = s.insertMessage(
    {
      mailbox_id: sender.id,
      kind: "warmup",
      recipient: receiver.email,
      subject: "Короткий вопрос",
      body: "Привет, всё ли в силе?",
    },
    now,
  );
  s.finish(sent.id, "sent", now);

  const gateway = new MailGateway(s, "https://dmailio.test");
  let headerFetchCalls = 0;
  gateway.imap = () => ({
    connect: async () => {},
    list: async () => [{ path: "Spam", specialUse: "\\Junk" }],
    getMailboxLock: async () => ({ release() {} }),
    mailbox: { uidValidity: "1", uidNext: 2 },
    close() {},
    async *fetch() {
      yield { uid: 1, envelope: { messageId: sent.message_id } };
    },
    async fetchOne(uid, query) {
      assert.equal(uid, 1);
      assert.equal(query.headers, true);
      headerFetchCalls++;
      return {
        headers: Buffer.from(
          [
            "Authentication-Results: mx.yandex.ru; spf=pass smtp.mailfrom=winsolutions.ru; dkim=fail header.d=winsolutions.ru header.s=mail; dmarc=fail header.from=winsolutions.ru",
            "X-Yandex-Spam: 4",
            "From: sender@winsolutions.ru",
          ].join("\r\n"),
        ),
      };
    },
    async messageMove() {
      return true;
    },
  });

  await gateway.inspectWarmupPlacement(
    s.mailbox(receiver.id, true),
    new Set([sent.message_id]),
    (event) => s.recordPlacement(receiver.id, event),
  );

  assert.equal(headerFetchCalls, 1);
  const senderDiag = s.diagnostics.forMailbox(sender.id);
  assert.equal(senderDiag.incidents.length, 1);
  assert.equal(senderDiag.incidents[0].source, "warmup_spam");
  assert.equal(senderDiag.incidents[0].category, "auth_fail");
  assert.equal(senderDiag.incidents[0].authSummary.dkim, "fail");
  assert.equal(senderDiag.incidents[0].authSummary.dkimSelector, "mail");
  s.close();
});

test("reloading incomplete or unavailable SPF from SQLite preserves the original expiration", async (t) => {
  const s = new Store(":memory:", KEY);
  t.after(() => s.close());
  const now = Date.now();
  for (const status of ["unavailable", "incomplete"]) {
    const domain = status + ".test";
    let calls = 0;
    const service = createDnsReputationService({
      diagnosticsStore: s.diagnostics,
      resolver: {
        async resolveTxt(host) {
          calls++;
          if (host === domain && status === "incomplete")
            return [["v=spf1 include:nested.test -all"]];
          throw Object.assign(new Error("Timeout"), { code: "ETIMEOUT" });
        },
      },
    });
    const inspect = async (offset) =>
      (await service.inspect({ domain }, { now: now + offset })).spf.status;
    assert.equal(await inspect(0), status);
    const initial = calls;
    service.clearMemory();
    assert.equal(await inspect(119999), status);
    assert.equal(calls, initial);
    assert.equal(await inspect(120000), status);
    assert.equal(calls, initial * 2);
  }
});

test("DNS reputation inspects SPF >10 lookups, DKIM selector, PTR, DNSBL public-resolver protection, and caches results", async () => {
  let txtCalls = 0;
  const mockResolver = {
    async resolveTxt(name) {
      txtCalls++;
      if (name === "many.test") {
        return [
          [
            "v=spf1 include:a.test include:b.test include:c.test include:d.test include:e.test include:f.test include:g.test include:h.test include:i.test include:j.test include:k.test ~all",
          ],
        ];
      }
      if (name === "mail._domainkey.many.test") {
        return [["v=DKIM1; k=rsa; p="]];
      }
      const err = new Error("not found");
      err.code = "ENOTFOUND";
      throw err;
    },
    async reverse() {
      const err = new Error("no ptr");
      err.code = "ENOTFOUND";
      throw err;
    },
    async resolve4(query) {
      if (query.endsWith(".zen.spamhaus.org")) {
        // Simulated Spamhaus blocked public resolver response must NOT false-positive
        return ["127.255.255.254"];
      }
      if (query.endsWith(".b.barracudacentral.org")) {
        return ["127.0.0.2"];
      }
      const err = new Error("not listed");
      err.code = "ENOTFOUND";
      throw err;
    },
  };

  const spf = await inspectSpfLookups("many.test", { resolver: mockResolver });
  assert.equal(spf.exceeded, true);
  assert.equal(spf.status, "permerror");
  assert.ok(spf.lookups > 10);

  const dkim = await checkDkimSelector("many.test", "mail", {
    resolver: mockResolver,
  });
  assert.equal(dkim.status, "revoked");

  const ptr = await checkPtrRecord("176.108.243.114", {
    resolver: mockResolver,
  });
  assert.equal(ptr.status, "missing");

  const dnsbl = await checkIpDnsbl("176.108.243.114", {
    resolver: mockResolver,
    enabled: true,
  });
  assert.equal(dnsbl.status, "listed");
  assert.deepEqual(
    dnsbl.listed.map((x) => x.name),
    ["Barracuda"],
  );

  // Caching via service + worker background enrichment
  const s = new Store(":memory:", KEY);
  const m = s.saveMailbox(baseMailbox);
  const svc = createDnsReputationService({
    diagnosticsStore: s.diagnostics,
    resolver: mockResolver,
    dnsblEnabled: true,
  });
  const before = txtCalls;
  await svc.inspect({
    domain: "many.test",
    dkimSelector: "mail",
    senderIp: "176.108.243.114",
  });
  const afterFirst = txtCalls;
  await svc.inspect({
    domain: "many.test",
    dkimSelector: "mail",
    senderIp: "176.108.243.114",
  });
  assert.equal(
    txtCalls,
    afterFirst,
    "Second call must hit cache without extra DNS queries",
  );
  assert.ok(afterFirst > before);

  // Worker enriches pending diagnostic
  const diag = s.diagnostics.record({
    mailboxId: m.id,
    source: "warmup_spam",
    category: "reputation_signal",
    severity: "warning",
    confidence: "hypothesis",
    provider: "google",
    senderIp: "176.108.243.114",
    summaryRu: "Попало в спам",
    findings: [],
    enrichmentHints: {
      domain: "many.test",
      dkimSelector: "mail",
      senderIp: "176.108.243.114",
    },
  });
  const worker = new Worker(s, {}, { dnsReputation: svc });
  await worker.enrichDiagnostics();
  const enriched = s.diagnostics.get(diag.id);
  assert.equal(enriched.enrichmentState, "done");
  assert.equal(enriched.severity, "critical");
  assert.equal(enriched.rblName, "Barracuda");
  assert.match(enriched.summaryRu, /176\.108\.243\.114.*Barracuda/);
  assert.equal(
    s.diagnostics.activeAlertsSummary(m.id).latestCritical.summaryRu,
    enriched.summaryRu,
  );
  assert.ok(enriched.findings.some((f) => f.code === "dns_spf_permerror"));
  assert.ok(
    enriched.findings.some((f) => f.code === "dns_dkim_selector_invalid"),
  );
  assert.ok(enriched.findings.some((f) => f.code === "dns_ptr_missing"));
  s.close();
});

test("diagnostics HTTP API returns mailbox diagnostics, rechecks DNS, and resolves pause", async () => {
  const s = new Store(":memory:", KEY);
  const m = s.saveMailbox(baseMailbox);
  s.markMailbox(m.id, true);
  s.diagnostics.record({
    mailboxId: m.id,
    source: "dsn_bounce",
    category: "rbl_block",
    severity: "critical",
    confidence: "confirmed",
    provider: "microsoft",
    smtpCode: "550",
    enhancedStatus: "5.7.1",
    rblName: "Spamhaus",
    senderIp: "176.108.243.114",
    recipient: "panina@gravion.ru",
    suppressedLead: false,
    summaryRu: "Microsoft отклонил письмо: IP в Spamhaus",
    findings: [],
    enrichmentState: "skipped",
  });
  s.dispatch.recordAsyncPolicyEvent(m.id, {
    pauseMailbox: "block",
    policyReason: "SPAM_RBL_BLOCK",
  });

  const mockResolver = {
    async resolveTxt() {
      return [["v=spf1 ip4:176.108.243.114 -all"]];
    },
    async reverse() {
      return ["mx.winsolutions.ru"];
    },
    async resolve4() {
      const e = new Error("none");
      e.code = "ENOTFOUND";
      throw e;
    },
  };
  const worker = new Worker(
    s,
    {},
    {
      dnsReputation: createDnsReputationService({
        diagnosticsStore: s.diagnostics,
        resolver: mockResolver,
      }),
    },
  );
  const server = createApp({
    store: s,
    password: PASSWORD,
    publicURL: "http://127.0.0.1",
    gateway: {},
    worker,
    mxResolver: mockResolver,
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const login = await fetch(`${base}/api/login`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: "http://127.0.0.1",
      },
      body: JSON.stringify({ password: PASSWORD }),
    });
    assert.equal(login.status, 200);
    const cookie = login.headers.get("set-cookie").split(";")[0];

    const diagRes = await fetch(`${base}/api/mailboxes/${m.id}/diagnostics`, {
      headers: { Cookie: cookie },
    });
    assert.equal(diagRes.status, 200);
    const diagBody = await diagRes.json();
    assert.equal(diagBody.policy.blocked, true);
    assert.equal(diagBody.policy.reason, "SPAM_RBL_BLOCK");
    assert.equal(diagBody.alerts.critical, 1);
    assert.equal(diagBody.incidents.length, 1);
    assert.equal(diagBody.trackingSince, diagBody.incidents[0].createdAt);

    const recheckRes = await fetch(
      `${base}/api/mailboxes/${m.id}/diagnostics/recheck`,
      {
        method: "POST",
        headers: {
          Cookie: cookie,
          Origin: "http://127.0.0.1",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({}),
      },
    );
    assert.equal(recheckRes.status, 200);
    const recheckBody = await recheckRes.json();
    assert.equal(recheckBody.spf.status, "ok");
    assert.equal(recheckBody.ptr.status, "ok");

    const resolveRes = await fetch(
      `${base}/api/mailboxes/${m.id}/diagnostics/resolve`,
      {
        method: "POST",
        headers: {
          Cookie: cookie,
          Origin: "http://127.0.0.1",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({}),
      },
    );
    assert.equal(resolveRes.status, 200);
    const resolveBody = await resolveRes.json();
    assert.equal(resolveBody.diagnostics.policy.blocked, false);
    assert.equal(resolveBody.diagnostics.alerts.critical, 0);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    s.close();
  }
});

test("markMailbox verify does not silently clear unresolved SPAM_RBL_BLOCK, while resolveMailboxAlerts lifts it", () => {
  const s = new Store(":memory:", KEY);
  const m = s.saveMailbox(baseMailbox);
  s.markMailbox(m.id, true);
  s.diagnostics.record({
    mailboxId: m.id,
    source: "dsn_bounce",
    category: "rbl_block",
    severity: "critical",
    confidence: "confirmed",
    provider: "microsoft",
    rblName: "Spamhaus",
    senderIp: "176.108.243.114",
    summaryRu: "IP в Spamhaus",
    findings: [],
    enrichmentState: "skipped",
  });
  s.dispatch.recordAsyncPolicyEvent(m.id, {
    pauseMailbox: "block",
    policyReason: "SPAM_RBL_BLOCK",
  });

  // Ordinary SMTP/IMAP verification must keep SPAM_RBL_BLOCK active while alert is unresolved
  s.markMailbox(m.id, true);
  assert.equal(s.dispatch.policy(m.id).blocked, true);
  assert.equal(s.dispatch.policy(m.id).reason, "SPAM_RBL_BLOCK");

  // Manual send from Full Inbox reports exact RBL pause reason instead of generic quota text
  assert.throws(
    () =>
      s.fullInbox.reserveOutgoing({
        requestId: "req-rbl-1",
        mailboxId: m.id,
        to: ["panina@gravion.ru"],
        subject: "Test",
        body: "Hello",
      }),
    /IP в чёрном списке/,
  );

  // Explicit resolution lifts the block
  s.diagnostics.resolveMailboxAlerts(m.id);
  assert.equal(s.dispatch.policy(m.id).blocked, false);
  s.close();
});

test("fullInbox.get lazily analyzes historical bounce with message/delivery-status attachment", () => {
  const s = new Store(":memory:", KEY);
  const m = s.saveMailbox(baseMailbox);
  s.markMailbox(m.id, true);

  // Capture a historical bounce directly via fullInbox.capture (simulating pre-upgrade DB row)
  const captured = s.fullInbox.capture(m.id, {
    uid: 501,
    validity: "1",
    folder: "INBOX",
    messageId: "<legacy-bounce@mx.winsolutions.ru>",
    from: "mailer-daemon@mx.winsolutions.ru",
    to: [m.email],
    subject: "Failed to deliver message",
    text: "Your message could not be delivered.",
    type: "bounce",
    internalDate: Date.now() - 86400000,
    attachments: [
      {
        name: "delivery-status",
        type: "message/delivery-status",
        data: Buffer.from(SPAMHAUS_DELIVERY_STATUS, "utf8"),
      },
    ],
  });

  assert.equal(s.diagnostics.forFullInboxMessage(captured.id), null);
  const detail = s.fullInbox.get(captured.id);
  assert.ok(detail.diagnostic);
  assert.equal(detail.diagnostic.category, "rbl_block");
  assert.equal(detail.diagnostic.rblName, "Spamhaus");
  assert.equal(detail.diagnostic.senderIp, "176.108.243.114");
  assert.equal(detail.diagnostic.suppressedLead, false);
  // Historical lazy backfill must never auto-block the mailbox
  assert.equal(s.dispatch.policy(m.id).blocked, false);
  s.close();
});

test("retryBlockedLead resets RBL-failed lead for clean re-send on healthy sender without unique-step conflict", () => {
  const s = new Store(":memory:", KEY);
  const m1 = s.saveMailbox(baseMailbox);
  const m2 = s.saveMailbox({
    ...baseMailbox,
    email: "backup@winsolutions.ru",
    smtp: { ...baseMailbox.smtp, user: "backup@winsolutions.ru" },
    imap: { ...baseMailbox.imap, user: "backup@winsolutions.ru" },
  });
  s.markMailbox(m1.id, true);
  s.markMailbox(m2.id, true);

  const c = s.saveCampaign({
    name: "Retry Test",
    mailboxIds: [m1.id, m2.id],
    schedule: {
      timezone: "UTC",
      days: [0, 1, 2, 3, 4, 5, 6],
      start: "00:00",
      end: "23:59",
      interval: 1,
    },
    steps: [{ subject: "Коммерческое", body: "Здравствуйте!", delay: 0 }],
  });
  s.importContacts(c.id, [{ email: "panina@gravion.ru", fields: {} }]);
  s.setCampaignStatus(c.id, "active");

  const now = Date.now();
  const sent = s.reserve(now, new Set([m1.id]));
  s.finish(sent.id, "sent", now);

  s.ingestAll(
    m1.id,
    {
      uid: 701,
      validity: "1",
      folder: "INBOX",
      remoteId: "INBOX:1:701",
      messageId: "<bounce-retry@mx.winsolutions.ru>",
      references: [sent.message_id],
      from: "mailer-daemon@mx.winsolutions.ru",
      to: [m1.email],
      subject: "Failed to deliver message",
      text: SPAMHAUS_DELIVERY_STATUS,
      deliveryStatus: SPAMHAUS_DELIVERY_STATUS,
      type: "bounce",
      internalDate: now + 60000,
    },
    now + 60000,
  );

  const failedLead = s.campaign(c.id).leads[0];
  assert.equal(failedLead.status, "failed");
  assert.equal(s.dispatch.policy(m1.id).blocked, true);

  const retried = s.retryBlockedLead(c.id, failedLead.id, now + 120000);
  assert.equal(retried.status, "pending");
  assert.equal(retried.step, 0);
  assert.equal(retried.mailbox_id, null);

  // Reserve again on healthy backup mailbox m2 without unique-step conflict!
  const resent = s.reserve(now + 130000, new Set([m1.id, m2.id]));
  assert.ok(resent);
  assert.equal(resent.mailbox_id, m2.id);
  assert.equal(resent.recipient, "panina@gravion.ru");
  assert.equal(resent.step, 0);
  // Original SMTP-accepted message keeps its sent timestamp & status in history
  const originalMsg = s.message(sent.id);
  assert.equal(originalMsg.status, "sent");
  assert.equal(originalMsg.sent, now);
  assert.equal(originalMsg.step, null);
  s.close();
});

test("regression Bug 1: late DSN for step 0 does not fail or duplicate an already-sent step 1", () => {
  const s = new Store(":memory:", KEY);
  const m = s.saveMailbox(baseMailbox);
  s.markMailbox(m.id, true);
  const c = s.saveCampaign({
    name: "Two-Step Sequence",
    mailboxIds: [m.id],
    schedule: {
      timezone: "UTC",
      days: [0, 1, 2, 3, 4, 5, 6],
      start: "00:00",
      end: "23:59",
      interval: 1,
    },
    steps: [
      { subject: "Шаг 1", body: "Первое письмо", delay: 0 },
      { subject: "Шаг 2", body: "Второе письмо", delay: 0 },
    ],
  });
  s.importContacts(c.id, [{ email: "panina@gravion.ru", fields: {} }]);
  s.setCampaignStatus(c.id, "active");

  const now = Date.now();
  const step0 = s.reserve(now, new Set([m.id]));
  assert.equal(step0.step, 0);
  s.finish(step0.id, "sent", now);

  const step1 = s.reserve(now + 120000, new Set([m.id]));
  assert.equal(step1.step, 1);
  s.finish(step1.id, "sent", now + 120000);

  // Late 5.7.1 DSN arrives referencing step 0 after step 1 already succeeded
  s.ingestAll(
    m.id,
    {
      uid: 801,
      validity: "1",
      folder: "INBOX",
      remoteId: "INBOX:1:801",
      messageId: "<late-dsn@mx.winsolutions.ru>",
      references: [step0.message_id],
      from: "mailer-daemon@mx.winsolutions.ru",
      to: [m.email],
      subject: "Failed to deliver message",
      text: SPAMHAUS_DELIVERY_STATUS,
      deliveryStatus: SPAMHAUS_DELIVERY_STATUS,
      type: "bounce",
      internalDate: now + 180000,
    },
    now + 180000,
  );

  const lead = s.campaign(c.id).leads[0];
  assert.equal(lead.status, "completed");
  assert.equal(s.message(step1.id).status, "sent");
  assert.equal(s.message(step1.id).step, 1);
  // Mailbox policy still pauses on confirmed Spamhaus RBL
  assert.equal(s.dispatch.policy(m.id).blocked, true);
  assert.equal(s.dispatch.policy(m.id).reason, "SPAM_RBL_BLOCK");
  // Retrying a completed lead is rejected
  assert.throws(() => s.retryBlockedLead(c.id, lead.id), /ошибкой доставки/);
  s.close();
});

test("regression Bug 2: RBL block persists after 8 days on ordinary verify until explicitly resolved", () => {
  const s = new Store(":memory:", KEY);
  const m = s.saveMailbox(baseMailbox);
  s.markMailbox(m.id, true);
  const t0 = Date.now();
  s.diagnostics.record(
    {
      mailboxId: m.id,
      source: "dsn_bounce",
      category: "rbl_block",
      severity: "critical",
      confidence: "confirmed",
      provider: "microsoft",
      rblName: "Spamhaus",
      senderIp: "176.108.243.114",
      summaryRu: "IP в Spamhaus",
      findings: [],
      enrichmentState: "skipped",
    },
    t0,
  );
  s.dispatch.recordAsyncPolicyEvent(
    m.id,
    { pauseMailbox: "block", policyReason: "SPAM_RBL_BLOCK" },
    t0,
  );

  // 8 days later, 7d metrics are zero, but unresolved RBL block MUST survive checked()
  const t8d = t0 + 8 * 86400000;
  s.dispatch.checked(m.id, t8d);
  assert.equal(s.dispatch.policy(m.id).blocked, true);
  assert.equal(s.dispatch.policy(m.id).reason, "SPAM_RBL_BLOCK");
  assert.equal(s.diagnostics.activeAlertsSummary(m.id, t8d).critical, 1);
  assert.equal(s.diagnostics.activeAlertsSummary(m.id, t8d).spamRejects7d, 0);

  s.diagnostics.resolveMailboxAlerts(m.id, t8d);
  assert.equal(s.dispatch.policy(m.id).blocked, false);
  s.close();
});

test("regression Bug 3: resolveMailboxAlerts never clears AUTH_REQUIRED without SMTP verify", () => {
  const s = new Store(":memory:", KEY);
  const m = s.saveMailbox(baseMailbox);
  s.markMailbox(m.id, true);
  s.dispatch.fail(m.id, { code: "EAUTH", responseCode: 535 });
  assert.equal(s.dispatch.policy(m.id).blocked, true);
  assert.equal(s.dispatch.policy(m.id).reason, "AUTH_REQUIRED");

  // Resolving spam alerts must NOT clear AUTH_REQUIRED
  s.diagnostics.resolveMailboxAlerts(m.id);
  assert.equal(s.dispatch.policy(m.id).blocked, true);
  assert.equal(s.dispatch.policy(m.id).reason, "AUTH_REQUIRED");

  // Only real SMTP/IMAP verification clears AUTH_REQUIRED
  s.markMailbox(m.id, true);
  assert.equal(s.dispatch.policy(m.id).blocked, false);
  assert.equal(s.dispatch.policy(m.id).reason, "");
  s.close();
});

test("regression Bug 4: incoming third-party Junk email shows inbox card without penalizing outbound mailbox health or alerts", () => {
  const s = new Store(":memory:", KEY);
  const m = s.saveMailbox(baseMailbox);
  s.markMailbox(m.id, true);
  const now = Date.now();
  const baseHealth = s.mailboxOverview(now).find((x) => x.id === m.id)
    .health.score;

  const captured = s.ingestAll(
    m.id,
    {
      uid: 901,
      validity: "1",
      folder: "Spam",
      isJunkFolder: true,
      remoteId: "Spam:1:901",
      messageId: "<stranger-spam@shady.test>",
      from: "spammer@shady.test",
      to: [m.email],
      subject: "Free money",
      text: "Click now",
      type: "reply",
      headerLines: [
        {
          key: "authentication-results",
          line: "Authentication-Results: mx.winsolutions.ru; spf=fail; dkim=fail; dmarc=fail",
        },
        { key: "from", line: "From: spammer@shady.test" },
      ],
      internalDate: now,
    },
    now,
  );

  // Full Inbox message still has the helpful diagnostic card
  const inboxMsg = s.fullInbox.get(captured.id);
  assert.ok(inboxMsg.diagnostic);
  assert.equal(inboxMsg.diagnostic.source, "inbox_junk");
  assert.equal(inboxMsg.diagnostic.category, "auth_fail");

  // Outbound mailbox diagnostics, health, policy threshold, and provider stats stay clean!
  const summary = s.diagnostics.activeAlertsSummary(m.id, now);
  assert.equal(summary.critical, 0);
  assert.equal(summary.spamRejects7d, 0);
  assert.equal(s.diagnostics.recentPolicyCount(m.id, now - 3600000), 0);
  const mbDiag = s.diagnostics.forMailbox(m.id, { now });
  assert.equal(mbDiag.providers.length, 0);
  assert.equal(mbDiag.incidents.length, 0);
  assert.equal(
    s.mailboxOverview(now).find((x) => x.id === m.id).health.score,
    baseHealth,
  );
  s.close();
});

test("regression Bug 5 + Leads flags + SQLite recipient index: sync Spamhaus sets SPAM_RBL_BLOCK, lead flags are non-contradictory, and recipient query uses index", () => {
  const s = new Store(":memory:", KEY);
  const m = s.saveMailbox(baseMailbox);
  s.markMailbox(m.id, true);

  // Sync SMTP Spamhaus rejection sets SPAM_RBL_BLOCK (consistent with async DSN)
  s.dispatch.fail(m.id, {
    responseCode: 550,
    response:
      "550 5.7.1 Service unavailable, Client host [176.108.243.114] blocked using Spamhaus",
  });
  assert.equal(s.dispatch.policy(m.id).blocked, true);
  assert.equal(s.dispatch.policy(m.id).reason, "SPAM_RBL_BLOCK");

  // Reset block and verify lead flags on non-suppressed RBL failure
  s.diagnostics.resolveMailboxAlerts(m.id);
  const c = s.saveCampaign({
    name: "Lead Flags Check",
    mailboxIds: [m.id],
    schedule: {
      timezone: "UTC",
      days: [0, 1, 2, 3, 4, 5, 6],
      start: "00:00",
      end: "23:59",
      interval: 1,
    },
    steps: [{ subject: "Тест", body: "Привет", delay: 0 }],
  });
  s.importContacts(c.id, [{ email: "panina@gravion.ru", fields: {} }]);
  s.setCampaignStatus(c.id, "active");
  const now = Date.now();
  const sent = s.reserve(now, new Set([m.id]));
  s.finish(sent.id, "sent", now);
  s.ingestAll(
    m.id,
    {
      uid: 950,
      validity: "1",
      folder: "INBOX",
      remoteId: "INBOX:1:950",
      messageId: "<bounce-flags@mx.winsolutions.ru>",
      references: [sent.message_id],
      from: "mailer-daemon@mx.winsolutions.ru",
      to: [m.email],
      subject: "Failed to deliver message",
      text: SPAMHAUS_DELIVERY_STATUS,
      deliveryStatus: SPAMHAUS_DELIVERY_STATUS,
      type: "bounce",
      internalDate: now + 60000,
    },
    now + 60000,
  );

  const page = s.leadPage(c.id, {});
  assert.equal(page.rows.length, 1);
  const row = page.rows[0];
  assert.equal(row.status, "failed");
  assert.equal(row.flags.bounced, false);
  assert.equal(row.flags.completed, false);
  assert.equal(row.flags.errors, true);
  assert.equal(row.canRetry, true);

  // Verify SQLite uses idx_diag_recipient_time without full scan or temp B-tree
  const plan = s.db
    .prepare(
      "EXPLAIN QUERY PLAN SELECT id FROM delivery_diagnostics WHERE lower(recipient)=? ORDER BY created_at DESC LIMIT 1",
    )
    .all("panina@gravion.ru")
    .map((r) => r.detail)
    .join(" ");
  assert.match(plan, /idx_diag_recipient_time/);
  assert.doesNotMatch(plan, /TEMP B-TREE/);
  s.close();
});

test("Telegram integration: SPAM_RBL_BLOCK triggers mailbox_alert while third-party inbox_junk does not trigger spam_spike", async () => {
  const s = new Store(":memory:", KEY);
  const m = s.saveMailbox(baseMailbox);
  s.markMailbox(m.id, true);
  const sentMessages = [];
  s.notifications.fetchImpl = async (_url, init) => {
    sentMessages.push(JSON.parse(init.body));
    return Response.json({
      ok: true,
      result: { message_id: sentMessages.length },
    });
  };
  s.notifications.save({
    telegramEnabled: true,
    telegramBotToken: "123456:TEST_TOKEN_VALUE",
    telegramChatId: "999999",
    telegram: {
      events: {
        spamRblBlock: true,
        policyBlock: true,
        spamSpike: true,
      },
    },
  });

  const now = Date.now();
  // 1. Third-party incoming Junk spam (3 messages) must NOT fire Telegram spam_spike
  for (let i = 0; i < 3; i++) {
    s.ingestAll(
      m.id,
      {
        uid: 1000 + i,
        validity: "1",
        folder: "Spam",
        isJunkFolder: true,
        remoteId: `Spam:1:${1000 + i}`,
        messageId: `<stranger-${i}@shady.test>`,
        from: `spammer${i}@shady.test`,
        to: [m.email],
        subject: "Free money",
        text: "Click now",
        type: "reply",
        headerLines: [
          {
            key: "authentication-results",
            line: "Authentication-Results: mx.winsolutions.ru; spf=fail; dkim=fail; dmarc=fail",
          },
          { key: "from", line: `From: spammer${i}@shady.test` },
        ],
        internalDate: now - 1000,
      },
      now - 1000,
    );
  }
  const automation = new TelegramAutomation(s);
  await automation.tick(now);
  assert.equal(sentMessages.length, 0);

  // 2. Confirmed Spamhaus 5.7.1 block triggers Telegram SPAM_RBL_BLOCK alert immediately
  s.dispatch.recordAsyncPolicyEvent(
    m.id,
    { pauseMailbox: "block", policyReason: "SPAM_RBL_BLOCK" },
    now,
  );
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(sentMessages.length, 1);
  assert.match(sentMessages[0].text, /SPAM_RBL_BLOCK/);
  assert.match(sentMessages[0].text, /sender@winsolutions\.ru/);
  s.close();
});

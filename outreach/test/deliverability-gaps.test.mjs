import test from "node:test";
import assert from "node:assert/strict";
import { Store } from "../store.mjs";
import { createDeliverabilityScorer } from "../deliverability.mjs";
import { analyzeDsnIncident } from "../diagnostics/analyzer.mjs";
import { Senders } from "../marketing/senders.mjs";
import { MarketingTransport } from "../marketing/transport.mjs";

const recipient = "panina@gravion.ru";
const rejection = "550 5.7.1 blocked using Spamhaus";

function setup(t) {
  const store = new Store(":memory:", "a".repeat(64));
  t.after(() => store.close());
  function mailbox(email) {
    const { id } = store.saveMailbox({
      email,
      limit: 100,
      smtp: { host: "smtp.acme.test", port: 465, password: "fixture" },
      imap: { host: "imap.acme.test", port: 993, password: "fixture" },
    });
    store.markMailbox(id, true);
    return id;
  }
  const score = createDeliverabilityScorer({
    dnsChecker: async () => ({
      mx: { status: "ok" },
      spf: { status: "ok" },
      dkim: { status: "ok" },
      dmarc: { status: "ok" },
    }),
    mxResolver: {
      resolveMx: async () => [{ priority: 10, exchange: "mx.gravion.ru" }],
    },
  });
  const evaluate = (mailboxId) =>
    score(store, {
      mailboxId,
      to: [recipient],
      subject: "Встреча по проекту",
      body: "Добрый день! Подскажите, удобно ли созвониться во вторник?",
    });
  return { store, mailbox, evaluate };
}

test("SPAM_RBL_BLOCK caps the sender score and explains the IP block", async (t) => {
  const { store, mailbox, evaluate } = setup(t);
  const a = mailbox("a@acme.test");
  const diag = analyzeDsnIncident({ smtpError: rejection, recipient });
  store.dispatch.recordAsyncPolicyEvent(a, diag.recommendedPolicy);

  const result = await evaluate(a);
  assert.equal(result.sender.budgetReason, "SPAM_RBL_BLOCK");
  assert.equal(result.score, 15);
  const factor = result.factors.find((f) => f.id === "sender_policy_block");
  assert.equal(factor.group, "sender");
  assert.equal(factor.severity, "error");
  assert.equal(factor.delta, -40);
  assert.match(factor.title, /IP в чёрном списке \(SPAM_RBL_BLOCK\)/);
  assert.match(factor.detail, /«Доставляемость»/);
});

test("Spamhaus rejection only warns for the affected mailbox until resolved", async (t) => {
  const { store, mailbox, evaluate } = setup(t);
  const a = mailbox("a@acme.test");
  const b = mailbox("b@acme.test");
  const message = store.insertMessage(
    {
      mailbox_id: a,
      kind: "manual",
      recipient,
      subject: "Встреча",
      body: "Добрый день!",
    },
    Date.now(),
  );
  store.finish(message.id, "failed", Date.now(), rejection);
  const diag = analyzeDsnIncident({ smtpError: rejection, recipient });
  store.diagnostics.record({
    ...diag,
    mailboxId: a,
    localMessageId: message.id,
  });
  store.dispatch.recordAsyncPolicyEvent(a, diag.recommendedPolicy);

  const affected = await evaluate(a);
  assert.equal(affected.recipients[0].status, "soft_bounce");
  assert.match(affected.recipients[0].detail, /Spamhaus/);
  assert.equal(affected.blacklistCheck.knownBlock, false);
  function assertClear(result) {
    assert.equal(result.recipients[0].status, "ok");
    assert.equal(result.recipients[0].blacklistState, "no_known_blocks");
    assert.equal(result.blacklistCheck.knownBlock, false);
    assert.ok(result.score > 8);
  }
  assertClear(await evaluate(b));
  store.diagnostics.resolveMailboxAlerts(a);
  assertClear(await evaluate(a));

  store.suppress(recipient, "unsubscribe");
  assert.equal((await evaluate(b)).recipients[0].status, "blocked");
});

test("the latest sender diagnostic scopes warnings even without a legacy bounce", async (t) => {
  const { store, mailbox, evaluate } = setup(t);
  const a = mailbox("a@acme.test");
  const b = mailbox("b@acme.test");
  let now = Date.now();
  for (const [mailboxId, category] of [
    [a, "auth_fail"],
    [b, "policy_spam"],
    [a, "soft_bounce"],
    [b, "content_reject"],
  ]) {
    store.diagnostics.record(
      {
        mailboxId,
        category,
        recipient: recipient.toUpperCase(),
        summaryRu: category,
      },
      now++,
    );
    const warning = (await evaluate(mailboxId)).recipients[0];
    assert.equal(warning.status, "soft_bounce");
    assert.equal(warning.detail, category);
    const other = await evaluate(mailboxId === a ? b : a);
    assert.equal(other.recipients[0].status, "ok");
  }
});

function rejectedTransport(store, id) {
  const gateway = {
    async sendMarketing() {
      throw Object.assign(new Error("SMTP rejected the message"), {
        responseCode: 550,
        response: "5.7.1 blocked using Spamhaus",
        definitive: true,
      });
    },
  };
  const senders = new Senders(store, gateway);
  senders.update(id, { enabled: true });
  return new MarketingTransport(store, gateway, senders);
}

test("marketing records a synchronous Spamhaus reject once with message and sender details", async (t) => {
  const { store, mailbox } = setup(t);
  const a = mailbox("a@acme.test");
  store.saveMailboxSettings(a, { limit: 100, dkimSelector: "mail" });
  const transport = rejectedTransport(store, a);
  const result = await transport.test(a, recipient, "rejection");
  assert.equal(result.status, "rejected");
  assert.deepEqual(await transport.test(a, recipient, "rejection"), result);
  const { incidents } = store.diagnostics.forMailbox(a);
  assert.equal(incidents.length, 1);
  const [diag] = incidents;
  assert.equal(diag.source, "smtp_reject");
  assert.equal(diag.category, "rbl_block");
  assert.equal(diag.rblName, "Spamhaus");
  assert.equal(diag.mailboxId, a);
  assert.equal(diag.recipient, recipient);
  assert.equal(diag.messageId, result.messageId);
  assert.equal(
    diag.localMessageId,
    store.dispatch.outgoing("rejection").message.id,
  );
  assert.equal(diag.enrichmentHints.domain, "acme.test");
  assert.equal(diag.enrichmentHints.dkimSelector, "mail");
});

test("failed diagnostic storage does not mask a marketing SMTP rejection", async (t) => {
  const { store, mailbox } = setup(t);
  const a = mailbox("a@acme.test");
  const transport = rejectedTransport(store, a);
  const record = t.mock.method(store.diagnostics, "record", () => {
    throw new Error("diagnostic write failed");
  });
  const result = await transport.test(a, recipient, "record-error");
  assert.equal(record.mock.callCount(), 1);
  assert.equal(result.status, "rejected");
  assert.equal(
    store.dispatch.outgoing("record-error").message.status,
    "failed",
  );
});

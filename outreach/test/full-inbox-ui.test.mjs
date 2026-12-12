import test from "node:test";
import assert from "node:assert/strict";
import {
  parseRecipients,
  renderDeliverabilityWidget,
  replyRecipients,
} from "../public/full-inbox.js";

test("compose parses comma, semicolon and newline separated recipients", () => {
  assert.deepEqual(
    parseRecipients(
      " first@example.test; second@example.test\nfirst@example.test, ",
    ),
    ["first@example.test", "second@example.test"],
  );
});

test("reply respects Reply-To and reply-all excludes sender mailbox and duplicate addresses", () => {
  const message = {
    from: "sender@example.test",
    replyTo: ["Reply <reply@example.test>"],
    to: ["Me <me@example.test>", "reply@example.test", "other@example.test"],
    cc: [
      "ME@example.test",
      "other@example.test",
      "copy@example.test",
      "Copy <copy@example.test>",
    ],
  };
  assert.deepEqual(replyRecipients(message, "me@example.test"), {
    to: ["reply@example.test"],
    cc: [],
  });
  assert.deepEqual(replyRecipients(message, "me@example.test", true), {
    to: ["reply@example.test", "other@example.test"],
    cc: ["copy@example.test"],
  });
});

test("reply to a sent message preserves original recipients and reply-all includes original cc", () => {
  const message = {
    direction: "out",
    from: "Me <me@example.test>",
    replyTo: ["me@example.test"],
    to: ["Recipient <recipient@example.test>", "me@example.test"],
    cc: [
      "Copy <copy@example.test>",
      "ME@example.test",
      "recipient@example.test",
    ],
  };
  assert.deepEqual(replyRecipients(message, "me@example.test"), {
    to: ["recipient@example.test"],
    cc: [],
  });
  assert.deepEqual(replyRecipients(message, "me@example.test", true), {
    to: ["recipient@example.test"],
    cc: ["copy@example.test"],
  });
});

test("reply falls back to From when Reply-To is absent", () => {
  assert.deepEqual(
    replyRecipients(
      { from: "sender@example.test", to: ["me@example.test"], cc: [] },
      "me@example.test",
      true,
    ),
    { to: ["sender@example.test"], cc: [] },
  );
});

test("deliverability widget renders compact corner summary and safely escapes expanded details", () => {
  const sample = {
    ready: true,
    score: 88,
    level: "high",
    label: "Высокая",
    blacklistCheck: {
      state: "no_known_blocks",
      knownBlock: false,
      label: "Блокировок не найдено",
      note: "Скрытый ЧС протоколом SMTP не раскрывается.",
    },
    sender: {
      remainingQuota: 95,
      limit: 100,
      dns: { spf: "ok", dkim: "ok", dmarc: "missing" },
    },
    recipients: [
      {
        email: "<script>alert(1)</script>@example.test",
        blacklistState: "no_known_blocks",
        badge: "Блокировок не найдено",
        provider: "Google / Gmail",
        engaged: false,
      },
    ],
    factors: [
      {
        severity: "warn",
        delta: -10,
        title: "У отправителя отсутствует DMARC",
        detail: "Настройте TXT-запись _dmarc.",
      },
    ],
  };

  const compact = renderDeliverabilityWidget(sample, { expanded: false });
  assert.match(compact, /88%/);
  assert.match(compact, /Доставляемость: Высокая/);
  assert.match(compact, /Блокировок не найдено/);
  assert.doesNotMatch(compact, /data-score-details/);

  const expanded = renderDeliverabilityWidget(sample, { expanded: true });
  assert.match(expanded, /data-score-details/);
  assert.match(expanded, /SPF: OK/);
  assert.match(expanded, /DMARC: нет/);
  assert.match(expanded, /Google \/ Gmail/);
  assert.doesNotMatch(expanded, /<script>/);
  assert.match(expanded, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
});

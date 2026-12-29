import test from "node:test";
import assert from "node:assert/strict";
import {
  externalContact,
  mailListRow,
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

test("deliverability summary stays before its safely escaped details", () => {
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
  assert.match(compact, /data-score-toggle aria-expanded="false"/);
  assert.doesNotMatch(compact, /data-score-details/);

  const expanded = renderDeliverabilityWidget(sample, { expanded: true });
  assert.match(
    expanded,
    /data-score-toggle aria-expanded="true".*data-score-details/s,
  );
  assert.match(expanded, /SPF: OK/);
  assert.match(expanded, /DMARC: нет/);
  assert.match(expanded, /Google \/ Gmail/);
  assert.doesNotMatch(expanded, /<script>/);
  assert.match(expanded, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
});

test("MX and DNS warnings take precedence over previous recipient replies", () => {
  const recipients = [
    { status: "implicit_mx", badge: "Доставка возможна без MX" },
    { status: "dns_unavailable", badge: "Проверка DNS не завершена" },
    { status: "engaged", badge: "Ранее отвечал вам" },
  ].map((r) => ({
    ...r,
    email: `${r.status}@example.test`,
    engaged: true,
    blacklistState: "no_known_blocks",
  }));
  const html = renderDeliverabilityWidget({ recipients }, { expanded: true });
  assert.match(html, /tag-warn">Доставка возможна без MX</);
  assert.match(html, /tag-neutral">Проверка DNS не завершена</);
  assert.match(html, /tag-good">Ранее отвечал вам</);
});

test("score errors offer a safe retry without submitting the message", () => {
  const html = renderDeliverabilityWidget(null, {
    error: 'Ошибка <img src="bad"> & повтор',
  });
  assert.match(html, /tone-warn/);
  assert.match(html, /&lt;img src=&quot;bad&quot;&gt; &amp; повтор/);
  assert.match(
    html,
    /<button type="button" data-score-retry>Повторить<\/button>/,
  );
  assert.doesNotMatch(html, /<img|data-score-toggle/);
  const loading = renderDeliverabilityWidget(null, { loading: true });
  assert.match(loading, /Проверяем письмо…/);
  assert.doesNotMatch(loading, /data-score-retry/);
});

test("stop menu ignores own and malformed addresses and resolves outgoing recipients", () => {
  const boxes = [{ email: "Me@example.test" }];
  assert.equal(
    externalContact({ from: "Me <me@example.test>" }, "invalid", boxes),
    "",
  );
  assert.equal(
    externalContact(
      { direction: "out", to: ["me@example.test", "Name <USER@company.ru>"] },
      null,
      boxes,
    ),
    "user@company.ru",
  );
  assert.equal(
    externalContact(
      { from: "person@example.test" },
      "other@example.test",
      boxes,
    ),
    "other@example.test",
  );
});

test("sales statuses and note marker preserve a separate unread column", () => {
  for (const [status, label] of [
    ["call", "Созвон"],
    ["later", "Позже"],
  ]) {
    const render = (hasNote) =>
      mailListRow(
        { id: "1", status, hasNote, unreadCount: 10, created: 1 },
        { chat: true, escape: String },
      );
    assert.match(render(true), new RegExp("tone-" + status + '"></i>' + label));
    assert.match(render(true), /aria-label="Есть заметка"/);
    assert.equal(
      render(true).replace(/<svg class="note-marker".*?<\/svg>/, ""),
      render(false),
    );
    assert.match(render(true), /class="chat-unread-count"[^>]*>10<\/span>/);
  }
});

import test from "node:test";
import assert from "node:assert/strict";
import { Store } from "../store.mjs";
import { FullInboxStore } from "../full-inbox-store.mjs";

function setup(t) {
  const owner = new Store(":memory:", "a".repeat(64));
  t.after(() => owner.close());
  const mailbox = owner.saveMailbox({
    email: "me@example.com",
    limit: 2,
    smtp: {
      host: "smtp.example.com",
      port: 465,
      secure: true,
      user: "me",
      password: "secret",
    },
    imap: {
      host: "imap.example.com",
      port: 993,
      secure: true,
      user: "me",
      password: "secret",
    },
  });
  owner.db
    .prepare("UPDATE mailboxes SET verified=1 WHERE id=?")
    .run(mailbox.id);
  return { owner, mailbox, inbox: new FullInboxStore(owner) };
}
const incoming = (identity, overrides = {}) => ({
  identity,
  folder: "INBOX",
  validity: "1",
  uid: 1,
  from: "broken sender",
  to: ["me@example.com"],
  messageId: "<collision@test>",
  subject: "Invoice",
  text: "hello",
  internalDate: 1000,
  flags: [],
  ...overrides,
});

test("canonical incoming mail accepts malformed senders, deduplicates locations, never Message-ID", (t) => {
  const { inbox, mailbox } = setup(t);
  const first = inbox.capture(mailbox.id, incoming("a"), 2000);
  assert.equal(first.fresh, true);
  assert.equal(
    inbox.capture(
      mailbox.id,
      incoming("a", { folder: "Archive", uid: 8 }),
      2001,
    ).id,
    first.id,
  );
  assert.equal(
    inbox.capture(mailbox.id, incoming("b", { uid: 2 }), 2001).fresh,
    true,
  );
  assert.equal(
    inbox.capture(mailbox.id, incoming("c", { uid: 3, messageId: "" }), 2001)
      .fresh,
    true,
  );
  assert.equal(inbox.list({}).total, 3);
  assert.deepEqual(inbox.get(first.id).folders, ["Archive", "INBOX"]);
});

test("safe bodies, attachments, flags, folder reconciliation and search pagination", (t) => {
  const { inbox, mailbox } = setup(t);
  const row = inbox.capture(
    mailbox.id,
    incoming("safe", {
      html: '<script>alert(1)</script><img src="https://track.test"><p onclick="evil()">Hello</p>',
      attachments: [
        { name: "a.txt", type: "text/plain", data: Buffer.from("abc") },
      ],
    }),
    2000,
  );
  const full = inbox.get(row.id);
  for (const item of [
    inbox.list({}).items[0],
    inbox.chats({ view: "all" }).items[0],
  ]) {
    assert.equal(item.snippet, "hello");
    assert.deepEqual(item.fileNames, ["a.txt"]);
  }
  assert.equal(full.html, "<p>Hello</p>");
  assert.equal(inbox.attachment(full.attachments[0].id).data.toString(), "abc");
  inbox.setLocalFlags(row.id, { read: true, starred: true });
  assert.equal(inbox.get(row.id).read, true);
  assert.equal(inbox.get(row.id).starred, true);
  inbox.capture(
    mailbox.id,
    incoming("two", { uid: 2, subject: "Another" }),
    2001,
  );
  assert.equal(inbox.list({ search: "invoice", pageSize: 1 }).total, 1);
  assert.equal(inbox.list({ pageSize: 1, page: 2 }).items.length, 1);
  inbox.reconcileFolder(
    mailbox.id,
    "INBOX",
    "1",
    [{ uid: 2, flags: ["\\Seen"] }],
    false,
  );
  assert.equal(inbox.get(row.id).locations.length, 1);
  inbox.reconcileFolder(
    mailbox.id,
    "INBOX",
    "1",
    [{ uid: 2, flags: ["\\Seen"] }],
    true,
  );
  assert.equal(inbox.get(row.id).locations.length, 0);
});

test("received and sent folders match Cyrillic subjects and bodies in either case", (t) => {
  const { inbox, owner, mailbox } = setup(t);
  const received = inbox.capture(
    mailbox.id,
    incoming("letter", { subject: "Письмо из Москвы" }),
  );
  inbox.capture(mailbox.id, incoming("other", { uid: 2 }));
  const sent = inbox.reserveOutgoing({
    requestId: "cyrillic",
    mailboxId: mailbox.id,
    to: ["reader@example.com"],
    subject: "Ответ",
    body: "Спасибо за ПИСЬМО",
  });
  owner.finish(sent.id, "sent");
  for (const search of ["письмо", "ПИСЬМО", "  ПиСьМо  "]) {
    for (const [view, expected] of [
      ["received", received],
      ["sent", sent],
    ]) {
      const result = inbox.list({ view, search });
      assert.equal(result.total, 1);
      assert.equal(result.items[0].id, expected.id);
    }
  }
});

test("scheduled mail skips letters larger than the daily limit or remaining quota", (t) => {
  const { inbox, owner, mailbox } = setup(t);
  const now = 1000000;
  const enqueue = (offset, count) =>
    inbox.reserveOutgoing(
      {
        requestId: "due-" + offset,
        mailboxId: mailbox.id,
        to: ["first@example.com"],
        cc: count >= 2 ? ["second@example.com"] : [],
        bcc: count >= 3 ? ["third@example.com"] : [],
        subject: "Встреча",
        body: "Предлагаю время",
        scheduledAt: now + offset,
      },
      now,
    );
  owner.saveMailboxSettings(mailbox.id, { limit: 3 });
  const large = enqueue(1, 3);
  const first = enqueue(2, 1);
  const medium = enqueue(3, 2);
  const last = enqueue(4, 1);
  owner.saveMailboxSettings(mailbox.id, { limit: 2 });
  assert.equal(inbox.claimScheduled(now + 10).id, first.id);
  owner.finish(first.id, "sent", now + 10);
  assert.equal(inbox.claimScheduled(now + 11), null);
  assert.equal(inbox.claimScheduled(now + 61000).id, last.id);
  owner.finish(last.id, "sent", now + 61000);
  const waiting = inbox.list({ view: "scheduled" }).items;
  assert.deepEqual(
    waiting.map((item) => item.id),
    [large.id, medium.id],
  );
  assert.match(waiting[0].error, /3.*суточный лимит.*2/);
  assert.ok(!waiting[1].error);
  assert.equal(inbox.claimScheduled(now + 86500000).id, medium.id);
  owner.saveMailboxSettings(mailbox.id, { limit: 3 });
  assert.ok(!inbox.get(large.id).error);
  assert.equal(inbox.claimScheduled(now + 2 * 86500000).id, large.id);
});

test("draft snapshots and ordinary outgoing share quotas with campaign messages and deduplicate requests", (t) => {
  const { inbox, mailbox, owner } = setup(t);
  owner.saveSignature(mailbox.id, {
    body: "Original signature",
    format: "plain",
    enabled: true,
  });
  const input = {
    mailboxId: mailbox.id,
    to: ["friend@example.com"],
    subject: "Hi",
    body: "Hello",
    attachments: [
      {
        name: "a.txt",
        type: "text/plain",
        data: Buffer.from("abc").toString("base64"),
      },
    ],
  };
  const draft = inbox.saveDraft(input);
  assert.equal(inbox.drafts().length, 1);
  const row = inbox.reserveOutgoing(
    { ...input, draftId: draft.id, requestId: "request-1" },
    1000000,
  );
  assert.equal(row.reservationFresh, true);
  assert.equal(row.kind, "mail");
  assert.equal(row.signature, "Original signature");
  const duplicate = inbox.reserveOutgoing(
    { ...input, requestId: "request-1" },
    1000000,
  );
  assert.equal(duplicate.id, row.id);
  assert.equal(duplicate.reservationFresh, false);
  assert.equal(inbox.drafts().length, 0);
  assert.equal(inbox.outgoing(row.id).attachments[0].data.toString(), "abc");
  owner.finish(row.id, "unknown", 1000001);
  assert.equal(
    inbox.reserveOutgoing({ ...input, requestId: "request-1" }, 1000010).status,
    "unknown",
  );
  owner.insertMessage(
    {
      mailbox_id: mailbox.id,
      kind: "campaign",
      recipient: "lead@example.com",
      subject: "Campaign",
      body: "Hi",
    },
    1060000,
  );
  assert.throws(
    () => inbox.reserveOutgoing({ ...input, requestId: "request-2" }, 1120000),
    /лимит|Лимит/,
  );
  inbox.recordSentCopy(row.id, new Error("append failed"));
  assert.equal(inbox.outgoing(row.id).sentCopyError, "append failed");
  assert.equal(owner.message(row.id).status, "unknown");
});

test("outgoing validates headers, payload size and stored reply headers", (t) => {
  const { inbox, mailbox } = setup(t);
  const input = {
    mailboxId: mailbox.id,
    to: ["friend@example.com"],
    subject: "Hi",
    body: "Hello",
    requestId: "send",
  };
  assert.throws(() =>
    inbox.reserveOutgoing(
      { ...input, subject: "hi\r\nBcc:bad@test.com" },
      1000000,
    ),
  );
  assert.throws(() =>
    inbox.reserveOutgoing({ ...input, body: "x".repeat(200001) }, 1000000),
  );
  assert.throws(() =>
    inbox.reserveOutgoing(
      {
        ...input,
        attachments: [
          {
            name: "x",
            data: Buffer.alloc(8 * 1024 * 1024 + 1).toString("base64"),
          },
        ],
      },
      1000000,
    ),
  );
  const parent = inbox.capture(
    mailbox.id,
    incoming("parent", {
      from: "friend@example.com",
      messageId: "<parent@example.com>",
      references: ["<root@example.com>"],
    }),
    2000,
  );
  const reply = inbox.reserveOutgoing(
    { ...input, replyToId: parent.id },
    1000000,
  );
  assert.equal(inbox.outgoing(reply.id).inReplyTo, "<parent@example.com>");
  assert.deepEqual(inbox.outgoing(reply.id).references, [
    "<root@example.com>",
    "<parent@example.com>",
  ]);
});

test("reply-all excludes own address and forwards trusted original body and attachments", (t) => {
  const { inbox, mailbox, owner } = setup(t);
  owner.db
    .prepare(
      "UPDATE mailboxes SET config=json_set(config,'$.limit',4) WHERE id=?",
    )
    .run(mailbox.id);
  const parent = inbox.capture(
    mailbox.id,
    incoming("forward", {
      from: "friend@example.com",
      to: [mailbox.email, "other@example.com"],
      cc: ["copy@example.com"],
      text: "Trusted original",
      attachments: [
        {
          name: "original.txt",
          type: "text/plain",
          data: Buffer.from("trusted bytes"),
        },
      ],
    }),
    2000,
  );
  const reply = inbox.reserveOutgoing(
    {
      mailboxId: mailbox.id,
      replyToId: parent.id,
      replyAll: true,
      body: "Reply",
      requestId: "reply-all",
    },
    1000000,
  );
  assert.deepEqual(inbox.outgoing(reply.id).to, ["friend@example.com"]);
  assert.deepEqual(inbox.outgoing(reply.id).cc, [
    "other@example.com",
    "copy@example.com",
  ]);
  assert.equal(owner.dispatch.budget(mailbox.id, 1000000).used, 3);
  owner.finish(reply.id, "sent", 1000001);
  const forward = inbox.reserveOutgoing(
    {
      mailboxId: mailbox.id,
      forwardId: parent.id,
      to: ["next@example.com"],
      body: "",
      requestId: "forward",
    },
    1060001,
  );
  assert.match(forward.body, /Trusted original/);
  assert.equal(
    inbox.outgoing(forward.id).attachments[0].data.toString(),
    "trusted bytes",
  );
  const attachment = inbox.get(forward.id).attachments[0];
  assert.equal(
    inbox.attachment(attachment.id).data.toString(),
    "trusted bytes",
  );
  inbox.setLocalFlags(forward.id, { read: false, starred: true });
  assert.equal(inbox.get(forward.id).starred, true);
  assert.equal(inbox.list({ view: "sent" }).items[0].read, false);
  inbox.relocate(parent.id, "INBOX", "Archive");
  assert.deepEqual(inbox.get(parent.id).folders, ["Archive"]);
  assert.equal(inbox.list({ folder: "Archive" }).total, 1);
  inbox.capture(
    mailbox.id,
    incoming("forward", { folder: "Archive", uid: 10 }),
    2001,
  );
  assert.deepEqual(inbox.get(parent.id).folders, ["Archive"]);
});

test("legacy inbox survives additive backfill, campaign annotations and private cursor warnings", (t) => {
  const { inbox, mailbox, owner } = setup(t);
  owner.db
    .prepare(
      "INSERT INTO messages(id,message_id,mailbox_id,kind,direction,status,recipient,subject,body,created,token) VALUES(?,?,?,'reply','in','received',?,?,?,?,?)",
    )
    .run(
      "legacy-in",
      "<legacy@example.com>",
      mailbox.id,
      "friend@example.com",
      "Old conversation",
      "Old body",
      1000,
      "legacy-token",
    );
  const migrated = new FullInboxStore(owner);
  assert.equal(migrated.get("legacy-in").text, "Old body");
  assert.equal(new FullInboxStore(owner).list({}).total, 1);
  const row = inbox.capture(mailbox.id, incoming("campaign", { uid: 9 }), 2000);
  inbox.annotate(row.id, {
    id: "related",
    campaign_id: "campaign-id",
    kind: "reply",
  });
  assert.equal(inbox.list({ campaign: "campaign-id" }).total, 1);
  assert.equal(inbox.list({ kind: "campaign" }).total, 1);
  assert.equal(inbox.list({ kind: "reply" }).total, 2);
  inbox.capture(mailbox.id, incoming("bounce", { uid: 10, type: "bounce" }));
  assert.equal(inbox.list({ kind: "bounce" }).total, 1);
  inbox.annotate(row.id, { id: "warmup", kind: "warmup" });
  assert.equal(inbox.list({ kind: "warmup" }).total, 1);
  assert.equal(inbox.list({ kind: "reply" }).total, 1);
  owner.db
    .prepare("UPDATE mailboxes SET cursor=? WHERE id=?")
    .run(
      JSON.stringify({ since: 1000, errors: ["Folder unavailable"] }),
      mailbox.id,
    );
  const result = inbox.list({});
  assert.equal(result.warnings.length, 2);
  assert.equal(JSON.stringify(result).includes("secret"), false);
});

test("conversation joins RFC-linked messages across folders and local replies, not equal subjects or other mailboxes", (t) => {
  const { inbox, mailbox, owner } = setup(t);
  const a = inbox.capture(
    mailbox.id,
    incoming("thread-a", {
      messageId: "<root@thread>",
      uid: 301,
      internalDate: 1000,
    }),
  );
  const b = inbox.capture(
    mailbox.id,
    incoming("thread-b", {
      messageId: "<child@thread>",
      references: ["<root@thread>"],
      uid: 302,
      folder: "Archive",
      internalDate: 2000,
    }),
  );
  inbox.capture(
    mailbox.id,
    incoming("unrelated", {
      messageId: "<unrelated@thread>",
      uid: 303,
      internalDate: 3000,
    }),
  );
  const reply = inbox.reserveOutgoing(
    {
      mailboxId: mailbox.id,
      to: ["friend@example.com"],
      subject: "Re: Invoice",
      body: "Reply",
      replyToId: b.id,
      requestId: "conversation-reply",
    },
    4000,
  );
  const result = inbox.conversation(b.id);
  assert.deepEqual(
    result.items.map((m) => m.id),
    [a.id, b.id, reply.id],
  );
  assert.equal(result.selectedId, b.id);
  assert.equal(result.mailboxId, mailbox.id);
  assert.equal(inbox.conversation("missing"), null);
  const other = owner.saveMailbox({
    ...owner.mailbox(mailbox.id, true),
    id: undefined,
    email: "other@example.com",
  });
  const separate = inbox.capture(
    other.id,
    incoming("foreign", {
      messageId: "<root@thread>",
      references: ["<child@thread>"],
      uid: 1,
    }),
  );
  assert.deepEqual(
    inbox.conversation(separate.id).items.map((m) => m.id),
    [separate.id],
  );
});

test("reply autosaves keep one draft and restore it only in its conversation", (t) => {
  const { inbox, mailbox } = setup(t);
  const parent = inbox.capture(
    mailbox.id,
    incoming("autosave-parent", { uid: 301 }),
  );
  const other = inbox.capture(
    mailbox.id,
    incoming("autosave-other", { uid: 302 }),
  );
  const input = {
    mailboxId: mailbox.id,
    replyToId: parent.id,
    body: "First version",
    to: ["contact@example.com"],
    cc: ["pending-address"],
    createId: "2b88d8ea-7035-4fc8-84eb-21623ee05fcb",
  };
  const first = inbox.saveDraft(input);
  const retry = inbox.saveDraft({ ...input, body: "Latest version" });
  assert.equal(retry.id, first.id);
  assert.equal(inbox.drafts().length, 1);
  assert.deepEqual(inbox.conversation(parent.id).replyDrafts, [retry]);
  assert.deepEqual(retry.cc, ["pending-address"]);
  assert.throws(() => inbox.validateInput(retry, true));
  assert.deepEqual(inbox.conversation(other.id).replyDrafts, []);
  inbox.deleteDraft(first.id);
  assert.deepEqual(inbox.conversation(parent.id).replyDrafts, []);
  assert.throws(() => inbox.saveDraft({ ...input, draftId: first.id }));
});

test("reply draft can switch sender and remains in the original conversation", (t) => {
  const { inbox, mailbox, owner } = setup(t);
  const second = owner.saveMailbox({
    ...owner.mailbox(mailbox.id, true),
    id: undefined,
    email: "second@example.com",
  });
  owner.db.prepare("UPDATE mailboxes SET verified=1 WHERE id=?").run(second.id);
  const parent = inbox.capture(
    mailbox.id,
    incoming("parent", { from: "contact@example.com" }),
  );
  const draft = inbox.saveDraft({
    mailboxId: mailbox.id,
    replyToId: parent.id,
    to: ["contact@example.com"],
    body: "Hello",
  });
  const reply = inbox.reserveOutgoing(
    {
      mailboxId: second.id,
      replyToId: parent.id,
      draftId: draft.id,
      requestId: "switch-sender",
      body: "Hello",
      to: ["contact@example.com", "extra@example.com"],
    },
    4000,
  );
  assert.equal(inbox.get(reply.id).mailboxId, second.id);
  for (const id of [parent.id, reply.id])
    assert.deepEqual(
      inbox.conversation(id).items.map((item) => item.id),
      [parent.id, reply.id],
    );
});

test("conversation does not merge unlinked duplicate message IDs and handles missing root references", (t) => {
  const { inbox, mailbox } = setup(t);
  const a = inbox.capture(mailbox.id, incoming("dup-a", { uid: 401 }));
  inbox.capture(mailbox.id, incoming("dup-b", { uid: 402 }));
  assert.deepEqual(
    inbox.conversation(a.id).items.map((m) => m.id),
    [a.id],
  );
  const b = inbox.capture(
    mailbox.id,
    incoming("sibling-a", {
      uid: 403,
      messageId: "<sibling-a@test>",
      references: ["<missing-root@test>"],
    }),
  );
  const c = inbox.capture(
    mailbox.id,
    incoming("sibling-b", {
      uid: 404,
      messageId: "<sibling-b@test>",
      inReplyTo: "<missing-root@test>",
    }),
  );
  assert.deepEqual(
    new Set(inbox.conversation(b.id).items.map((m) => m.id)),
    new Set([b.id, c.id]),
  );
});

test("chat search, classification, unread counts and labels work across a whole thread before pagination", (t) => {
  const { inbox, mailbox, owner } = setup(t);
  const first = inbox.capture(
    mailbox.id,
    incoming("first", {
      from: "Анна <anna@example.com>",
      subject: "План",
      text: "Отчёт",
      messageId: "<root@thread>",
      uid: 51,
    }),
  ).id;
  const last = inbox.capture(
    mailbox.id,
    incoming("last", {
      from: "Анна <anna@example.com>",
      references: ["<root@thread>"],
      uid: 52,
      internalDate: 2000,
      flags: ["\\Seen"],
    }),
  ).id;
  const ordinary = inbox.capture(
    mailbox.id,
    incoming("other", {
      from: "different@example.com",
      uid: 53,
      messageId: "<ordinary@test>",
    }),
  ).id;
  owner.db
    .prepare(
      "UPDATE full_inbox_messages SET campaign_id=?,kind='auto' WHERE id=?",
    )
    .run("campaign", first);
  const list = inbox.chats({
    view: "answers",
    search: "ОТЧЁТ",
    chatCampaign: "campaign,second",
    chatMailbox: mailbox.id,
    pageSize: 1,
  });
  assert.equal(list.total, 1);
  assert.equal(list.items[0].id, last);
  assert.equal(list.items[0].unreadCount, 1);
  inbox.setLocalFlags(last, { read: false });
  assert.equal(inbox.chats({ view: "answers" }).items[0].unreadCount, 2);
  assert.equal(inbox.chats().counts.answers, 1);
  inbox.setLocalFlags(last, { read: true });
  assert.equal(list.counts.answers, 1);
  assert.deepEqual(
    inbox.chats({ search: "no-match", chatMailbox: "absent", status: "closed" })
      .counts,
    inbox.chats().counts,
  );
  assert.equal(list.items[0].status, "auto");
  assert.equal(inbox.chats({ view: "all", mailboxId: mailbox.id }).total, 2);
  assert.equal(inbox.chats({ view: "all", mailboxId: "absent" }).total, 0);
  assert.equal(inbox.conversation(last, "absent"), null);
  assert.deepEqual(
    inbox.chats({ view: "other" }).items.map((i) => i.id),
    [ordinary],
  );
  inbox.changeChat(last, "status", "interested");
  assert.equal(inbox.conversation(first).chat.status, "interested");
  assert.equal(
    inbox.chats({ view: "answers", status: "interested", unread: "1" }).total,
    1,
  );
  inbox.setLocalFlags(first, { read: true });
  assert.equal(inbox.chats({ view: "answers" }).items[0].unreadCount, 0);
  assert.equal(inbox.chats({ view: "answers", unread: "1" }).total, 0);
  assert.equal(
    inbox.chats({ view: "answers", chatMailbox: "absent" }).total,
    0,
  );
  owner.db
    .prepare(
      "UPDATE full_inbox_messages SET campaign_id=?,kind='bounce' WHERE id=?",
    )
    .run("campaign", ordinary);
  assert.equal(inbox.chats({ view: "answers" }).total, 1);
  assert.equal(inbox.chats({ view: "all" }).total, 2);
  inbox.changeChat(first, "block");
  assert.equal(inbox.conversation(last).chat.blocked, true);
  assert.equal(
    owner.db
      .prepare("SELECT reason FROM suppressions WHERE email='anna@example.com'")
      .get().reason,
    "inbox",
  );
});

test("a forward draft remembers exactly which original attachments to send", (t) => {
  const { inbox, mailbox } = setup(t);
  const parent = inbox.capture(
    mailbox.id,
    incoming("with-files", {
      attachments: ["a.txt", "b.txt"].map((name) => ({
        name,
        type: "text/plain",
        data: Buffer.from(name),
      })),
    }),
  );
  const [keep, omit] = inbox.get(parent.id).attachments;
  const draft = inbox.saveDraft({
    mailboxId: mailbox.id,
    to: ["peer@example.com"],
    forwardId: parent.id,
    forwardAttachmentIds: [keep.id],
    body: "FYI",
  });
  assert.deepEqual(draft.forwardAttachmentIds, [keep.id]);
  assert.deepEqual(draft.attachments, []);
  assert.throws(() =>
    inbox.validateInput({ ...draft, forwardAttachmentIds: ["unknown"] }, true),
  );
  const sent = inbox.reserveOutgoing(
    { ...draft, draftId: draft.id, requestId: "forward-file" },
    100000,
  );
  assert.deepEqual(
    inbox.outgoing(sent.id).attachments.map((f) => f.name),
    [keep.name],
  );
  assert.notEqual(keep.name, omit.name);
});

test("forward comments stay editable on reload and quote only the selected message on send", (t) => {
  const { inbox, mailbox } = setup(t);
  const parent = inbox.capture(
    mailbox.id,
    incoming("source", { text: "", html: "<p>Original line</p>" }),
  );
  const empty = inbox.saveDraft({
    mailboxId: mailbox.id,
    to: ["peer@example.com"],
    forwardId: parent.id,
    includeOriginal: true,
  });
  assert.equal(empty.body, "");
  assert.match(inbox.validateInput(empty, true).body, /Original line/);
  const saved = inbox.saveDraft({ ...empty, body: "FYI" });
  assert.equal(saved.body, "FYI");
  const result = inbox.validateInput(saved, true);
  assert.match(result.body, /^FYI\n\n----------/);
  assert.equal(result.body.split("Original line").length, 2);
  assert.equal(
    inbox.validateInput({ ...saved, includeOriginal: false }, true).body,
    "FYI",
  );
});

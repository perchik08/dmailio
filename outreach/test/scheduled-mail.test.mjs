import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { simpleParser } from "mailparser";
import { Store } from "../store.mjs";
import { Worker } from "../worker.mjs";
import { MailGateway } from "../mail.mjs";

test("scheduled mail survives restart, uses the sending budget and compiles one MIME message at its due time", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "dmailio-schedule-"));
  const open = () => new Store(join(dir, "mail.sqlite"), "a".repeat(64));
  let store = open();
  t.after(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const mailbox = store.saveMailbox({
    email: "sender@example.test",
    limit: 5,
    smtp: { host: "smtp.example.test", port: 465, password: "fixture" },
    imap: { host: "imap.example.test", port: 993, password: "fixture" },
  });
  store.markMailbox(mailbox.id, true);
  const now = Date.now(),
    due = now + 60000;
  const image = store.saveImage(
    Buffer.from("89504e470d0a1a0a", "hex"),
    "image/png",
  );
  const payload = {
    requestId: "scheduled-fixture",
    mailboxId: mailbox.id,
    to: ["reader@example.test"],
    subject: "План встречи",
    format: "markdown",
    body: `<h2 style="text-align:right"><strong style="font-family:Verdana">План</strong></h2><p><img src="${image.url}" alt="Схема"></p>`,
    attachments: [{ name: "plan.txt", type: "text/plain", data: "cGxhbg==" }],
    scheduledAt: due,
  };
  assert.throws(
    () =>
      store.fullInbox.reserveOutgoing({ ...payload, scheduledAt: now }, now),
    /будущем/,
  );
  const queued = store.fullInbox.reserveOutgoing(payload, now);
  assert.equal(queued.status, "scheduled");
  assert.equal(store.fullInbox.list({ view: "sent" }).total, 0);
  assert.equal(store.dispatch.budget(mailbox.id, now).used, 0);
  store.close();
  store = open();
  assert.equal(store.fullInbox.reserveOutgoing(payload, now).id, queued.id);
  assert.equal(
    store.fullInbox.list({ view: "scheduled" }).items[0].scheduledAt,
    due,
  );
  const cancelled = store.fullInbox.reserveOutgoing(
    { ...payload, requestId: "cancel-me" },
    now,
  );
  const { draftId } = store.fullInbox.cancelScheduled(cancelled.id);
  assert.equal(
    store.fullInbox.drafts().find((d) => d.id === draftId).body,
    payload.body,
  );
  assert.equal(
    store.fullInbox.reserveOutgoing({ ...payload, requestId: "cancel-me" }, now)
      .status,
    "schedule_cancelled",
  );

  const gateway = new MailGateway(store, "https://example.test");
  const deliveries = [],
    copies = [];
  gateway.sync = async () => ({ caughtUp: true });
  gateway.transport = () => ({
    async sendMail({ raw }) {
      deliveries.push(raw);
      return { accepted: payload.to };
    },
    close() {},
  });
  gateway.imap = () => ({
    async connect() {},
    async list() {
      return [{ path: "Sent", specialUse: "\\Sent" }];
    },
    async append(folder, raw) {
      copies.push(raw);
      return true;
    },
    close() {},
  });
  const worker = new Worker(store, gateway);
  await worker.tick(due - 1);
  assert.equal(deliveries.length, 0);
  store.dispatch.save(mailbox.id, { externalReserve: 5 });
  await worker.tick(due);
  assert.equal(store.message(queued.id).status, "scheduled");
  store.dispatch.save(mailbox.id, { externalReserve: 0 });
  await Promise.all([
    worker.tick(due + 1),
    new Worker(store, gateway).tick(due + 1),
  ]);
  await worker.tick(due + 2);
  assert.equal(deliveries.length, 1);
  assert.deepEqual(copies, deliveries);
  assert.equal(store.message(queued.id).status, "sent");
  assert.equal(store.fullInbox.list({ view: "scheduled" }).total, 0);
  assert.equal(store.fullInbox.list({ view: "sent" }).total, 1);
  assert.throws(() => store.fullInbox.cancelScheduled(queued.id), /вышло/);
  const parsed = await simpleParser(deliveries[0], { keepCidLinks: true });
  assert.match(parsed.html, /font-family:Verdana/);
  assert.match(parsed.html, /text-align:right/);
  const inline = parsed.attachments.find(
    (part) => part.contentDisposition === "inline",
  );
  assert.ok(parsed.html.includes("cid:" + inline.cid));
  assert.equal(
    parsed.attachments
      .find((part) => part.filename === "plan.txt")
      .content.toString(),
    "plan",
  );
});

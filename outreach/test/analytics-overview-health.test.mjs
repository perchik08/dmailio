import test from "node:test";
import assert from "node:assert/strict";
import ExcelJS from "exceljs";
import { parse } from "csv-parse/sync";
import { Store } from "../store.mjs";
import { Worker } from "../worker.mjs";
import { createApp } from "../server.mjs";

const range = "from=2026-12-01&to=2026-12-01";
async function setup(t, worker, store = new Store(":memory:", "a".repeat(64))) {
  const { db } = store;
  const password = "test-only-password";
  const publicURL = "http://localhost";
  const app = createApp({ store, password, publicURL, worker, gateway: {} });
  await new Promise((resolve) => app.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    app.close();
    if (db.isOpen) store.close();
  });
  const request = (path, opts) =>
    fetch("http://127.0.0.1:" + app.address().port + path, opts);
  const login = await request("/api/login", {
    method: "POST",
    headers: { origin: publicURL },
    body: JSON.stringify({ password }),
  });
  const cookie = login.headers.get("set-cookie").split(";")[0];
  const get = (path) => request("/api/" + path, { headers: { cookie } });
  db.exec(`INSERT INTO mailboxes(id,email,config,secrets,verified) VALUES('m','secret@example.org','{"enabled":true}','hidden',1),('n','n@example.org','{"enabled":true}','hidden',1);
 INSERT INTO mailbox_dispatch_policy(mailbox_id,blocked,reason) VALUES('m',1,'private');
 INSERT INTO campaigns VALUES('a','Alpha','active','{}',0),('b','Beta','draft','{}',0);`);
  return { store, request, get };
}
function seed({ db }) {
  const now = Date.UTC(2026, 11, 1, 12);
  let serial = 0;
  const insert = db.prepare(
    `INSERT INTO messages(id,message_id,mailbox_id,campaign_id,lead_id,kind,direction,status,recipient,subject,body,created,token) VALUES(?,?,?,?,?,?,?,?,?,'=SUBJECT',?,?,?)`,
  );
  for (const [i, status] of [
    "new",
    "call",
    "later",
    "not_interested",
    "closed",
    "new",
  ].entries()) {
    const lead = "lead" + i,
      c = i < 3 ? "a" : "b",
      m = i < 3 ? "m" : "n",
      email = lead + "@example.org";
    db.prepare(
      "INSERT INTO leads(id,campaign_id,email,fields) VALUES(?,?,?,?)",
    ).run(
      lead,
      c,
      email,
      JSON.stringify({ firstName: '+Имя "А"', Компания: "АО" }),
    );
    db.prepare("INSERT INTO thread_status VALUES(?,?)").run(lead, status);
    const add = (kind, out = false, time = now) => {
      const id = "msg" + serial++;
      insert.run(
        id,
        id,
        m,
        c,
        lead,
        kind,
        out ? "out" : "in",
        out ? "sent" : "received",
        email,
        "Hello\n  world",
        time,
        id,
      );
      return id;
    };
    add("campaign", true);
    add("reply");
    if (!i) {
      const failed = add("campaign", true);
      db.prepare("UPDATE messages SET parent=? WHERE id=?").run(
        failed,
        add("bounce"),
      );
      add("campaign", true, now - 86400000);
      add("warmup", true);
      add("warmup");
      const id = add("reply", false, now + 60000);
      db.prepare(
        "INSERT INTO full_inbox_messages(id,mailbox_id,identity,subject,sender,created,metadata,search_text,kind,campaign_id,legacy_id) VALUES('chat','m','uid','subject',?,?, '{}','','reply','a',?)",
      ).run(email, now + 60000, id);
      db.exec(
        "INSERT INTO full_inbox_chat_labels VALUES('chat','interested',1); INSERT INTO conversation_notes VALUES('chat','@Заметка',1)",
      );
    }
  }
}
test("overview counts distinct replies and actual sends within UTC days", async (t) => {
  const { store, get, request } = await setup(t);
  seed(store);
  const pause = Date.now() + 60000;
  store.db
    .prepare(
      "INSERT INTO mailbox_dispatch_policy(mailbox_id,paused_until) VALUES('n',?)",
    )
    .run(pause);
  assert.equal((await request("/api/analytics/overview")).status, 401);
  const path = "analytics/overview?" + range;
  const result = await (await get(path)).json();
  assert.deepEqual(result.funnel, {
    sent: 7,
    delivered: 6,
    bounced: 1,
    replied: 6,
    warm: 2,
    interested: 1,
    call: 1,
    later: 1,
    closed: 1,
    notInterested: 1,
    bounceRate: 14.3,
    replyRate: 100,
    warmRate: 33.3,
  });
  assert.equal(result.days, 1);
  assert.equal(result.byMailbox.find((m) => m.id === "n").pausedUntil, pause);
  assert.deepEqual(
    result.byCampaign.map((r) => [r.id, r.sent, r.replied, r.warm]),
    [
      ["a", 4, 3, 2],
      ["b", 3, 3, 0],
    ],
  );
  assert.deepEqual(
    result.byMailbox.map((r) => [r.id, r.sent, r.blockedReason]),
    [
      ["m", 4, "private"],
      ["n", 3, ""],
    ],
  );
  const filtered = await (await get(path + "&campaign=b")).json();
  assert.equal(filtered.funnel.warm, 0);
  assert.equal(filtered.byMailbox.length, 1);
  assert.equal(filtered.funnel.sent, 3);
  const empty = await (
    await get("analytics/overview?from=2026-12-02&to=2026-12-02")
  ).json();
  assert.equal(empty.funnel.replyRate, 0);
});
test("late replies and repeated bounces belong only to their original send cohort", async (t) => {
  const { store, get } = await setup(t);
  const { db } = store;
  const now = Date.UTC(2026, 11, 1, 12);
  const add =
    db.prepare(`INSERT INTO messages(id,message_id,mailbox_id,campaign_id,lead_id,kind,direction,status,parent,recipient,subject,body,created,token)
 VALUES($id,$id,'m','a',$lead,$kind,$dir,$status,$parent,'user@example.org','s','b',$time,$id)`);
  for (let i = 0; i < 4; i++) {
    const lead = "l" + i;
    db.prepare(
      "INSERT INTO leads(id,campaign_id,email,fields) VALUES(?,'a',?,'{}')",
    ).run(lead, lead + "@example.org");
    store.label(lead, "call");
    add.run({
      id: "s" + i,
      lead,
      kind: "campaign",
      dir: "out",
      status: "sent",
      parent: null,
      time: i < 3 ? now - 86400000 : now,
    });
    if (i < 3)
      add.run({
        id: "r" + i,
        lead,
        kind: "reply",
        dir: "in",
        status: "received",
        parent: "s" + i,
        time: now,
      });
  }
  const read = async (query) =>
    (await get("analytics/overview?" + query)).json();
  const current = await read(range);
  for (const row of [
    current.funnel,
    ...current.byCampaign,
    ...current.byMailbox,
  ]) {
    assert.equal(row.sent, 1);
    assert.equal(row.replied, 0);
    assert.equal(row.warm, 0);
    assert.equal(row.replyRate, 0);
  }
  const previous = "from=2026-11-30&to=2026-11-30";
  assert.equal((await read(previous)).funnel.replied, 3);
  for (const id of ["b1", "b2"])
    add.run({
      id,
      lead: "l0",
      kind: "bounce",
      dir: "in",
      status: "received",
      parent: "s0",
      time: now,
    });
  assert.equal((await read(range)).funnel.bounced, 0);
  const old = await read(previous);
  for (const row of [old.funnel, ...old.byCampaign, ...old.byMailbox]) {
    assert.equal(row.bounced, 1);
    assert.equal(row.delivered, 2);
    assert.equal(row.replied, 2);
    assert.equal(row.replyRate, 100);
  }
  assert.equal(old.funnel.warmRate, 100);
});
test("stopping the worker degrades strict health", async (t) => {
  const store = new Store(":memory:", "a".repeat(64));
  const worker = new Worker(store, {});
  const { request } = await setup(t, worker, store);
  worker.start();
  t.after(() => worker.stop());
  assert.equal((await request("/healthz?strict=1")).status, 200);
  worker.stop();
  const res = await request("/healthz?strict=1");
  assert.equal(res.status, 503);
  const health = await res.json();
  assert.equal(health.status, "degraded");
  assert.equal(health.worker.running, false);
  assert.equal((await request("/healthz")).status, 200);
});
test("responders CSV escapes formulas and workbook preserves native text and notes", async (t) => {
  const { store, get, request } = await setup(t);
  seed(store);
  for (const ext of ["csv", "xlsx"]) {
    const path = "analytics/responders." + ext;
    assert.equal((await request("/api/" + path)).status, 401);
    for (const status of ["all", "warm", "interested"]) {
      const res = await get(path + "?" + range + "&status=" + status);
      assert.equal(res.status, 200);
      assert.equal(
        res.headers.get("content-disposition"),
        'attachment; filename="dmailio-responders.' + ext + '"',
      );
      const bytes = Buffer.from(await res.arrayBuffer());
      const count = { all: 6, warm: 2, interested: 1 }[status];
      if (ext === "csv") {
        assert.equal(bytes.toString("hex", 0, 3), "efbbbf");
        const rows = parse(bytes, { bom: true });
        assert.equal(rows.length, count + 1);
        assert.deepEqual(rows[1], [
          "lead0@example.org",
          '\'+Имя "А"',
          "АО",
          "Alpha",
          "secret@example.org",
          "Интересно",
          "'@Заметка",
          "2026-12-01 12:01",
          "'=SUBJECT",
          "Hello world",
        ]);
      } else {
        const book = new ExcelJS.Workbook();
        await book.xlsx.load(bytes);
        const sheet = book.worksheets[0];
        assert.equal(sheet.rowCount, count + 1);
        assert.equal(sheet.getCell("G2").value, "@Заметка");
        assert.equal(sheet.getCell("I2").value, "=SUBJECT");
      }
    }
  }
});
test("public health redacts errors, strict mode and admin details", async (t) => {
  const state = {
    running: true,
    lastError: "secret@example.org",
    stale: false,
    consecutiveErrors: 2,
  };
  const { request, get } = await setup(t, { health: () => state });
  const result = await (await request("/healthz")).json();
  assert.equal(result.status, "ok");
  assert.doesNotMatch(JSON.stringify(result), /@|private|Alpha|hidden/);
  assert.deepEqual(result.mailboxes, {
    total: 2,
    active: 1,
    blocked: 1,
    paused: 0,
  });
  assert.equal((await request("/api/system/health")).status, 401);
  const admin = await (await get("system/health")).json();
  assert.equal(
    admin.mailboxesList.find((m) => m.id === "m").blockedReason,
    "private",
  );
  for (const stale of [true, false]) {
    Object.assign(state, { stale, consecutiveErrors: stale ? 0 : 3 });
    const res = await request("/healthz");
    assert.equal(res.status, 200);
    assert.equal((await res.json()).status, "degraded");
    assert.equal((await request("/healthz?strict=1")).status, 503);
  }
});
test("missing worker and unavailable database", async (t) => {
  const { request, store } = await setup(t);
  assert.equal((await (await request("/healthz")).json()).worker, null);
  store.close();
  const res = await request("/healthz");
  assert.equal(res.status, 503);
  assert.deepEqual(await res.json(), {
    ok: false,
    status: "error",
    db: { ok: false },
  });
});
test("worker tracks staleness, failed cycles and recovery", async (t) => {
  const store = new Store(":memory:", "a".repeat(64));
  const worker = new Worker(store, {});
  t.after(() => {
    worker.stop();
    store.close();
  });
  worker.start();
  assert.equal(worker.health(worker.startedAt + 300000).stale, false);
  assert.equal(worker.health(worker.startedAt + 300001).stale, true);
  const recover = store.recover;
  store.recover = () => {
    throw Error("private");
  };
  for (let i = 0; i < 3; i++) await worker.tick();
  assert.equal(worker.health().consecutiveErrors, 3);
  store.recover = recover;
  const tick = worker.tick();
  assert.equal(worker.health().inFlight, true);
  await tick;
  assert.equal(worker.health().consecutiveErrors, 0);
  assert.ok(worker.health().lastSuccessAt);
  assert.equal(worker.health().inFlight, false);
});

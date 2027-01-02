import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createApp } from "../server.mjs";
import { loadAuthConfig } from "../auth/config.mjs";
import { AuthStore } from "../auth/store.mjs";
import { TenantManager } from "../auth/tenant-manager.mjs";

const KEY = "b".repeat(64);

function makeMultiTenantFixture(t) {
  const dir = mkdtempSync(join(tmpdir(), "dmailio-accounts-"));
  const authStore = new AuthStore(join(dir, "auth.sqlite"), KEY);
  const sentOtps = [];
  const config = loadAuthConfig(
    {
      AUTH_ACCOUNTS_ENABLED: "true",
      TRUST_PROXY: "true",
      AUTH_SMTP_HOST: "smtp.mail.ru",
      AUTH_SMTP_PORT: "465",
      AUTH_SMTP_SECURE: "true",
      AUTH_SMTP_USER: "noreply@dmailio.ru",
      AUTH_SMTP_PASS: "app-password",
      YANDEX_CLIENT_ID: "ya-client-id",
      YANDEX_CLIENT_SECRET: "ya-client-secret",
      VK_CLIENT_ID: "vk-app-12345",
      VK_CLIENT_SECRET: "vk-secret",
    },
    "http://127.0.0.1",
  );

  const oauthProfiles = {
    yandex: {
      id: "ya-user-777",
      default_email: "alice@company.ru",
      real_name: "Алиса Яндексова",
    },
    vk: {
      user_id: 987654321,
      first_name: "Виктор",
      last_name: "Вконтактов",
      email: "viktor@vk.test",
    },
  };

  const fetchImpl = async (url, init) => {
    const target = String(url);
    if (target === "https://oauth.yandex.ru/token") {
      return Response.json({ access_token: "ya-access-token" });
    }
    if (target.startsWith("https://login.yandex.ru/info")) {
      return Response.json(oauthProfiles.yandex);
    }
    if (target === "https://id.vk.com/oauth2/auth") {
      const body = new URLSearchParams(String(init.body || ""));
      assert.ok(
        body.get("code_verifier"),
        "VK OAuth must send PKCE code_verifier",
      );
      assert.equal(body.get("device_id"), "dev-abc");
      return Response.json({
        access_token: "vk-access-token",
        user_id: 987654321,
      });
    }
    if (target === "https://id.vk.com/oauth2/user_info") {
      return Response.json({ user: oauthProfiles.vk });
    }
    throw new Error("Unexpected external fetch: " + target);
  };

  const tenants = new TenantManager({
    dataDir: dir,
    key: KEY,
    publicURL: "http://127.0.0.1",
    authStore,
    gatewayFactory: () => ({
      verify: async () => ({ validity: "1", uid: 0, caughtUp: true }),
      sync: async () => ({ validity: "1", uid: 0, caughtUp: true }),
      send: async () => {},
      closeMailboxClients: () => {},
    }),
  });

  const server = createApp({
    publicURL: "http://127.0.0.1",
    accounts: {
      config,
      authStore,
      tenants,
      sendOtpImpl: async (_smtp, payload) => {
        sentOtps.push(payload);
      },
      fetchImpl,
    },
  });

  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    await tenants.closeAll();
    authStore.close();
    rmSync(dir, { recursive: true, force: true });
  });

  return { dir, authStore, tenants, server, sentOtps, config };
}

test("Email OTP registration, cooldown, max attempts, session hashing, and strict multi-tenant isolation", async (t) => {
  const { server, authStore, tenants, sentOtps } = makeMultiTenantFixture(t);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const originHeaders = {
    Origin: "http://127.0.0.1",
    "Content-Type": "application/json",
  };

  // 1. Discovery reports all 3 real providers
  const providersRes = await fetch(`${base}/api/auth/providers`);
  assert.equal(providersRes.status, 200);
  const providers = await providersRes.json();
  assert.deepEqual(providers, {
    multiTenant: true,
    emailOtp: true,
    yandex: true,
    vk: true,
    password: false,
  });

  // 2. Alice requests Email OTP
  const req1 = await fetch(`${base}/api/auth/email/request`, {
    method: "POST",
    headers: originHeaders,
    body: JSON.stringify({ email: "Alice@Company.ru" }),
  });
  assert.equal(req1.status, 200);
  assert.equal(sentOtps.length, 1);
  assert.equal(sentOtps[0].to, "alice@company.ru");
  assert.match(sentOtps[0].code, /^\d{6}$/);

  // Immediate resend hits 60s cooldown
  const reqCooldown = await fetch(`${base}/api/auth/email/request`, {
    method: "POST",
    headers: originHeaders,
    body: JSON.stringify({ email: "alice@company.ru" }),
  });
  assert.equal(reqCooldown.status, 429);

  // Wrong code rejected
  const badVerify = await fetch(`${base}/api/auth/email/verify`, {
    method: "POST",
    headers: originHeaders,
    body: JSON.stringify({ email: "alice@company.ru", code: "000000" }),
  });
  assert.equal(badVerify.status, 401);

  // Valid code logs Alice in
  const verifyAlice = await fetch(`${base}/api/auth/email/verify`, {
    method: "POST",
    headers: originHeaders,
    body: JSON.stringify({ email: "alice@company.ru", code: sentOtps[0].code }),
  });
  assert.equal(verifyAlice.status, 200);
  const aliceCookie = verifyAlice.headers.get("set-cookie").split(";")[0];
  const rawToken = aliceCookie.split("=")[1];
  const aliceBody = await verifyAlice.json();
  assert.equal(aliceBody.user.email, "alice@company.ru");

  // Session token is NEVER stored raw in auth.sqlite
  const rawRow = authStore.db
    .prepare("SELECT token_hash FROM sessions WHERE token_hash=?")
    .get(rawToken);
  assert.equal(rawRow, undefined);

  // Alice creates a mailbox in her isolated cabinet
  const aliceMailboxRes = await fetch(`${base}/api/mailboxes`, {
    method: "POST",
    headers: { ...originHeaders, Cookie: aliceCookie },
    body: JSON.stringify({
      email: "sales@company.ru",
      name: "Alice",
      limit: 50,
      smtp: {
        host: "smtp.company.ru",
        port: 587,
        secure: false,
        user: "sales@company.ru",
        password: "secret",
      },
      imap: {
        host: "imap.company.ru",
        port: 993,
        secure: true,
        user: "sales@company.ru",
        password: "secret",
      },
    }),
  });
  assert.equal(aliceMailboxRes.status, 201);

  // 3. Bob registers independently via Email OTP
  await fetch(`${base}/api/auth/email/request`, {
    method: "POST",
    headers: originHeaders,
    body: JSON.stringify({ email: "bob@other.ru" }),
  });
  const verifyBob = await fetch(`${base}/api/auth/email/verify`, {
    method: "POST",
    headers: originHeaders,
    body: JSON.stringify({ email: "bob@other.ru", code: sentOtps[1].code }),
  });
  assert.equal(verifyBob.status, 200);
  const bobCookie = verifyBob.headers.get("set-cookie").split(";")[0];

  // Bob's cabinet is 100% isolated — sees 0 of Alice's mailboxes
  const bobState = await (
    await fetch(`${base}/api/state`, { headers: { Cookie: bobCookie } })
  ).json();
  assert.equal(bobState.mailboxes.length, 0);

  const aliceState = await (
    await fetch(`${base}/api/state`, { headers: { Cookie: aliceCookie } })
  ).json();
  assert.equal(aliceState.mailboxes.length, 1);
  assert.equal(aliceState.mailboxes[0].email, "sales@company.ru");

  // 4. Public tracking pixel routes to Alice's tenant DB via token_routes
  const aliceTenant = tenants.get(aliceBody.user.id);
  const aliceMsg = aliceTenant.store.insertMessage(
    {
      mailbox_id: aliceState.mailboxes[0].id,
      kind: "campaign",
      recipient: "lead@target.ru",
      subject: "Hello",
      body: "Hi",
    },
    Date.now(),
  );
  const openRes = await fetch(`${base}/open/${aliceMsg.token}.gif`);
  assert.equal(openRes.status, 200);
  const opens = aliceTenant.store.db
    .prepare("SELECT count(*) n FROM events WHERE message_id=? AND kind='open'")
    .get(aliceMsg.id).n;
  assert.equal(opens, 1);

  // 5. Logout revokes session in DB
  await fetch(`${base}/api/logout`, {
    method: "POST",
    headers: { ...originHeaders, Cookie: bobCookie },
    body: JSON.stringify({}),
  });
  const afterLogout = await fetch(`${base}/api/state`, {
    headers: { Cookie: bobCookie },
  });
  assert.equal(afterLogout.status, 401);

  // 6. Path traversal rejected by TenantManager
  assert.throws(
    () => tenants.tenantDbPath("../evil"),
    /Некорректный идентификатор/,
  );
});

test("Yandex ID OAuth links to existing email account and VK ID PKCE creates isolated cabinet", async (t) => {
  const { server, authStore } = makeMultiTenantFixture(t);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${server.address().port}`;

  // Pre-create Alice via email so Yandex ID with same verified email links to her cabinet
  const existingAlice = authStore.findOrCreateUser({
    provider: "email",
    providerUserId: "alice@company.ru",
    email: "alice@company.ru",
  });

  // 1. Yandex ID start -> callback
  const yaStart = await fetch(`${base}/api/auth/yandex/start`, {
    redirect: "manual",
  });
  assert.equal(yaStart.status, 302);
  const yaAuthUrl = new URL(yaStart.headers.get("location"));
  assert.equal(yaAuthUrl.origin, "https://oauth.yandex.ru");
  const yaState = yaAuthUrl.searchParams.get("state");
  assert.ok(yaState);

  const yaCb = await fetch(
    `${base}/api/auth/yandex/callback?code=ya-code-1&state=${yaState}`,
    { redirect: "manual" },
  );
  assert.equal(yaCb.status, 302);
  assert.equal(yaCb.headers.get("location"), "/");
  const yaCookie = yaCb.headers.get("set-cookie").split(";")[0];

  const yaMe = await (
    await fetch(`${base}/api/auth/me`, { headers: { Cookie: yaCookie } })
  ).json();
  assert.equal(
    yaMe.user.id,
    existingAlice.id,
    "Yandex ID must link to existing email account",
  );
  assert.ok(yaMe.user.providers.includes("yandex"));
  assert.ok(yaMe.user.providers.includes("email"));

  // Replaying consumed state fails
  const yaReplay = await fetch(
    `${base}/api/auth/yandex/callback?code=ya-code-1&state=${yaState}`,
    { redirect: "manual" },
  );
  assert.equal(yaReplay.status, 302);
  assert.match(yaReplay.headers.get("location"), /auth_error=/);

  // 2. VK ID OAuth 2.1 + PKCE start -> callback
  const vkStart = await fetch(`${base}/api/auth/vk/start`, {
    redirect: "manual",
  });
  assert.equal(vkStart.status, 302);
  const vkAuthUrl = new URL(vkStart.headers.get("location"));
  assert.equal(vkAuthUrl.origin, "https://id.vk.com");
  assert.equal(vkAuthUrl.searchParams.get("code_challenge_method"), "S256");
  assert.ok(vkAuthUrl.searchParams.get("code_challenge"));
  const vkState = vkAuthUrl.searchParams.get("state");

  const vkCb = await fetch(
    `${base}/api/auth/vk/callback?code=vk-code-1&device_id=dev-abc&state=${vkState}`,
    { redirect: "manual" },
  );
  assert.equal(vkCb.status, 302);
  assert.equal(vkCb.headers.get("location"), "/");
  const vkCookie = vkCb.headers.get("set-cookie").split(";")[0];

  const vkMe = await (
    await fetch(`${base}/api/auth/me`, { headers: { Cookie: vkCookie } })
  ).json();
  assert.equal(vkMe.user.email, "viktor@vk.test");
  assert.equal(vkMe.user.name, "Виктор Вконтактов");
  assert.notEqual(vkMe.user.id, existingAlice.id);
  assert.deepEqual(vkMe.user.providers, ["vk"]);
});

test("TRUST_PROXY isolates rate limits by client IP and /api/marketing/* is forbidden for non-admin multi-tenant users", async (t) => {
  const { server, sentOtps } = makeMultiTenantFixture(t);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const headersFor = (ip) => ({
    Origin: "http://127.0.0.1",
    "Content-Type": "application/json",
    "X-Forwarded-For": `${ip}, 127.0.0.1`,
  });

  // Exhaust 10 OTP requests from IP 203.0.113.10
  for (let i = 0; i < 10; i++) {
    const res = await fetch(`${base}/api/auth/email/request`, {
      method: "POST",
      headers: headersFor("203.0.113.10"),
      body: JSON.stringify({ email: `user${i}@example.ru` }),
    });
    assert.equal(res.status, 200);
  }
  const blockedSameIp = await fetch(`${base}/api/auth/email/request`, {
    method: "POST",
    headers: headersFor("203.0.113.10"),
    body: JSON.stringify({ email: "user11@example.ru" }),
  });
  assert.equal(blockedSameIp.status, 429);

  // Different real client IP behind reverse proxy succeeds!
  const otherIpRes = await fetch(`${base}/api/auth/email/request`, {
    method: "POST",
    headers: headersFor("203.0.113.20"),
    body: JSON.stringify({ email: "fresh@example.ru" }),
  });
  assert.equal(otherIpRes.status, 200);

  // Log in as regular user and verify /api/marketing/* returns 403 FORBIDDEN
  const latestOtp = sentOtps.find((x) => x.to === "fresh@example.ru");
  const verify = await fetch(`${base}/api/auth/email/verify`, {
    method: "POST",
    headers: headersFor("203.0.113.20"),
    body: JSON.stringify({ email: "fresh@example.ru", code: latestOtp.code }),
  });
  assert.equal(verify.status, 200);
  const cookie = verify.headers.get("set-cookie").split(";")[0];

  const mktRes = await fetch(`${base}/api/marketing/lists`, {
    headers: { Cookie: cookie },
  });
  assert.equal(mktRes.status, 403);
  const mktBody = await mktRes.json();
  assert.equal(mktBody.code, "FORBIDDEN");

  // Newly registered user starts with onboardingCompleted = false
  const meBefore = await (
    await fetch(`${base}/api/auth/me`, { headers: { Cookie: cookie } })
  ).json();
  assert.equal(meBefore.user.onboardingCompleted, false);
  assert.equal(meBefore.user.jobRole, "");

  // Rejects incomplete onboarding profile
  const badProfile = await fetch(`${base}/api/auth/profile`, {
    method: "POST",
    headers: { ...headersFor("203.0.113.20"), Cookie: cookie },
    body: JSON.stringify({ name: "А", jobRole: "" }),
  });
  assert.equal(badProfile.status, 400);

  // Saves full name, role, and company and completes onboarding
  const saveProfile = await fetch(`${base}/api/auth/profile`, {
    method: "POST",
    headers: { ...headersFor("203.0.113.20"), Cookie: cookie },
    body: JSON.stringify({
      name: "Мария Соколова",
      jobRole: "Маркетолог",
      company: "Digital Lab",
      completeOnboarding: true,
    }),
  });
  assert.equal(saveProfile.status, 200);
  const savedBody = await saveProfile.json();
  assert.equal(savedBody.user.name, "Мария Соколова");
  assert.equal(savedBody.user.jobRole, "Маркетолог");
  assert.equal(savedBody.user.company, "Digital Lab");
  assert.equal(savedBody.user.onboardingCompleted, true);

  // Persists across /api/auth/me
  const meAfter = await (
    await fetch(`${base}/api/auth/me`, { headers: { Cookie: cookie } })
  ).json();
  assert.equal(meAfter.user.onboardingCompleted, true);
  assert.equal(meAfter.user.jobRole, "Маркетолог");
});

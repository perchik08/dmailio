import { createHash, randomBytes } from "node:crypto";
import nodemailer from "nodemailer";

export function generatePkce() {
  const codeVerifier = randomBytes(48).toString("base64url").slice(0, 64);
  const codeChallenge = createHash("sha256")
    .update(codeVerifier)
    .digest("base64url");
  return { codeVerifier, codeChallenge };
}

export async function sendOtpEmail(
  smtpConfig,
  { to, code, appName = "Dmailio" },
  { createTransport = nodemailer.createTransport } = {},
) {
  if (!smtpConfig?.host || !smtpConfig?.user || !smtpConfig?.pass) {
    throw Object.assign(
      new Error(
        "SMTP для отправки кодов входа не настроен (укажите AUTH_SMTP_HOST, AUTH_SMTP_USER, AUTH_SMTP_PASS)",
      ),
      { status: 503 },
    );
  }
  const transport = createTransport({
    host: smtpConfig.host,
    port: smtpConfig.port,
    secure: Boolean(smtpConfig.secure),
    auth: { user: smtpConfig.user, pass: smtpConfig.pass },
    requireTLS: !smtpConfig.secure,
    tls: { rejectUnauthorized: true, minVersion: "TLSv1.2" },
    connectionTimeout: 15000,
    greetingTimeout: 15000,
    socketTimeout: 20000,
  });
  try {
    await transport.sendMail({
      from: {
        name: smtpConfig.fromName || appName,
        address: smtpConfig.from || smtpConfig.user,
      },
      to,
      subject: `Код входа в ${appName}: ${code}`,
      text: `Ваш код для входа в ${appName}: ${code}\n\nКод действует 10 минут. Если вы не запрашивали вход, просто проигнорируйте это письмо.`,
      html: `<div style="font-family:system-ui,-apple-system,sans-serif;max-width:440px;margin:0 auto;padding:24px;color:#252638">
        <h2 style="margin:0 0 12px;font-size:20px">Вход в ${appName}</h2>
        <p style="margin:0 0 16px;color:#465061">Используйте этот одноразовый код для входа в личный кабинет:</p>
        <div style="font-size:32px;font-weight:700;letter-spacing:6px;padding:16px 20px;background:#f4f6fc;border-radius:10px;text-align:center;color:#252638">${code}</div>
        <p style="margin:16px 0 0;font-size:13px;color:#6c7486">Код действует 10 минут. Никому не сообщайте его.</p>
      </div>`,
    });
  } finally {
    transport.close?.();
  }
}

export function yandexAuthorizeUrl({ clientId, redirectUri, state }) {
  const params = new URLSearchParams({
    response_type: "code",
    client_id: clientId,
    redirect_uri: redirectUri,
    state,
  });
  return `https://oauth.yandex.ru/authorize?${params.toString()}`;
}

export async function exchangeYandexCode(
  { clientId, clientSecret, code, redirectUri },
  { fetchImpl = fetch, timeoutMs = 10000 } = {},
) {
  const tokenRes = await fetchImpl("https://oauth.yandex.ru/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    signal: AbortSignal.timeout(timeoutMs),
    body: new URLSearchParams({
      grant_type: "authorization_code",
      code,
      client_id: clientId,
      client_secret: clientSecret,
      redirect_uri: redirectUri,
    }),
  });
  const tokenData = await tokenRes.json().catch(() => ({}));
  if (!tokenRes.ok || !tokenData.access_token) {
    throw Object.assign(
      new Error(
        tokenData.error_description || "Яндекс ID не подтвердил авторизацию",
      ),
      { status: 502 },
    );
  }

  const infoRes = await fetchImpl("https://login.yandex.ru/info?format=json", {
    method: "GET",
    headers: { Authorization: `OAuth ${tokenData.access_token}` },
    signal: AbortSignal.timeout(timeoutMs),
  });
  const info = await infoRes.json().catch(() => ({}));
  if (!infoRes.ok || !info.id) {
    throw Object.assign(new Error("Не удалось получить профиль Яндекс ID"), {
      status: 502,
    });
  }
  const email =
    info.default_email ||
    (Array.isArray(info.emails) ? info.emails[0] : "") ||
    "";
  const name =
    info.real_name ||
    [info.first_name, info.last_name].filter(Boolean).join(" ") ||
    info.display_name ||
    info.login ||
    "";
  const avatarUrl =
    info.default_avatar_id && !info.is_avatar_empty
      ? `https://avatars.yandex.net/get-yapic/${encodeURIComponent(info.default_avatar_id)}/islands-200`
      : "";
  return {
    provider: "yandex",
    providerUserId: String(info.id),
    email,
    name,
    avatarUrl,
  };
}

export function vkAuthorizeUrl({
  clientId,
  redirectUri,
  state,
  codeChallenge,
}) {
  const params = new URLSearchParams({
    response_type: "code",
    client_id: clientId,
    redirect_uri: redirectUri,
    state,
    code_challenge: codeChallenge,
    code_challenge_method: "S256",
    scope: "email",
  });
  return `https://id.vk.com/authorize?${params.toString()}`;
}

export async function exchangeVkCode(
  {
    clientId,
    clientSecret = "",
    code,
    deviceId,
    codeVerifier,
    redirectUri,
    state,
  },
  { fetchImpl = fetch, timeoutMs = 10000 } = {},
) {
  const body = new URLSearchParams({
    grant_type: "authorization_code",
    code,
    code_verifier: codeVerifier,
    client_id: clientId,
    device_id: deviceId || "",
    redirect_uri: redirectUri,
    state: state || "",
  });
  if (clientSecret) body.set("client_secret", clientSecret);

  const tokenRes = await fetchImpl("https://id.vk.com/oauth2/auth", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    signal: AbortSignal.timeout(timeoutMs),
    body,
  });
  const tokenData = await tokenRes.json().catch(() => ({}));
  if (!tokenRes.ok || !tokenData.access_token) {
    throw Object.assign(
      new Error(
        tokenData.error_description || "VK ID не подтвердил авторизацию",
      ),
      { status: 502 },
    );
  }

  const infoRes = await fetchImpl("https://id.vk.com/oauth2/user_info", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    signal: AbortSignal.timeout(timeoutMs),
    body: new URLSearchParams({
      client_id: clientId,
      access_token: tokenData.access_token,
    }),
  });
  const infoData = await infoRes.json().catch(() => ({}));
  const user = infoData.user || infoData;
  const userId = user?.user_id || tokenData.user_id;
  if (!infoRes.ok || !userId) {
    throw Object.assign(new Error("Не удалось получить профиль VK ID"), {
      status: 502,
    });
  }
  return {
    provider: "vk",
    providerUserId: String(userId),
    email: user.email || "",
    name: [user.first_name, user.last_name].filter(Boolean).join(" "),
    avatarUrl: user.avatar || "",
  };
}

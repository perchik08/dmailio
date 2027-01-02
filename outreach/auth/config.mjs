export function loadAuthConfig(env = process.env, publicURL = "") {
  const base = String(publicURL || env.DMAILIO_PUBLIC_URL || "").replace(
    /\/$/,
    "",
  );
  const smtpHost = String(env.AUTH_SMTP_HOST || "").trim();
  const smtpUser = String(env.AUTH_SMTP_USER || "").trim();
  const smtpPass = String(env.AUTH_SMTP_PASS || "").trim();
  const smtpSecure =
    env.AUTH_SMTP_SECURE !== undefined
      ? String(env.AUTH_SMTP_SECURE).toLowerCase() === "true"
      : Number(env.AUTH_SMTP_PORT || 465) === 465;
  const smtpPort = Number(env.AUTH_SMTP_PORT || (smtpSecure ? 465 : 587));
  const smtpFrom = String(env.AUTH_SMTP_FROM || smtpUser).trim();
  const smtpFromName = String(env.AUTH_SMTP_FROM_NAME || "Dmailio").trim();

  const yandexClientId = String(env.YANDEX_CLIENT_ID || "").trim();
  const yandexClientSecret = String(env.YANDEX_CLIENT_SECRET || "").trim();

  const vkClientId = String(env.VK_CLIENT_ID || "").trim();
  const vkClientSecret = String(env.VK_CLIENT_SECRET || "").trim();

  const emailOtpEnabled = Boolean(smtpHost && smtpUser && smtpPass && smtpFrom);
  const yandexEnabled = Boolean(yandexClientId && yandexClientSecret);
  const vkEnabled = Boolean(vkClientId);
  const passwordEnabled = Boolean(
    typeof env.DMAILIO_PASSWORD === "string" &&
    env.DMAILIO_PASSWORD.length >= 16,
  );
  const multiTenant =
    String(env.AUTH_ACCOUNTS_ENABLED || "").toLowerCase() === "true" ||
    emailOtpEnabled ||
    yandexEnabled ||
    vkEnabled;

  return {
    multiTenant,
    trustProxy: String(env.TRUST_PROXY || "").toLowerCase() === "true",
    publicURL: base,
    passwordEnabled,
    emailOtp: {
      enabled: emailOtpEnabled,
      smtp: emailOtpEnabled
        ? {
            host: smtpHost,
            port: smtpPort,
            secure: smtpSecure,
            user: smtpUser,
            pass: smtpPass,
            from: smtpFrom,
            fromName: smtpFromName,
          }
        : null,
    },
    yandex: {
      enabled: yandexEnabled,
      clientId: yandexClientId,
      clientSecret: yandexClientSecret,
      redirectUri: base ? `${base}/api/auth/yandex/callback` : "",
    },
    vk: {
      enabled: vkEnabled,
      clientId: vkClientId,
      clientSecret: vkClientSecret,
      redirectUri: base ? `${base}/api/auth/vk/callback` : "",
    },
  };
}

import { DatabaseSync } from "node:sqlite";
import {
  createHash,
  createHmac,
  randomBytes,
  randomInt,
  randomUUID,
  timingSafeEqual,
} from "node:crypto";
import { email as normalizeEmail, requireValue } from "../core.mjs";

const SESSION_TTL_MS = 14 * 24 * 60 * 60 * 1000;
const OTP_TTL_MS = 10 * 60 * 1000;
const OTP_COOLDOWN_MS = 60 * 1000;
const OTP_MAX_ATTEMPTS = 5;
const OAUTH_STATE_TTL_MS = 10 * 60 * 1000;

export const PROFILE_ROLES = [
  "Владелец бизнеса",
  "Маркетолог",
  "Менеджер по продажам / BDR",
  "Агентство / Лидген",
  "Рекрутер / HR",
  "Основатель стартапа",
  "Другое",
];

const sha256 = (value) =>
  createHash("sha256")
    .update(String(value || ""))
    .digest("hex");

export class AuthStore {
  constructor(dbPath, keyHex) {
    requireValue(
      /^[a-f0-9]{64}$/i.test(keyHex || ""),
      "DMAILIO_KEY: требуется 64 hex-символа",
    );
    this.key = Buffer.from(keyHex, "hex");
    this.db = new DatabaseSync(dbPath);
    this.db.exec(`
      PRAGMA busy_timeout=5000;
      PRAGMA journal_mode=WAL;
      PRAGMA foreign_keys=ON;
      CREATE TABLE IF NOT EXISTS users(
        id TEXT PRIMARY KEY,
        email TEXT UNIQUE,
        name TEXT NOT NULL DEFAULT '',
        avatar_url TEXT NOT NULL DEFAULT '',
        role TEXT NOT NULL DEFAULT 'user',
        created_at INTEGER NOT NULL,
        last_login_at INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE IF NOT EXISTS user_identities(
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        provider TEXT NOT NULL,
        provider_user_id TEXT NOT NULL,
        email TEXT NOT NULL DEFAULT '',
        created_at INTEGER NOT NULL,
        UNIQUE(provider, provider_user_id)
      );
      CREATE INDEX IF NOT EXISTS idx_identities_user ON user_identities(user_id);
      CREATE TABLE IF NOT EXISTS sessions(
        token_hash TEXT PRIMARY KEY,
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        created_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL,
        ip TEXT NOT NULL DEFAULT '',
        user_agent TEXT NOT NULL DEFAULT ''
      );
      CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id);
      CREATE INDEX IF NOT EXISTS idx_sessions_exp ON sessions(expires_at);
      CREATE TABLE IF NOT EXISTS email_otp_codes(
        id TEXT PRIMARY KEY,
        email TEXT NOT NULL,
        code_hash TEXT NOT NULL,
        attempts INTEGER NOT NULL DEFAULT 0,
        max_attempts INTEGER NOT NULL DEFAULT 5,
        created_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL,
        consumed_at INTEGER NOT NULL DEFAULT 0
      );
      CREATE INDEX IF NOT EXISTS idx_otp_email_time ON email_otp_codes(email, created_at DESC);
      CREATE TABLE IF NOT EXISTS oauth_states(
        state TEXT PRIMARY KEY,
        provider TEXT NOT NULL,
        code_verifier TEXT NOT NULL DEFAULT '',
        next_path TEXT NOT NULL DEFAULT '/',
        created_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS token_routes(
        kind TEXT NOT NULL,
        token TEXT NOT NULL,
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        created_at INTEGER NOT NULL,
        PRIMARY KEY(kind, token)
      );
      CREATE INDEX IF NOT EXISTS idx_token_routes_user ON token_routes(user_id);
    `);
    const userCols = new Set(
      this.db
        .prepare("PRAGMA table_info(users)")
        .all()
        .map((c) => c.name),
    );
    if (!userCols.has("job_role"))
      this.db.exec(
        "ALTER TABLE users ADD COLUMN job_role TEXT NOT NULL DEFAULT ''",
      );
    if (!userCols.has("company"))
      this.db.exec(
        "ALTER TABLE users ADD COLUMN company TEXT NOT NULL DEFAULT ''",
      );
    if (!userCols.has("onboarding_completed_at"))
      this.db.exec(
        "ALTER TABLE users ADD COLUMN onboarding_completed_at INTEGER NOT NULL DEFAULT 0",
      );
  }

  close() {
    this.db.close();
  }

  transaction(fn) {
    if (this.db.isTransaction) return fn();
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const out = fn();
      this.db.exec("COMMIT");
      return out;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  hmacOtp(addr, code) {
    return createHmac("sha256", this.key)
      .update(`${addr}:${String(code).trim()}`)
      .digest();
  }

  hydrateUser(row) {
    if (!row) return null;
    const providers = this.db
      .prepare(
        "SELECT provider FROM user_identities WHERE user_id=? ORDER BY created_at",
      )
      .all(row.id)
      .map((r) => r.provider);
    return {
      id: row.id,
      email: row.email || "",
      name: row.name || "",
      avatarUrl: row.avatar_url || "",
      jobRole: row.job_role || "",
      company: row.company || "",
      onboardingCompleted: Boolean(row.onboarding_completed_at),
      role: row.role || "user",
      providers: [...new Set(providers)],
      createdAt: row.created_at,
      lastLoginAt: row.last_login_at,
    };
  }

  getUser(id) {
    const row = this.db.prepare("SELECT * FROM users WHERE id=?").get(id);
    return this.hydrateUser(row);
  }

  listUsers() {
    return this.db
      .prepare("SELECT * FROM users ORDER BY created_at ASC")
      .all()
      .map((r) => this.hydrateUser(r));
  }

  updateProfile(
    userId,
    { name, jobRole, company, completeOnboarding = true } = {},
    now = Date.now(),
  ) {
    const cleanName = String(name || "")
      .trim()
      .slice(0, 120);
    const cleanRole = String(jobRole || "")
      .trim()
      .slice(0, 80);
    const cleanCompany = String(company || "")
      .trim()
      .slice(0, 120);
    if (completeOnboarding) {
      requireValue(
        cleanName.length >= 2,
        "Укажите ваше ФИО (минимум 2 символа)",
      );
      requireValue(
        cleanRole.length >= 2,
        "Выберите или укажите вашу роль (кто вы)",
      );
    }
    const completedAt =
      completeOnboarding || (cleanName && cleanRole) ? now : 0;
    this.db
      .prepare(
        `UPDATE users SET
          name=?,
          job_role=?,
          company=?,
          onboarding_completed_at=CASE WHEN onboarding_completed_at>0 THEN onboarding_completed_at ELSE ? END
         WHERE id=?`,
      )
      .run(cleanName, cleanRole, cleanCompany, completedAt, userId);
    return this.getUser(userId);
  }

  findOrCreateUser(
    {
      provider,
      providerUserId,
      email: rawEmail = "",
      name = "",
      avatarUrl = "",
    },
    now = Date.now(),
  ) {
    requireValue(
      ["email", "yandex", "vk", "admin"].includes(provider),
      "Неизвестный провайдер авторизации",
    );
    const cleanProviderId = String(providerUserId || "")
      .trim()
      .slice(0, 200);
    requireValue(cleanProviderId, "Некорректный идентификатор пользователя");

    let cleanEmail = "";
    if (rawEmail) {
      try {
        cleanEmail = normalizeEmail(rawEmail);
      } catch {
        cleanEmail = "";
      }
    }
    const cleanName = String(name || "")
      .trim()
      .slice(0, 120);
    const cleanAvatar = /^https:\/\//i.test(String(avatarUrl || ""))
      ? String(avatarUrl).slice(0, 500)
      : "";

    return this.transaction(() => {
      const existingIdentity = this.db
        .prepare(
          "SELECT user_id FROM user_identities WHERE provider=? AND provider_user_id=?",
        )
        .get(provider, cleanProviderId);

      let userId = existingIdentity?.user_id || "";
      if (!userId && cleanEmail) {
        const byEmail = this.db
          .prepare("SELECT id FROM users WHERE email=?")
          .get(cleanEmail);
        if (byEmail) userId = byEmail.id;
      }

      if (!userId) {
        userId = randomUUID();
        this.db
          .prepare(
            "INSERT INTO users(id, email, name, avatar_url, role, created_at, last_login_at) VALUES(?,?,?,?,?,?,?)",
          )
          .run(
            userId,
            cleanEmail || null,
            cleanName,
            cleanAvatar,
            provider === "admin" ? "admin" : "user",
            now,
            now,
          );
      } else {
        this.db
          .prepare(
            `UPDATE users SET
              last_login_at=?,
              email=CASE WHEN (email IS NULL OR email='') AND ? != '' THEN ? ELSE email END,
              name=CASE WHEN name='' AND ? != '' THEN ? ELSE name END,
              avatar_url=CASE WHEN avatar_url='' AND ? != '' THEN ? ELSE avatar_url END
             WHERE id=?`,
          )
          .run(
            now,
            cleanEmail,
            cleanEmail,
            cleanName,
            cleanName,
            cleanAvatar,
            cleanAvatar,
            userId,
          );
      }

      if (!existingIdentity) {
        this.db
          .prepare(
            "INSERT OR IGNORE INTO user_identities(id, user_id, provider, provider_user_id, email, created_at) VALUES(?,?,?,?,?,?)",
          )
          .run(
            randomUUID(),
            userId,
            provider,
            cleanProviderId,
            cleanEmail,
            now,
          );
      }

      return this.getUser(userId);
    });
  }

  createSession(userId, { ip = "", userAgent = "" } = {}, now = Date.now()) {
    const token = randomBytes(32).toString("hex");
    const expiresAt = now + SESSION_TTL_MS;
    this.db
      .prepare(
        "INSERT INTO sessions(token_hash, user_id, created_at, expires_at, ip, user_agent) VALUES(?,?,?,?,?,?)",
      )
      .run(
        sha256(token),
        userId,
        now,
        expiresAt,
        String(ip || "").slice(0, 64),
        String(userAgent || "").slice(0, 200),
      );
    return { token, expiresAt };
  }

  getSession(token, now = Date.now()) {
    if (!token || !/^[a-f0-9]{64}$/.test(token)) return null;
    const row = this.db
      .prepare("SELECT * FROM sessions WHERE token_hash=?")
      .get(sha256(token));
    if (!row) return null;
    if (row.expires_at <= now) {
      this.db
        .prepare("DELETE FROM sessions WHERE token_hash=?")
        .run(row.token_hash);
      return null;
    }
    const user = this.getUser(row.user_id);
    if (!user) return null;
    return { user, userId: user.id, expiresAt: row.expires_at };
  }

  deleteSession(token) {
    if (!token) return;
    this.db
      .prepare("DELETE FROM sessions WHERE token_hash=?")
      .run(sha256(token));
  }

  issueEmailOtp(rawEmail, now = Date.now()) {
    const addr = normalizeEmail(rawEmail);
    return this.transaction(() => {
      const latest = this.db
        .prepare(
          "SELECT created_at FROM email_otp_codes WHERE email=? ORDER BY created_at DESC LIMIT 1",
        )
        .get(addr);
      if (latest && now - latest.created_at < OTP_COOLDOWN_MS) {
        const waitSec = Math.ceil(
          (OTP_COOLDOWN_MS - (now - latest.created_at)) / 1000,
        );
        throw Object.assign(
          new Error(`Подождите ${waitSec} сек. перед повторной отправкой кода`),
          { status: 429, retryAfter: waitSec },
        );
      }
      // Invalidate any previous unused codes for this email
      this.db
        .prepare(
          "UPDATE email_otp_codes SET consumed_at=? WHERE email=? AND consumed_at=0",
        )
        .run(now, addr);
      const code = String(randomInt(100000, 1000000));
      const hashHex = this.hmacOtp(addr, code).toString("hex");
      const id = randomUUID();
      this.db
        .prepare(
          "INSERT INTO email_otp_codes(id, email, code_hash, attempts, max_attempts, created_at, expires_at, consumed_at) VALUES(?,?,?,0,?,?,?,0)",
        )
        .run(id, addr, hashHex, OTP_MAX_ATTEMPTS, now, now + OTP_TTL_MS);
      return {
        id,
        email: addr,
        code,
        expiresAt: now + OTP_TTL_MS,
        cooldownSeconds: Math.round(OTP_COOLDOWN_MS / 1000),
      };
    });
  }

  verifyEmailOtp(rawEmail, rawCode, now = Date.now()) {
    const addr = normalizeEmail(rawEmail);
    const code = String(rawCode || "").trim();
    requireValue(/^\d{6}$/.test(code), "Введите 6-значный код из письма");

    return this.transaction(() => {
      const row = this.db
        .prepare(
          "SELECT * FROM email_otp_codes WHERE email=? AND consumed_at=0 ORDER BY created_at DESC LIMIT 1",
        )
        .get(addr);
      if (!row || row.expires_at <= now) {
        throw Object.assign(
          new Error("Код устарел или не найден. Запросите новый код."),
          { status: 401 },
        );
      }
      if (row.attempts >= row.max_attempts) {
        throw Object.assign(
          new Error("Превышено число попыток. Запросите новый код."),
          { status: 429 },
        );
      }
      const expected = Buffer.from(row.code_hash, "hex");
      const actual = this.hmacOtp(addr, code);
      if (
        expected.length !== actual.length ||
        !timingSafeEqual(expected, actual)
      ) {
        this.db
          .prepare("UPDATE email_otp_codes SET attempts=attempts+1 WHERE id=?")
          .run(row.id);
        throw Object.assign(new Error("Неверный код подтверждения"), {
          status: 401,
        });
      }
      this.db
        .prepare("UPDATE email_otp_codes SET consumed_at=? WHERE id=?")
        .run(now, row.id);
      return this.findOrCreateUser(
        {
          provider: "email",
          providerUserId: addr,
          email: addr,
        },
        now,
      );
    });
  }

  createOAuthState(
    provider,
    { codeVerifier = "", nextPath = "/" } = {},
    now = Date.now(),
  ) {
    const state = randomBytes(24).toString("hex");
    const safeNext =
      typeof nextPath === "string" &&
      nextPath.startsWith("/") &&
      !nextPath.startsWith("//")
        ? nextPath.slice(0, 200)
        : "/";
    this.db.prepare("DELETE FROM oauth_states WHERE expires_at <= ?").run(now);
    this.db
      .prepare(
        "INSERT INTO oauth_states(state, provider, code_verifier, next_path, created_at, expires_at) VALUES(?,?,?,?,?,?)",
      )
      .run(
        state,
        provider,
        String(codeVerifier || "").slice(0, 200),
        safeNext,
        now,
        now + OAUTH_STATE_TTL_MS,
      );
    return state;
  }

  consumeOAuthState(provider, state, now = Date.now()) {
    if (!state || !/^[a-f0-9]{48}$/.test(state)) return null;
    return this.transaction(() => {
      const row = this.db
        .prepare("SELECT * FROM oauth_states WHERE state=? AND provider=?")
        .get(state, provider);
      if (!row) return null;
      this.db.prepare("DELETE FROM oauth_states WHERE state=?").run(state);
      if (row.expires_at <= now) return null;
      return {
        provider: row.provider,
        codeVerifier: row.code_verifier,
        nextPath: row.next_path,
      };
    });
  }

  registerRoute(kind, token, userId, now = Date.now()) {
    if (!kind || !token || !userId) return;
    this.db
      .prepare(
        "INSERT OR REPLACE INTO token_routes(kind, token, user_id, created_at) VALUES(?,?,?,?)",
      )
      .run(kind, String(token), userId, now);
  }

  resolveRoute(kind, token) {
    if (!kind || !token) return "";
    const row = this.db
      .prepare("SELECT user_id FROM token_routes WHERE kind=? AND token=?")
      .get(kind, String(token));
    return row?.user_id || "";
  }

  prune(now = Date.now()) {
    this.db.prepare("DELETE FROM sessions WHERE expires_at <= ?").run(now);
    this.db.prepare("DELETE FROM oauth_states WHERE expires_at <= ?").run(now);
    this.db
      .prepare("DELETE FROM email_otp_codes WHERE expires_at <= ?")
      .run(now - 3600000);
  }
}

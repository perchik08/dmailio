export function mailboxDetails(store) {
  return store.db
    .prepare(
      `SELECT m.id,m.email,json_extract(m.config,'$.enabled') enabled,m.verified,m.last_sync lastSyncAt,m.error lastError,p.manual_paused manualPaused,coalesce(p.manual_pause_rev,0) manualPauseRev,p.blocked,p.reason,p.paused_until pausedUntil FROM mailboxes m LEFT JOIN mailbox_dispatch_policy p ON p.mailbox_id=m.id ORDER BY m.email`,
    )
    .all()
    .map(({ reason, ...m }) => ({
      ...m,
      manualPaused: Boolean(m.manualPaused),
      enabled: Boolean(m.enabled),
      verified: Boolean(m.verified),
      blocked: Boolean(m.blocked),
      blockedReason: m.blocked ? reason : "",
      pausedUntil: m.pausedUntil || 0,
    }));
}
export function systemHealth(store, worker, privateView, strict, send) {
  let list;
  try {
    store.db.prepare("SELECT 1").get();
    list = mailboxDetails(store);
  } catch {
    return send({ ok: false, status: "error", db: { ok: false } }, 503);
  }
  const state = worker?.health?.();
  const monitor = state
    ? {
        running: state.running,
        lastTickAt: state.lastTickAt,
        lastSuccessAt: state.lastSuccessAt,
        lastDurationMs: state.lastDurationMs,
        lastError: state.lastError ? "Ошибка обработки очереди" : null,
        lastErrorAt: state.lastErrorAt,
        consecutiveErrors: state.consecutiveErrors,
        stale: state.stale,
      }
    : null;
  const degraded =
    monitor?.running === false ||
    monitor?.stale ||
    monitor?.consecutiveErrors >= 3;
  const now = Date.now();
  const mailboxes = { total: list.length, active: 0, blocked: 0, paused: 0 };
  for (const m of list) {
    if (m.blocked) mailboxes.blocked++;
    if (m.manualPaused || m.pausedUntil > now) mailboxes.paused++;
    else if (!m.blocked && m.enabled && m.verified) mailboxes.active++;
  }
  return send(
    {
      ok: true,
      status: degraded ? "degraded" : "ok",
      uptimeSec: Math.floor(process.uptime()),
      db: { ok: true },
      worker: monitor,
      mailboxes,
      ...(privateView ? { mailboxesList: list } : {}),
    },
    strict && degraded ? 503 : 200,
  );
}

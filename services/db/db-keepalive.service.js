'use strict';

const DEFAULT_KEEPALIVE_INTERVAL_HOURS = 72; // Every 3 days (strictly under 7 days, not daily)
const MIN_KEEPALIVE_INTERVAL_HOURS = 25;
const MAX_KEEPALIVE_INTERVAL_HOURS = 144; // 6 days max so 7-day Supabase pause is never reached

/**
 * Periodically executes a lightweight real-table query against PostgreSQL (and optional
 * Supabase PostgREST read when configured) under 7 days so free-tier DBs do not auto-pause.
 */
function createDbKeepAliveService({
  pool,
  supabaseUrl = null,
  supabaseApiKey = null,
  fetchImpl = globalThis.fetch,
  intervalHours = DEFAULT_KEEPALIVE_INTERVAL_HOURS,
  intervalMs = null,
  enabled = true,
  logger = null,
} = {}) {
  const effectiveIntervalMs = Number.isFinite(intervalMs) && intervalMs > 0
    ? Math.trunc(intervalMs)
    : intervalHours * 60 * 60 * 1000;

  let timer = null;
  let inFlight = false;
  let pingCount = 0;
  let lastPingAt = null;
  let lastError = null;

  async function ping() {
    if (!enabled || inFlight) {
      return { ok: false, skipped: true };
    }
    if (!pool || typeof pool.query !== 'function') {
      return { ok: false, skipped: true };
    }

    inFlight = true;
    const startedAt = Date.now();
    let pgOk = false;
    let restPinged = false;
    let restOk = null;

    try {
      await pool.query('SELECT code FROM plans LIMIT 1');
      pgOk = true;

      if (supabaseUrl && supabaseApiKey && typeof fetchImpl === 'function') {
        restPinged = true;
        const endpoint = `${supabaseUrl.replace(/\/+$/, '')}/rest/v1/plans?select=code&limit=1`;
        const res = await fetchImpl(endpoint, {
          method: 'GET',
          headers: {
            apikey: supabaseApiKey,
            Authorization: `Bearer ${supabaseApiKey}`,
            'Cache-Control': 'no-store',
          },
          signal: typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function'
            ? AbortSignal.timeout(10_000)
            : undefined,
        });
        restOk = Boolean(res && res.ok);
      }

      pingCount += 1;
      lastPingAt = new Date().toISOString();
      lastError = null;

      if (logger && typeof logger.info === 'function') {
        logger.info('Database keep-alive ping completed', {
          pingCount,
          intervalHours,
          durationMs: Date.now() - startedAt,
          pgOk,
          restPinged,
          restOk,
        });
      }

      return { ok: true, pingCount, pgOk, restPinged, restOk, lastPingAt };
    } catch (err) {
      lastError = err instanceof Error ? err.message : String(err);
      if (logger && typeof logger.warn === 'function') {
        logger.warn('Database keep-alive ping failed', {
          error: lastError,
          intervalHours,
          pgOk,
          restPinged,
        });
      }
      return { ok: false, error: lastError, pgOk, restPinged };
    } finally {
      inFlight = false;
    }
  }

  function start({ pingOnStart = true } = {}) {
    if (!enabled) {
      return false;
    }
    if (timer) {
      return true;
    }

    if (pingOnStart) {
      void ping();
    }

    timer = setInterval(() => {
      void ping();
    }, effectiveIntervalMs);

    if (typeof timer.unref === 'function') {
      timer.unref();
    }

    if (logger && typeof logger.info === 'function') {
      logger.info('Database keep-alive scheduler started', {
        intervalHours,
        intervalDays: Number((intervalHours / 24).toFixed(2)),
      });
    }
    return true;
  }

  function stop() {
    if (timer) {
      clearInterval(timer);
      timer = null;
    }
  }

  function getStatus() {
    return Object.freeze({
      enabled: Boolean(enabled),
      running: Boolean(timer),
      intervalHours,
      pingCount,
      lastPingAt,
      lastError,
    });
  }

  return Object.freeze({
    ping,
    start,
    stop,
    getStatus,
  });
}

module.exports = {
  DEFAULT_KEEPALIVE_INTERVAL_HOURS,
  MIN_KEEPALIVE_INTERVAL_HOURS,
  MAX_KEEPALIVE_INTERVAL_HOURS,
  createDbKeepAliveService,
};

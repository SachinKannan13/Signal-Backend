// signal_backend/middleware/rateLimiter.js
//
// Coarse, in-memory fixed-window request limiter. NOT a substitute for a
// distributed limiter — Vercel can run many concurrent instances and each
// gets its own counter, so this bounds a single hot instance rather than
// total account-wide traffic. Purpose here is narrow: cap the worst case if
// ASPIRE_TO_SIGNAL_KEY leaks or aspire_backend loops/retries unexpectedly,
// since every accepted request drives real OpenRouter spend.
'use strict';

/**
 * @param {{ windowMs?: number, max?: number, logger: object, keyFn?: Function }} opts
 * @returns {import('express').RequestHandler}
 */
function createRateLimiter({ windowMs = 60_000, max = 120, logger, keyFn } = {}) {
  const buckets = new Map(); // key -> { count, resetAt }
  const resolveKey = keyFn ?? ((req) => req.headers['x-api-key'] || req.ip);

  // This runs BEFORE requireApiKey, so any unauthenticated request (bots,
  // scanners) creates a bucket keyed by IP. On Vercel that was self-limiting
  // — serverless instances recycle often, capping Map growth for free. On a
  // long-lived EC2 process nothing recycles it, so without eviction this
  // leaks memory for as long as the process stays up. Sweep expired buckets
  // on a fixed interval; unref() so the timer never keeps the process alive
  // on its own and shutdown isn't blocked waiting on it.
  const sweepIntervalMs = Math.max(windowMs, 60_000);
  const sweep = setInterval(() => {
    const now = Date.now();
    for (const [key, bucket] of buckets) {
      if (bucket.resetAt <= now) buckets.delete(key);
    }
  }, sweepIntervalMs);
  sweep.unref();

  return function rateLimiter(req, res, next) {
    const key = resolveKey(req) || 'unknown';
    const now = Date.now();

    let bucket = buckets.get(key);
    if (!bucket || bucket.resetAt <= now) {
      bucket = { count: 0, resetAt: now + windowMs };
      buckets.set(key, bucket);
    }
    bucket.count += 1;

    if (bucket.count > max) {
      const retryAfterSec = Math.ceil((bucket.resetAt - now) / 1000);
      res.setHeader('Retry-After', String(retryAfterSec));
      logger.warn('Rate limit exceeded on /api/signal', {
        correlationId: req.correlationId, key, count: bucket.count, max,
      });
      return res.status(429).json({ error: 'Too many requests' });
    }

    next();
  };
}

module.exports = { createRateLimiter };

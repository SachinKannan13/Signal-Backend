// signal_backend/routes/health.js
'use strict';

const express = require('express');

/**
 * createHealthRouter
 *
 * Shallow check (default): mysqlPool.isEnabled() — cheap, no network call,
 * confirms DB credentials are configured. Always returning 200 regardless of
 * real status (the previous behavior) meant an uptime monitor could never
 * detect the most common failure mode (wrong DB creds, wrong OpenRouter key)
 * — the service would look healthy while every real request 500s.
 *
 * Deep check (`GET /health?deep=true`): also pings aiProvider.isHealthy() and
 * recommendationProvider.isHealthy() — a REAL OpenRouter call each. Kept
 * opt-in rather than default so a frequent automated poller (Vercel/uptime
 * monitor hitting this every 30-60s) doesn't silently rack up OpenRouter
 * spend on every tick; a human debugging a deploy can request it explicitly.
 *
 * @param {{ aiProvider: object, recommendationProvider: object, mysqlPool: object }} deps
 */
function createHealthRouter({ aiProvider, recommendationProvider, mysqlPool }) {
  const router = express.Router();

  router.get('/', async (req, res) => {
    const deep = req.query.deep === 'true' || req.query.deep === '1';
    const mysqlConfigured = mysqlPool.isEnabled();

    const checks = { mysql: mysqlConfigured };
    if (deep) {
      const [aiHealthy, recHealthy] = await Promise.all([
        aiProvider.isHealthy(),
        recommendationProvider.isHealthy(),
      ]);
      checks.aiProvider = aiHealthy;
      checks.recommendationProvider = recHealthy;
    }

    const healthy = Object.values(checks).every(Boolean);

    res.status(healthy ? 200 : 503).json({
      status: healthy ? 'ok' : 'degraded',
      service: 'aspire-habit-evaluator-signal-backend',
      aiProvider: aiProvider.getName(),
      recommendationProvider: recommendationProvider.getName(),
      checks: deep
        ? checks
        : {
            ...checks,
            aiProvider: 'unknown (pass ?deep=true for a live check)',
            recommendationProvider: 'unknown (pass ?deep=true for a live check)',
          },
    });
  });

  return router;
}

module.exports = { createHealthRouter };

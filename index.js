// signal_backend/index.js
//
// Standalone signal-driven feedback + recommendation service. Deployed to
// Vercel as a serverless function (see api/index.js + vercel.json) and also
// runnable locally as a long-lived process (`npm run dev` / `npm start`).
// It reuses the main backend's evaluation engine unmodified (domain,
// services, providers, pipeline stages) via its own vendored copy under
// engine/ — see factory/SignalBackendFactory.js and engine/ itself for why.
//
// What's new here: POST /api/signal — see services/SignalProcessor.js and
// README.md for the full flow.
'use strict';

const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '.env') });

const crypto = require('crypto');
const express = require('express');
const cors = require('cors');

const { createSignalBackend } = require('./factory/SignalBackendFactory');
const { createSignalRouter, requireApiKey } = require('./routes/signal');
const { createRecommendationRouter } = require('./routes/recommendation');
const { createHealthRouter } = require('./routes/health');
const { createRateLimiter } = require('./middleware/rateLimiter');
const { SignalProcessor } = require('./services/SignalProcessor');

let cachedApp = null;
let cachedBootstrap = null;
let processHandlersRegistered = false;

function registerProcessHandlers(logger) {
  if (processHandlersRegistered) return;
  processHandlersRegistered = true;

  process.on('unhandledRejection', (error) => {
    logger.error('Unhandled rejection in signal backend', error instanceof Error ? error : new Error(String(error)));
  });

  process.on('uncaughtException', (error) => {
    logger.error('Uncaught exception in signal backend — exiting', error);
    process.exit(1);
  });
}

function createApp() {
  if (cachedApp) {
    return cachedApp;
  }

  // ASPIRE_TO_SIGNAL_KEY is the ONLY thing standing between the internet and
  // /api/signal (which triggers real OpenRouter spend and reads production
  // user/task data). Unlike the OPENROUTER_* vars, it isn't part of the shared
  // AppConfig (see comment below), so nothing else in the codebase enforces
  // its presence — a missing header compared against a missing env var
  // (undefined !== undefined → false) would otherwise let every request
  // through. Fail loudly and immediately instead, mirroring how AppConfig's
  // requireString() treats OPENROUTER_API_KEY.
  if (!process.env.ASPIRE_TO_SIGNAL_KEY || !process.env.ASPIRE_TO_SIGNAL_KEY.trim()) {
    throw new Error(
      'ASPIRE_TO_SIGNAL_KEY is not set — refusing to boot with an unauthenticated /api/signal endpoint. ' +
      'Set it in .env (local) or the Vercel dashboard (production).'
    );
  }

  const {
    pipeline, aiProvider, recommendationProvider, mysqlPool,
    userTaskLookupRepository, feedbackRepository, aiContextRepository,
    config, logger,
  } = createSignalBackend();

  // Callback config — new env vars, not part of the shared AppConfig (that
  // file is vendored engine code shared conceptually with backend/; these are
  // signal_backend-specific to the aspire integration). See README / .env.example.
  const callbackUrl = process.env.ASPIRE_CALLBACK_URL || '';
  const callbackApiKey = process.env.SIGNAL_TO_ASPIRE_KEY || '';

  const signalProcessor = new SignalProcessor({
    pipeline,
    userTaskLookupRepository,
    feedbackRepository,
    aiContextRepository,
    logger,
    callbackUrl,
    callbackApiKey,
  });

  const app = express();

  // Tracks Gen 2 (recommendation) jobs currently running in the background
  // (see routes/signal.js), so a SIGTERM/SIGINT shutdown can drain them
  // before the process exits instead of silently dropping whatever was
  // mid-flight — see the shutdown() handler below.
  app.locals.inFlightJobs = new Set();

  // Cold-start tracking. On Vercel, a fresh function invocation (no warm
  // instance available) pays real extra latency before your own code even
  // runs — without this flag, a slow cold-start request and a slow model
  // call are indistinguishable in the logs, and P95 becomes unreadable.
  // Flipped to false by routes/signal.js after the first successful response
  // on this instance; stays true for every request until then.
  const BOOT_AT = Date.now();
  app.locals.coldStart = true;
  app.locals.bootAt = BOOT_AT;

  app.use(cors({
    origin: true,
    methods: ['GET', 'POST', 'OPTIONS'],
  }));
  app.use(express.json());

  // Correlation id — generated before auth/lookups run so even a 401/400/404
  // (which never reach SignalProcessor's locally-generated feedbackId) can be
  // traced end-to-end in the logs. Echoed back on the response so aspire_backend
  // can log the same id on its side.
  app.use((req, res, next) => {
    req.correlationId = req.headers['x-correlation-id'] || crypto.randomUUID();
    res.setHeader('x-correlation-id', req.correlationId);
    next();
  });

  app.use('/health', createHealthRouter({ aiProvider, recommendationProvider, mysqlPool }));

  // Coarse, best-effort request quota in front of /api/signal — protects
  // against a leaked/misused ASPIRE_TO_SIGNAL_KEY driving unbounded OpenRouter
  // spend. In-memory per-instance only (Vercel can run many concurrent
  // instances, each with its own counter) — a real backstop needs a shared
  // store, but this bounds the damage from a single hot instance today.
  const signalRateLimiter = createRateLimiter({
    windowMs: Number(process.env.RATE_LIMIT_WINDOW_MS) || 60_000,
    max: Number(process.env.RATE_LIMIT_MAX_REQUESTS) || 120,
    logger: logger,
  });

  // Auth — /api/signal is a networked call between two production services
  // now, not an open local-dev endpoint. requireApiKey checks x-api-key
  // against ASPIRE_TO_SIGNAL_KEY (constant-time compare).
  app.use(
    '/api/signal',
    signalRateLimiter,
    requireApiKey(logger),
    createSignalRouter({ signalProcessor, logger })
  );

  // P4 — re-run Gen 2 for an update whose recommendation is missing/failed. Same auth + quota
  // as /api/signal (ASPIRE_TO_SIGNAL_KEY, constant-time compare).
  app.use(
    '/api/recommendation',
    signalRateLimiter,
    requireApiKey(logger),
    createRecommendationRouter({ signalProcessor, logger })
  );

  app.use((error, req, res, next) => { // eslint-disable-line no-unused-vars
    logger.error(`Unexpected error on ${req.method} ${req.url}`, error, { method: req.method, url: req.url });
    res.status(500).json({ error: error.message || 'Internal server error' });
  });

  // Startup check (async — never blocks boot). mysqlPool is used ONLY for the
  // read-only users/customers/tasks/taskUpdateFeedbacks lookups — signal_backend
  // owns no tables and performs no writes.
  mysqlPool.healthCheck().catch(() => {});

  if (!callbackUrl || !callbackApiKey) {
    logger.warn(
      'ASPIRE_CALLBACK_URL / SIGNAL_TO_ASPIRE_KEY not set — Gen 2 recommendations will fail to deliver ' +
      'until these are configured.'
    );
  }

  registerProcessHandlers(logger);

  cachedBootstrap = { config, logger };
  cachedApp = app;
  return app;
}

// Vercel invokes this module per-request via api/index.js and never calls
// app.listen() itself — Vercel functions aren't long-lived processes. Only
// start a real listener (and register process-exit signal handlers, which
// only make sense for a long-lived process) when this file is run directly
// (local dev / a traditional Node host).
if (require.main === module) {
  const app = createApp();
  const { config, logger } = cachedBootstrap;

  const server = app.listen(config.PORT, () => {
    logger.info('Signal backend started', { port: config.PORT });
  });

  // Grace period for shutdown: stop accepting new connections, then let any
  // Gen 2 recommendation jobs already in flight finish and deliver their
  // callback before exiting. Without this, every deploy/restart silently
  // drops whatever recommendation was mid-flight (see routes/signal.js —
  // there is no persisted "pending" job to resume, no pull/GET fallback).
  // Must stay comfortably under whatever SIGKILL grace period the process
  // manager enforces (systemd default 90s; set TimeoutStopSec >= 35s to be
  // safe — see DEPLOY_AWS_EC2.md).
  const SHUTDOWN_DRAIN_MS = 25_000;

  function shutdown(signal) {
    logger.info(`Received ${signal} — shutting down signal backend`);

    const forceExit = setTimeout(() => {
      logger.warn(
        `Shutdown grace period (${SHUTDOWN_DRAIN_MS}ms) elapsed with jobs still in flight — forcing exit`,
        { inFlightJobs: app.locals.inFlightJobs.size }
      );
      process.exit(1);
    }, SHUTDOWN_DRAIN_MS);
    forceExit.unref();

    server.close(async () => {
      const inFlight = app.locals.inFlightJobs;
      if (inFlight.size > 0) {
        logger.info(`Draining ${inFlight.size} in-flight background job(s) before exit`);
        await Promise.allSettled([...inFlight]);
      }
      clearTimeout(forceExit);
      process.exit(0);
    });
  }
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
}

module.exports = { createApp };

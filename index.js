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

const express = require('express');
const cors = require('cors');

const { createSignalBackend } = require('./factory/SignalBackendFactory');
const { createSignalRouter, requireApiKey } = require('./routes/signal');
const { createHealthRouter } = require('./routes/health');
const { SignalProcessor } = require('./services/SignalProcessor');

const {
  pipeline, aiProvider, recommendationProvider, mysqlPool,
  userTaskLookupRepository, feedbackRepository,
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
  logger,
  callbackUrl,
  callbackApiKey,
});

const app = express();

app.use(cors({
  origin: true,
  methods: ['GET', 'POST', 'OPTIONS'],
}));
app.use(express.json());

app.use('/health', createHealthRouter({ aiProvider, recommendationProvider }));

// Auth — /api/signal is a networked call between two production services
// now, not an open local-dev endpoint. requireApiKey checks x-api-key
// against ASPIRE_TO_SIGNAL_KEY.
app.use('/api/signal', requireApiKey, createSignalRouter({ signalProcessor, logger }));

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

process.on('unhandledRejection', (error) => {
  logger.error('Unhandled rejection in signal backend', error instanceof Error ? error : new Error(String(error)));
});

process.on('uncaughtException', (error) => {
  logger.error('Uncaught exception in signal backend — exiting', error);
  process.exit(1);
});

// Vercel invokes this module per-request via api/index.js and never calls
// app.listen() itself — Vercel functions aren't long-lived processes. Only
// start a real listener (and register process-exit signal handlers, which
// only make sense for a long-lived process) when this file is run directly
// (local dev / a traditional Node host).
if (require.main === module) {
  const server = app.listen(config.PORT, () => {
    logger.info('Signal backend started', { port: config.PORT });
  });

  function shutdown(signal) {
    logger.info(`Received ${signal} — shutting down signal backend`);
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(1), 10_000).unref();
  }
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
}

module.exports = { app };

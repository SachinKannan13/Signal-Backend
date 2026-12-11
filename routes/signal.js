// signal_backend/routes/signal.js
//
// POST /api/signal — the main app (aspire_backend) calls this once per
// participant update.
'use strict';

const crypto = require('crypto');
const express = require('express');
const { waitUntil } = require('@vercel/functions');
const { ValidationError } = require('../engine/errors');
const { NotFoundError } = require('../services/SignalProcessor');
const { buildDetails } = require('../services/details');

/**
 * Constant-time string comparison — a plain `!==` on a shared secret leaks
 * timing information proportional to the matching prefix length. Both
 * ASPIRE_TO_SIGNAL_KEY (this side) and the header value are attacker-timeable
 * over the network, so compare via crypto.timingSafeEqual instead. Buffers of
 * different lengths are rejected up front (timingSafeEqual throws on a length
 * mismatch rather than returning false).
 */
function safeCompare(a, b) {
  const bufA = Buffer.from(String(a));
  const bufB = Buffer.from(String(b));
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

/**
 * requireApiKey — shared-secret auth for the inbound call from aspire_backend.
 * `/api/signal` is a networked call between two production services now, not
 * an open local-dev endpoint. index.js already refuses to boot if
 * ASPIRE_TO_SIGNAL_KEY is unset, so `expected` here is guaranteed non-empty.
 *
 * @param {object} logger - injected so unauthorized attempts are traceable
 *   via the request's correlation id.
 */
function requireApiKey(logger) {
  return function requireApiKeyMiddleware(req, res, next) {
    const provided = req.headers['x-api-key'];
    const expected = process.env.ASPIRE_TO_SIGNAL_KEY;

    if (typeof provided !== 'string' || !safeCompare(provided, expected)) {
      logger.warn('Rejected request — missing or invalid x-api-key', {
        path: req.baseUrl || req.originalUrl,
        correlationId: req.correlationId,
      });
      return res.status(401).json({ error: 'Unauthorized' });
    }
    next();
  };
}

/**
 * createSignalRouter
 *
 * POST /api/signal  { userId, taskId, textUpdate, programId?, taskUploadId? }
 *   (programId / taskUploadId are optional; an old caller without them works unchanged.
 *    taskUploadId is echoed back in the response and in the Gen 2 callback.)
 *   1. Resolves user/task/updateCount (concurrent lookups).
 *   2. Runs Generation 1 (feedback) synchronously and responds ~2-3s later.
 *   3. Kicks off Generation 2 (recommendation) in the background. On this
 *      persistent Node process the event loop keeps the promise alive on its
 *      own — nothing freezes the process after a response goes out, unlike
 *      Vercel's serverless functions — see services/SignalProcessor.js. This
 *      never blocks or delays the HTTP response and never surfaces failures
 *      over HTTP; the result is delivered later via the aspire callback.
 *      NOTE: an in-flight Gen 2 job is still lost if the process exits
 *      (deploy restart, crash, `pm2 reload`) before it finishes — there is
 *      no persisted "pending" job to resume. Fine for occasional restarts at
 *      low volume; if that loss rate ever matters, move Gen 2 to a queue
 *      (see DEPLOY_AWS_EC2.md).
 *
 * @param {{ signalProcessor: import('../services/SignalProcessor').SignalProcessor, logger: object }} deps
 */
function createSignalRouter({ signalProcessor, logger }) {
  const router = express.Router();

  router.post('/', async (req, res) => {
    const { userId, taskId, textUpdate, programId } = req.body ?? {};
    // Optional (aspire contract, services/aiFeedback/ARCHITECTURE.md). Echoed back as-is; anything that is not a
    // number/string identifier is ignored rather than rejected.
    const rawUploadId = req.body?.taskUploadId;
    const taskUploadId = (typeof rawUploadId === 'number' && Number.isFinite(rawUploadId))
      || (typeof rawUploadId === 'string' && rawUploadId.trim() !== '')
      ? rawUploadId : null;
    const { correlationId } = req;

    if (userId === undefined || userId === null
      || taskId === undefined || taskId === null
      || typeof textUpdate !== 'string') {
      logger.warn('Rejected /api/signal request — missing required field', { correlationId, userId, taskId });
      return res.status(400).json({ error: 'userId, taskId, and textUpdate are required' });
    }

    let outcome;
    try {
      outcome = await signalProcessor.processSignal({ userId, taskId, textUpdate, programId, taskUploadId });
    } catch (error) {
      if (error instanceof NotFoundError) {
        return res.status(404).json({ error: error.message });
      }
      if (error instanceof ValidationError) {
        return res.status(400).json({ error: error.message });
      }
      logger.error('Unexpected error processing signal', error, { correlationId, userId, taskId });
      return res.status(500).json({ error: 'Internal server error' });
    }

    const { feedbackId, updateCount, gen1, timings } = outcome;

    if (timings) {
      // Server-Timing is parsed natively by browsers/most APM tools — the
      // right format for "which segment of this request took the time"
      // without pulling in a tracing dependency. phases = sequential view
      // (dbPhase, gen1Pipeline, total); branches = true concurrent duration
      // of each of A/B/C, which phases' deltas can't represent correctly.
      res.setHeader('Server-Timing',
        Object.entries(timings.phases).map(([name, dur]) => `${name};dur=${dur}`).join(', ')
      );
      logger.info('Gen 1 timing', {
        correlationId,
        coldStart: req.app.locals.coldStart,
        msSinceBoot: Date.now() - (req.app.locals.bootAt ?? Date.now()),
        branches: timings.branches,
        phases: timings.phases,
        evaluator: {
          requestMs: gen1.rawEvaluation?.requestMs ?? null,
          servedBy: gen1.rawEvaluation?.servedBy ?? null,
          cachedTokens: gen1.rawEvaluation?.cachedTokens ?? 0,
          promptTokens: gen1.rawEvaluation?.promptTokens ?? null,
        },
      });
      // First request on a warm instance has reported timing — flip so the
      // NEXT request (still on this same warm instance) isn't mislabeled.
      req.app.locals.coldStart = false;
    }

    res.status(201).json({
      feedbackId,
      userId,
      taskId,
      updateCount,
      feedback: gen1.feedback,
      scores: {
        uvs: gen1.uvs,
        eqs: gen1.eqs,
        score: gen1.score,
        validityLabel: gen1.validityLabel,
        qualityLabel: gen1.qualityLabel,
      },
      reflectedPrevFeedback: gen1.reflectedPrevFeedback,
      recommendationStatus: 'pending',
      // NEW optional fields (aspire contract, services/aiFeedback/ARCHITECTURE.md) — old consumers ignore them.
      evaluationFailed: Boolean(gen1.evaluationFailed),
      taskUploadId,
      details: buildDetails(gen1),
    });

    // GEN 2 — starts only after the response above has been sent. A long-running
    // server stays up on its own; Vercel is covered by waitUntil below. Never throws (see
    // SignalProcessor#runBackgroundRecommendation). Tracked in
    // app.locals.inFlightJobs so a SIGTERM shutdown (index.js) can drain it
    // instead of dropping it mid-flight.
    const inFlightJobs = req.app.locals.inFlightJobs;
    const job = signalProcessor.runBackgroundRecommendation(outcome)
      .catch((error) => {
        logger.error('runBackgroundRecommendation rejected unexpectedly', error, { correlationId, feedbackId });
      })
      .finally(() => inFlightJobs?.delete(job));
    inFlightJobs?.add(job);
    // On Vercel the function can be frozen once the response is sent; waitUntil keeps it
    // alive until the job ends. Elsewhere it does nothing.
    waitUntil(job);
  });

  return router;
}

module.exports = { createSignalRouter, requireApiKey, safeCompare };

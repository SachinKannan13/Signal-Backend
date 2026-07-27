// signal_backend/routes/signal.js
//
// POST /api/signal — the main app (aspire_backend) calls this once per
// participant update.
'use strict';

const express = require('express');
const { waitUntil } = require('@vercel/functions');
const { ValidationError } = require('../engine/errors');
const { NotFoundError } = require('../services/SignalProcessor');

/**
 * requireApiKey — shared-secret auth for the inbound call from aspire_backend.
 * `/api/signal` is a networked call between two production services now, not
 * an open local-dev endpoint.
 */
function requireApiKey(req, res, next) {
  if (req.headers['x-api-key'] !== process.env.ASPIRE_TO_SIGNAL_KEY) {
    return res.status(401).json({ error: 'Unauthorized' });
  }
  next();
}

/**
 * createSignalRouter
 *
 * POST /api/signal  { userId, taskId, textUpdate, programId? }
 *   1. Resolves user/task/updateCount (concurrent lookups).
 *   2. Runs Generation 1 (feedback) synchronously and responds ~2-3s later.
 *   3. Kicks off Generation 2 (recommendation) in the background, kept
 *      alive via Vercel's waitUntil() so the invocation isn't frozen/torn
 *      down before it finishes — see services/SignalProcessor.js. This never
 *      blocks or delays the HTTP response and never surfaces failures over
 *      HTTP; the result is delivered later via the aspire callback.
 *
 * @param {{ signalProcessor: import('../services/SignalProcessor').SignalProcessor, logger: object }} deps
 */
function createSignalRouter({ signalProcessor, logger }) {
  const router = express.Router();

  router.post('/', express.json(), async (req, res) => {
    const { userId, taskId, textUpdate, programId } = req.body ?? {};

    if (userId === undefined || userId === null
      || taskId === undefined || taskId === null
      || typeof textUpdate !== 'string') {
      return res.status(400).json({ error: 'userId, taskId, and textUpdate are required' });
    }

    let outcome;
    try {
      outcome = await signalProcessor.processSignal({ userId, taskId, textUpdate, programId });
    } catch (error) {
      if (error instanceof NotFoundError) {
        return res.status(404).json({ error: error.message });
      }
      if (error instanceof ValidationError) {
        return res.status(400).json({ error: error.message });
      }
      logger.error('Unexpected error processing signal', error, { userId, taskId });
      return res.status(500).json({ error: 'Internal server error' });
    }

    const { feedbackId, updateCount, gen1 } = outcome;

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
    });

    // GEN 2 — starts only after the response above has been sent. Wrapped in
    // waitUntil() so the Vercel invocation stays alive until this resolves,
    // even though the response has already gone out. Never throws (see
    // SignalProcessor#runBackgroundRecommendation).
    waitUntil(
      signalProcessor.runBackgroundRecommendation(outcome).catch((error) => {
        logger.error('runBackgroundRecommendation rejected unexpectedly', error, { feedbackId });
      })
    );
  });

  return router;
}

module.exports = { createSignalRouter, requireApiKey };

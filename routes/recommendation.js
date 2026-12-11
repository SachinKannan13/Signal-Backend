// signal_backend/routes/recommendation.js
//
// POST /api/recommendation/regenerate  { taskUploadId }   (aspire contract, services/aiFeedback/ARCHITECTURE.md)
//
// Aspire asks signal to re-run Gen 2 (the recommendation) for an update whose recommendation
// is missing or failed. Signal re-reads the upload text, task, feedback row and history from
// the DB (READ-ONLY), runs Gen 2 only, and delivers the normal callback carrying taskUploadId.
//
//   202  accepted — the job runs in the background (tracked in app.locals.inFlightJobs so a
//        SIGTERM shutdown drains it, same as the Gen 2 job of /api/signal)
//   400  taskUploadId missing / not a positive integer
//   404  upload or its feedback row (or user / task) not found
//
// Idempotent: calling it twice for the same upload while a job is still running does not start
// a second job; calling it again later simply regenerates and re-delivers the callback.
// Auth (x-api-key = ASPIRE_TO_SIGNAL_KEY, constant-time compare) is applied by index.js via
// requireApiKey, exactly like /api/signal.
'use strict';

const express = require('express');
const { waitUntil } = require('@vercel/functions');
const { NotFoundError } = require('../services/SignalProcessor');

function parseUploadId(value) {
  if (typeof value === 'number' && Number.isInteger(value) && value > 0) return value;
  if (typeof value === 'string' && /^\d{1,12}$/.test(value.trim()) && Number(value) > 0) return Number(value);
  return null;
}

/**
 * @param {{ signalProcessor: import('../services/SignalProcessor').SignalProcessor, logger: object }} deps
 */
function createRecommendationRouter({ signalProcessor, logger }) {
  const router = express.Router();

  router.post('/regenerate', async (req, res) => {
    const { correlationId } = req;
    const taskUploadId = parseUploadId(req.body?.taskUploadId);
    if (taskUploadId === null) {
      return res.status(400).json({ error: 'taskUploadId (positive integer) is required' });
    }

    const inFlightJobs = req.app.locals.inFlightJobs;
    const running = (req.app.locals.regenerating ??= new Set());
    if (running.has(taskUploadId)) {
      return res.status(202).json({ status: 'accepted', taskUploadId, alreadyRunning: true });
    }

    let prepared;
    try {
      prepared = await signalProcessor.prepareRegeneration({ taskUploadId });
    } catch (error) {
      if (error instanceof NotFoundError) {
        return res.status(404).json({ error: error.message });
      }
      logger.error('Unexpected error preparing regeneration', error, { correlationId, taskUploadId });
      return res.status(500).json({ error: 'Internal server error' });
    }

    running.add(taskUploadId);
    res.status(202).json({ status: 'accepted', taskUploadId });

    const job = signalProcessor.runRegeneration(prepared)
      .catch((error) => {
        logger.error('runRegeneration rejected unexpectedly', error, { correlationId, taskUploadId });
      })
      .finally(() => {
        running.delete(taskUploadId);
        inFlightJobs?.delete(job);
      });
    inFlightJobs?.add(job);
    // On Vercel the function can be frozen once the response is sent; waitUntil keeps it
    // alive until the job ends. Elsewhere it does nothing.
    waitUntil(job);
  });

  return router;
}

module.exports = { createRecommendationRouter, parseUploadId };

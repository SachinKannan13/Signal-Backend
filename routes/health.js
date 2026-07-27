// signal_backend/routes/health.js
'use strict';

const express = require('express');

/**
 * createHealthRouter — same shape as test_backend/index.js's health route.
 *
 * @param {{ aiProvider: object, recommendationProvider: object }} deps
 */
function createHealthRouter({ aiProvider, recommendationProvider }) {
  const router = express.Router();

  router.get('/', (req, res) => {
    res.status(200).json({
      status: 'ok',
      service: 'aspire-habit-evaluator-signal-backend',
      aiProvider: aiProvider.getName(),
      recommendationProvider: recommendationProvider.getName(),
    });
  });

  return router;
}

module.exports = { createHealthRouter };

// backend/errors/DomainError.js

'use strict';

const { AppError } = require('./AppError');

/**
 * DomainError — Thrown when business rules are violated.
 *
 * WHEN TO USE:
 *  - A UVScore receives a value outside 0–10
 *  - An EvaluationResult is built with invalid data
 *  - Any domain entity rejects its own input
 *
 * HANDLING STRATEGY:
 *  - Catch DomainError → return EvaluationResult.failed()
 *  - Do NOT retry — the input itself is wrong
 *
 * statusCode 400 → Bad Request (the caller sent bad data)
 */
class DomainError extends AppError {
  constructor(message) {
    super(message, 'DOMAIN_ERROR', 400);
  }
}

module.exports = { DomainError };
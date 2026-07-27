// backend/errors/ConfigurationError.js

'use strict';

const { AppError } = require('./AppError');

/**
 * ConfigurationError — Thrown when required environment config is missing.
 *
 * WHEN TO USE:
 *  - AppConfig detects a missing required env var
 *  - A class is constructed without a required dependency
 *
 * HANDLING STRATEGY:
 *  - Catch ConfigurationError at the top level → crash the process immediately.
 *  - This is NOT recoverable. The app must not start with broken config.
 *  - Log the field name clearly so the developer knows exactly what to fix.
 *
 * statusCode 500 → Internal Server Error (not a client problem)
 *
 * @param {string} fieldName  - The env var or config key that is missing
 * @param {string} [reason]   - Optional explanation beyond "is required"
 */
class ConfigurationError extends AppError {
  constructor(fieldName, reason = 'is required but was not provided') {
    super(
      `Configuration error — "${fieldName}" ${reason}`,
      'CONFIGURATION_ERROR',
      500
    );
    this.field = fieldName; // exact key name for structured logging
  }
}

module.exports = { ConfigurationError };
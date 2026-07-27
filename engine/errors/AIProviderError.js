// backend/errors/AIProviderError.js

'use strict';

const { AppError } = require('./AppError');

/**
 * AIProviderError — Thrown when the external AI provider fails.
 *
 * WHEN TO USE:
 *  - OpenRouter returns a non-200 status
 *  - Response JSON is missing expected fields
 *  - Network timeout on provider call
 *  - Response cannot be parsed as valid evaluation
 *
 * HANDLING STRATEGY:
 *  - Catch AIProviderError → RetryHandler retries up to MAX_RETRY_ATTEMPTS
 *  - After all retries exhausted → return EvaluationResult.failed()
 *  - Never propagate raw provider errors to the HTTP response
 *
 * statusCode 502 → Bad Gateway (upstream provider failed)
 *
 * @param {string} message        - What went wrong
 * @param {number} [providerStatus] - HTTP status returned by the provider (optional)
 */
class AIProviderError extends AppError {
  constructor(message, providerStatus = null) {
    super(message, 'AI_PROVIDER_ERROR', 502);
    this.providerStatus = providerStatus; // raw status from OpenRouter for debugging
  }
}

module.exports = { AIProviderError };
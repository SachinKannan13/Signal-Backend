// backend/errors/AppError.js

'use strict';

/**
 * AppError — Base class for all operational errors in the system.
 *
 * RULES:
 *  - Every thrown error in this codebase extends AppError.
 *  - Raw `new Error()` is never used outside this file.
 *  - isOperational = true means "we expected this could happen".
 *    The global error handler uses this flag to decide between
 *    a clean 4xx/5xx response vs a full process crash.
 *
 * @param {string} message     - Human-readable description
 * @param {string} code        - Machine-readable identifier (e.g. 'DOMAIN_ERROR')
 * @param {number} statusCode  - HTTP status code for the error handler
 */
class AppError extends Error {
  constructor(message, code, statusCode) {
    super(message);

    this.name       = this.constructor.name; // 'DomainError', 'AIProviderError', etc.
    this.code       = code;                  // machine-readable, used in error handler switch
    this.statusCode = statusCode;            // HTTP response code
    this.isOperational = true;              // signals: expected error, handle gracefully

    // Removes AppError constructor itself from the stack trace
    // so the trace points directly to the throw site
    Error.captureStackTrace(this, this.constructor);
  }
}

module.exports = { AppError };
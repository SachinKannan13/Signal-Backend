// backend/errors/ValidationError.js

'use strict';

const { DomainError } = require('./DomainError');

/**
 * ValidationError — Thrown at the boundary before domain processing.
 *
 * WHEN TO USE:
 *  - Required CSV fields are missing
 *  - HTTP request body fails schema check
 *  - HabitUpdateDTO receives malformed input
 *
 * HANDLING STRATEGY:
 *  - Catch ValidationError → reject immediately with 400
 *  - Do NOT pass invalid data further into the pipeline
 *
 * Extends DomainError because a validation failure IS a domain
 * rule violation — the data never met the entry contract.
 *
 * statusCode 400 inherited from DomainError.
 */
class ValidationError extends DomainError {
  constructor(message, field = null) {
    super(message);
    this.code  = 'VALIDATION_ERROR'; // override DomainError's code
    this.field = field;              // optional: which field failed
  }
}

module.exports = { ValidationError };
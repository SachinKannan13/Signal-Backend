// backend/errors/index.js

'use strict';

/**
 * Central export for the entire error hierarchy.
 *
 * Every file in the codebase imports errors like:
 *   const { AIProviderError, ValidationError } = require('../errors');
 *
 * Never import individual error files directly from outside this folder.
 * This file is the single public interface of the errors/ module.
 */

const { AppError }           = require('./AppError');
const { DomainError }        = require('./DomainError');
const { ValidationError }    = require('./ValidationError');
const { AIProviderError }    = require('./AIProviderError');
const { PipelineError }      = require('./PipelineError');
const { ConfigurationError } = require('./ConfigurationError');

module.exports = {
  AppError,
  DomainError,
  ValidationError,
  AIProviderError,
  PipelineError,
  ConfigurationError,
};
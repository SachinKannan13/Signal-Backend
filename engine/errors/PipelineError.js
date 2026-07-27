// backend/errors/PipelineError.js

'use strict';

const { AppError } = require('./AppError');

/**
 * PipelineError — Thrown when a pipeline stage fails at the orchestration level.
 *
 * WHEN TO USE:
 *  - A stage receives data in an unexpected shape
 *  - AIProcessingPipeline cannot advance to the next stage
 *  - BaseStage.execute() catches an unclassified internal error
 *
 * HANDLING STRATEGY:
 *  - Catch PipelineError → mark job as FAILED in IJobRepository
 *  - Return error detail in the job status response
 *  - Do NOT retry a PipelineError (it's a structural failure, not transient)
 *
 * statusCode 500 → Internal Server Error
 *
 * @param {string} message    - What went wrong
 * @param {string} [stageName] - Which stage threw (optional, for tracing)
 */
class PipelineError extends AppError {
  constructor(message, stageName = null) {
    super(message, 'PIPELINE_ERROR', 500);
    this.stageName = stageName; // e.g. 'ValidationStage', 'ScoringStage'
  }
}

module.exports = { PipelineError };
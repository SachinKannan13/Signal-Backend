// signal_backend/services/details.js
//
// Builds the `details` object of the POST /api/signal 201 response (aspire contract, services/aiFeedback/ARCHITECTURE.md)
// and the Gen 2 callback payload (section 3). Pure functions.
'use strict';

const { getPromptVersion } = require('../engine/providers/shared/evaluationPrompt');
const { RecommendationEngine } = require('../engine/services/RecommendationEngine');

/**
 * @param {object} gen1 - result of AIProcessingPipeline#processInteractiveFeedback
 * @returns {object} { relevance, specificity, authenticity, structure, action, process, outcome,
 *   repetitionFlag, textHash, genModel, promptVersion, latencyMs, failureReason }
 *   Pillars/flags are null when no evaluation exists (AI call failed).
 */
function buildDetails(gen1) {
  const raw = gen1.rawEvaluation ?? null;
  const pick = (key) => (raw ? raw[key] ?? 0 : (gen1.shortCircuit ? 0 : null));
  return {
    relevance: pick('relevance'),
    specificity: pick('specificity'),
    authenticity: pick('authenticity'),
    structure: pick('structure'),
    action: pick('action'),
    process: pick('process'),
    outcome: pick('outcome'),
    repetitionFlag: gen1.repetitionFlag ?? 'NONE',
    textHash: gen1.textHash ?? null,
    genModel: raw ? (raw.model ?? raw.servedBy ?? null) : null,
    promptVersion: getPromptVersion(),
    latencyMs: gen1.latencyMs ?? null,
    failureReason: gen1.failureReason ?? null,
  };
}

/**
 * Gen 2 callback payload. A recommendation that is not real text (empty, JSON leak,
 * one of the fallback strings) is NEVER sent as 'ready': it becomes 'failed' with no text.
 *
 * @param {{ feedbackId: string, taskUploadId?: number|string|null,
 *           result: { recommendation?: string, failed: boolean, failureReason?: string|null,
 *                     attempts?: number, latencyMs?: number, recFocus?: string|null } }} input
 */
function buildCallbackPayload({ feedbackId, taskUploadId = null, result }) {
  const extras = {};
  if (taskUploadId !== null && taskUploadId !== undefined) extras.taskUploadId = taskUploadId;
  if (result.recFocus) extras.recFocus = result.recFocus;
  if (Number.isFinite(result.attempts)) extras.recAttempts = result.attempts;
  if (Number.isFinite(result.latencyMs)) extras.recLatencyMs = result.latencyMs;

  // What was decided about the update, for Aspire to store (state, level, card, constraints).
  const c = result.failed ? null : result.coaching;
  if (c) {
    Object.assign(extras, {
      actKey: result.act?.key,
      taskName: result.act?.taskName,
      programId: result.act?.programId ?? undefined,
      actState: c.state,
      level: c.level,
      needsSupport: c.needsSupport,
      actComplete: c.actComplete,
      actedOnLastAdvice: c.actedOnLastAdvice,
      recDecision: c.decision,
      recTopic: c.topic,
      requirements: { items: c.requirements, parked: c.parked },
      constraints: c.constraints,
      assessment: c.assessment,
    });
  }

  // 'none': the update was assessed and there is nothing worth saying. No card is shown.
  if (!result.failed && result.noCard) return { feedbackId, ...extras, status: 'none' };

  const ready = !result.failed && RecommendationEngine.isValidText(result.recommendation);
  if (ready) {
    return { feedbackId, ...extras, recommendation: result.recommendation, status: 'ready' };
  }
  return {
    feedbackId,
    ...extras,
    status: 'failed',
    failureReason: String(result.failed ? (result.failureReason ?? 'unknown') : 'invalid_output').slice(0, 250),
  };
}

module.exports = { buildDetails, buildCallbackPayload };

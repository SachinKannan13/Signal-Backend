// signal_backend/engine/providers/shared/evaluationSchema.js

'use strict';

/**
 * evaluationSchema — OpenAI-style `response_format` for constrained/structured
 * JSON output on the Gen 1 evaluation call (Stage 3 — see LATENCY_PLAN.md).
 *
 * Mirrors the OUTPUT block already specified in plain English at the bottom
 * of OpenRouterProvider.SYSTEM_PROMPT — this does not change what the model
 * is asked to produce, it makes the provider ENFORCE that shape at the
 * decoding level instead of hoping the model free-forms valid JSON.
 *
 * OFF by default (see AppConfig#EVALUATION_USE_STRUCTURED_OUTPUT) — turn on
 * only after confirming via scripts/eval-quality.js that it doesn't shift
 * output, AND that the chosen provider/model actually supports
 * `json_schema` / `strict` mode (not all do; unsupported providers will
 * either ignore response_format or 400 on it).
 *
 * When enabled, extractJson() in openAICompatibleHttp.js becomes a fallback
 * that should never actually trigger — kept in place regardless since it's
 * a cheap safety net and not every provider enforces the schema as strictly
 * as it claims to.
 *
 * LAYER: Providers/shared — pure data, no provider-specific concepts.
 */
const EVALUATION_RESPONSE_FORMAT = Object.freeze({
  type: 'json_schema',
  json_schema: {
    name: 'habit_update_evaluation',
    strict: true,
    schema: {
      type: 'object',
      additionalProperties: false,
      required: [
        'uvs', 'relevance', 'specificity', 'authenticity', 'structure',
        'action', 'process', 'outcome', 'reflectedPreviousFeedback', 'feedback',
      ],
      properties: {
        uvs:          { type: 'integer', minimum: 0, maximum: 100 },
        relevance:    { type: 'integer', minimum: 0, maximum: 25 },
        specificity:  { type: 'integer', minimum: 0, maximum: 25 },
        authenticity: { type: 'integer', minimum: 0, maximum: 25 },
        structure:    { type: 'integer', minimum: 0, maximum: 25 },
        action:       { type: 'integer', enum: [0, 1] },
        process:      { type: 'integer', enum: [0, 1] },
        outcome:      { type: 'integer', enum: [0, 1] },
        reflectedPreviousFeedback: { type: 'string', enum: ['yes', 'partial', 'no', 'na'] },
        // Upper bound generous vs. the 25/35-word prose limit in SYSTEM_PROMPT —
        // this schema enforces STRUCTURE (valid JSON, right fields, right
        // types), not the word-count/content rules, which stay the model's
        // job per the prompt and are checked post-hoc by
        // scripts/eval-quality.js, not by the schema.
        feedback:     { type: 'string', minLength: 1, maxLength: 400 },
      },
    },
  },
});

module.exports = { EVALUATION_RESPONSE_FORMAT };

// backend/domain/constants/Labels.js

'use strict';

/**
 * Labels — Single source of truth for every string label
 * used in classification, recommendation fallbacks, and flags.
 *
 * RULES:
 *  - No other file hardcodes a label string.
 *  - Changing label text (e.g. UI copy) means editing THIS file only.
 *  - All objects are Object.freeze()'d — runtime mutation is impossible.
 *  - Always compare with Labels.ValidityLabel.GOOD, never with 'GOOD'.
 *
 * ─────────────────────────────────────────────────────────────────────────────
 *
 * ValidityLabel — result of UVScore classification in UVSValidator
 *  GOOD         → UVScore >= UVS_GOOD_MIN         (clear, actionable update)
 *  NEEDS_DETAIL → UVScore >= UVS_NEEDS_DETAIL_MIN (vague but not invalid)
 *  SUSPECT      → UVScore < UVS_NEEDS_DETAIL_MIN  (likely filler/no update)
 *
 * QualityLabel — result of final score classification in HabitScorer
 *  HIGH         → finalScore >= HIGH_QUALITY_SCORE_THRESHOLD
 *  BASIC        → finalScore > 0 and below HIGH threshold
 *  MECHANICAL   → finalScore = 0 or evaluation failed
 *
 * RedFlag — per-user pattern flags produced by RedFlagAnalyzer (PDF §14)
 *  FAKE_CONSISTENCY    → High UVS (≥75) + Low EQS (≤1) on ≥3 submissions
 *  NO_BEHAVIOUR_CHANGE → Low EQS (≤1) on ≥75% of submissions
 *  MECHANICAL_HABITS   → outcome=0 on every submission (never any result described)
 *
 * RepetitionFlag — result of similarity check in RepetitionAnalyzer
 *  NONE          → no repetition detected
 *  POSSIBLE_REPEAT → similarity in warning zone
 *  REPEAT        → similarity exceeds exact repeat threshold
 *
 * RecommendationFallback — used by RecommendationEngine when AI cannot run
 *  NO_UPDATE     → habit text was empty / not submitted
 *  EVAL_FAILED   → pipeline ran but evaluation produced no result
 *  MODEL_ERROR   → AI provider threw an error that exhausted retries
 */

const ValidityLabel = Object.freeze({
  GOOD:         'GOOD',
  NEEDS_DETAIL: 'NEEDS DETAIL',
  SUSPECT:      'SUSPECT',
});

const QualityLabel = Object.freeze({
  HIGH:       'High-Quality Execution',
  BASIC:      'Basic Execution',
  MECHANICAL: 'Mechanical',
});

const RedFlag = Object.freeze({
  FAKE_CONSISTENCY:    'FAKE_CONSISTENCY',    // High UVS + Low EQS repeatedly
  NO_BEHAVIOUR_CHANGE: 'NO_BEHAVIOUR_CHANGE', // Repeated low EQS over time
  MECHANICAL_HABITS:   'MECHANICAL_HABITS',   // High activity, never any outcomes
});

const RepetitionFlag = Object.freeze({
  NONE:            'NONE',
  POSSIBLE_REPEAT: 'POSSIBLE_REPEAT',
  REPEAT:          'REPEAT',
});

const RecommendationFallback = Object.freeze({
  NO_UPDATE:  'No Update Submitted',
  EVAL_FAILED: 'Evaluation failed - please review manually',
  MODEL_ERROR: 'Evaluation failed - model error',
  // Used by SignalProcessor when the background Gen 2 job itself crashed.
  // Never delivered as a 'ready' recommendation (see aspire contract, services/aiFeedback/ARCHITECTURE.md).
  GENERATION_FAILED: 'Recommendation could not be generated - please try again later.',
});

const FeedbackFallback = Object.freeze({
  NO_UPDATE:   'No update submitted to give feedback on',
  EVAL_FAILED: 'Feedback generation failed - please review manually',
  MODEL_ERROR: 'Feedback generation failed - model error',
});

module.exports = {
  ValidityLabel,
  QualityLabel,
  RedFlag,
  RepetitionFlag,
  RecommendationFallback,
  FeedbackFallback,
};
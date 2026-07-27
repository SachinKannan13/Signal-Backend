// backend/domain/entities/EvaluationResult.js

'use strict';

const { ScoreThresholds }        = require('../constants/ScoreThresholds');
const { ValidityLabel,
        QualityLabel,
        RecommendationFallback,
        FeedbackFallback }       = require('../constants/Labels');
const { UVScore }                = require('../valueObjects/UVScore');
const { EQScore }                = require('../valueObjects/EQScore');
const { FinalScore }             = require('../valueObjects/FinalScore');
const { RepetitionResult }       = require('../valueObjects/RepetitionResult');

/**
 * EvaluationResult — Domain entity holding the complete output of one
 * habit update being processed through the full pipeline.
 *
 * RULES:
 *  - Never constructed with null scores. Use static factories for
 *    empty/failed cases — they return valid zero-score instances.
 *  - This entity knows nothing about HTTP, routes, or CSV writing.
 *  - toOutputRow() is the ONLY place that produces a flat plain object.
 *  - No method returns null. Ever.
 *
 * NULL OBJECT PATTERN:
 *  EvaluationResult.forEmptyUpdate()       → zero scores + NO_UPDATE
 *  EvaluationResult.forFailedEvaluation()  → zero scores + EVAL_FAILED
 *
 * LAYER: Domain — receives value objects, returns plain data.
 */
class EvaluationResult {
  #habitUpdate;
  #uvScore;
  #eqScore;
  #finalScore;
  #validityLabel;
  #qualityLabel;
  #repetitionResult;
  #recommendation;
  #feedback;
  #avgScore;

  /**
   * @param {object}           params
   * @param {HabitUpdate}      params.habitUpdate       - Source entity
   * @param {UVScore}          params.uvScore           - Validity score (0–10)
   * @param {EQScore}          params.eqScore           - Quality score (0–3)
   * @param {FinalScore}       params.finalScore        - Weighted final score
   * @param {RepetitionResult} params.repetitionResult  - Repetition analysis result
   * @param {string}           params.recommendation    - AI or fallback recommendation text
   * @param {string}           [params.feedback]        - AI or fallback feedback text
   * @param {number}           [params.avgScore]        - Running batch average at time of result
   */
  constructor({
    habitUpdate,
    uvScore,
    eqScore,
    finalScore,
    repetitionResult,
    recommendation,
    feedback   = '',
    avgScore   = 0,
  }) {
    this.#habitUpdate      = habitUpdate;
    this.#uvScore          = uvScore;
    this.#eqScore          = eqScore;
    this.#finalScore       = finalScore;
    this.#repetitionResult = repetitionResult;
    this.#recommendation   = String(recommendation ?? '').trim();
    this.#feedback         = String(feedback ?? '').trim();
    this.#avgScore         = Number(avgScore) || 0;

    // Derive classification labels from scores — no magic strings in callers
    this.#validityLabel = EvaluationResult.#classifyValidity(uvScore);
    this.#qualityLabel  = EvaluationResult.#classifyQuality(eqScore);
  }

  // ── Private classification helpers ─────────────────────────────────────────

  /**
   * Derives ValidityLabel from UVScore.
   * All thresholds come from ScoreThresholds — zero hardcoded numbers.
   * @param {UVScore} uvScore
   * @returns {string} ValidityLabel
   */
  static #classifyValidity(uvScore) {
    const v = uvScore.value;
    if (v >= ScoreThresholds.UVS_GOOD_MIN)         return ValidityLabel.GOOD;
    if (v >= ScoreThresholds.UVS_NEEDS_DETAIL_MIN) return ValidityLabel.NEEDS_DETAIL;
    return ValidityLabel.SUSPECT;
  }

  /**
   * Derives QualityLabel from EQScore value, matching the V2 framework PDF.
   * Quality is determined by the computed EQS value, NOT the blended final score.
   *   EQS = 3 (action=1, process=1, outcome=1)  → HIGH
   *   EQS = 2 (any combo where value = 2)       → BASIC
   *   EQS = 0-1                                 → MECHANICAL
   *
   * Using eqScore.value (not the raw flags) avoids the B1 bug where
   * action=1/process=1/outcome=0 (EQS=2) was mislabelled Mechanical.
   * @param {EQScore} eqScore
   * @returns {string} QualityLabel
   */
  static #classifyQuality(eqScore) {
    if (eqScore.value === ScoreThresholds.EQS_MAX) return QualityLabel.HIGH;  // EQS 3
    if (eqScore.value === 2)                       return QualityLabel.BASIC; // EQS 2
    return QualityLabel.MECHANICAL;                                            // EQS 0-1
  }

  // ── Getters ────────────────────────────────────────────────────────────────

  get habitUpdate()      { return this.#habitUpdate;      }
  get uvScore()          { return this.#uvScore;          }
  get eqScore()          { return this.#eqScore;          }
  get finalScore()       { return this.#finalScore;       }
  get validityLabel()    { return this.#validityLabel;    }
  get qualityLabel()     { return this.#qualityLabel;     }
  get repetitionResult() { return this.#repetitionResult; }
  get recommendation()   { return this.#recommendation;   }
  get feedback()         { return this.#feedback;         }
  get avgScore()         { return this.#avgScore;         }

  // ── Domain behaviour ───────────────────────────────────────────────────────

  /**
   * True when this result qualifies as high-quality execution.
   * Delegates to FinalScore — threshold knowledge stays in one place.
   * @returns {boolean}
   */
  isHighQuality() {
    return this.#finalScore.isHighQuality();
  }

  /**
   * Contribution summary used by HabitScorer to compute batch averages.
   * Returns only the two values the scorer needs — nothing else.
   * @returns {{ score: number, isSuspect: boolean }}
   */
  toSummaryContribution() {
    return {
      score:    this.#finalScore.value,
      isSuspect: this.#validityLabel === ValidityLabel.SUSPECT,
    };
  }

  /**
   * Flat plain object for CSV writing or HTTP response.
   * This is the ONLY place where internal value objects are
   * unwrapped to primitives — callers never reach into value objects.
   *
   * Shape is stable — changing output columns means changing THIS method only.
   * @returns {object}
   */
  toOutputRow() {
    const h = this.#habitUpdate;
    return {
      'Name':               h.name,
      'User ID':            h.userId,
      'Emp ID':             h.empId,
      'Program Name':       h.programName,
      'Task Name':          h.taskName,
      'Task Description':   h.taskDescription,
      'Text Update':        h.textUpdate,
      'Created At':         h.createdAt,
      'Reporting Manager':  h.reportingManager,
      'Site':               h.site,
      'UV Score':           this.#uvScore.value,
      'EQ Score':           this.#eqScore.value,
      'Final Score':        this.#finalScore.value,
      'Validity Label':     this.#validityLabel,
      'Quality Label':      this.#qualityLabel,
      'Repetition Flag':    this.#repetitionResult.flag,
      'Similarity':         this.#repetitionResult.score,
      'Repetition Reason':  this.#repetitionResult.reason,
      'Avg Score':          this.#avgScore,
      'Recommendation':     this.#recommendation,
      'Feedback':           this.#feedback,
    };
  }

  // ── Static Null Object Factories ───────────────────────────────────────────

  /**
   * Null Object factory — participant submitted an empty update.
   *
   * Returns a fully valid EvaluationResult with zero scores and the
   * NO_UPDATE recommendation. Callers never receive null.
   *
   * @param {HabitUpdate} habitUpdate
   * @returns {EvaluationResult}
   */
  static forEmptyUpdate(habitUpdate) {
    const uvScore = UVScore.zero();
    const eqScore = EQScore.zero();
    return new EvaluationResult({
      habitUpdate,
      uvScore,
      eqScore,
      finalScore:       FinalScore.zero(),        // FinalScore.zero() now calls UVScore.zero()+EQScore.zero() internally
      repetitionResult: RepetitionResult.empty(), // was .none()
      recommendation:   RecommendationFallback.NO_UPDATE,
      feedback:         FeedbackFallback.NO_UPDATE,
      avgScore:         0,
    });
  }

  /**
   * Null Object factory — pipeline ran but evaluation failed after retries.
   *
   * Returns a fully valid EvaluationResult with zero scores and either
   * the EVAL_FAILED or MODEL_ERROR recommendation.
   * Callers never receive null.
   *
   * @param {HabitUpdate}      habitUpdate
   * @param {RepetitionResult} repetitionResult  - May have run before AI failed
   * @param {string}           [errorMessage]    - Optional detail for logging
   * @returns {EvaluationResult}
   */
  static forFailedEvaluation(habitUpdate, repetitionResult, errorMessage = '') {
    const recommendation = errorMessage
      ? RecommendationFallback.MODEL_ERROR
      : RecommendationFallback.EVAL_FAILED;

    const uvScore = UVScore.zero();
    const eqScore = EQScore.zero();
    return new EvaluationResult({
      habitUpdate,
      uvScore,
      eqScore,
      finalScore:       FinalScore.zero(),
      repetitionResult: repetitionResult ?? RepetitionResult.empty(), // was .none()
      recommendation,
      feedback:         FeedbackFallback.EVAL_FAILED,
      avgScore:         0,
    });
  }
}

module.exports = { EvaluationResult };

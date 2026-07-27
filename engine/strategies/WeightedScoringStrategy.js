// backend/strategies/WeightedScoringStrategy.js

'use strict';

const { IScoringStrategy } = require('../interfaces/IScoringStrategy');
const { FinalScore }       = require('../domain/valueObjects/FinalScore');

/**
 * WeightedScoringStrategy — Current production scoring formula.
 *
 * PATTERN: Strategy
 *  Injected into HabitScorer via constructor.
 *  HabitScorer never knows which strategy is active.
 *  Swap to LinearScoringStrategy = one line change in PipelineFactory.
 *
 * FORMULA (lives in FinalScore constructor — not duplicated here):
 *  raw = ((uvScore.value / UVS_MAX) * UVS_WEIGHT) + ((eqScore.value / EQS_MAX) * EQS_WEIGHT)
 *      = ((uvScore.value / 100) * 5) + ((eqScore.value / 3) * 5)   // UVS is 0–100
 *  If uvScore.isSuspect() (UVS < 50) → raw = Math.min(raw, 4.5)
 *  Final = Number(raw.toFixed(1))
 *
 * WHY calculate() RETURNS FinalScore NOT number:
 *  FinalScore is a value object — it carries isHighQuality() behaviour.
 *  Returning a raw number would lose that behaviour and force HabitScorer
 *  to reconstruct the object. The contract note in IScoringStrategy says
 *  "returns number (0-10)" but FinalScore extends that contract cleanly
 *  since it wraps a number and exposes .value for callers that need it.
 *
 * RULES:
 *  - Stateless. No constructor arguments. No instance state.
 *  - All threshold constants live in ScoreThresholds via FinalScore.
 *  - Never hardcodes 5, 100, 3, or 4.5 directly — FinalScore owns those.
 *
 * LAYER: Strategies — depends on value objects + interfaces only.
 */
class WeightedScoringStrategy extends IScoringStrategy {

  /**
   * Computes the weighted final score from UVScore and EQScore.
   *
   * Delegates entirely to the FinalScore value object constructor,
   * which owns the formula and the SUSPECT cap logic.
   * This method is the bridge between the Strategy interface
   * and the domain value object.
   *
   * EXAMPLES (V2 — UVS on the 0–100 scale):
   *  UVS=82, EQS={1,1,1} → FinalScore(9.1)
   *  UVS=30, EQS={1,1,1} → FinalScore(4.5)  ← SUSPECT cap (UVS < 50)
   *  UVS=70, EQS={1,0,0} → FinalScore(5.2)
   *
   * @param {UVScore} uvScore - Update validity score value object
   * @param {EQScore} eqScore - Execution quality score value object
   * @returns {FinalScore}    - Computed final score value object
   */
  calculate(uvScore, eqScore) {
    return new FinalScore(uvScore, eqScore);
  }
}

module.exports = { WeightedScoringStrategy };
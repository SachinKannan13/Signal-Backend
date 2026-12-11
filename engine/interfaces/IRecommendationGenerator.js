// backend/interfaces/IRecommendationGenerator.js

'use strict';

/**
 * IRecommendationGenerator — Contract for any provider that generates the
 * short, actionable recommendation AFTER evaluation + feedback exist.
 *
 * IMPLEMENTORS:
 *  - OpenRouterRecommendationProvider  (real AI calls via OpenRouter API)
 *  - MockRecommendationProvider        (deterministic test double)
 *
 * CONTRACT:
 *  generateRecommendation(habitUpdate, evalContext) must:
 *  - Accept a HabitUpdate domain entity plus the evaluation context:
 *    {
 *      uvs, relevance, specificity, authenticity, structure,   // Layer 1
 *      action, process, outcome, eqs,                          // Layer 2
 *      validityLabel,                                          // GOOD / NEEDS DETAIL / SUSPECT
 *      repetitionFlag,                                         // NONE / POSSIBLE_REPEAT / REPEAT
 *      feedback,                                               // the note already generated for this update
 *      priorRecommendation,                                    // last advice given to this user+task (may be '')
 *    }
 *  - Return: { assessment: object, tokenUsage: number } — the model's JUDGEMENT of the update plus
 *    draft wording; engine/services/coaching.js turns it into the card (or no card)
 *  - Throw AIProviderError on any provider failure
 *  - Never return null — throw instead
 *
 * ORDERING GUARANTEE:
 *  This is ALWAYS the second generation. The feedback + framework scores
 *  must already exist — the recommendation is derived from all four of:
 *  task, response, framework evaluation, and generated feedback.
 */
class IRecommendationGenerator {
  /**
   * @param {HabitUpdate} habitUpdate
   * @param {object}      evalContext
   * @returns {Promise<{ assessment: object, tokenUsage: number }>}
   * @throws {AIProviderError} on provider failure
   */
  async generateRecommendation(habitUpdate, evalContext) {
    throw new Error(
      `${this.constructor.name} must implement generateRecommendation(habitUpdate, evalContext)`
    );
  }
}

module.exports = { IRecommendationGenerator };

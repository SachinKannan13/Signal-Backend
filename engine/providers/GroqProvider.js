// signal_backend/engine/providers/GroqProvider.js

'use strict';

const { IEvaluator }      = require('../interfaces/IEvaluator');
const { callOpenAICompatible, extractJson } = require('./shared/openAICompatibleHttp');
const {
  buildEvaluationUserPrompt, normalizeEvaluationResponse, composeSystemPrompt, buildDomainBlock,
} = require('./shared/evaluationPrompt');
const { deterministicScoringEnabled, scoringSeed } = require('../config/featureFlags');
const { EVALUATION_RESPONSE_FORMAT } = require('./shared/evaluationSchema');
const { OpenRouterProvider } = require('./OpenRouterProvider');

/**
 * GroqProvider — Gen 1 evaluation via Groq's direct, OpenAI-compatible API,
 * instead of routing through OpenRouter.
 *
 * WHY THIS EXISTS (see LATENCY_PLAN.md Stage 2):
 *  Measured Gen 1 prompts run ~1,900-2,100 tokens in / ~40-105 tokens out —
 *  a prefill-bound shape. Fast-silicon providers (Groq's LPU, Cerebras'
 *  wafer-scale chips) measure sub-second time-to-first-token even at this
 *  prompt size, versus the ~4-5s model time OpenRouter's aggregated routing
 *  was landing on before. This class is one option for taking that
 *  aggregator hop off the hot path — NOT a verified-fastest choice; run
 *  scripts/benchmark-provider-routing.js against your real prompt before
 *  committing GROQ_MODEL_EVALUATION to a specific model.
 *
 * SAME EVALUATION CRITERIA, DIFFERENT TRANSPORT:
 *  Deliberately reuses OpenRouterProvider.SYSTEM_PROMPT and the shared
 *  buildEvaluationUserPrompt / normalizeEvaluationResponse helpers rather
 *  than forking them — the whole point of this class is "same prompt, same
 *  parsing, different HTTP call." If the prompt ever needs to change, it
 *  changes in exactly one place (OpenRouterProvider.SYSTEM_PROMPT) and both
 *  providers pick it up automatically.
 *
 * PATTERN: Adapter, same as OpenRouterProvider — this is the ONLY place
 * that knows Groq's specific base URL / auth header shape.
 *
 * LAYER: Infrastructure/Providers — talks outward to Groq's API only.
 */
class GroqProvider extends IEvaluator {
  #apiKey;
  #model;
  #baseUrl;
  #maxTokens;
  #disableReasoning;
  #useStructuredOutput;
  #fetchFn;
  #logger;

  /**
   * @param {AppConfig} config
   * @param {object}   [deps]
   * @param {Function} [deps.fetchFn] - fetch override (defaults to global fetch)
   * @param {object}   [deps.logger]  - optional; forwarded to callOpenAICompatible
   *   for the per-call requestMs/servedBy/cachedTokens debug line.
   */
  constructor(config, { fetchFn = fetch, logger = null } = {}) {
    super();
    this.#apiKey              = config.GROQ_API_KEY;
    this.#model                = config.GROQ_MODEL_EVALUATION;
    this.#baseUrl               = config.GROQ_BASE_URL;
    this.#maxTokens              = config.GROQ_MAX_TOKENS_EVALUATION ?? 300;
    this.#disableReasoning        = config.OPENROUTER_DISABLE_REASONING ?? true;
    this.#useStructuredOutput      = Boolean(config.EVALUATION_USE_STRUCTURED_OUTPUT);
    this.#fetchFn     = fetchFn;
    this.#logger      = logger;
  }

  // ── IIdentifiable ───────────────────────────────────────────────────────────

  getName() {
    return 'groq';
  }

  // ── IEvaluator ──────────────────────────────────────────────────────────────

  /**
   * @param {HabitUpdate} habitUpdate
   * @param {{ previousUpdate?: string, previousFeedback?: string,
   *           previousTaskName?: string, previousTaskDescription?: string }} [ctx]
   * @returns {Promise<{ uvs, relevance, specificity, authenticity, structure,
   *                     action, process, outcome, reflectedPreviousFeedback,
   *                     feedback, tokenUsage }>}
   * @throws {AIProviderError} on any API or parsing failure
   */
  async evaluate(habitUpdate, {
    previousUpdate = '', previousFeedback = '',
    previousTaskName = '', previousTaskDescription = '',
    domainContext = null, coachingNote = null,
  } = {}) {
    const userPrompt = buildEvaluationUserPrompt(habitUpdate, {
      previousUpdate, previousFeedback, previousTaskName, previousTaskDescription, domainContext, coachingNote,
    });
    const deterministic = deterministicScoringEnabled();
    const systemPrompt = composeSystemPrompt(OpenRouterProvider.SYSTEM_PROMPT, {
      domainBlock: buildDomainBlock(domainContext),
      calibration: deterministic,
    });

    const { content, tokenUsage, requestMs, servedBy, cachedTokens, promptTokens } = await callOpenAICompatible({
      apiUrl:      this.#baseUrl,
      apiKey:      this.#apiKey,
      model:       this.#model,
      messages: [
        { role: 'system', content: systemPrompt },
        { role: 'user',   content: userPrompt },
      ],
      maxTokens:        this.#maxTokens,
      temperature:      deterministic ? 0 : 0.1,
      ...(deterministic ? { seed: scoringSeed() } : {}),
      disableReasoning: this.#disableReasoning,
      responseFormat:   this.#useStructuredOutput ? EVALUATION_RESPONSE_FORMAT : null,
      fetchFn:          this.#fetchFn,
      providerLabel:    'Groq',
      logger:           this.#logger,
    });

    const parsed = extractJson(content);
    return normalizeEvaluationResponse(parsed, tokenUsage, {
      requestMs, servedBy, cachedTokens, promptTokens, model: this.#model,
    });
  }

  // ── IHealthCheckable ────────────────────────────────────────────────────────

  async isHealthy() {
    try {
      const { content } = await callOpenAICompatible({
        apiUrl:   this.#baseUrl,
        apiKey:   this.#apiKey,
        model:    this.#model,
        messages: [{ role: 'user', content: 'ping' }],
        maxTokens: 1,
        fetchFn:  this.#fetchFn,
        providerLabel: 'Groq',
      });
      return typeof content === 'string';
    } catch {
      return false;
    }
  }
}

module.exports = { GroqProvider };

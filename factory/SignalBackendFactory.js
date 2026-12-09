// signal_backend/factory/SignalBackendFactory.js
'use strict';

// Every piece wired up below is required, UNMODIFIED, from signal_backend's
// own engine/ folder (domain-pure services, providers, pipeline stages, the
// pipeline orchestrator itself) — engine/ is a copy of the relevant slice of
// the main backend's evaluation engine, vendored in so signal_backend has
// zero require/import paths that reach outside its own folder (see engine/
// itself + README for what's in there and why). This factory does not
// duplicate any evaluation logic; it only assembles the dependency graph for
// the signal-driven flow (Branch A/B lookups + Gen 1/Gen 2 pipeline calls)
// plus a read-only MySQLPool used for users/customers/tasks/taskUpdateFeedbacks.
const path = require('path');

const { Logger } = require('../engine/infrastructure/Logger');
const { RetryHandler } = require('../engine/infrastructure/RetryHandler');
const { RateLimiter } = require('../engine/infrastructure/RateLimiter');
const { UserMemoryStore } = require('../engine/infrastructure/UserMemoryStore');
const { MySQLPool } = require('../engine/infrastructure/db/MySQLPool');

const { OpenRouterProvider } = require('../engine/providers/OpenRouterProvider');
const { OpenRouterRecommendationProvider } = require('../engine/providers/OpenRouterRecommendationProvider');
const { GroqProvider } = require('../engine/providers/GroqProvider');
const { FallbackEvaluator } = require('../engine/providers/FallbackEvaluator');
const { MockProvider } = require('../engine/providers/MockProvider');

const { WeightedScoringStrategy } = require('../engine/strategies/WeightedScoringStrategy');

const { TextNormalizer } = require('../engine/services/TextNormalizer');
const { RepetitionAnalyzer } = require('../engine/services/RepetitionAnalyzer');
const { UVSValidator } = require('../engine/services/UVSValidator');
const { EQSCalculator } = require('../engine/services/EQSCalculator');
const { HabitScorer } = require('../engine/services/HabitScorer');
const { RecommendationEngine } = require('../engine/services/RecommendationEngine');
const { FeedbackEngine } = require('../engine/services/FeedbackEngine');

const { ValidationStage } = require('../engine/pipeline/stages/ValidationStage');
const { RepetitionStage } = require('../engine/pipeline/stages/RepetitionStage');
const { AIEvaluationStage } = require('../engine/pipeline/stages/AIEvaluationStage');
const { FeedbackStage } = require('../engine/pipeline/stages/FeedbackStage');
const { ScoringStage } = require('../engine/pipeline/stages/ScoringStage');
const { RecommendationGenerationStage } = require('../engine/pipeline/stages/RecommendationGenerationStage');
const { RecommendationStage } = require('../engine/pipeline/stages/RecommendationStage');

const { AIProcessingPipeline } = require('../engine/pipeline/AIProcessingPipeline');

const { UserTaskLookupRepository } = require('../repositories/UserTaskLookupRepository');
const { FeedbackRepository } = require('../repositories/FeedbackRepository');
const { AiContextRepository } = require('../repositories/AiContextRepository');

// Reads env vars from THIS process (signal_backend/.env, loaded by
// signal_backend/index.js before this file is required) — same frozen-singleton
// class the main backend uses, just instantiated in a separate Node process
// with its own environment.
const config = require('../engine/config/AppConfig');

/**
 * buildEvaluator — Stage 2's whole integration point (see LATENCY_PLAN.md).
 * Everything upstream of this function (the pipeline, its stages, scoring,
 * feedback engine) only ever sees an IEvaluator — this is the ONE place
 * that decides which concrete provider that is. Swapping EVALUATION_PROVIDER
 * changes zero lines anywhere else in the codebase.
 *
 * config.EVALUATION_PROVIDER:
 *  'openrouter' (default) → OpenRouterProvider alone, current production
 *    behavior, completely unchanged for anyone who hasn't touched this var.
 *  'groq'                  → GroqProvider as primary. If
 *    config.EVALUATION_FALLBACK_ENABLED (default true), wrapped in
 *    FallbackEvaluator with OpenRouterProvider as the safety net — a Groq
 *    outage degrades to OpenRouter's latency rather than failing the request.
 *  'mock'                  → MockProvider, for local dev without spending
 *    real API credits. (Tests construct MockProvider directly and don't
 *    need this — this branch is for `EVALUATION_PROVIDER=mock npm run dev`.)
 *
 * @param {AppConfig} cfg
 * @param {(context: string) => Logger} loggerFactory
 * @returns {IEvaluator}
 */
function buildEvaluator(cfg, loggerFactory) {
  const provider = (cfg.EVALUATION_PROVIDER || 'openrouter').toLowerCase();

  if (provider === 'mock') {
    return new MockProvider();
  }

  if (provider === 'groq') {
    if (!cfg.GROQ_API_KEY) {
      throw new Error(
        'EVALUATION_PROVIDER=groq but GROQ_API_KEY is not set. Set it in .env ' +
        '(local) or the Vercel dashboard (production), or set EVALUATION_PROVIDER=openrouter.'
      );
    }
    const groq = new GroqProvider(cfg, { logger: loggerFactory('GroqProvider') });
    if (!cfg.EVALUATION_FALLBACK_ENABLED) {
      return groq;
    }
    const openRouterFallback = new OpenRouterProvider(cfg, { logger: loggerFactory('OpenRouterProvider:Fallback') });
    return new FallbackEvaluator({
      primary: groq,
      fallback: openRouterFallback,
      logger: loggerFactory('FallbackEvaluator'),
    });
  }

  // Default / 'openrouter' — unchanged from before Stage 2 existed.
  return new OpenRouterProvider(cfg, { logger: loggerFactory('OpenRouterProvider') });
}

function createSignalBackend() {
  const logger = (context) => new Logger(context);

  // Gen 1 (AIEvaluationStage) sits on the SYNCHRONOUS request path aspire_backend
  // waits on — the documented "~2-3s" response. Gen 2 (RecommendationGenerationStage)
  // runs in the background via waitUntil() and has no caller waiting on it. They
  // therefore get separate retry budgets: Gen 1's is intentionally tighter (fewer
  // attempts, shorter backoff) so a flaky OpenRouter call can't stack multiple
  // seconds of pure backoff onto a response aspire is blocking on; Gen 2 can afford
  // to be more persistent since nothing times out waiting for it.
  // Read directly from process.env (not AppConfig) — these are signal_backend-specific
  // tuning knobs, same pattern as ASPIRE_TO_SIGNAL_KEY etc., so engine/config/AppConfig.js
  // (vendored, kept in sync with the source backend) doesn't need to diverge.
  const evaluationRetryHandler = new RetryHandler({
    maxRetries: Number(process.env.SIGNAL_EVAL_MAX_RETRY_ATTEMPTS) || 2,
    backoffMs: Number(process.env.SIGNAL_EVAL_RETRY_BACKOFF_MS) || 500,
    logger: logger('RetryHandler:Evaluation'),
  });

  const recommendationRetryHandler = new RetryHandler({
    maxRetries: config.MAX_RETRY_ATTEMPTS,
    backoffMs: 1000,
    logger: logger('RetryHandler:Recommendation'),
  });

  const rateLimiter = new RateLimiter({ delayMs: config.RATE_LIMIT_DELAY_MS });

  // Isolated memory file — resolved relative to signal_backend/ (this file's
  // own directory tree), never touching backend/data/user_memory.json.
  // Kept wired up even though feedback/recommendation now live in MySQL:
  // the memory store's job (repetition detection across raw update text,
  // and instructing Gen 2 not to repeat the last piece of advice) is a
  // different concern from the MySQL tables (which hold the reflection
  // loop's "previous feedback" text and the recommendation record itself).
  const memoryStore = new UserMemoryStore({
    filePath: path.isAbsolute(config.MEMORY_FILE_PATH)
      ? config.MEMORY_FILE_PATH
      : path.join(__dirname, '..', config.MEMORY_FILE_PATH),
    maxUpdatesPerTask: config.MEMORY_MAX_UPDATES_PER_TASK,
    enabled: config.MEMORY_ENABLED,
    logger: logger('UserMemoryStore'),
  });
  memoryStore.load();

  const aiProvider = buildEvaluator(config, logger);
  const recommendationProvider = new OpenRouterRecommendationProvider(
    config,
    { logger: logger('OpenRouterRecommendationProvider') }
  );

  const scoringStrategy = new WeightedScoringStrategy();

  const repetitionAnalyzer = new RepetitionAnalyzer(TextNormalizer, logger('RepetitionAnalyzer'));
  const uvsValidator = new UVSValidator();
  const eqsCalculator = new EQSCalculator();
  const habitScorer = new HabitScorer(scoringStrategy, logger('HabitScorer'));
  const feedbackEngine = new FeedbackEngine(logger('FeedbackEngine'));
  const recommendationEngine = new RecommendationEngine(logger('RecommendationEngine'));

  const validationStage = new ValidationStage(logger('ValidationStage'));
  const repetitionStage = new RepetitionStage(repetitionAnalyzer, logger('RepetitionStage'));

  // GENERATION 1 — framework evaluation + feedback (single call, same as production).
  // Uses evaluationRetryHandler — see the comment above on why Gen 1/Gen 2 don't share one.
  const aiEvaluationStage = new AIEvaluationStage(aiProvider, evaluationRetryHandler, rateLimiter, logger('AIEvaluationStage'));
  const feedbackStage = new FeedbackStage(feedbackEngine, logger('FeedbackStage'));
  const scoringStage = new ScoringStage(uvsValidator, eqsCalculator, habitScorer, logger('ScoringStage'));

  // GENERATION 2 — recommendation, same as production.
  const recommendationGenerationStage = new RecommendationGenerationStage(
    recommendationProvider, recommendationRetryHandler, rateLimiter, logger('RecommendationGenerationStage')
  );
  const recommendationStage = new RecommendationStage(recommendationEngine, logger('RecommendationStage'));

  const pipeline = new AIProcessingPipeline({
    validationStage,
    repetitionStage,
    aiEvaluationStage,
    feedbackStage,
    scoringStage,
    recommendationGenerationStage,
    recommendationStage,
    repetitionAnalyzer,
    habitScorer,
    memoryStore,
    logger: logger('AIProcessingPipeline'),
  });

  // MySQL — this service's own pool, its own .env, same DB_* variable names
  // as backend/.env, but pointed at READ-ONLY credentials (SELECT only on
  // users, customers, tasks, taskUpdateFeedbacks — no write/DDL grants).
  // signal_backend never writes to this database and never creates a table;
  // aspire_backend owns every write. See engine/infrastructure/db/MySQLPool.js
  // for the small connectionLimit note (Vercel can run many concurrent
  // instances, each with its own pool).
  const mysqlPool = new MySQLPool(config, logger('MySQLPool'));

  const userTaskLookupRepository = new UserTaskLookupRepository(mysqlPool, logger('UserTaskLookupRepository'));

  // READ-ONLY — FeedbackRepository no longer owns any storage. It runs a
  // SELECT against aspire's taskUpdateFeedbacks table (written by aspire,
  // right after our Gen 1 response comes back) to derive updateCount and
  // the previous-feedback context for the reflection check. See
  // repositories/FeedbackRepository.js.
  const feedbackRepository = new FeedbackRepository(mysqlPool, logger('FeedbackRepository'));

  // READ-ONLY — hab_aicontexts (P2) and hab_usercoachingprofiles (P3), both written by aspire and read
  // only behind AICONTEXT_ENABLED / TRAJECTORY_CONTEXT_ENABLED. Missing tables = "no data".
  const aiContextRepository = new AiContextRepository(mysqlPool, logger('AiContextRepository'));

  return {
    pipeline,
    aiProvider,
    recommendationProvider,
    memoryStore,
    mysqlPool,
    userTaskLookupRepository,
    feedbackRepository,
    aiContextRepository,
    config,
    logger: logger('SignalBackend'),
  };
}

module.exports = { createSignalBackend, buildEvaluator };

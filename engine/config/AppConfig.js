// backend/config/AppConfig.js

'use strict';

const { ConfigurationError } = require('../errors');

// ─────────────────────────────────────────────────────────────────────────────
// Helpers
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Reads a required string env var.
 * Throws ConfigurationError immediately if absent or empty.
 *
 * @param {string} key - The env var name
 * @returns {string}
 */
function requireString(key) {
  const value = process.env[key];
  if (value === undefined || value.trim() === '') {
    throw new ConfigurationError(key);
  }
  return value.trim();
}

/**
 * Reads an optional string env var, returning a default if absent.
 *
 * @param {string} key
 * @param {string} defaultValue
 * @returns {string}
 */
function optionalString(key, defaultValue) {
  const value = process.env[key];
  return (value !== undefined && value.trim() !== '')
    ? value.trim()
    : defaultValue;
}

/**
 * Reads an optional numeric env var, returning a default if absent.
 * Throws ConfigurationError if the value is present but not a valid number.
 *
 * @param {string} key
 * @param {number} defaultValue
 * @returns {number}
 */
function optionalNumber(key, defaultValue) {
  const raw = process.env[key];

  if (raw === undefined || raw.trim() === '') {
    return defaultValue;
  }

  const parsed = Number(raw.trim());

  if (!Number.isFinite(parsed)) {
    throw new ConfigurationError(
      key,
      `must be a valid number but received "${raw}"`
    );
  }

  return parsed;
}


/**
 * Reads an optional boolean env var ("true"/"false"), returning a default.
 *
 * @param {string} key
 * @param {boolean} defaultValue
 * @returns {boolean}
 */
function optionalBoolean(key, defaultValue) {
  const raw = process.env[key];
  if (raw === undefined || raw.trim() === '') return defaultValue;
  return ['true', '1', 'yes', 'on'].includes(raw.trim().toLowerCase());
}

/**
 * Reads an optional comma-separated list env var, returning a default if absent.
 * Empty items are trimmed out.
 *
 * @param {string} key
 * @param {string[]} defaultValue
 * @returns {string[]}
 */
function optionalCsv(key, defaultValue) {
  const raw = process.env[key];
  if (raw === undefined || raw.trim() === '') return defaultValue;
  return raw
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean);
}

// ─────────────────────────────────────────────────────────────────────────────
// AppConfig class
// ─────────────────────────────────────────────────────────────────────────────

/**
 * AppConfig
 *
 * Single source of truth for every environment variable the system needs.
 * Reads and validates ALL env vars in the constructor — the moment Node
 * loads this module the config is either fully valid or the process throws.
 *
 * RULES enforced by this class:
 *  - No other file ever reads process.env directly.
 *  - All other classes receive config via constructor injection.
 *  - A missing required var = immediate, descriptive startup crash.
 *  - Numeric vars are parsed and validated as real numbers here,
 *    so every consumer receives the correct JS type.
 *
 * Exported as a frozen singleton so the values can never be mutated
 * after startup.
 */
class AppConfig {
  constructor() {

    // ── AI Provider ───────────────────────────────────────────────────────────

    /**
     * OpenRouter API key — required, must be non-empty.
     * No default is acceptable: the pipeline cannot run without it.
     * @type {string}
     */
    this.OPENROUTER_API_KEY = requireString('OPENROUTER_API_KEY');

    /**
     * Model identifier sent to OpenRouter on every request.
     * Kept as a deprecated alias — prefer OPENROUTER_MODEL_EVALUATION.
     * @type {string}
     */
    this.OPENROUTER_MODEL = optionalString(
      'OPENROUTER_MODEL',
      'deepseek/deepseek-v4-flash'
    );

    /**
     * Model for the combined scoring + recommendation call (existing pipeline).
     * Falls back to OPENROUTER_MODEL for backwards compatibility.
     * @type {string}
     */
    this.OPENROUTER_MODEL_EVALUATION = optionalString(
      'OPENROUTER_MODEL_EVALUATION',
      optionalString('OPENROUTER_MODEL', 'deepseek/deepseek-v4-flash')
    );

    /**
     * Model for the standalone Feedback generation call.
     * Independent of OPENROUTER_MODEL_EVALUATION — change one without affecting the other.
     * @type {string}
     */
    this.OPENROUTER_MODEL_FEEDBACK = optionalString(
      'OPENROUTER_MODEL_FEEDBACK',
      'deepseek/deepseek-v4-flash'
    );

    /**
     * Model for the standalone Recommendation generation call (Generation 2).
     * Falls back to OPENROUTER_MODEL_FEEDBACK, then the default.
     * @type {string}
     */
    this.OPENROUTER_MODEL_RECOMMENDATION = optionalString(
      'OPENROUTER_MODEL_RECOMMENDATION',
      this.OPENROUTER_MODEL_FEEDBACK
    );

    /**
     * HTTP Referer header required by OpenRouter's attribution policy.
     * Should be your deployed app URL or localhost during development.
     * @type {string}
     */
    this.OPENROUTER_HTTP_REFERER = requireString('OPENROUTER_HTTP_REFERER');

    /**
     * App name sent in the X-Title header for OpenRouter's dashboard.
     * @type {string}
     */
    this.OPENROUTER_APP_NAME = requireString('OPENROUTER_APP_NAME');

    /**
     * Completion token budget for the evaluation+feedback call. Observed real
     * completions run 36-105 tokens (see LATENCY_PLAN.md's measured-prompt
     * analysis) — 300 gives ~3x headroom while bounding the pathological-tail
     * case of a runaway generation. Was 1400 from the reasoning-model era,
     * before OPENROUTER_DISABLE_REASONING existed; kept generous enough that
     * re-enabling reasoning on a future model swap wouldn't silently truncate.
     * @type {number}
     */
    this.OPENROUTER_MAX_TOKENS_EVALUATION = optionalNumber('OPENROUTER_MAX_TOKENS_EVALUATION', 300);

    /**
     * Completion token budget for the recommendation call.
     * @type {number}
     */
    this.OPENROUTER_MAX_TOKENS_RECOMMENDATION = optionalNumber('OPENROUTER_MAX_TOKENS_RECOMMENDATION', 600);

    /**
     * Sends OpenRouter's unified reasoning:{enabled:false} parameter so hybrid
     * reasoning models (e.g. deepseek-v4-flash) don't burn the entire token
     * budget on internal reasoning and return empty content.
     * @type {boolean}
     */
    this.OPENROUTER_DISABLE_REASONING = optionalBoolean('OPENROUTER_DISABLE_REASONING', true);

    /**
     * OpenRouter provider-routing sort strategy: 'throughput' | 'price' | 'latency'.
     * Default 'latency': measured Gen 1 prompts run ~1,900-2,100 tokens in vs
     * ~40-105 tokens out — this is a PREFILL-bound task (~85-90% of every
     * request is the static system prompt), so time-to-first-token is what
     * matters, not tokens/sec generation speed. 'throughput' was the initial
     * fix (see LATENCY_FIX_CHANGES.md) and is still far better than OpenRouter's
     * un-pinned default, but optimizes the wrong half of this specific request
     * shape — see LATENCY_PLAN.md.
     * @type {string}
     */
    this.OPENROUTER_PROVIDER_SORT = optionalString('OPENROUTER_PROVIDER_SORT', 'latency');

    /**
     * Optional ordered list of OpenRouter provider slugs to prioritize for Gen 1/Gen 2.
     * Example: "groq" or "groq,deepinfra/turbo". Empty = let OpenRouter decide.
     * @type {string[]}
     */
    this.OPENROUTER_PROVIDER_ORDER = optionalCsv('OPENROUTER_PROVIDER_ORDER', []);

    /**
     * Optional allow-list of OpenRouter provider slugs. Use this only when you
     * want to hard-restrict routing to a known subset such as "groq".
     * @type {string[]}
     */
    this.OPENROUTER_PROVIDER_ONLY = optionalCsv('OPENROUTER_PROVIDER_ONLY', []);

    /**
     * Whether OpenRouter may fall back beyond OPENROUTER_PROVIDER_ORDER /
     * OPENROUTER_PROVIDER_ONLY when the preferred endpoint is unavailable.
     * @type {boolean}
     */
    this.OPENROUTER_PROVIDER_ALLOW_FALLBACKS = optionalBoolean('OPENROUTER_PROVIDER_ALLOW_FALLBACKS', true);

    /**
     * When true, restricts routing to full-precision (fp16/bf16) hosts only, so
     * chasing throughput can never silently trade away output quality for a
     * quantized host. Defaults to FALSE: quantization labels on OpenRouter are
     * self-reported per-provider and inconsistently declared — for a narrowly
     * served model this filter can eliminate every available endpoint and
     * OpenRouter returns 404 "No endpoints found" (observed in testing against
     * deepseek-v4-flash). Only enable this for models you've confirmed have
     * multiple hosts that actually declare a precision label on
     * openrouter.ai/<model>/providers.
     * @type {boolean}
     */
    this.OPENROUTER_REQUIRE_FULL_PRECISION = optionalBoolean('OPENROUTER_REQUIRE_FULL_PRECISION', false);

    // ── Recommendation-only provider routing (Gen 2 — deepseek-v4-flash) ───────
    //
    // OPENROUTER_PROVIDER_* above is shared with the evaluation call (Gen 1,
    // llama-3.3-70b-instruct via Groq) — changing it would silently move Gen 1
    // off Groq too. These four vars let Gen 2's routing be tuned independently,
    // without touching Gen 1 at all. Each falls back to the shared
    // OPENROUTER_PROVIDER_* value (or an empty list for IGNORE, which has no
    // shared equivalent) when unset, so leaving these blank reproduces the
    // exact previous behavior.
    //
    // Hierarchy semantics: ORDER is the preferred try-first list ("main
    // providers"), ONLY is the hard closed set routing can never leave (also
    // acts as the "fallback provider" — whatever's in ONLY but not in ORDER is
    // only reached if every ORDER provider is unavailable and
    // ALLOW_FALLBACKS=true), and IGNORE is a belt-and-suspenders explicit
    // exclusion that applies even if ONLY is left blank.
    //
    // Example (current production intent): main providers GMICloud + Novita,
    // fallback StreamLake, DigitalOcean never used:
    //   OPENROUTER_RECOMMENDATION_PROVIDER_ORDER=gmicloud,novita
    //   OPENROUTER_RECOMMENDATION_PROVIDER_ONLY=gmicloud,novita,streamlake
    //   OPENROUTER_RECOMMENDATION_PROVIDER_IGNORE=digitalocean
    //   OPENROUTER_RECOMMENDATION_PROVIDER_ALLOW_FALLBACKS=true

    /**
     * Ordered list of provider slugs to try FIRST for the recommendation call.
     * Falls back to OPENROUTER_PROVIDER_ORDER when unset.
     * @type {string[]}
     */
    this.OPENROUTER_RECOMMENDATION_PROVIDER_ORDER = optionalCsv(
      'OPENROUTER_RECOMMENDATION_PROVIDER_ORDER',
      this.OPENROUTER_PROVIDER_ORDER
    );

    /**
     * Hard allow-list for the recommendation call — routing can never leave
     * this set, regardless of ORDER/ALLOW_FALLBACKS. Falls back to
     * OPENROUTER_PROVIDER_ONLY when unset.
     * @type {string[]}
     */
    this.OPENROUTER_RECOMMENDATION_PROVIDER_ONLY = optionalCsv(
      'OPENROUTER_RECOMMENDATION_PROVIDER_ONLY',
      this.OPENROUTER_PROVIDER_ONLY
    );

    /**
     * Provider slugs to hard-exclude from the recommendation call no matter
     * what (e.g. a host you've decided never to use). No shared equivalent —
     * defaults to empty (nothing excluded).
     * @type {string[]}
     */
    this.OPENROUTER_RECOMMENDATION_PROVIDER_IGNORE = optionalCsv(
      'OPENROUTER_RECOMMENDATION_PROVIDER_IGNORE',
      []
    );

    /**
     * Whether the recommendation call may fall back beyond
     * OPENROUTER_RECOMMENDATION_PROVIDER_ORDER (to the rest of the ONLY set,
     * or to any provider if ONLY is empty) when the preferred providers are
     * unavailable. Falls back to OPENROUTER_PROVIDER_ALLOW_FALLBACKS when unset.
     * @type {boolean}
     */
    this.OPENROUTER_RECOMMENDATION_PROVIDER_ALLOW_FALLBACKS = optionalBoolean(
      'OPENROUTER_RECOMMENDATION_PROVIDER_ALLOW_FALLBACKS',
      this.OPENROUTER_PROVIDER_ALLOW_FALLBACKS
    );

    // ── Evaluation provider selection (Stage 2 — see LATENCY_PLAN.md) ───────────
    //
    // OpenRouter remains the default: this section adds a direct fast-provider
    // option WITHOUT changing default behavior for anyone who hasn't opted in.
    // Nothing below is read unless EVALUATION_PROVIDER is explicitly set to
    // something other than 'openrouter'.

    /**
     * Which IEvaluator implementation the factory wires up for Gen 1
     * (evaluation). 'openrouter' (default, current production behavior) |
     * 'groq' (direct, OpenAI-compatible, no aggregator hop) | 'mock' (test double,
     * matches MockProvider's existing usage in tests — factory support for
     * completeness, not required to get MockProvider in tests, which construct
     * it directly).
     * @type {string}
     */
    this.EVALUATION_PROVIDER = optionalString('EVALUATION_PROVIDER', 'openrouter');

    /**
     * When true and EVALUATION_PROVIDER !== 'openrouter', wraps the chosen
     * evaluator in FallbackEvaluator so a primary-provider outage falls back
     * to OpenRouter rather than failing the request outright. Requires
     * OPENROUTER_API_KEY to still be set (it already is — required above).
     * @type {boolean}
     */
    this.EVALUATION_FALLBACK_ENABLED = optionalBoolean('EVALUATION_FALLBACK_ENABLED', true);

    /**
     * Groq API key. Only required if EVALUATION_PROVIDER=groq — enforced in
     * factory/SignalBackendFactory.js's buildEvaluator(), not here, so
     * OpenRouter-only deployments never need this var set at all.
     * @type {string}
     */
    this.GROQ_API_KEY = optionalString('GROQ_API_KEY', '');

    /**
     * Groq model for the evaluation call. Pick a non-reasoning model — see
     * LATENCY_PLAN.md's caution about reasoning models carrying a latency tax
     * even when "disabled". Benchmark with scripts/benchmark-provider-routing.js
     * before committing to one; this default is a reasonable starting point,
     * not a verified-fastest choice.
     * @type {string}
     */
    this.GROQ_MODEL_EVALUATION = optionalString('GROQ_MODEL_EVALUATION', 'llama-3.3-70b-versatile');

    /**
     * Groq's OpenAI-compatible chat completions endpoint. Overridable for
     * testing against a local stub or a future Groq API version.
     * @type {string}
     */
    this.GROQ_BASE_URL = optionalString('GROQ_BASE_URL', 'https://api.groq.com/openai/v1/chat/completions');

    /**
     * Groq completion token budget — same reasoning as OPENROUTER_MAX_TOKENS_EVALUATION.
     * @type {number}
     */
    this.GROQ_MAX_TOKENS_EVALUATION = optionalNumber('GROQ_MAX_TOKENS_EVALUATION', 300);

    /**
     * Send OpenAI-style `response_format` structured/constrained JSON output
     * (Stage 3 — see LATENCY_PLAN.md) instead of free-form JSON-in-text.
     * Off by default: verify quality via scripts/eval-quality.js before
     * enabling, and confirm the chosen model/provider actually supports
     * `json_schema` mode (not all do).
     * @type {boolean}
     */
    this.EVALUATION_USE_STRUCTURED_OUTPUT = optionalBoolean('EVALUATION_USE_STRUCTURED_OUTPUT', false);

    // ── Server ────────────────────────────────────────────────────────────────

    /**
     * TCP port the Express server binds to.
     * @type {number}
     */
    this.PORT = optionalNumber('PORT', 3001);

    // ── Pipeline Limits ───────────────────────────────────────────────────────

    /**
     * Maximum number of CSV rows the pipeline will process in one job.
     * Prevents runaway memory usage on oversized uploads.
     * @type {number}
     */
    this.MAX_ROWS_TO_PROCESS = optionalNumber('MAX_ROWS_TO_PROCESS', 100);

    /**
     * Milliseconds to wait between consecutive AI provider calls.
     * Acts as a basic rate-limit guard even before RateLimiter runs.
     * @type {number}
     */
    this.RATE_LIMIT_DELAY_MS = optionalNumber('RATE_LIMIT_DELAY_MS', 300);

    /**
     * How many times the RetryHandler will retry a failed provider call
     * before giving up and returning EvaluationResult.failed().
     * @type {number}
     */
    this.MAX_RETRY_ATTEMPTS = optionalNumber('MAX_RETRY_ATTEMPTS', 3);

    // ── User Memory (AI Agent Memory System) ─────────────────────────────────

    /**
     * Master switch for cross-batch user memory (repetition seeding +
     * prior-advice context for recommendations).
     * @type {boolean}
     */
    this.MEMORY_ENABLED = optionalBoolean('MEMORY_ENABLED', true);

    /**
     * Path of the JSON memory file. Relative paths resolve against backend/.
     * @type {string}
     */
    this.MEMORY_FILE_PATH = optionalString('MEMORY_FILE_PATH', 'data/user_memory.json');

    /**
     * How many past update texts to remember per user+task (FIFO cap).
     * @type {number}
     */
    this.MEMORY_MAX_UPDATES_PER_TASK = optionalNumber('MEMORY_MAX_UPDATES_PER_TASK', 10);

    // ── SQLite (participant submissions) ──────────────────────────────────────

    /**
     * SQLite file for the participant "Add Act" submissions table.
     * Relative paths resolve against backend/.
     * @type {string}
     */
    this.SQLITE_FILE_PATH = optionalString('SQLITE_FILE_PATH', 'data/aspire.db');

    // ── MySQL (Aspire production database — READ ONLY) ────────────────────────

    /** MySQL host. @type {string} */
    this.DB_HOST = optionalString('DB_HOST', '127.0.0.1');

    /** MySQL port. @type {number} */
    this.DB_PORT = optionalNumber('DB_PORT', 3306);

    /** MySQL user. Empty = MySQL features disabled (login will 503). @type {string} */
    this.DB_USER = optionalString('DB_USER', '');

    /** MySQL password. @type {string} */
    this.DB_PASSWORD = optionalString('DB_PASSWORD', '');

    /** MySQL database name. @type {string} */
    this.DB_NAME = optionalString('DB_NAME', '');

    /** Timezone used by CONVERT_TZ in the history query. @type {string} */
    this.DB_TIMEZONE = optionalString('DB_TIMEZONE', '+05:30');

    // ── Auth ──────────────────────────────────────────────────────────────────

    /**
     * JWT signing secret. The default is INSECURE and for local dev only —
     * always set JWT_SECRET in production.
     * @type {string}
     */
    this.JWT_SECRET = optionalString('JWT_SECRET', 'dev-insecure-secret-change-me');

    /** JWT expiry. @type {string} */
    this.JWT_EXPIRES_IN = optionalString('JWT_EXPIRES_IN', '12h');

    // ── AI output store (NEVER the production tables) ─────────────────────────

    /**
     * Where generated feedback/recommendations are stored:
     *  'csv'   → local CSV file (default — zero risk to MySQL)
     *  'mysql' → isolated ai_evaluations table in the same MySQL
     * @type {string}
     */
    this.AI_STORE = optionalString('AI_STORE', 'csv');

    /** CSV file path for the AI store (relative to backend/). @type {string} */
    this.AI_STORE_CSV_PATH = optionalString('AI_STORE_CSV_PATH', 'data/ai_evaluations.csv');

    // ── Lock the instance ─────────────────────────────────────────────────────
    // Object.freeze prevents any downstream code from accidentally mutating
    // config values after startup validation has passed.
    Object.freeze(this);
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Singleton export
// ─────────────────────────────────────────────────────────────────────────────
//
// Node's module cache guarantees this runs exactly once.
// Every import of this file receives the same frozen instance.
//
const config = new AppConfig();

module.exports = config;

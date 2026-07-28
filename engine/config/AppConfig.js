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
     * Completion token budget for the evaluation+feedback call.
     * Must be generous: reasoning-capable models may still emit thinking
     * tokens that count against this budget.
     * @type {number}
     */
    this.OPENROUTER_MAX_TOKENS_EVALUATION = optionalNumber('OPENROUTER_MAX_TOKENS_EVALUATION', 1400);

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
     * Default 'throughput' — Gen 1 (evaluation) sits on aspire_backend's synchronous
     * request path, so a fast/consistent host matters more than lowest cost. Without
     * this, OpenRouter's default routing can land on a slow host (observed: AkashML
     * serving deepseek-v4-flash at ~7-45 tok/s, ~2-9s generation time for a <100
     * token reply — see DIAGNOSIS.md).
     * @type {string}
     */
    this.OPENROUTER_PROVIDER_SORT = optionalString('OPENROUTER_PROVIDER_SORT', 'throughput');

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

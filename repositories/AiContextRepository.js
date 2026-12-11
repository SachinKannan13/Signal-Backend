// signal_backend/repositories/AiContextRepository.js
//
// READ-ONLY access to the tables aspire_backend fills for the redesign (see aspire_backend's
// services/aiFeedback/ARCHITECTURE.md, "Tables"):
//   aicontexts            (P2)  per-program / per-customer domain brief
//   usercoachingprofiles  (P3)  per-user+program coaching profile
//   useractstates         (P5)  per-user+program+ACT coaching state and level
//   taskupdateaimetas     (P4)  per-upload pillars/flags, for regeneration
//
// If a table (or the SELECT grant on it) is missing, every method behaves as "no data":
// it logs ONE warning and returns null, and signal continues exactly as it did before.
// Results are cached briefly in memory so the hot path almost never waits on these.
//
// signal_backend never writes. Every query is parameterised.
'use strict';

const SCHEMA_ERRORS = new Set([
  'ER_NO_SUCH_TABLE', 'ER_BAD_FIELD_ERROR', 'ER_TABLEACCESS_DENIED_ERROR', 'ER_COLUMNACCESS_DENIED_ERROR',
]);

const DEFAULT_TTL_MS = 5 * 60 * 1000;   // aicontexts change rarely
const PROFILE_TTL_MS = 60 * 1000;       // profiles change after each update — keep short
const MAX_CACHE_ENTRIES = 2000;

class AiContextRepository {
  #pool;
  #logger;
  #now;
  #ttlMs;
  #profileTtlMs;
  #cache = new Map();   // key -> { value, expiresAt }
  #warned = new Set();

  /**
   * @param {import('../engine/infrastructure/db/MySQLPool').MySQLPool} pool
   * @param {object} logger
   * @param {{ now?: () => number, ttlMs?: number, profileTtlMs?: number }} [opts] injectable for tests
   */
  constructor(pool, logger, { now = Date.now, ttlMs = DEFAULT_TTL_MS, profileTtlMs = PROFILE_TTL_MS } = {}) {
    this.#pool = pool;
    this.#logger = logger;
    this.#now = now;
    this.#ttlMs = ttlMs;
    this.#profileTtlMs = profileTtlMs;
  }

  #warnOnce(key, message, meta) {
    if (this.#warned.has(key)) return;
    this.#warned.add(key);
    this.#logger.warn(message, meta);
  }

  #cached(key) {
    const hit = this.#cache.get(key);
    if (!hit) return undefined;
    if (hit.expiresAt <= this.#now()) {
      this.#cache.delete(key);
      return undefined;
    }
    return hit.value;
  }

  #store(key, value, ttl) {
    if (this.#cache.size >= MAX_CACHE_ENTRIES) {
      this.#cache.delete(this.#cache.keys().next().value);   // drop the oldest entry
    }
    this.#cache.set(key, { value, expiresAt: this.#now() + ttl });
  }

  async #queryScope(scopeType, scopeId) {
    const rows = await this.#pool.execute(
      `SELECT domain, audienceRole, brief, glossary, goodExample, avoidTopics
         FROM aicontexts
        WHERE scopeType = ? AND scopeId = ? AND isActive = 1
        LIMIT 1`,
      [scopeType, scopeId]
    );
    return rows?.[0] ?? null;
  }

  /**
   * Fallback chain: program context -> customer context -> null.
   *
   * @param {{ programId?: number|string|null, customerId?: number|string|null }} scope
   * @returns {Promise<{ domain, audienceRole, brief, glossary, goodExample, avoidTopics, scopeType } | null>}
   */
  async getAiContext({ programId = null, customerId = null } = {}) {
    if (!this.#pool.isEnabled()) return null;
    const key = `ai:${programId ?? '-'}:${customerId ?? '-'}`;
    const hit = this.#cached(key);
    if (hit !== undefined) return hit;

    let result = null;
    try {
      if (programId !== null && programId !== undefined) {
        const row = await this.#queryScope('program', programId);
        if (row) result = { ...row, scopeType: 'program' };
      }
      if (!result && customerId !== null && customerId !== undefined) {
        const row = await this.#queryScope('customer', customerId);
        if (row) result = { ...row, scopeType: 'customer' };
      }
    } catch (error) {
      if (!SCHEMA_ERRORS.has(error?.code)) throw error;
      this.#warnOnce('aicontexts', `aicontexts not readable (${error.code}) — continuing without AI context`, { code: error.code });
      result = null;
    }
    this.#store(key, result, this.#ttlMs);
    return result;
  }

  /**
   * @param {number} userId
   * @param {number|string} programId
   * @returns {Promise<{ updatesCount, avgScoreRecent, scoreTrend, typicalWords, recurringGap,
   *                     reflectionRate, adviceThemesJson } | null>}
   */
  async getCoachingProfile(userId, programId) {
    if (!this.#pool.isEnabled() || programId === null || programId === undefined) return null;
    const key = `ucp:${userId}:${programId}`;
    const hit = this.#cached(key);
    if (hit !== undefined) return hit;

    let result = null;
    try {
      const rows = await this.#pool.execute(
        `SELECT updatesCount, avgScoreRecent, scoreTrend, typicalWords, recurringGap, reflectionRate, adviceThemesJson
           FROM usercoachingprofiles
          WHERE userId = ? AND programId = ?
          LIMIT 1`,
        [userId, programId]
      );
      const row = rows?.[0] ?? null;
      if (row) {
        result = {
          ...row,
          avgScoreRecent: row.avgScoreRecent == null ? null : Number(row.avgScoreRecent),
          scoreTrend: row.scoreTrend == null ? null : Number(row.scoreTrend),
          reflectionRate: row.reflectionRate == null ? null : Number(row.reflectionRate),
        };
      }
    } catch (error) {
      if (!SCHEMA_ERRORS.has(error?.code)) throw error;
      this.#warnOnce('usercoachingprofiles', `usercoachingprofiles not readable (${error.code}) — continuing without profile`, { code: error.code });
      result = null;
    }
    this.#store(key, result, this.#profileTtlMs);
    return result;
  }

  /**
   * What is already known about this employee on this ACT (written by Aspire after each update):
   * requirements, reported constraints, state and wording level. null when unknown / not readable.
   * Not cached: it changes with every update.
   */
  async getActState(userId, programId, actKey) {
    if (!this.#pool.isEnabled() || programId === null || programId === undefined) return null;
    return this.#actStateQuery(
      `SELECT requirementsJson, constraintsJson, state, level, needsSupport
         FROM useractstates
        WHERE userId = ? AND programId = ? AND actKey = ?
        LIMIT 1`,
      [userId, programId, actKey]
    );
  }

  /** The employee's most recent wording level on any ACT (a new ACT starts there). */
  async getLatestLevel(userId) {
    if (!this.#pool.isEnabled()) return null;
    const row = await this.#actStateQuery(
      `SELECT level FROM useractstates WHERE userId = ? ORDER BY lastUpdateAt DESC LIMIT 1`,
      [userId]
    );
    return row?.level ?? null;
  }

  async #actStateQuery(sql, params) {
    try {
      const rows = await this.#pool.execute(sql, params);
      return rows?.[0] ?? null;
    } catch (error) {
      if (!SCHEMA_ERRORS.has(error?.code)) throw error;
      this.#warnOnce('useractstates', `useractstates not readable (${error.code}) — continuing without ACT state`, { code: error.code });
      return null;
    }
  }

  /**
   * P4 (regenerate): the taskupdateaimetas row Aspire wrote for this upload (pillars, flags,
   * repetitionFlag, textHash), so Gen 2 can be re-run with the real evaluation. null when
   * the table/row is missing — the caller then approximates from the stored UVS/EQS.
   * Not cached (a regeneration is a rare, one-off lookup).
   */
  async getAiMeta(taskUploadId) {
    if (!this.#pool.isEnabled()) return null;
    try {
      const rows = await this.#pool.execute(
        `SELECT relevance, specificity, authenticity, structure, actionFlag, processFlag, outcomeFlag,
                repetitionFlag, textHash
           FROM taskupdateaimetas
          WHERE taskUploadId = ?
          LIMIT 1`,
        [taskUploadId]
      );
      return rows?.[0] ?? null;
    } catch (error) {
      if (!SCHEMA_ERRORS.has(error?.code)) throw error;
      this.#warnOnce('taskupdateaimetas', `taskupdateaimetas not readable (${error.code}) — regeneration will approximate pillars from stored scores`, { code: error.code });
      return null;
    }
  }
}

module.exports = { AiContextRepository };

// backend/infrastructure/db/MySQLPool.js

'use strict';

const path = require('path');
const { createRequire } = require('module');

/**
 * MySQLPool — the ONLY place a MySQL connection is created.
 *
 * Uses mysql2/promise with a pooled connection. Lazily required so the
 * whole backend still boots (batch CSV flow, tests, mocks) when mysql2
 * isn't installed or the DB isn't configured.
 *
 * DISABLED MODE: when DB_USER / DB_NAME are empty the pool is disabled —
 * `isEnabled()` returns false and MySQL-backed routes respond 503.
 *
 * LAYER: Infrastructure.
 */
class MySQLPool {
  #pool;
  #enabled;
  #logger;
  #config;

  /**
   * @param {AppConfig} config
   * @param {Logger}    logger
   */
  constructor(config, logger) {
    this.#logger  = logger;
    this.#config  = config;
    this.#pool    = null;
    this.#enabled = Boolean(config.DB_USER && config.DB_NAME);

    if (!this.#enabled) {
      this.#logger.warn(
        'MySQL disabled — set DB_USER / DB_PASSWORD / DB_NAME in .env to enable login + task fetch'
      );
      return;
    }

    try {
      const mysql = loadMysqlPromise();
      this.#pool = mysql.createPool({
        host:               config.DB_HOST,
        port:               config.DB_PORT,
        user:               config.DB_USER,
        password:           config.DB_PASSWORD,
        database:           config.DB_NAME,
        timezone:           config.DB_TIMEZONE,
        waitForConnections: true,
        // NOTE (signal_backend vendored copy — diverges from backend/'s
        // connectionLimit: 10): kept small on purpose. On Vercel each
        // invocation may spin up a fresh connection unless the pool is
        // reused across warm invocations, and many concurrent function
        // instances can each hold their own pool — a small limit here keeps
        // total connections against the (read-only) DB bounded.
        connectionLimit:    3,
        queueLimit:         0,
      });
    } catch (error) {
      this.#enabled = false;
      this.#logger.error('mysql2 not available — MySQL features disabled (run npm install)', error);
    }
  }

  isEnabled() {
    return this.#enabled && this.#pool !== null;
  }

  /**
   * Parameterized query. ALL callers must pass user input via `params` —
   * never interpolated into `sql`.
   *
   * @param {string} sql
   * @param {Array}  [params]
   * @returns {Promise<Array>} rows
   */
  async execute(sql, params = []) {
    if (!this.isEnabled()) {
      const err = new Error('MySQL is not configured');
      err.code = 'MYSQL_DISABLED';
      throw err;
    }
    const [rows] = await this.#pool.execute(sql, params);
    return rows;
  }

  /**
   * Startup health check: SELECT 1, plus a CONVERT_TZ probe so a missing
   * timezone table is diagnosed early (it silently returns NULL otherwise).
   */
  async healthCheck() {
    if (!this.isEnabled()) return false;
    try {
      await this.execute('SELECT 1');
      this.#logger.info('MySQL connection OK', {
        host: this.#config.DB_HOST, db: this.#config.DB_NAME,
      });

      const tz = await this.execute(
        'SELECT CONVERT_TZ(NOW(), @@session.time_zone, ?) AS probe',
        [this.#config.DB_TIMEZONE]
      );
      if (tz?.[0]?.probe === null) {
        this.#logger.warn(
          'CONVERT_TZ returned NULL — the MySQL server timezone tables may be missing. ' +
          'History date filters may misbehave. See: mysql_tzinfo_to_sql.'
        );
      }
      return true;
    } catch (error) {
      this.#logger.error('MySQL health check FAILED — login/task endpoints will not work', error);
      return false;
    }
  }

  async close() {
    if (this.#pool) await this.#pool.end().catch(() => {});
  }
}

function loadMysqlPromise() {
  try {
    return require('mysql2/promise');
  } catch (error) {
    if (error?.code !== 'MODULE_NOT_FOUND') {
      throw error;
    }

    // Support sibling apps reusing this backend file with their own install.
    const cwdRequire = createRequire(path.join(process.cwd(), 'package.json'));
    return cwdRequire('mysql2/promise');
  }
}

module.exports = { MySQLPool };

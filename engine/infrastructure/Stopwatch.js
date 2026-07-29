// signal_backend/engine/infrastructure/Stopwatch.js

'use strict';

/**
 * Stopwatch — trivial per-request timing-mark collector.
 *
 * Not a profiler, not a tracer — just enough to answer "which segment of
 * this request ate the time" without pulling in an APM dependency. Marks
 * are recorded as (label, elapsedMs-since-start) pairs; segment durations
 * are derived on read via toSegments(), not stored redundantly.
 *
 * USAGE:
 *   const sw = new Stopwatch();
 *   const user = await getUser();
 *   sw.mark('branchA');
 *   const result = await callModel();
 *   sw.mark('model');
 *   sw.toJSON();      // { branchA: 42, model: 1180, total: 1230 }
 *   sw.toHeader();     // "branchA;dur=42, model;dur=1180, total;dur=1230"
 *                       // — valid Server-Timing header value
 *
 * LAYER: Infrastructure — no dependencies, safe to use anywhere.
 */
class Stopwatch {
  #startedAt;
  #marks; // Array<{ label: string, atMs: number }>

  constructor() {
    this.#startedAt = process.hrtime.bigint();
    this.#marks = [];
  }

  /**
   * Records a mark at the current elapsed time.
   * @param {string} label
   * @returns {number} elapsed ms since construction, at this mark
   */
  mark(label) {
    const atMs = this.#elapsedMs();
    this.#marks.push({ label, atMs });
    return atMs;
  }

  #elapsedMs() {
    const now = process.hrtime.bigint();
    return Number(now - this.#startedAt) / 1e6;
  }

  /**
   * Returns each mark's elapsed time SINCE CONSTRUCTION (not since the
   * previous mark). Use this for marks recorded from concurrent branches
   * (e.g. Promise.all'd lookups) where "time since the previous mark" is
   * meaningless — it reflects arrival order, not that branch's own duration.
   * toJSON()'s delta view is the right one for sequential stages.
   * @returns {Record<string, number>} label → ms since construction
   */
  toAbsolute() {
    const out = {};
    for (const { label, atMs } of this.#marks) {
      out[label] = Math.round(atMs * 10) / 10;
    }
    return out;
  }

  /**
   * Returns each mark's OWN segment duration (time since the previous mark,
   * or since construction for the first mark) plus a running `total`.
   * @returns {Record<string, number>} label → ms, rounded to 1 decimal
   */
  toJSON() {
    const out = {};
    let prev = 0;
    for (const { label, atMs } of this.#marks) {
      out[label] = Math.round((atMs - prev) * 10) / 10;
      prev = atMs;
    }
    out.total = Math.round(this.#elapsedMs() * 10) / 10;
    return out;
  }

  /**
   * Renders marks as a Server-Timing header value
   * (https://developer.mozilla.org/en-US/docs/Web/HTTP/Headers/Server-Timing).
   * @returns {string}
   */
  toHeader() {
    const segments = this.toJSON();
    return Object.entries(segments)
      .map(([name, dur]) => `${name};dur=${dur}`)
      .join(', ');
  }
}

module.exports = { Stopwatch };

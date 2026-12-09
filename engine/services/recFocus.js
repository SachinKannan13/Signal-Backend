// signal_backend/engine/services/recFocus.js
//
// Decides, in CODE, what the Gen 2 recommendation should coach. The value is
// (a) reported to Aspire as `recFocus` and (b) when TRAJECTORY_CONTEXT_ENABLED is on,
// handed to the model as the focus so the choice is deterministic.
//
// Values: 'relevance' (do the task behaviour), 'repeat' (say what is new), or the
// weakest pillar/flag: specificity | authenticity | structure | action | process | outcome.
// (Same vocabulary as hab_usercoachingprofiles.recurringGap.)
'use strict';

const PILLARS = ['specificity', 'authenticity', 'structure', 'relevance'];
const FLAGS = ['action', 'outcome', 'process'];
// Tie-break order when several things are equally weak: behaviour flags first,
// then the pillars from most to least coachable.
const TIE_ORDER = ['action', 'outcome', 'process', 'specificity', 'structure', 'authenticity', 'relevance'];

/**
 * @param {object} c evalContext: relevance, specificity, authenticity, structure (0-25),
 *   action, process, outcome (0/1), validityLabel, repetitionFlag
 * @param {{ mode?: 'legacy'|'weakest' }} [opts]
 *   legacy  = the original rule order (relevance/SUSPECT, repeat, action, outcome, process, else weakest)
 *   weakest = relevance 0 -> relevance; repeat -> repeat; otherwise the weakest pillar/flag
 * @returns {string}
 */
function computeRecFocus(c = {}, { mode = 'legacy' } = {}) {
  const relevance = Number(c.relevance ?? 0);
  const repeat = c.repetitionFlag === 'REPEAT' || c.repetitionFlag === 'POSSIBLE_REPEAT';

  if (mode === 'legacy') {
    if (relevance === 0 || c.validityLabel === 'SUSPECT') return 'relevance';
    if (repeat) return 'repeat';
    if (Number(c.action ?? 0) === 0) return 'action';
    if (Number(c.outcome ?? 0) === 0) return 'outcome';
    if (Number(c.process ?? 0) === 0) return 'process';
    return weakest(c);
  }

  if (relevance === 0) return 'relevance';
  if (repeat) return 'repeat';
  return weakest(c);
}

function weakest(c) {
  // Normalise everything to 0..1 so a 0/1 flag and a 0..25 pillar are comparable.
  const norm = {};
  for (const f of FLAGS) norm[f] = Number(c[f] ?? 0) >= 1 ? 1 : 0;
  for (const p of PILLARS) norm[p] = Math.max(0, Math.min(25, Number(c[p] ?? 0))) / 25;
  let best = TIE_ORDER[0];
  for (const k of TIE_ORDER) {
    if (norm[k] < norm[best]) best = k;
  }
  // Everything is maxed: nothing is "weak", coach sharper execution.
  return norm[best] >= 1 ? 'specificity' : best;
}

module.exports = { computeRecFocus };

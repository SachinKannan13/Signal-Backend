// signal_backend/engine/services/coaching.js
//
// "The model judges, code decides." Pure functions (no I/O, no model): given the model's judgement of
// one update plus what is already known about this employee on this ACT, decide
//   - the STATE    new | decreased | increased | balanced        (per employee + ACT)
//   - the LEVEL    normal | simple | guided                      (how plainly to word things)
//   - the CARD     required | workaround | quality | encourage | keep | optional | none
//   - the CONSTRAINTS the employee reported (things they cannot get), which are never asked for again.
// The rules are SETTINGS and the functions below; overview in README.md ("Coaching decision").
'use strict';

const crypto = require('crypto');

const SETTINGS = Object.freeze({
  GOOD_SCORE: 7,              // 0-10 scale
  WINDOW: 3,                  // updates that decide the state
  OPTIONAL_GAP: 2,            // no optional card in this many previous updates
  KEEP_GAP: 4,                // so a "keep" card appears at most every 5th update
  CONSTRAINT_DAYS: 30,
  RETURN_AFTER_DAYS: 30,
  SEEN_CARDS_BEFORE_SIMPLER: 2,
  WORKAROUND_MAX_OFFERS: 2,
  MAX_REQUIREMENTS: 6,
  LONG_REQUIREMENT_WORDS: 14,  // a longer quote probably packs several things into one
});

const LEVELS = ['normal', 'simple', 'guided'];
const ASK = new Set(['required', 'quality']);
const LABELS = Object.freeze({
  required: 'To complete this ACT: ',
  workaround: 'You could instead: ',
  quality: 'To strengthen it: ',
  optional: 'Optional: ',
});

const TEXTS = Object.freeze({
  first: [
    'Great start. A strong update says what you did, how you did it, and what you found.',
  ],
  encourage: [
    'Good update. Keep going the same way.',
    'Nice progress. One more like this and you are well on track.',
    'Well done, this one is clear and complete. Keep it up.',
  ],
  keep: [
    'You are doing this well. Keep doing exactly this.',
    'This is a strong habit now. Carry on just as you are.',
    'Your updates are consistently complete. Nothing to change.',
  ],
});

const QUALITY_FALLBACK = Object.freeze({
  relevance: 'write about the task itself and what you did on it today.',
  repeat: 'write what was different today compared with last time.',
  specificity: 'add one exact detail, such as a number, a name or a step.',
  authenticity: 'write what you personally did today, in your own words.',
  structure: 'write it in three parts: what you did, how, and what changed.',
  action: 'say what you personally did.',
  process: 'say how you did it, step by step.',
  outcome: 'say what changed or what you found.',
});

const DAY_MS = 24 * 60 * 60 * 1000;

const norm = (t) => String(t ?? '').toLowerCase().replace(/[^\p{L}\p{N}%+]+/gu, ' ').trim();
const clip = (t, max) => String(t ?? '').replace(/\s+/g, ' ').trim().slice(0, max);

/** True when `quote` really appears in one of the sources (ignoring case and punctuation). */
function quoted(quote, ...sources) {
  const q = norm(quote);
  if (q.length < 4) return false;
  return sources.some((s) => ` ${norm(s)} `.includes(` ${q} `));
}

function actKey(taskName, taskDescription) {
  return crypto.createHash('sha256').update(`${norm(taskName)}|${norm(taskDescription)}`).digest('hex');
}

function asJson(value, fallback) {
  if (value === null || value === undefined) return fallback;
  if (typeof value !== 'string') return value;
  try { return JSON.parse(value) ?? fallback; } catch { return fallback; }
}

/** A "good" update: score, nothing required missing, not suspect, not a repeat. */
function isGoodUpdate(u) {
  return Number(u?.score) >= SETTINGS.GOOD_SCORE
    && u.actComplete !== 'incomplete'
    && u.validityLabel !== 'SUSPECT'
    && u.repetitionFlag !== 'REPEAT';
}

/** @param {boolean[]} goods newest first, including the current update */
function computeState(goods) {
  if (goods.length < SETTINGS.WINDOW) return 'new';
  const weak = goods.slice(0, SETTINGS.WINDOW).filter((g) => !g).length;
  if (weak >= 2) return 'decreased';
  return weak === 1 ? 'increased' : 'balanced';
}

const simpler = (level) => LEVELS[Math.min(LEVELS.indexOf(level) + 1, LEVELS.length - 1)];
const harder = (level) => LEVELS[Math.max(LEVELS.indexOf(level) - 1, 0)];

/** How many of the latest cards asked for `topic` at `level`, were seen, and did not work. */
function seenAsks(history, topic, level) {
  let n = 0;
  for (const h of history) {
    if (!ASK.has(h.decision) || h.topic !== topic || (h.level || 'normal') !== level || !h.seen) break;
    n += 1;
  }
  return n;
}

/**
 * Everything known BEFORE the model is called: which history counts, the starting level, the wording
 * level to ask the model for, and the stored requirements and still-active constraints.
 *
 * @param {object} input
 *   history: newest first [{ text, score, validityLabel, actComplete, repetitionFlag, decision, topic,
 *            level, actedOnLastAdvice, cardText, seen, createdAt }]
 *   stored:  useractstates row or null ({ requirementsJson, constraintsJson, level })
 *   otherLevel: the employee's latest level on another ACT
 */
function prepare({ history = [], stored = null, otherLevel = null, now = new Date() } = {}) {
  const nowMs = new Date(now).getTime();
  const last = history[0]?.createdAt ? new Date(history[0].createdAt).getTime() : null;
  const returning = last !== null && nowMs - last >= SETTINGS.RETURN_AFTER_DAYS * DAY_MS;
  const live = returning ? [] : history;

  const saved = asJson(stored?.requirementsJson, null);
  const requirements = Array.isArray(saved?.items) ? saved.items : [];
  const parked = Array.isArray(saved?.parked) ? saved.parked : [];
  const constraints = (asJson(stored?.constraintsJson, []) || [])
    .filter((c) => returning || nowMs - new Date(c.lastReportedAt || c.since || nowMs).getTime() < SETTINGS.CONSTRAINT_DAYS * DAY_MS)
    .map((c) => (returning ? { ...c, lastReportedAt: new Date(nowMs).toISOString() } : { ...c }));

  const pick = (l) => (LEVELS.includes(l) ? l : null);
  const baseLevel = pick(stored?.level) ?? pick(otherLevel) ?? 'normal';

  const lastCard = live[0];
  let wordingLevel = baseLevel;
  if (lastCard && ASK.has(lastCard.decision)
    && seenAsks(live, lastCard.topic, baseLevel) >= SETTINGS.SEEN_CARDS_BEFORE_SIMPLER) {
    wordingLevel = simpler(baseLevel);
  }
  if (live.length === 0 && !stored && wordingLevel === 'normal') wordingLevel = 'simple'; // plain first card

  return { history: live, requirements, parked, constraints, baseLevel, wordingLevel, returning };
}

/** A number of separate items the ACT asks for ("5 coders"), only when the ACT text really says it. */
function countOf(r, actText) {
  const count = Number(r?.count);
  if (!Number.isInteger(count) || count < 2 || !quoted(r.countQuote, actText)) return {};
  return ` ${norm(r.countQuote)} `.includes(` ${count} `) ? { count, countQuote: clip(r.countQuote, 80) } : {};
}

/** True when two cards say nearly the same thing (most of their words are shared). */
function similar(a, b) {
  const words = (t) => new Set(norm(stripLabel(t)).split(' ').filter((w) => w.length > 2));
  const [x, y] = [words(a), words(b)];
  if (!x.size || !y.size) return false;
  const shared = [...x].filter((w) => y.has(w)).length;
  return shared / Math.min(x.size, y.size) >= 0.6;
}

/**
 * Validates the model's requirement judgements against the ACT text and the employee's own words.
 * @returns {{ items: Array, constraints: Array } | null} null = unusable output
 */
function judge(assessment, { actText, updateText, prep, now, strict = false }) {
  const reported = Array.isArray(assessment?.requirements) ? assessment.requirements : null;
  if (!reported || reported.length === 0) return null;

  let list;
  if (prep.requirements.length) {
    // The requirement list is fixed per ACT: the model must judge every one of them.
    const byId = new Map(reported.map((r) => [String(r?.id), r]));
    if (!prep.requirements.every((r) => byId.has(r.id))) return null;
    list = prep.requirements.map((r) => ({ ...r, model: byId.get(r.id) }));
  } else {
    list = reported
      .filter((r) => r && quoted(r.quote, actText))
      .slice(0, SETTINGS.MAX_REQUIREMENTS)
      .map((r, i) => ({ id: `r${i + 1}`, quote: clip(r.quote, 200), kind: r.kind === 'data' ? 'data' : 'action', ...countOf(r, actText), model: r, givenId: String(r.id) }));
    if (!list.length) return null;
    // One unavailable part must not excuse the whole ACT: ask the model once to split it.
    if (strict && list.some((r) => norm(r.quote).split(' ').length > SETTINGS.LONG_REQUIREMENT_WORDS)) return null;
  }

  const idMap = new Map(list.map((r) => [r.givenId ?? r.id, r.id]));
  const mapId = (id) => idMap.get(String(id)) ?? null;
  const sources = [updateText, ...prep.history.map((h) => h.text)];
  const iso = new Date(now).toISOString();
  const byReq = new Map(prep.constraints.map((c) => [c.requirementId, c]));

  for (const c of Array.isArray(assessment.constraints) ? assessment.constraints : []) {
    const id = mapId(c?.requirementId);
    const req = list.find((r) => r.id === id);
    if (!req) continue;
    if (c.resolved === true) { byReq.delete(id); continue; }
    // Only information or access can be unavailable, never the action the ACT asks for.
    // Judged again here, with their words in view, so one wrong "kind" cannot lock the ask in.
    if (req.kind !== 'data' && req.model.kind !== 'data' && c.missing !== 'information') continue;
    if (!quoted(c.quote, ...sources)) continue;
    const prior = byReq.get(id);
    const term = clip(c.term, 40);
    byReq.set(id, {
      ...(prior ?? { requirementId: id, since: iso, workaroundOffers: 0, workaroundSeen: false }),
      quote: clip(c.quote, 300),
      term: term && quoted(term, c.quote, req.quote) ? term : (prior?.term ?? ''),
      lastReportedAt: iso,
    });
  }

  const items = list.map((r) => {
    let status = ['met', 'not_met', 'blocked'].includes(r.model.status) ? r.model.status : 'not_met';
    if (status === 'met') byReq.delete(r.id);                        // supplied now: no longer blocked
    else if (byReq.has(r.id)) status = 'blocked';                    // remembered: never ask again
    else if (status === 'blocked') status = 'not_met';               // no verified reason
    // "5 coders" means five: code counts the ones the model could name from this update.
    let short = null;
    if (status === 'met' && r.count && Array.isArray(r.model.covered)) {
      const named = new Set(r.model.covered.map(norm).filter((n) => n && ` ${norm(updateText)} `.includes(` ${n} `)));
      if (named.size > 0 && named.size < r.count) { status = 'not_met'; short = named.size; }
    }
    return {
      id: r.id, quote: r.quote, kind: r.model.kind === 'data' ? 'data' : r.kind,
      ...(r.count ? { count: r.count, countQuote: r.countQuote } : {}),
      status, short, evidence: clip(r.model.evidence, 200),
    };
  });

  return { items, constraints: [...byReq.values()].filter((c) => items.some((i) => i.id === c.requirementId && i.status === 'blocked')) };
}

function stripLabel(text) {
  // Also drops a second lead-in the model sometimes writes itself ("the ACT asks:").
  return clip(text, 600).replace(/^(?:(?:to complete this act|you could instead|to strengthen it|optional|the act asks)\s*:\s*)+/i, '')
    .replace(/^the act asks (?:you )?for /i, 'add ').replace(/^the act asks (?:you )?to /i, '');
}

function withLabel(kind, body) {
  const t = stripLabel(body);
  return `${LABELS[kind]}${t.charAt(0).toLowerCase() === t.charAt(0) || /^[A-Z]{2}/.test(t) ? t : t.charAt(0).toLowerCase() + t.slice(1)}`;
}

/** A percentage or decimal in `text` that appears in none of the sources: the model made it up. */
function inventsFigures(text, sources) {
  const figures = (t) => String(t ?? '').match(/\d+\.\d+|\d+(?=\s?%)/g) ?? [];
  const known = new Set(sources.flatMap(figures).map(Number));
  return figures(text).some((n) => !known.has(Number(n)));
}

/** The model's draft for one kind of card, or '' when unusable or it asks for something blocked. */
function draftText(assessment, kind, blockedTerms, sources) {
  let t = stripLabel(assessment?.drafts?.[kind]?.text ?? '');
  if (inventsFigures(t, sources)) {
    // Keep the advice and drop only the made-up example that follows it.
    t = t.replace(/\s*[,;:(–-]?\s*\b(for example|for instance|e\.g\.|such as|like)\b.*$/i, '').replace(/[\s,;:]+$/, '');
    if (t && !/[.!?]$/.test(t)) t += '.';
  }
  if (t.split(/\s+/).filter(Boolean).length < 3 || t.startsWith('{') || inventsFigures(t, sources)) return '';
  if (kind !== 'workaround' && blockedTerms.some((term) => ` ${norm(t)} `.includes(` ${term} `))) return '';
  return t;
}

const variant = (list, n) => list[Math.abs(Number(n) || 0) % list.length];

/**
 * @param {object} args
 *   assessment: the model's JSON; prep: result of prepare(); actText; updateText;
 *   current: { score, validityLabel, repetitionFlag }; focus: weakest quality area; updateCount; now
 * @returns {object|null} null when the model output is unusable (caller retries, then fails)
 */
function decide({ assessment, prep, actText, updateText, current = {}, focus = 'specificity', updateCount = 1, now = new Date(), strict = false }) {
  const judged = judge(assessment, { actText, updateText, prep, now, strict });
  if (!judged) return null;
  const { items, constraints } = judged;
  const { history, baseLevel } = prep;

  const actComplete = items.every((i) => i.status !== 'not_met') ? 'complete' : 'incomplete';
  const good = isGoodUpdate({ ...current, actComplete });
  const goods = [good, ...history.map(isGoodUpdate)];
  const state = computeState(goods);
  const acted = ['yes', 'partly', 'no'].includes(assessment.actedOnLastAdvice) ? assessment.actedOnLastAdvice : 'na';

  const blockedTerms = constraints.map((c) => norm(c.term)).filter(Boolean);
  const sources = [actText, updateText, ...history.map((h) => h.text)];
  // An item that is now met is no longer parked.
  const parked = new Set(prep.parked.filter((t) => {
    const item = items.find((i) => i.id === t);
    return item ? item.status === 'not_met' : !good;
  }));

  let level = baseLevel;
  const doing = good || acted === 'yes' || acted === 'partly';
  const didBefore = history[0] && (isGoodUpdate(history[0]) || ['yes', 'partly'].includes(history[0].actedOnLastAdvice));
  if (doing && didBefore) level = harder(baseLevel);

  /** For a required/quality card: applies "simpler after 2 seen cards", or parks the item. */
  const ask = (kind, topic, text) => {
    if (parked.has(topic)) return null;
    if (seenAsks(history, topic, baseLevel) >= SETTINGS.SEEN_CARDS_BEFORE_SIMPLER) {
      if (baseLevel === 'guided') { parked.add(topic); return null; }
      level = simpler(baseLevel);
    }
    return { decision: kind, topic, recommendation: withLabel(kind, text) };
  };

  let card = null;
  const missing = items.filter((i) => i.status === 'not_met');

  // 1. a required part is missing
  for (const item of missing) {
    const modelMeansThisOne = String(assessment?.drafts?.required?.requirementId ?? '') === item.id || missing.length === 1 || !prep.requirements.length;
    // Fallback wording quotes the ACT; never when that quote names something unavailable.
    const quote = clip(item.quote, 120).replace(/[.\s]+$/, '');
    const text = (item.short !== null && `include all ${item.count} (the ACT says "${item.countQuote}"). This update has ${item.short}.`)
      || (modelMeansThisOne && draftText(assessment, 'required', blockedTerms, sources))
      || (blockedTerms.some((term) => ` ${norm(quote)} `.includes(` ${term} `)) ? '' : `this is still missing: ${quote}.`);
    if (!text) continue;
    card = ask('required', item.id, text);
    if (card) break;
  }

  // 2. something is unavailable and no workaround has been seen yet
  if (!card) {
    for (const c of constraints) {
      c.workaroundSeen = Boolean(c.workaroundSeen)
        || history.some((h) => h.decision === 'workaround' && h.topic === c.requirementId && h.seen);
      if (c.workaroundSeen || (c.workaroundOffers ?? 0) >= SETTINGS.WORKAROUND_MAX_OFFERS) continue;
      const text = draftText(assessment, 'workaround', blockedTerms, sources);
      if (!text) continue;
      c.workaroundOffers = (c.workaroundOffers ?? 0) + 1;
      card = { decision: 'workaround', topic: c.requirementId, recommendation: withLabel('workaround', text) };
      break;
    }
  }

  // 3. weak, but nothing required is missing: one quality improvement
  if (!card && !good && missing.length === 0) {
    const topic = QUALITY_FALLBACK[focus] ? focus : 'specificity';
    card = ask('quality', topic, draftText(assessment, 'quality', blockedTerms, sources) || QUALITY_FALLBACK[topic]);
  }

  // 4-7. a good update never gets a correction
  if (!card && good) {
    const previous = history.map((h) => h.decision);
    if (history.length === 0) {
      card = { decision: 'encourage', topic: 'first', recommendation: TEXTS.first[0] };
    } else if (state !== 'balanced') {
      card = { decision: 'encourage', topic: 'encourage', recommendation: variant(TEXTS.encourage, updateCount) };
    } else if (!previous.slice(0, SETTINGS.KEEP_GAP).includes('keep')) {
      card = { decision: 'keep', topic: 'keep', recommendation: variant(TEXTS.keep, updateCount) };
    } else if (!previous.slice(0, SETTINGS.OPTIONAL_GAP).includes('optional')) {
      const text = draftText(assessment, 'optional', blockedTerms, sources);
      const topic = clip(norm(assessment?.drafts?.optional?.topic).replace(/ /g, '-'), 64);
      const usedTopics = history.slice(0, 5).map((h) => h.topic);
      const sameText = history.some((h) => h.cardText && similar(h.cardText, text));
      const sameIdea = assessment?.drafts?.optional?.repeatsEarlier === true;
      if (text && topic && !usedTopics.includes(topic) && !sameText && !sameIdea) {
        card = { decision: 'optional', topic, recommendation: withLabel('optional', text) };
      }
    }
  }

  if (!card) card = { decision: 'none', topic: null, recommendation: '' };

  return {
    ...card,
    state,
    level,
    needsSupport: parked.size > 0,
    actComplete,
    actedOnLastAdvice: acted,
    requirements: items.map(({ id, quote, kind, count, countQuote }) => ({ id, quote, kind, ...(count ? { count, countQuote } : {}) })),
    parked: [...parked],
    constraints,
    assessment: { requirements: items.map(({ id, status, evidence }) => ({ id, status, evidence })) },
  };
}

/**
 * The little Gen 1 (feedback note) needs from the stored ACT state: how plainly to write, and what the
 * employee already said they cannot get. null when there is nothing to tell it.
 */
function feedbackNote(stored, now = new Date()) {
  const { constraints, baseLevel } = prepare({ stored, now });
  const unavailable = constraints.map((c) => clip(c.quote, 200)).filter(Boolean).slice(0, 3);
  return baseLevel !== 'normal' || unavailable.length ? { level: baseLevel, unavailable } : null;
}

module.exports = {
  SETTINGS, LABELS, TEXTS, actKey, quoted, isGoodUpdate, computeState, prepare, judge, decide, feedbackNote,
};

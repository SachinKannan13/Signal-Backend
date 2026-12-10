// signal_backend/scripts/test-coaching.js
//
// Tests for engine/services/coaching.js ("model judges, code decides") and how its result travels:
// callback payload and the feedback-note settings. No database, no network, no model.
// The scenario text is invented; it only has the SHAPE of a real complaint (a required comparison
// that the employee repeatedly says they cannot get).
//
// Run:  node scripts/test-coaching.js
'use strict';

const assert = require('assert');
const coaching = require('../engine/services/coaching');
const { buildCallbackPayload } = require('../services/details');
const { sanitizePayload } = require('../services/aspireCallback');
const { buildEvaluationUserPrompt } = require('../engine/providers/shared/evaluationPrompt');
const { HabitUpdate } = require('../engine/domain/entities/HabitUpdate');

const results = [];
function check(name, fn) {
  try { fn(); results.push(['PASS', name]); } catch (e) { results.push(['FAIL', `${name} — ${e.message}`]); }
}

const ACT = 'Log the score trend. I will record the current score % and the change from month-start baseline for 5 reviewers.';
const NO_BASE = 'The month start baseline is not available to me in the dashboard.';

const req = (current, baseline) => [
  { id: 'r1', quote: 'record the current score %', kind: 'action', status: current, evidence: 'figures' },
  { id: 'r2', quote: 'the change from month-start baseline', kind: 'data', status: baseline, evidence: '' },
];
const DRAFTS = {
  required: { requirementId: 'r1', text: 'Write the current score % for each of the 5 reviewers.' },
  workaround: { text: 'Use the first value you logged as the starting point and compare today with it.' },
  quality: { text: 'Add the exact figures you saw.' },
  optional: { topic: 'same-reviewers', text: 'Track the same 5 reviewers each time so the trend is comparable.' },
};

/** Runs updates in order the way the live system does: history and stored state carry forward. */
function journey(steps, { seen = true } = {}) {
  const history = [];
  let stored = null;
  const out = [];
  steps.forEach((s, i) => {
    const now = new Date(Date.UTC(2026, 10, 1 + i));
    const prep = coaching.prepare({ history, stored, now });
    const assessment = {
      requirements: req(s.current ?? 'met', s.baseline ?? 'met'),
      constraints: s.constraint ? [{ requirementId: 'r2', quote: s.constraint, term: 'baseline' }] : [],
      actedOnLastAdvice: s.acted ?? 'na',
      drafts: s.drafts ?? DRAFTS,
    };
    const r = coaching.decide({
      assessment, prep, actText: ACT, updateText: s.text, now, updateCount: i + 1,
      current: { score: s.score, validityLabel: 'GOOD', repetitionFlag: 'NONE' },
    });
    assert.ok(r, `update ${i + 1} produced no result`);
    out.push(r);
    history.unshift({
      text: s.text, score: s.score, actComplete: r.actComplete, decision: r.decision, topic: r.topic,
      level: r.level, actedOnLastAdvice: r.actedOnLastAdvice, cardText: r.recommendation,
      seen: seen && Boolean(r.recommendation), createdAt: now.toISOString(),
    });
    stored = {
      requirementsJson: { items: r.requirements, parked: r.parked }, constraintsJson: r.constraints, level: r.level,
    };
  });
  return out;
}

const good = (text, extra = {}) => ({ text, score: 8, baseline: 'blocked', ...extra });

check('complaint journey: unavailable baseline is asked for once, offered a workaround, then never again', () => {
  const r = journey([
    { text: 'Checked the dashboard.', score: 6, current: 'not_met', baseline: 'not_met' },
    { text: 'Opened the dashboard again.', score: 6, current: 'not_met', baseline: 'not_met' },
    good(`Current scores 90, 91, 88, 87, 92 for the five. ${NO_BASE}`, { constraint: NO_BASE }),
    good('Current scores 91, 92, 89, 88, 93 for the five.'),
    good('Current scores 92, 92, 90, 89, 94 for the five.'),
    good('Current scores 93, 93, 91, 90, 95 for the five.'),
    good('Current scores 94, 94, 92, 91, 95 for the five.'),
    good('Looked at trends.', { score: 6, current: 'not_met' }),
    good('Recorded three reviewers only.', { score: 6, current: 'not_met' }),
    good('Current scores 95, 94, 93, 92, 96 for the five.'),
  ]);
  assert.deepStrictEqual(r.slice(0, 2).map((x) => x.decision), ['required', 'required']);
  assert.strictEqual(r[2].decision, 'workaround');
  assert.ok(r[2].recommendation.startsWith('You could instead: '));
  for (const x of r.slice(3)) assert.ok(!/baseline/i.test(x.recommendation), `asked again: ${x.recommendation}`);
  assert.strictEqual(r[3].decision, 'encourage');
  assert.strictEqual(r[7].decision, 'required');
  assert.strictEqual(r[9].decision, 'encourage');
  assert.ok(r.every((x) => !(x.decision === 'optional' && x.actComplete === 'incomplete')));
});

check('a good update never gets a correction; balanced gives keep, then at most 1 optional in 3, else no card', () => {
  const steps = Array.from({ length: 9 }, (_, i) => good(`All five figures logged, day ${i}.`, { baseline: 'met' }));
  const d = journey(steps).map((x) => x.decision);
  assert.deepStrictEqual(d.slice(0, 3), ['encourage', 'encourage', 'keep']);
  assert.ok(!d.some((x) => x === 'required' || x === 'quality'));
  assert.strictEqual(d.filter((x) => x === 'optional').length, 1, 'the same optional topic is never repeated');
  assert.ok(d.includes('none'));
});

check('a named count is checked by code: 3 of 5 is incomplete even if the model says met', () => {
  const act = 'Record the score for 5 reviewers each day.';
  const text = 'Asha 90, Bimal 88, Carol 91.';
  const assessment = {
    requirements: [{ id: 'r1', quote: 'Record the score', kind: 'action', status: 'met', count: 5, countQuote: '5 reviewers', covered: ['Asha', 'Bimal', 'Carol', 'Invented Name'] }],
    drafts: {},
  };
  const r = coaching.decide({ assessment, prep: coaching.prepare({}), actText: act, updateText: text, current: { score: 9 } });
  assert.strictEqual(r.actComplete, 'incomplete');
  assert.strictEqual(r.decision, 'required');
  assert.ok(r.recommendation.includes('all 5') && r.recommendation.includes('has 3'), r.recommendation);
  assert.strictEqual(r.requirements[0].count, 5);
});

check('a reworded repeat of a recent optional idea is not shown again', () => {
  const optional = (topic, who) => ({ optional: { topic, text: `Test a scenario where the list is reviewed but ${who} is not listed, to see how the rule applies.` } });
  const steps = Array.from({ length: 7 }, (_, i) => good(`All five figures logged, day ${i}.`, { baseline: 'met', drafts: optional(`topic-${i}`, `drug${i}`) }));
  assert.strictEqual(journey(steps).filter((x) => x.decision === 'optional').length, 1);
});

check('a whole-sentence requirement is rejected on the first try, so it gets split', () => {
  const assessment = { requirements: [{ id: 'r1', quote: ACT.split('. ')[1], kind: 'data', status: 'met' }], drafts: {} };
  const args = { assessment, prep: coaching.prepare({}), actText: ACT, updateText: 'x', current: { score: 8 } };
  assert.strictEqual(coaching.decide({ ...args, strict: true }), null);
  assert.ok(coaching.decide({ ...args, strict: false }), 'accepted on the retry rather than losing the card');
});

check('a card with made-up figures is replaced by plain wording', () => {
  const assessment = {
    requirements: [{ id: 'r1', quote: 'record the current score %', kind: 'action', status: 'not_met' }],
    drafts: { required: { requirementId: 'r1', text: 'Add it, for example: Asha 18.00%, change +2.00%.' } },
  };
  const r = coaching.decide({ assessment, prep: coaching.prepare({}), actText: ACT, updateText: 'Asha 90%.', current: { score: 5 } });
  assert.ok(!r.recommendation.includes('18.00') && r.recommendation.includes('record the current score'), r.recommendation);
});

check('a requirement mislabelled "action" can still be unavailable when information is what is missing', () => {
  const r = coaching.decide({
    prep: coaching.prepare({}), actText: ACT, updateText: `Scores logged. ${NO_BASE}`, current: { score: 8 },
    assessment: {
      requirements: req('met', 'blocked').map((x) => ({ ...x, kind: 'action' })),
      constraints: [{ requirementId: 'r2', quote: NO_BASE, term: 'baseline', missing: 'information' }],
      drafts: DRAFTS,
    },
  });
  assert.strictEqual(r.decision, 'workaround');
});

check('only the made-up example is cut from a card, the advice stays', () => {
  const assessment = {
    requirements: [{ id: 'r1', quote: 'record the current score %', kind: 'action', status: 'not_met' }],
    drafts: { required: { requirementId: 'r1', text: 'Add the current score for each reviewer, like "+2%" or "-1%".' } },
  };
  const r = coaching.decide({ assessment, prep: coaching.prepare({}), actText: ACT, updateText: 'Looked.', current: { score: 5 } });
  assert.strictEqual(r.recommendation, 'To complete this ACT: add the current score for each reviewer.');
});

check('an optional idea the model marks as a repeat is not shown', () => {
  const steps = Array.from({ length: 6 }, (_, i) => good(`All five figures logged, day ${i}.`, {
    baseline: 'met', drafts: { optional: { topic: `t${i}`, text: `Completely different wording number ${i} here.`, repeatsEarlier: true } },
  }));
  assert.ok(!journey(steps).some((x) => x.decision === 'optional'));
});

check('feedback note counts named items and varies its focus, only when there is history', () => {
  const hu = new HabitUpdate({ name: 'n', programName: 'p', taskName: 't', taskDescription: 'd', textUpdate: 'x' });
  const at = (turn) => buildEvaluationUserPrompt(hu, { coachingNote: { level: 'normal', turn }, previousFeedback: 'You logged it.' });
  assert.ok(at(2).includes('only N of M'));
  assert.notStrictEqual(at(2), at(3), 'consecutive notes get a different focus');
  assert.ok(!buildEvaluationUserPrompt(hu, {}).includes('only N of M'), 'a first update is unchanged');
});

check('a lead-in the model wrote itself is not doubled', () => {
  const assessment = {
    requirements: [{ id: 'r1', quote: ACT.split(' ').slice(0, 5).join(' '), kind: 'data', status: 'not_met' }],
    drafts: { required: { requirementId: 'r1', text: 'The ACT asks: log how many came back today.' } },
  };
  const r = coaching.decide({ assessment, prep: coaching.prepare({}), actText: ACT, updateText: 'Done.', current: { score: 3 } });
  assert.strictEqual(r.recommendation, 'To complete this ACT: log how many came back today.');
  assessment.drafts.required.text = 'The ACT asks for the number that came back today.';
  const again = coaching.decide({ assessment, prep: coaching.prepare({}), actText: ACT, updateText: 'Done.', current: { score: 3 } });
  assert.strictEqual(again.recommendation, 'To complete this ACT: add the number that came back today.');
});

check('state follows the last 3 updates: new, balanced, increased, decreased', () => {
  assert.strictEqual(coaching.computeState([true, true]), 'new');
  assert.strictEqual(coaching.computeState([true, true, true]), 'balanced');
  assert.strictEqual(coaching.computeState([false, true, true]), 'increased');
  assert.strictEqual(coaching.computeState([false, false, true]), 'decreased');
  assert.strictEqual(coaching.isGoodUpdate({ score: 9, actComplete: 'incomplete' }), false);
  assert.strictEqual(coaching.isGoodUpdate({ score: 9, repetitionFlag: 'REPEAT' }), false);
});

check('counter-case: "could not do it" about a core action is not accepted as a constraint', () => {
  const text = 'I could not record the current score today.';
  const prep = coaching.prepare({});
  const r = coaching.decide({
    prep, actText: ACT, updateText: text, current: { score: 3 },
    assessment: {
      requirements: req('blocked', 'met'),
      constraints: [{ requirementId: 'r1', quote: text, term: 'score' }],
      drafts: DRAFTS,
    },
  });
  assert.strictEqual(r.decision, 'required');
  assert.deepStrictEqual(r.constraints, []);
});

check('invented evidence is rejected: requirement not in the ACT, or a constraint the employee never said', () => {
  const prep = coaching.prepare({});
  const base = { prep, actText: ACT, updateText: 'Logged figures.', current: { score: 6 } };
  assert.strictEqual(coaching.decide({
    ...base, assessment: { requirements: [{ id: 'r1', quote: 'write a reflection about blockers', status: 'not_met' }] },
  }), null);
  const r = coaching.decide({
    ...base,
    assessment: { requirements: req('met', 'blocked'), constraints: [{ requirementId: 'r2', quote: 'the baseline was removed' }], drafts: DRAFTS },
  });
  assert.strictEqual(r.actComplete, 'incomplete');
  assert.deepStrictEqual(r.constraints, []);
});

check('unfixed after seen cards: normal, then simple, then guided, then stop and flag for support', () => {
  const stuck = () => ({ text: 'Looked at the dashboard.', score: 4, current: 'not_met', acted: 'no' });
  const r = journey(Array.from({ length: 9 }, stuck));
  assert.deepStrictEqual(r.slice(0, 2).map((x) => x.level), ['normal', 'normal']);
  assert.strictEqual(r[2].level, 'simple');
  assert.strictEqual(r[4].level, 'guided');
  assert.strictEqual(r[6].decision === 'required', false, 'the same item is not repeated forever');
  assert.ok(r[6].needsSupport);
});

check('unseen cards never lower the level', () => {
  const stuck = () => ({ text: 'Looked at the dashboard.', score: 4, current: 'not_met', acted: 'no' });
  const r = journey(Array.from({ length: 6 }, stuck), { seen: false });
  assert.ok(r.every((x) => x.level === 'normal' && !x.needsSupport));
});

check('constraints expire after 30 days; a long gap restarts the state but keeps them', () => {
  const now = new Date('2026-12-01');
  const c = (days) => ({ constraintsJson: [{ requirementId: 'r2', quote: NO_BASE, lastReportedAt: new Date(now - days * 864e5).toISOString() }] });
  assert.strictEqual(coaching.prepare({ stored: c(10), now }).constraints.length, 1);
  assert.strictEqual(coaching.prepare({ stored: c(40), now, history: [{ createdAt: '2026-11-30' }] }).constraints.length, 0);
  const back = coaching.prepare({ stored: c(40), now, history: [{ score: 9, createdAt: '2026-10-01' }] });
  assert.strictEqual(back.history.length, 0);
  assert.strictEqual(back.constraints.length, 1);
});

check('callback: "none" carries the decision but no text; a failed result carries no coaching data', () => {
  const [r] = journey([good('All five figures logged.', { baseline: 'met' })]);
  const p = sanitizePayload(buildCallbackPayload({
    feedbackId: 'a', result: { failed: false, noCard: true, recommendation: '', coaching: { ...r, decision: 'none' }, act: { key: 'k', taskName: 't' } },
  }));
  assert.strictEqual(p.status, 'none');
  assert.ok(!('recommendation' in p));
  assert.strictEqual(p.recDecision, 'none');
  assert.strictEqual(p.actKey, 'k');
  assert.ok(p.requirements.items.length === 2);
  const f = buildCallbackPayload({ feedbackId: 'a', result: { failed: true, failureReason: 'x', coaching: r } });
  assert.ok(!('recDecision' in f));
});

check('feedback-note settings reach the Gen 1 prompt only when there is something to say', () => {
  const hu = new HabitUpdate({ name: 'n', programName: 'p', taskName: 't', taskDescription: 'd', textUpdate: 'x' });
  assert.strictEqual(coaching.feedbackNote({ level: 'normal' }), null);
  assert.ok(!buildEvaluationUserPrompt(hu, { coachingNote: null }).includes('FEEDBACK NOTE SETTINGS'));
  const note = coaching.feedbackNote({ level: 'simple', constraintsJson: [{ quote: NO_BASE, lastReportedAt: new Date().toISOString() }] });
  const prompt = buildEvaluationUserPrompt(hu, { coachingNote: note });
  assert.ok(prompt.includes('everyday words') && prompt.includes(NO_BASE) && prompt.includes('never any score'));
});

const failed = results.filter(([s]) => s === 'FAIL');
for (const [status, name] of results) console.log(`${status === 'PASS' ? '✓' : '✗'} ${name}`);
console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
process.exit(failed.length ? 1 : 0);

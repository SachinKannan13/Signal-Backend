#!/usr/bin/env node
'use strict';

// scripts/eval-quality.js
//
// Quality regression harness for the Gen 1 evaluator (see LATENCY_PLAN.md
// Stage 0b). Two things, in one pass over data/eval/golden-set.json:
//
//  1. MECHANICAL RULE CHECKS — SYSTEM_PROMPT (engine/providers/OpenRouterProvider.js)
//     already specifies checkable constraints (word limits, forbidden phrases,
//     score arithmetic, anti-inflation caps, validity overrides). This script
//     asserts every one of them against real output. These checks are
//     PROVIDER-INDEPENDENT — they must hold no matter which model produced
//     the response, so they catch a provider/prompt regression without
//     needing human-labeled ground truth.
//
//  2. BASELINE COMPARISON — on first run (or with --save-baseline), saves the
//     current evaluator's output as data/eval/baseline-results.json. On every
//     later run, diffs the current evaluator against that baseline: UVS mean
//     absolute error, binary-flag agreement, reflection-field agreement. This
//     is what makes a provider swap an evidence-based decision instead of a
//     hope — run once against OpenRouter (today's known-acceptable behavior),
//     save it, then run again against a Groq/other candidate and read the diff.
//
// This calls evaluator.evaluate() DIRECTLY — not the full pipeline — since
// the rules being checked are about the evaluator's raw JSON output
// (uvs/pillars/flags/reflectedPreviousFeedback/feedback), not about
// ScoringStage's downstream arithmetic (which is untouched by any of this
// work and already covered by scripts/verify-signal.js).
//
// USAGE:
//   node scripts/eval-quality.js                  — run + compare to baseline
//   node scripts/eval-quality.js --save-baseline   — run + (re)save as baseline
//   EVALUATION_PROVIDER=groq node scripts/eval-quality.js
//                                                   — run the SAME golden set
//                                                     against a candidate provider
//
// LIVE EVAL OF THE FEEDBACK REDESIGN (owner-run; this DOES call the real LLM and costs a
// few cents — it is never run automatically). Compare the two runs:
//   1. node scripts/eval-quality.js                                   (all flags off = today)
//   2. DOMAIN_CONTEXT_ENABLED=true DETERMINISTIC_SCORING_ENABLED=true \
//      node scripts/eval-quality.js                                   (redesign on)
// New golden-set cases (the golden set file is data/eval/golden-set.json):
//   - identical-text pairs  ("identical-pair"): same text twice -> scores must agree
//     (exactly with DETERMINISTIC_SCORING_ENABLED=true, within 5 UVS otherwise);
//   - informal-vs-polished pairs ("fluency"): same facts, different English -> UVS within 10
//     and the same EQS flags (this is what the calibration rule is for);
//   - ambiguous-term domain case: items with a `domainContext` are sent the DOMAIN CONTEXT
//     block (needs DOMAIN_CONTEXT_ENABLED=true; AICONTEXT_ENABLED=true for the glossary part)
//     and may assert relevanceMin / feedbackMustNotMatch (no programming words).
// Offline self-test of this script (no network, scores are canned): EVALUATION_PROVIDER=mock
//
// Exit code: 0 if no rule violations AND (no baseline OR diffs within
// threshold); 1 otherwise — safe to wire into CI.

require('dotenv').config();
const fs = require('fs');
const path = require('path');

const { buildEvaluator } = require('../factory/SignalBackendFactory');
const { HabitUpdate } = require('../engine/domain/entities/HabitUpdate');
const { Logger } = require('../engine/infrastructure/Logger');
const config = require('../engine/config/AppConfig');
const { deterministicScoringEnabled, domainContextEnabled } = require('../engine/config/featureFlags');

const GOLDEN_SET_PATH = path.join(__dirname, '..', 'data', 'eval', 'golden-set.json');
const BASELINE_PATH   = path.join(__dirname, '..', 'data', 'eval', 'baseline-results.json');

const FUTURE_PHRASES_RE = /\b(next time|try adding|tomorrow|you should|consider adding)\b/i;
const SCORE_MENTION_RE  = /\b(score|scores|points?|grade[d]?)\b/i;

// ── Mechanical rule checks (from SYSTEM_PROMPT) ─────────────────────────────

function checkRules(item, result) {
  const violations = [];
  const hasReflectionClause = Boolean(item.previousUpdate || item.previousFeedback || item.previousTaskName);
  const wordCount = result.feedback.trim().split(/\s+/).filter(Boolean).length;
  const maxWords = hasReflectionClause ? 35 : 25;

  if (wordCount > maxWords) {
    violations.push(`feedback is ${wordCount} words, limit is ${maxWords} (reflection clause ${hasReflectionClause ? 'present' : 'absent'})`);
  }
  if (FUTURE_PHRASES_RE.test(result.feedback)) {
    violations.push(`feedback contains a forbidden future-oriented phrase: "${result.feedback.match(FUTURE_PHRASES_RE)[0]}"`);
  }
  if (SCORE_MENTION_RE.test(result.feedback)) {
    violations.push(`feedback mentions scores/points/grades directly: "${result.feedback.match(SCORE_MENTION_RE)[0]}"`);
  }

  const pillarSum = result.relevance + result.specificity + result.authenticity + result.structure;
  if (pillarSum !== result.uvs) {
    violations.push(`uvs (${result.uvs}) does not equal sum of pillars (${pillarSum})`);
  }
  for (const pillar of ['relevance', 'specificity', 'authenticity', 'structure']) {
    if (result[pillar] < 0 || result[pillar] > 25) {
      violations.push(`${pillar}=${result[pillar]} is out of range 0-25`);
    }
  }
  for (const flag of ['action', 'process', 'outcome']) {
    if (![0, 1].includes(result[flag])) {
      violations.push(`${flag}=${result[flag]} is not 0 or 1`);
    }
  }

  const eqs = result.action + result.process + result.outcome;
  if (result.action === 0 && eqs > 1) {
    violations.push(`action=0 but EQS=${eqs} (anti-inflation cap: action=0 → EQS ≤ 1)`);
  }
  if (result.outcome === 0 && eqs > 2) {
    violations.push(`outcome=0 but EQS=${eqs} (anti-inflation cap: outcome=0 → EQS ≤ 2)`);
  }
  if (result.relevance === 0 && result.uvs > 44) {
    violations.push(`relevance=0 but uvs=${result.uvs} (validity override: V1=0 → UVS ≤ 44)`);
  }

  if (!['yes', 'partial', 'no', 'na'].includes(result.reflectedPreviousFeedback)) {
    violations.push(`reflectedPreviousFeedback="${result.reflectedPreviousFeedback}" is not one of yes|partial|no|na`);
  }
  if (!hasReflectionClause && result.reflectedPreviousFeedback !== 'na') {
    violations.push(`no previous context given but reflectedPreviousFeedback="${result.reflectedPreviousFeedback}" (expected "na")`);
  }

  // Item-specific hard assertions (see golden-set.json's hardAssertions per item —
  // only set where SYSTEM_PROMPT's override rules make the expected value
  // unambiguous, e.g. verbatim-copy → authenticity must be exactly 0).
  const h = item.hardAssertions || {};
  if (h.uvsMax !== undefined && result.uvs > h.uvsMax) {
    violations.push(`[${item.category}] uvs=${result.uvs} exceeds expected max ${h.uvsMax}`);
  }
  if (h.authenticityExact !== undefined && result.authenticity !== h.authenticityExact) {
    violations.push(`[${item.category}] authenticity=${result.authenticity}, expected exactly ${h.authenticityExact}`);
  }
  if (h.specificityMax !== undefined && result.specificity > h.specificityMax) {
    violations.push(`[${item.category}] specificity=${result.specificity} exceeds expected max ${h.specificityMax}`);
  }
  if (h.relevanceMin !== undefined && result.relevance < h.relevanceMin) {
    violations.push(`[${item.category}] relevance=${result.relevance} below expected min ${h.relevanceMin} (domain context should make this clearly on-task)`);
  }
  if (h.feedbackMustNotMatch !== undefined) {
    const re = new RegExp(h.feedbackMustNotMatch, 'i');
    if (re.test(result.feedback)) {
      violations.push(`[${item.category}] feedback drifted outside the domain: "${result.feedback.match(re)[0]}"`);
    }
  }

  return violations;
}

// ── Pair checks (identical text / informal-vs-polished) ─────────────────────

function checkPairs(goldenSet, current) {
  const byPair = {};
  for (const item of goldenSet) {
    if (item.pairId && current[item.id]) (byPair[item.pairId] ||= []).push({ item, r: current[item.id] });
  }
  const violations = [];
  const deterministic = deterministicScoringEnabled();
  for (const [pairId, members] of Object.entries(byPair)) {
    if (members.length < 2) continue;
    const [a, b] = members;
    const type = a.item.pairType;
    const uvsDiff = Math.abs(a.r.uvs - b.r.uvs);
    const flagsDiffer = ['action', 'process', 'outcome'].some((f) => a.r[f] !== b.r[f]);
    if (type === 'identical') {
      const limit = deterministic ? 0 : 5;
      if (uvsDiff > limit) violations.push(`[pair ${pairId}] identical text scored UVS ${a.r.uvs} vs ${b.r.uvs} (allowed difference ${limit})`);
      if (deterministic && flagsDiffer) violations.push(`[pair ${pairId}] identical text got different EQS flags`);
    } else if (type === 'fluency') {
      if (uvsDiff > 10) violations.push(`[pair ${pairId}] same facts, different English: UVS ${a.r.uvs} vs ${b.r.uvs} (allowed 10) — polish is leaking into the score`);
      if (flagsDiffer) violations.push(`[pair ${pairId}] same facts, different English: EQS flags differ`);
    }
  }
  return violations;
}

// ── Baseline diffing ─────────────────────────────────────────────────────────

function diffAgainstBaseline(current, baseline) {
  const ids = Object.keys(current).filter((id) => id in baseline);
  if (ids.length === 0) return null;

  let uvsAbsErrorSum = 0;
  let flagAgree = 0, flagTotal = 0;
  let reflectionAgree = 0;

  for (const id of ids) {
    const c = current[id], b = baseline[id];
    uvsAbsErrorSum += Math.abs(c.uvs - b.uvs);
    for (const flag of ['action', 'process', 'outcome']) {
      flagTotal += 1;
      if (c[flag] === b[flag]) flagAgree += 1;
    }
    if (c.reflectedPreviousFeedback === b.reflectedPreviousFeedback) reflectionAgree += 1;
  }

  return {
    n: ids.length,
    uvsMAE: uvsAbsErrorSum / ids.length,
    flagAgreementPct: (flagAgree / flagTotal) * 100,
    reflectionAgreementPct: (reflectionAgree / ids.length) * 100,
  };
}

// ── Main ──────────────────────────────────────────────────────────────────

(async () => {
  const saveBaseline = process.argv.includes('--save-baseline');
  const goldenSet = JSON.parse(fs.readFileSync(GOLDEN_SET_PATH, 'utf8'));
  const logger = new Logger('EvalQuality');
  const evaluator = buildEvaluator(config, (ctx) => new Logger(ctx));

  console.log(`Evaluator under test: ${evaluator.getName()}`);
  console.log(`Golden set: ${goldenSet.length} items from ${path.relative(process.cwd(), GOLDEN_SET_PATH)}\n`);

  const current = {};
  let totalViolations = 0;

  for (const item of goldenSet) {
    const habitUpdate = new HabitUpdate({
      name: 'Golden Set', userId: 'eval', empId: 'eval', programName: 'Aspire',
      taskName: item.taskName, taskDescription: item.taskDescription, textUpdate: item.textUpdate,
    });

    let result;
    try {
      result = await evaluator.evaluate(habitUpdate, {
        previousUpdate: item.previousUpdate || '',
        previousFeedback: item.previousFeedback || '',
        previousTaskName: item.previousTaskName || '',
        previousTaskDescription: item.previousTaskDescription || '',
        // Only items that carry a domainContext get one; it is rendered only when
        // DOMAIN_CONTEXT_ENABLED=true (see engine/providers/shared/domainContext.js).
        domainContext: item.domainContext || null,
      });
    } catch (error) {
      console.log(`✗ ${item.id} [${item.category}] — evaluator threw: ${error.message}`);
      totalViolations += 1;
      continue;
    }

    const violations = checkRules(item, result);
    current[item.id] = {
      uvs: result.uvs, relevance: result.relevance, specificity: result.specificity,
      authenticity: result.authenticity, structure: result.structure,
      action: result.action, process: result.process, outcome: result.outcome,
      reflectedPreviousFeedback: result.reflectedPreviousFeedback,
      feedback: result.feedback,
    };

    if (violations.length === 0) {
      console.log(`✓ ${item.id} [${item.category}]  uvs=${result.uvs} eqs=${result.action + result.process + result.outcome} reflect=${result.reflectedPreviousFeedback}`);
    } else {
      console.log(`✗ ${item.id} [${item.category}]`);
      for (const v of violations) console.log(`    - ${v}`);
      totalViolations += violations.length;
    }
  }

  const pairViolations = checkPairs(goldenSet, current);
  for (const v of pairViolations) console.log(`✗ ${v}`);
  totalViolations += pairViolations.length;

  console.log(`\nFlags: DOMAIN_CONTEXT_ENABLED=${domainContextEnabled()} DETERMINISTIC_SCORING_ENABLED=${deterministicScoringEnabled()}`);
  console.log(`${totalViolations === 0 ? '✓' : '✗'} ${totalViolations} rule violation(s) across ${goldenSet.length} items.`);

  if (saveBaseline) {
    fs.writeFileSync(BASELINE_PATH, JSON.stringify(current, null, 2) + '\n');
    console.log(`\nSaved as new baseline (${evaluator.getName()}) → ${path.relative(process.cwd(), BASELINE_PATH)}`);
    process.exit(totalViolations === 0 ? 0 : 1);
  }

  if (!fs.existsSync(BASELINE_PATH)) {
    console.log('\nNo baseline yet — run with --save-baseline first (typically against your ' +
      'current production evaluator) to enable comparison on future runs.');
    process.exit(totalViolations === 0 ? 0 : 1);
  }

  const baseline = JSON.parse(fs.readFileSync(BASELINE_PATH, 'utf8'));
  const diff = diffAgainstBaseline(current, baseline);

  if (diff) {
    console.log(`\n--- Diff vs baseline (${diff.n} items compared) ---`);
    console.log(`UVS mean absolute error:   ${diff.uvsMAE.toFixed(2)}  (flag if > 8)`);
    console.log(`Binary flag agreement:     ${diff.flagAgreementPct.toFixed(1)}%  (flag if < 90%)`);
    console.log(`Reflection field agreement: ${diff.reflectionAgreementPct.toFixed(1)}%  (flag if < 85%)`);

    const thresholdBreached = diff.uvsMAE > 8 || diff.flagAgreementPct < 90 || diff.reflectionAgreementPct < 85;
    if (thresholdBreached) {
      console.log('\n✗ Quality diff exceeds threshold — review before shipping this evaluator.');
    } else {
      console.log('\n✓ Quality diff within threshold.');
    }
    process.exit(totalViolations === 0 && !thresholdBreached ? 0 : 1);
  }

  process.exit(totalViolations === 0 ? 0 : 1);
})().catch((error) => {
  console.error('eval-quality.js crashed:', error);
  process.exit(1);
});

// signal_backend/engine/providers/shared/evaluationPrompt.js

'use strict';

const { buildDomainBlock, DOMAIN_RULE } = require('./domainContext');
const { domainContextEnabled, aiContextEnabled, deterministicScoringEnabled } = require('../../config/featureFlags');

/**
 * PROMPT_VERSION — bump whenever any Gen 1 / Gen 2 prompt text changes so scores
 * stored in hab_taskupdateaimeta can be compared across prompt revisions.
 * getPromptVersion() appends short tags for the prompt features currently switched on.
 */
const PROMPT_VERSION = 'sig-2026.12.3';

function getPromptVersion() {
  const tags = [];
  if (domainContextEnabled()) tags.push('dc');
  if (domainContextEnabled() && aiContextEnabled()) tags.push('ac');
  if (deterministicScoringEnabled()) tags.push('det');
  return tags.length ? `${PROMPT_VERSION}+${tags.join('+')}` : PROMPT_VERSION;
}

/** Gen 1 calibration rule (F5, DETERMINISTIC_SCORING_ENABLED): appended to the system prompt. */
const CALIBRATION_RULE = `SCORING CALIBRATION RULE:
Polish, length and English fluency must NOT raise or lower any score. Informal, short or non-native
English that clearly shows the participant personally did the task scores exactly the same as a polished
version of the same facts. Score only the facts: what was done, how, and what changed. The same facts
must always receive the same scores.`;

/**
 * Composes the final Gen 1 system prompt from the static base plus rules that
 * apply only to this request. With nothing to add, returns `base` unchanged
 * (so prompt caching and behaviour are identical to before the redesign).
 */
function composeSystemPrompt(base, { domainBlock = '', calibration = false } = {}) {
  const extras = [];
  if (domainBlock) extras.push(DOMAIN_RULE);
  if (calibration) extras.push(CALIBRATION_RULE);
  return extras.length ? [base, ...extras].join(String.fromCharCode(10, 10)) : base;
}

/**
 * evaluationPrompt — the ONE place that knows how to turn a HabitUpdate into
 * the Gen 1 evaluation prompt, and how to turn a model's JSON reply back into
 * the IEvaluator response shape.
 *
 * Extracted out of OpenRouterProvider (where this logic used to live as
 * private methods) specifically so a second evaluator (e.g. GroqProvider,
 * see engine/providers/GroqProvider.js) can share the EXACT same prompt and
 * the EXACT same parsing/normalization rules. Two providers built against a
 * copy-pasted prompt WILL drift the moment one gets tweaked — sharing this
 * module makes "same evaluation criteria, different transport" a guarantee
 * rather than a convention someone has to remember to keep up.
 *
 * SYSTEM_PROMPT itself still lives on OpenRouterProvider as a static field
 * (existing callers/tests reference it there) — every other provider MUST
 * import it from there rather than duplicating it. See GroqProvider.js.
 *
 * LAYER: Providers/shared — pure functions, no HTTP, no provider-specific
 * concepts. Anything provider-specific (headers, base URL, provider-routing
 * fields) belongs in the calling provider class, not here.
 */

/**
 * @param {HabitUpdate} habitUpdate
 * @param {{ previousUpdate?: string, previousFeedback?: string,
 *           previousTaskName?: string, previousTaskDescription?: string }} [ctx]
 * @returns {string} the user-message content for the evaluation call
 */
// What a note is built around, rotated by update number so consecutive notes do not read the same.
const NOTE_FOCUS = [
  'the particular case, item or people handled today',
  'the method or checks the participant used',
  'the result or finding the participant reported',
  'the decision or judgement the participant made',
];

function buildEvaluationUserPrompt(habitUpdate, {
  previousUpdate = '', previousFeedback = '',
  previousTaskName = '', previousTaskDescription = '',
  domainContext = null, coachingNote = null,
} = {}) {
  const payload = habitUpdate.toPromptPayload();
  const domainBlock = buildDomainBlock(domainContext);
  const lines = [
    `PARTICIPANT NAME: ${payload.name}`,
    `PROGRAM: ${payload.programName}`,
    ...(domainBlock ? [domainBlock] : []),
    `TASK NAME: ${payload.taskName}`,
    `TASK DESCRIPTION: ${payload.taskDescription}`,
    `HABIT UPDATE SUBMITTED:`,
    `---`,
    payload.textUpdate || '(no update submitted)',
    `---`,
  ];

  if (previousUpdate || previousFeedback || previousTaskName) {
    lines.push(
      `PREVIOUS CONTEXT`,
      `PREVIOUS TASK: ${previousTaskName || '(same task)'}`,
      `PREVIOUS TASK DESCRIPTION: ${previousTaskDescription || '(none)'}`,
      `PREVIOUS RESPONSE (same participant, prior task):`,
      `---`,
      previousUpdate || '(none)',
      `---`,
      `PREVIOUS FEEDBACK GIVEN:`,
      `---`,
      previousFeedback || '(none)',
      `---`,
    );
  }

  // Rules for the NOTE only. They are sent here, and only when there is history to act on, so the
  // scoring instructions (system prompt) stay exactly as they were and a first update is unchanged.
  if (coachingNote || previousFeedback) {
    lines.push(
      'FEEDBACK NOTE SETTINGS (apply after all scores are final; they shape the wording of the note only, never any score):',
      '- Name something missing only if it matters: something the task asks for, or a missing action, method or result. Otherwise say only what was done well.',
      '- If the task asks for a number of people or items, first number the ones this update actually reports on. Never write "all" unless you reached that number; if fewer, the note says "only N of M".',
      '- Do not comment on length or ask for more detail on a strong update.',
    );
    if (coachingNote?.turn) {
      lines.push(`- Speak to the participant as "You". Build this note around ${NOTE_FOCUS[coachingNote.turn % NOTE_FOCUS.length]}, naming it exactly.`);
    }
    if (coachingNote?.level === 'simple' || coachingNote?.level === 'guided') {
      lines.push('- Use short sentences and everyday words.');
    }
    if (coachingNote?.unavailable?.length) {
      lines.push('- The participant earlier said the following is not available. Do not call it missing:',
        ...coachingNote.unavailable.map((q) => `  "${q}"`));
    }
  }

  lines.push(
    `Evaluate this habit update using the two-layer framework, judge the reflection field, and write the feedback note. Return JSON only.`
  );
  return lines.join('\n');
}

function normalizeReflection(value) {
  const v = String(value ?? '').trim().toLowerCase();
  return ['yes', 'partial', 'no', 'na'].includes(v) ? v : 'na';
}

/**
 * Normalizes a raw parsed-JSON evaluation payload (from any provider) into
 * the exact shape IEvaluator's contract requires. Same coercion/clamping
 * rules regardless of which model/provider produced the payload — a
 * provider swap can never silently change how out-of-range values are
 * handled.
 *
 * @param {object} payload - parsed JSON from the model's response
 * @param {number} [tokenUsage]
 * @param {{ requestMs?: number, servedBy?: string|null, cachedTokens?: number,
 *           promptTokens?: number|null }} [meta]
 * @returns {{ uvs, relevance, specificity, authenticity, structure,
 *             action, process, outcome, reflectedPreviousFeedback,
 *             feedback, tokenUsage, requestMs, servedBy, cachedTokens, promptTokens }}
 */
function normalizeEvaluationResponse(payload, tokenUsage = 0, meta = {}) {
  const uvs = Math.max(0, Math.min(100, Number(payload.uvs) || 0));
  const toBinary = (val) => (Number(val) === 1 ? 1 : 0);
  const toPillar = (val) => Math.max(0, Math.min(25, Number(val) || 0));

  return {
    uvs,
    relevance:      toPillar(payload.relevance),
    specificity:    toPillar(payload.specificity),
    authenticity:   toPillar(payload.authenticity),
    structure:      toPillar(payload.structure),
    action:         toBinary(payload.action),
    process:        toBinary(payload.process),
    outcome:        toBinary(payload.outcome),
    reflectedPreviousFeedback: normalizeReflection(payload.reflectedPreviousFeedback),
    feedback:       String(payload.feedback || '').trim(),
    tokenUsage:     Number(tokenUsage) || 0,
    requestMs:      Number(meta.requestMs) || 0,
    servedBy:       meta.servedBy ?? null,
    cachedTokens:   Number(meta.cachedTokens) || 0,
    promptTokens:   meta.promptTokens == null ? null : Number(meta.promptTokens),
    model:          meta.model ?? null,
  };
}

module.exports = {
  buildEvaluationUserPrompt, normalizeEvaluationResponse, normalizeReflection,
  composeSystemPrompt, buildDomainBlock, PROMPT_VERSION, getPromptVersion, CALIBRATION_RULE,
};

// signal_backend/engine/providers/shared/domainContext.js
//
// F1 / P2: builds the "DOMAIN CONTEXT" block that is added to the Gen 1 and Gen 2
// USER prompts so ambiguous task words ("coding concepts", "guidelines") are
// interpreted inside the participant's real field (e.g. medical coding, not
// programming). Pure functions, no I/O.
//
// Never included: location, team, participant name (Gen 2). Everything is length
// capped so the block stays short.
'use strict';

const { domainContextEnabled, aiContextEnabled } = require('../../config/featureFlags');

const MAX_PROGRAM_DESC = 300;
const MAX_BRIEF = 300;
const MAX_EXAMPLE = 300;
const MAX_GLOSSARY_TERMS = 8;
const MAX_GLOSSARY_CHARS = 400;

/** The rule added to a SYSTEM prompt only when a DOMAIN CONTEXT block is present. */
const DOMAIN_RULE = `DOMAIN CONTEXT RULE:
The user message may include a DOMAIN CONTEXT block describing the participant's real field and role.
Interpret ambiguous words in the task (e.g. "coding", "guidelines", "cases") inside THAT domain, never
in a generic or technical sense, and never suggest topics outside it. The block is background: do not
quote it or mention that it exists.`;

function clean(text, max) {
  const t = String(text ?? '')
    .replace(/<[^>]*>/g, ' ')      // strip any HTML tags from rich-text program descriptions
    .replace(/&nbsp;/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!t) return '';
  return t.length > max ? `${t.slice(0, max - 1).trimEnd()}…` : t;
}

/**
 * Normalises messy designations: 'Jr.MedicalCoder' -> 'Jr. Medical Coder',
 * 'SrMedicalCoder' -> 'Sr. Medical Coder', 'medical_coder' -> 'medical coder'.
 * Returns '' for empty / placeholder values.
 * @param {*} raw
 * @returns {string}
 */
function normaliseDesignation(raw) {
  let t = String(raw ?? '').trim();
  if (!t) return '';
  t = t.replace(/[_]+/g, ' ');
  t = t.replace(/\.(?=[A-Za-z])/g, '. ');          // 'Jr.Medical' -> 'Jr. Medical'
  t = t.replace(/([a-z])([A-Z])/g, '$1 $2');       // 'MedicalCoder' -> 'Medical Coder'
  t = t.replace(/\b(Jr|Sr)\b\.?/g, '$1.');         // 'Jr' / 'Jr.' -> 'Jr.'
  t = t.replace(/\s+/g, ' ').trim();
  if (/^(null|undefined|n\/a|na|none|-+)$/i.test(t)) return '';
  return t;
}

function asList(value) {
  if (Array.isArray(value)) return value;
  if (typeof value === 'string' && value.trim()) {
    try {
      const parsed = JSON.parse(value);
      return Array.isArray(parsed) ? parsed : [];
    } catch { return []; }
  }
  return [];
}

function asObject(value) {
  if (value && typeof value === 'object' && !Array.isArray(value)) return value;
  if (typeof value === 'string' && value.trim()) {
    try {
      const parsed = JSON.parse(value);
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
    } catch { return {}; }
  }
  return {};
}

/**
 * @param {object|null} dc
 *   { programName, programDescription, designation,
 *     aiContext?: { domain, audienceRole, brief, glossary, goodExample, avoidTopics },
 *     includeExample?: boolean }
 * @returns {string} the block ('' when there is nothing useful to say)
 */
function buildDomainBlock(dc) {
  // Belt and braces: even if a caller hands us data, nothing is rendered unless
  // DOMAIN_CONTEXT_ENABLED is on (and the hab_aicontexts part only with AICONTEXT_ENABLED).
  if (!dc || !domainContextEnabled()) return '';
  const lines = [];
  const ai = aiContextEnabled() ? (dc.aiContext || null) : null;

  const program = clean(dc.programName, 120);
  const programDesc = clean(dc.programDescription, MAX_PROGRAM_DESC);
  const designation = normaliseDesignation(dc.designation);

  if (program) lines.push(`Program: ${program}`);
  if (programDesc) lines.push(`About the program: ${programDesc}`);
  if (designation) lines.push(`Participant role: ${designation}`);

  if (ai) {
    const domain = clean(ai.domain, 160);
    const audience = clean(ai.audienceRole, 160);
    const brief = clean(ai.brief, MAX_BRIEF);
    if (domain) lines.push(`Field: ${domain}`);
    if (audience) lines.push(`Audience: ${audience}`);
    if (brief) lines.push(`Brief: ${brief}`);

    const glossary = asObject(ai.glossary);
    const terms = Object.entries(glossary).slice(0, MAX_GLOSSARY_TERMS)
      .map(([k, v]) => `${clean(k, 40)} = ${clean(v, 80)}`).filter((x) => x.length > 4);
    if (terms.length) {
      const joined = terms.join('; ');
      lines.push(`Glossary: ${joined.length > MAX_GLOSSARY_CHARS ? `${joined.slice(0, MAX_GLOSSARY_CHARS)}…` : joined}`);
    }

    const avoid = asList(ai.avoidTopics).map((x) => clean(x, 40)).filter(Boolean).slice(0, 8);
    if (avoid.length) lines.push(`Do not bring in: ${avoid.join(', ')}`);

    // A model answer is only useful when the participant is new to this task or
    // struggling with it — otherwise it just bloats the prompt.
    if (dc.includeExample) {
      const example = clean(ai.goodExample, MAX_EXAMPLE);
      if (example) lines.push(`Example of a strong update for this field: ${example}`);
    }
  }

  if (lines.length === 0) return '';
  return ['DOMAIN CONTEXT (background to interpret the task correctly; do not mention it):', ...lines].join('\n');
}

module.exports = { buildDomainBlock, normaliseDesignation, DOMAIN_RULE };

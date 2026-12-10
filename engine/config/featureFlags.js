// signal_backend/engine/config/featureFlags.js
//
// The feedback/recommendation redesign features are ALWAYS ON. There are no environment
// switches any more: nothing here reads process.env, so no .env line is needed for them.
// The functions are kept (instead of deleting every call site) so the rest of the code
// reads the same, and so a future switch could be reintroduced in exactly one place.
//
//   domain context      program name/description + designation in both prompts
//   aicontexts          hab_aicontexts rows enrich the domain context (missing table = no data)
//   trajectory          recent updates, cards and ACT state fed to Gen 2 (see services/coaching.js)
//   deterministic       temperature 0 + fixed seed, calibration rule, exact-repeat detection
//   repeat cap          an exact repeat of an earlier update is flagged REPEAT and capped
//
// Safe when data is missing: every optional lookup is tolerant (missing table/column/grant
// => the prompt simply has no extra block) and never slows Gen 1 past the soft budget below.
'use strict';

const domainContextEnabled = () => true;
const aiContextEnabled = () => true;
const trajectoryEnabled = () => true;
const deterministicScoringEnabled = () => true;

/** Exact repeats are flagged REPEAT and the final score is capped. */
const repeatCapMode = () => 'cap';

/** Cap for an exact repeat (score scale 0-10). */
const repeatCapMaxScore = () => 3;

/** Fixed seed for deterministic scoring (providers that support `seed`). */
const scoringSeed = () => 42;

/** Soft budget (ms) for optional context lookups so they never slow Gen 1 noticeably. */
const CONTEXT_LOOKUP_TIMEOUT_MS = 1500;

module.exports = {
  domainContextEnabled,
  aiContextEnabled,
  trajectoryEnabled,
  deterministicScoringEnabled,
  repeatCapMode,
  repeatCapMaxScore,
  scoringSeed,
  CONTEXT_LOOKUP_TIMEOUT_MS,
};

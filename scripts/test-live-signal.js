#!/usr/bin/env node
'use strict';

// scripts/test-live-signal.js
//
// Sends a handful of REAL POST /api/signal requests to a RUNNING local
// instance of this service, timing each one and printing the Gen 1
// feedback + scores for a quick quality read. Built to sanity-check the
// new OPENROUTER_RECOMMENDATION_PROVIDER_* routing (GMICloud/Novita main,
// StreamLake fallback, DigitalOcean excluded) end to end — Gen 2 runs in
// the background exactly like production and its result lands in whichever
// terminal is running `npm run mock:callback`.
//
// SETUP (3 terminals, from signal_backend/):
//   1. npm run mock:callback     — catches the Gen 2 callback, prints it
//   2. npm run dev               — the actual service (localhost:4002)
//   3. node scripts/test-live-signal.js [N]
//
// While it runs, watch terminal 2's console for lines like:
//   [DEBUG] [OpenRouterRecommendation] OpenRouterRecommendation call complete | {"servedBy":"gmicloud",...}
// That's the confirmation of which host actually served each Gen 2 call.
//
// Defaults to userId/taskId/programId that already exist in the shared dev
// DB (see scripts/aiFeedbackTest.js) — override via env if needed:
//   SIGNAL_USER_ID / SIGNAL_TASK_ID / SIGNAL_PROGRAM_ID
//
// Uses real OpenRouter spend (tiny) and real DB reads. Nothing here writes
// to the DB — signal_backend never does.

require('dotenv').config();

const BASE_URL   = process.env.SIGNAL_BASE_URL || 'http://localhost:4002';
const API_KEY    = process.env.ASPIRE_TO_SIGNAL_KEY;
const USER_ID    = Number(process.env.SIGNAL_USER_ID || 4669);
const TASK_ID    = Number(process.env.SIGNAL_TASK_ID || 4317);
const PROGRAM_ID = Number(process.env.SIGNAL_PROGRAM_ID || 686);
const DELAY_MS   = Number(process.env.SIGNAL_DELAY_MS || 1500); // pace requests like a real user, not a burst

if (!API_KEY) {
  console.error('ASPIRE_TO_SIGNAL_KEY not found in .env — cannot authenticate to /api/signal.');
  process.exit(1);
}

// Spans the quality spectrum on purpose — excellent, good, vague, weak,
// one-word, off-topic, a possible verbatim-ish copy, and a detailed
// same-task follow-up (to exercise the reflection-loop check against
// whatever real history already exists for USER_ID/TASK_ID).
const SCENARIOS = [
  {
    label: 'excellent — specific numbers + outcome',
    textUpdate: 'Followed up with the Whitfield account on their Q3 renewal. They pushed back on the proposed 15% increase, so I offered a 2-year lock at 9% with quarterly check-ins; they agreed and I\'m sending the revised contract tomorrow.',
  },
  {
    label: 'good — concrete but shorter',
    textUpdate: 'Called Kapoor about the pending quote. They confirmed budget approval and asked for delivery by the 15th, so I flagged it to ops today.',
  },
  {
    label: 'vague — on-topic, no specifics',
    textUpdate: 'Talked to a client today. It went well, we discussed some account stuff and next steps.',
  },
  {
    label: 'weak — generic, minimal detail',
    textUpdate: 'Had a client conversation.',
  },
  {
    label: 'one-word',
    textUpdate: 'Done',
  },
  {
    label: 'off-topic — adjacent activity, not the task itself',
    textUpdate: 'Attended the weekly sales training webinar on objection handling.',
  },
  {
    label: 'possible verbatim / task-description echo',
    textUpdate: 'Reach out to one active client today and log the outcome of the conversation.',
  },
  {
    label: 'detailed same-task follow-up (exercises reflection loop)',
    textUpdate: 'Sent the revised contract to Whitfield\'s finance team and scheduled a signing call for Friday; also looped in legal to confirm the discount clause wording.',
  },
];

function fmtMs(ms) {
  return `${ms}ms`;
}

async function sendOne(scenario, index) {
  const start = Date.now();
  let res, body;
  try {
    res = await fetch(`${BASE_URL}/api/signal`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-api-key': API_KEY },
      body: JSON.stringify({
        userId: USER_ID,
        taskId: TASK_ID,
        programId: PROGRAM_ID,
        textUpdate: scenario.textUpdate,
      }),
    });
    body = await res.json();
  } catch (error) {
    const elapsedMs = Date.now() - start;
    console.log(`\n[${index + 1}/${SCENARIOS.length}] ${scenario.label}`);
    console.log(`  FAILED after ${fmtMs(elapsedMs)} — ${error.message}`);
    return { ok: false, elapsedMs };
  }
  const elapsedMs = Date.now() - start;

  console.log(`\n[${index + 1}/${SCENARIOS.length}] ${scenario.label}`);
  console.log(`  status: ${res.status}   time: ${fmtMs(elapsedMs)}`);
  if (res.status !== 201) {
    console.log(`  error body: ${JSON.stringify(body)}`);
    return { ok: false, elapsedMs, status: res.status };
  }
  console.log(`  feedbackId: ${body.feedbackId}   updateCount: ${body.updateCount}`);
  console.log(`  scores: uvs=${body.scores.uvs} eqs=${body.scores.eqs} score=${body.scores.score} validity=${body.scores.validityLabel} quality=${body.scores.qualityLabel}`);
  console.log(`  reflectedPrevFeedback: ${body.reflectedPrevFeedback}`);
  console.log(`  feedback: "${body.feedback}"`);
  console.log(`  (Gen 2 recommendation will print in the mock-callback terminal shortly — correlate via feedbackId above)`);

  return { ok: true, elapsedMs, status: res.status };
}

(async () => {
  console.log(`Target: ${BASE_URL}/api/signal`);
  console.log(`userId=${USER_ID} taskId=${TASK_ID} programId=${PROGRAM_ID}`);
  console.log(`${SCENARIOS.length} requests, ${DELAY_MS}ms apart (Gen 1 timing only — Gen 2 lands async in the mock-callback terminal)\n`);
  console.log('='.repeat(70));

  const results = [];
  for (let i = 0; i < SCENARIOS.length; i++) {
    results.push(await sendOne(SCENARIOS[i], i));
    if (i < SCENARIOS.length - 1) {
      await new Promise((r) => setTimeout(r, DELAY_MS));
    }
  }

  console.log('\n' + '='.repeat(70));
  const ok = results.filter((r) => r.ok);
  if (ok.length) {
    const times = ok.map((r) => r.elapsedMs).sort((a, b) => a - b);
    const avg = Math.round(times.reduce((s, t) => s + t, 0) / times.length);
    const p95 = times[Math.min(times.length - 1, Math.floor(times.length * 0.95))];
    console.log(`Gen 1 timing — ${ok.length}/${results.length} succeeded`);
    console.log(`  min: ${fmtMs(times[0])}   avg: ${fmtMs(avg)}   p95: ${fmtMs(p95)}   max: ${fmtMs(times[times.length - 1])}`);
  } else {
    console.log('All requests failed — check that `npm run dev` is running and .env is configured.');
  }
  console.log('\nNow check the `npm run dev` terminal for "OpenRouterRecommendation call complete" DEBUG');
  console.log('lines (servedBy field) to confirm Gen 2 landed on gmicloud/novita/streamlake — never digitalocean.');
  console.log('Check the `npm run mock:callback` terminal for the actual Gen 2 recommendation text + timing.');
})();

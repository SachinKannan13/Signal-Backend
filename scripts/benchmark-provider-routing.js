#!/usr/bin/env node
'use strict';

// scripts/benchmark-provider-routing.js
//
// Standalone A/B latency test: calls OpenRouter with the REAL evaluation
// system prompt, N times with default routing (old behavior) and N times
// with the new provider.sort:'throughput' routing (new behavior), and
// prints a side-by-side summary. No MySQL, no Express server, no aspire —
// isolates exactly the one thing this fix changes.
//
// Needs real network access to openrouter.ai (run this from your machine,
// not from a sandboxed environment) and a valid OPENROUTER_API_KEY in .env.
//
// Run:  node scripts/benchmark-provider-routing.js [N]     (default N=3)

require('dotenv').config();
const { callOpenRouter } = require('../engine/providers/shared/openRouterHttp');
const { OpenRouterProvider } = require('../engine/providers/OpenRouterProvider');

const N = Number(process.argv[2]) || 3;

const apiKey      = process.env.OPENROUTER_API_KEY;
const httpReferer = process.env.OPENROUTER_HTTP_REFERER || 'http://localhost:4002';
const appName      = process.env.OPENROUTER_APP_NAME || 'AspireHabitEvaluator-Signal-Benchmark';
const model        = process.env.OPENROUTER_MODEL_EVALUATION || 'deepseek/deepseek-v4-flash';
const maxTokens    = Number(process.env.OPENROUTER_MAX_TOKENS_EVALUATION) || 1400;

if (!apiKey) {
  console.error('OPENROUTER_API_KEY is not set — cannot run this benchmark.');
  process.exit(1);
}

// A realistic-sized sample request — same shape as a real Gen 1 call,
// including a PREVIOUS CONTEXT block, so prompt size matches production
// (~2000 tokens), not a trivial "hello" ping.
const messages = [
  { role: 'system', content: OpenRouterProvider.SYSTEM_PROMPT },
  {
    role: 'user',
    content: [
      'PARTICIPANT NAME: Test User',
      'PROGRAM: Aspire',
      'TASK NAME: Daily Client Follow-up',
      'TASK DESCRIPTION: Reach out to one active client and log the outcome of the conversation.',
      'HABIT UPDATE SUBMITTED:',
      '---',
      'Called the Meridian account about their renewal. They asked for a revised quote by Friday, sent over the updated numbers same day.',
      '---',
      'PREVIOUS CONTEXT',
      'PREVIOUS TASK: Daily Client Follow-up',
      'PREVIOUS TASK DESCRIPTION: Reach out to one active client and log the outcome of the conversation.',
      'PREVIOUS RESPONSE (same participant, prior task):',
      '---',
      'Talked to a client today.',
      '---',
      'PREVIOUS FEEDBACK GIVEN:',
      '---',
      'You mentioned reaching out but did not say which client or what was discussed.',
      '---',
      'Evaluate this habit update using the two-layer framework, judge the reflection field, and write the feedback note. Return JSON only.',
    ].join('\n'),
  },
];

async function runOnce(provider) {
  const start = Date.now();
  try {
    const { content, tokenUsage } = await callOpenRouter({
      apiKey, httpReferer, appName, model, messages,
      maxTokens, temperature: 0.1, disableReasoning: true,
      provider, fetchFn: fetch,
    });
    const elapsedMs = Date.now() - start;
    return { ok: true, elapsedMs, tokenUsage, contentLength: content.length };
  } catch (error) {
    const elapsedMs = Date.now() - start;
    return { ok: false, elapsedMs, error: error.message };
  }
}

function summarize(label, results) {
  const ok = results.filter((r) => r.ok);
  console.log(`\n${label}`);
  results.forEach((r, i) => {
    console.log(
      r.ok
        ? `  run ${i + 1}: ${r.elapsedMs}ms  (${r.tokenUsage} total tokens)`
        : `  run ${i + 1}: FAILED after ${r.elapsedMs}ms — ${r.error}`
    );
  });
  if (ok.length) {
    const avg = Math.round(ok.reduce((s, r) => s + r.elapsedMs, 0) / ok.length);
    const min = Math.min(...ok.map((r) => r.elapsedMs));
    const max = Math.max(...ok.map((r) => r.elapsedMs));
    console.log(`  avg: ${avg}ms   min: ${min}ms   max: ${max}ms   (${ok.length}/${results.length} succeeded)`);
  } else {
    console.log('  all runs failed — check OPENROUTER_API_KEY / network.');
  }
}

(async () => {
  console.log(`Benchmarking model: ${model}`);
  console.log(`${N} run(s) per condition. This calls the real OpenRouter API and spends real (tiny) credits.\n`);

  console.log('--- OLD behavior: no provider routing preference (OpenRouter default routing) ---');
  const oldResults = [];
  for (let i = 0; i < N; i++) oldResults.push(await runOnce(null));

  console.log('\n--- NEW behavior: provider.sort = "throughput", fp16/bf16 only ---');
  const newResults = [];
  for (let i = 0; i < N; i++) {
    newResults.push(await runOnce({ sort: 'throughput', quantizations: ['fp16', 'bf16'] }));
  }

  summarize('OLD (default routing)', oldResults);
  summarize('NEW (throughput-sorted, full precision)', newResults);

  const oldOk = oldResults.filter((r) => r.ok);
  const newOk = newResults.filter((r) => r.ok);
  if (oldOk.length && newOk.length) {
    const oldAvg = oldOk.reduce((s, r) => s + r.elapsedMs, 0) / oldOk.length;
    const newAvg = newOk.reduce((s, r) => s + r.elapsedMs, 0) / newOk.length;
    const diff = oldAvg - newAvg;
    const pct = (diff / oldAvg) * 100;
    console.log(
      `\n=> New routing was ${diff >= 0 ? 'faster' : 'slower'} by ~${Math.abs(Math.round(diff))}ms on average ` +
      `(${diff >= 0 ? '-' : '+'}${Math.abs(pct).toFixed(0)}%).`
    );
  }
})();

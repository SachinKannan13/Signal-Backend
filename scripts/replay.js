// signal_backend/scripts/replay.js
//
// Replays an employee's exported update history through the current logic, in order, and writes the
// old feedback/recommendation beside the new feedback/card. No database. History, state and level
// carry forward exactly as they would live.
//
//   node scripts/replay.js <input.json> <report.md>          calls the REAL models (costs money, and
//                                                            sends the update texts to OpenRouter)
//   node scripts/replay.js <input.json> <report.md> --mock   stand-in models, to check the tool runs
//   --unseen   assume no card was ever opened (default: every card is opened)
//
// input.json: { "acts": { "<habit name>": "<ACT text>" },
//               "updates": [ { "user", "habit", "date", "text", "oldFeedback", "oldRecommendation", "oldScore" } ] }
// Input and report hold employee text: keep both OUTSIDE this repository.
'use strict';

const fs = require('fs');
const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '..', '.env'), quiet: true });

const { AIProcessingPipeline } = require('../engine/pipeline/AIProcessingPipeline');
const { ValidationStage } = require('../engine/pipeline/stages/ValidationStage');
const { RepetitionStage } = require('../engine/pipeline/stages/RepetitionStage');
const { AIEvaluationStage } = require('../engine/pipeline/stages/AIEvaluationStage');
const { FeedbackStage } = require('../engine/pipeline/stages/FeedbackStage');
const { ScoringStage } = require('../engine/pipeline/stages/ScoringStage');
const { RecommendationGenerationStage } = require('../engine/pipeline/stages/RecommendationGenerationStage');
const { RecommendationStage } = require('../engine/pipeline/stages/RecommendationStage');
const { RepetitionAnalyzer } = require('../engine/services/RepetitionAnalyzer');
const { TextNormalizer } = require('../engine/services/TextNormalizer');
const { UVSValidator } = require('../engine/services/UVSValidator');
const { EQSCalculator } = require('../engine/services/EQSCalculator');
const { HabitScorer } = require('../engine/services/HabitScorer');
const { FeedbackEngine } = require('../engine/services/FeedbackEngine');
const { RecommendationEngine } = require('../engine/services/RecommendationEngine');
const { WeightedScoringStrategy } = require('../engine/strategies/WeightedScoringStrategy');
const { RetryHandler } = require('../engine/infrastructure/RetryHandler');
const { HabitUpdate } = require('../engine/domain/entities/HabitUpdate');
const { textHash } = require('../engine/services/textHash');
const coaching = require('../engine/services/coaching');

const quietLogger = { info: () => {}, warn: () => {}, error: (m, e) => console.error(m, e?.message ?? ''), debug: () => {} };

function providers(mock) {
  if (mock) {
    const { MockProvider } = require('../engine/providers/MockProvider');
    const { MockRecommendationProvider } = require('../engine/providers/MockRecommendationProvider');
    return [new MockProvider(), new MockRecommendationProvider()];
  }
  const config = require('../engine/config/AppConfig');
  const { OpenRouterProvider } = require('../engine/providers/OpenRouterProvider');
  const { OpenRouterRecommendationProvider } = require('../engine/providers/OpenRouterRecommendationProvider');
  return [new OpenRouterProvider(config), new OpenRouterRecommendationProvider(config)];
}

function buildPipeline(evalProvider, recProvider) {
  const retry = new RetryHandler({ maxRetries: 3, backoffMs: 1000, logger: quietLogger });
  const noWait = { wait: async () => {}, getDelayMs: () => 0 };
  const repetitionAnalyzer = new RepetitionAnalyzer(TextNormalizer, quietLogger);
  const habitScorer = new HabitScorer(new WeightedScoringStrategy(), quietLogger);
  return new AIProcessingPipeline({
    validationStage: new ValidationStage(quietLogger),
    repetitionStage: new RepetitionStage(repetitionAnalyzer, quietLogger),
    aiEvaluationStage: new AIEvaluationStage(evalProvider, retry, noWait, quietLogger),
    feedbackStage: new FeedbackStage(new FeedbackEngine(quietLogger), quietLogger),
    scoringStage: new ScoringStage(new UVSValidator(), new EQSCalculator(), habitScorer, quietLogger),
    recommendationGenerationStage: new RecommendationGenerationStage(recProvider, retry, noWait, quietLogger),
    recommendationStage: new RecommendationStage(new RecommendationEngine(quietLogger), quietLogger),
    repetitionAnalyzer,
    habitScorer,
    memoryStore: null,
    logger: quietLogger,
  });
}

const cell = (v) => String(v ?? '').replace(/\s+/g, ' ').replace(/\|/g, '/').trim() || '—';

async function main() {
  const [input, report, ...flags] = process.argv.slice(2);
  if (!input || !report) throw new Error('usage: node scripts/replay.js <input.json> <report.md> [--mock] [--unseen]');
  const repo = path.resolve(__dirname, '..');
  if (path.resolve(report).startsWith(repo + path.sep)) throw new Error('write the report outside the repository');

  const { acts = {}, updates = [] } = JSON.parse(fs.readFileSync(input, 'utf8'));
  const pipeline = buildPipeline(...providers(flags.includes('--mock')));
  const seen = !flags.includes('--unseen');

  const groups = new Map();
  for (const u of [...updates].sort((a, b) => new Date(a.date) - new Date(b.date))) {
    const key = `${u.user} | ${u.habit}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(u);
  }

  const out = ['# Replay: old output beside new', '', flags.includes('--mock') ? '**Stand-in models: the texts below are not real.**' : '', ''];
  for (const [key, list] of groups) {
    const habit = list[0].habit;
    const actText = acts[habit] ?? habit;
    const history = [];
    const hashes = new Set();
    let stored = null;
    let previous = null;
    out.push(`## ${key}`, '', `ACT: ${actText}`, '');

    for (const [i, u] of list.entries()) {
      const habitUpdate = new HabitUpdate({
        name: 'Participant', userId: 'replay', empId: 'replay', programName: 'Aspire',
        taskName: habit, taskDescription: actText, textUpdate: u.text ?? '',
      });
      const now = new Date(u.date);
      const gen1 = await pipeline.processInteractiveFeedback(habitUpdate, {
        previous, updateCount: i + 1, priorTextHashes: hashes,
        coachingNote: previous
          ? { level: 'normal', ...(stored ? coaching.feedbackNote(stored, now) : null), turn: i + 1 }
          : null,
      });
      const rec = await pipeline.processInteractiveRecommendation(habitUpdate, gen1, {
        coachingInput: { history, stored, now },
      });
      const c = rec.coaching;

      out.push(
        `### ${i + 1}. ${cell(String(u.date).slice(0, 10))}`,
        '', `Update: ${cell(u.text)}`, '',
        '| | Old | New |', '|---|---|---|',
        `| Score | ${cell(u.oldScore)} | ${gen1.score} |`,
        `| Feedback | ${cell(u.oldFeedback)} | ${cell(gen1.feedback)} |`,
        `| Recommendation | ${cell(u.oldRecommendation)} | ${rec.failed ? `FAILED (${rec.failureReason})` : cell(rec.recommendation || '(no card)')} |`,
        `| Decision | | ${c ? `${c.decision}, state ${c.state}, level ${c.level}, ACT ${c.actComplete}` : '—'} |`,
        `| Requirements | | ${c ? cell(c.requirements.map((r) => `${r.id} "${r.quote}" [${r.kind}${r.count ? `, count ${r.count}` : ''}]: ${c.assessment.requirements.find((a) => a.id === r.id)?.status}`).join('; ')) : '—'} |`,
        ''
      );
      console.log(`${key} #${i + 1}: ${rec.failed ? `failed ${rec.failureReason}` : c?.decision}`);

      previous = { taskName: habit, taskDescription: actText, textUpdate: u.text, feedback: gen1.feedback };
      if (gen1.evaluationFailed || gen1.shortCircuit) continue;
      hashes.add(textHash(u.text));
      history.unshift({
        text: String(u.text ?? '').slice(0, 1500), score: gen1.score, validityLabel: gen1.validityLabel,
        repetitionFlag: gen1.repetitionFlag, createdAt: now.toISOString(), actComplete: c?.actComplete ?? null,
        decision: c?.decision ?? null, topic: c?.topic ?? null, level: c?.level ?? null,
        actedOnLastAdvice: c?.actedOnLastAdvice ?? null, cardText: rec.recommendation ?? '',
        seen: seen && Boolean(rec.recommendation),
      });
      history.splice(5);
      if (c) {
        stored = { requirementsJson: { items: c.requirements, parked: c.parked }, constraintsJson: c.constraints, level: c.level };
      }
    }
  }
  fs.writeFileSync(report, out.join('\n'), 'utf8');
  console.log(`\nreport: ${path.resolve(report)}`);
}

main().catch((e) => { console.error(e.message); process.exit(1); });

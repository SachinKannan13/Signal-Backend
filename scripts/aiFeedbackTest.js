#!/usr/bin/env node
'use strict';

// aiFeedbackTest.js — local test helper for the AI task-feedback feature.
//
// Uses aspire_backend's WRITE credentials (signal_backend's own DB user is
// read-only by design), so run it from signal_backend where mysql2 + dotenv
// are installed. It reads ../aspire_backend/.env for DB_WRITE_* vars.
//
//   node scripts/aiFeedbackTest.js status        # print current test rows
//   node scripts/aiFeedbackTest.js seed          # insert 3 past-dated history entries
//   node scripts/aiFeedbackTest.js reset-today   # remove ONLY today's rows + reset the
//                                                 # usertask daily markers, so a fresh
//                                                 # submit is allowed (KEEPS the dummies)
//
// Typical loop to test the reflection/recommendation flow repeatedly:
//   seed  (once)  ->  submit act  ->  inspect  ->  reset-today  ->  submit act  ->  ...
//
// The daily guard (services/taskUpdation/validateTaskApp.js) blocks a second
// submit only when a TaskUploadModels row exists with createdAt = today. The
// seeded dummies are dated in the past, so they never trip that guard.

const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '..', '..', 'aspire_backend', '.env') });
const mysql = require('mysql2/promise');

const USER = 4669, TASK = 4317, PROGRAM = 686, CUSTOMER = 114, SHAPE = 80;

const DUMMIES = [
  {
    day: '2026-07-24 08:15:00', updateCount: 1,
    text: 'Met the Kapoor account to review Q2 targets. Walked through renewal terms and flagged two pricing concerns they raised.',
    uvs: 70, eqs: 60, score: 68.00, validity: 'VALID', quality: 'Substantive', reflected: 'na',
    feedback: 'Solid detail on the interaction. To strengthen it, close with the concrete outcome and any follow-up you agreed to.',
    recommendation: 'End each update with the specific next step you committed to. That turns a log into a plan and makes follow-through easy to track day over day.',
  },
  {
    day: '2026-07-25 09:40:00', updateCount: 2,
    text: 'Followed up with Kapoor on the pricing concerns. They asked for a revised quote by Friday and looped in their finance lead.',
    uvs: 78, eqs: 66, score: 74.00, validity: 'VALID', quality: 'Substantive', reflected: 'yes',
    feedback: 'Good — you named the outcome and the next step this time. Consider noting who owns the follow-up so accountability is clear.',
    recommendation: 'You are building momentum on this deal. Before Friday, prep the revised quote proactively and confirm the finance lead has what they need to say yes.',
  },
  {
    day: '2026-07-26 10:20:00', updateCount: 3,
    text: 'Sent Kapoor the revised quote and scheduled a call for Monday to walk through it and aim to close.',
    uvs: 82, eqs: 71, score: 79.00, validity: 'VALID', quality: 'Substantive', reflected: 'yes',
    feedback: 'Strong close-out: interaction, outcome, and a scheduled next step all captured. This is exactly the level of detail to keep.',
    recommendation: 'Great follow-through. For Monday, go in with a clear ask and two fallback options on price so the call ends in a decision rather than another round.',
  },
];

function connect() {
  return mysql.createConnection({
    host: process.env.DB_WRITE_ENDPOINT, port: process.env.DB_WRITE_PORT,
    user: process.env.DB_WRITE_USERNAME, password: process.env.DB_WRITE_PASSWORD,
    database: process.env.DB_WRITE_NAME,
  });
}

async function status(c) {
  const [ups] = await c.query(
    'SELECT id, LEFT(text,40) AS text, createdAt FROM TaskUploadModels WHERE userId=? AND taskId=? AND programId=? ORDER BY id DESC LIMIT 20',
    [USER, TASK, PROGRAM]);
  const [fb] = await c.query(
    'SELECT id, taskUploadId, updateCount, status, createdAt FROM taskUpdateFeedbacks WHERE userId=? AND taskId=? ORDER BY id DESC LIMIT 20',
    [USER, TASK]);
  const [rec] = await c.query(
    'SELECT id, taskUpdateFeedbackId, status, seenAt, createdAt FROM taskUpdateRecommendations WHERE userId=? ORDER BY id DESC LIMIT 20',
    [USER]);
  const [ut] = await c.query('SELECT id, isCompleted, taskUpdatedCount, lastUpdatedAt FROM usertasks WHERE userId=? AND taskId=? LIMIT 1', [USER, TASK]);
  console.log('TaskUploadModels:', JSON.stringify(ups, null, 0));
  console.log('taskUpdateFeedbacks:', JSON.stringify(fb, null, 0));
  console.log('taskUpdateRecommendations:', JSON.stringify(rec, null, 0));
  console.log('usertask:', JSON.stringify(ut[0] || null));
}

async function seed(c) {
  await c.beginTransaction();
  try {
    const created = [];
    for (const e of DUMMIES) {
      const [up] = await c.execute(
        `INSERT INTO TaskUploadModels (text, isExtendedTask, userId, programId, taskId, shapeId, customerId, isAnalyzed, createdAt, updatedAt)
         VALUES (?, 0, ?, ?, ?, ?, ?, 1, ?, ?)`,
        [e.text, USER, PROGRAM, TASK, SHAPE, CUSTOMER, e.day, e.day]);
      const sigId = `${USER}:${TASK}:${e.updateCount}:seed-${Date.parse(e.day)}`;
      const [fb] = await c.execute(
        `INSERT INTO taskUpdateFeedbacks (taskUploadId, userId, taskId, programId, customerId, signalFeedbackId, updateCount,
            uvs, eqs, score, validityLabel, qualityLabel, reflectedPrevFeedback, feedback, status, createdAt, updatedAt)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'ok', ?, ?)`,
        [up.insertId, USER, TASK, PROGRAM, CUSTOMER, sigId, e.updateCount,
         e.uvs, e.eqs, e.score, e.validity, e.quality, e.reflected, e.feedback, e.day, e.day]);
      const [rec] = await c.execute(
        `INSERT INTO taskUpdateRecommendations (taskUpdateFeedbackId, userId, taskId, updateCount, signalRecommendationId, status, recommendation, seenAt, createdAt, updatedAt)
         VALUES (?, ?, ?, ?, ?, 'ready', ?, NULL, ?, ?)`,
        [fb.insertId, USER, TASK, e.updateCount, sigId, e.recommendation, e.day, e.day]);
      created.push({ day: e.day, uploadId: up.insertId, feedbackId: fb.insertId, recommendationId: rec.insertId });
    }
    await c.commit();
    console.log('SEED OK:'); created.forEach(r => console.log('  ' + JSON.stringify(r)));
  } catch (err) { await c.rollback(); throw err; }
}

// Removes ONLY rows whose createdAt is today-or-later (spares the past-dated
// dummies), then resets the usertask's daily markers so validateTaskApp lets
// a new submit through.
async function resetToday(c) {
  await c.beginTransaction();
  try {
    const [todayUploads] = await c.query(
      'SELECT id FROM TaskUploadModels WHERE userId=? AND taskId=? AND programId=? AND createdAt >= CURDATE()',
      [USER, TASK, PROGRAM]);
    const uploadIds = todayUploads.map(r => r.id);
    let fbIds = [];
    if (uploadIds.length) {
      const [fbs] = await c.query('SELECT id FROM taskUpdateFeedbacks WHERE taskUploadId IN (?)', [uploadIds]);
      fbIds = fbs.map(r => r.id);
    }
    // Also catch today's feedback/recs written by a live submit even if their upload got cleared.
    const [todayFbs] = await c.query('SELECT id FROM taskUpdateFeedbacks WHERE userId=? AND taskId=? AND createdAt >= CURDATE()', [USER, TASK]);
    fbIds = [...new Set([...fbIds, ...todayFbs.map(r => r.id)])];
    if (fbIds.length) {
      await c.query('DELETE FROM taskUpdateRecommendations WHERE taskUpdateFeedbackId IN (?)', [fbIds]);
      await c.query('DELETE FROM taskUpdateFeedbacks WHERE id IN (?)', [fbIds]);
    }
    await c.query('DELETE FROM taskUpdateRecommendations WHERE userId=? AND taskId=? AND createdAt >= CURDATE()', [USER, TASK]);
    if (uploadIds.length) await c.query('DELETE FROM TaskUploadModels WHERE id IN (?)', [uploadIds]);
    await c.query('UPDATE usertasks SET isCompleted=0, taskUpdatedCount=0, lastUpdatedAt=NULL WHERE userId=? AND taskId=?', [USER, TASK]);
    await c.commit();
    console.log(`RESET-TODAY OK: removed ${uploadIds.length} upload(s), ${fbIds.length} feedback row(s), and matching recommendations; usertask daily markers reset.`);
  } catch (err) { await c.rollback(); throw err; }
}

(async () => {
  const mode = process.argv[2];
  if (!['status', 'seed', 'reset-today'].includes(mode)) {
    console.error('usage: node scripts/aiFeedbackTest.js <status|seed|reset-today>');
    process.exit(2);
  }
  const c = await connect();
  try {
    if (mode === 'status') await status(c);
    else if (mode === 'seed') { await seed(c); }
    else if (mode === 'reset-today') { await resetToday(c); }
    if (mode !== 'status') { console.log('\n--- state after ---'); await status(c); }
  } catch (err) {
    console.error('FAILED:', err.code || err.message);
    process.exitCode = 1;
  } finally { await c.end(); }
})();

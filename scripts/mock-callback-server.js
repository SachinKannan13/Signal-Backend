'use strict';

require('dotenv').config();

const express = require('express');

const port = Number(process.env.MOCK_CALLBACK_PORT || 2575);
const expectedApiKey = process.env.SIGNAL_TO_ASPIRE_KEY || '';

const app = express();
app.use(express.json());

app.get('/health', (req, res) => {
  res.json({
    status: 'ok',
    service: 'mock-aspire-callback',
    port,
  });
});

app.post('/internal/ai-feedback/recommendation-callback', (req, res) => {
  const providedApiKey = req.headers['x-api-key'];

  if (expectedApiKey && providedApiKey !== expectedApiKey) {
    console.error('[mock-callback] rejected callback: invalid x-api-key', {
      provided: providedApiKey || null,
    });
    return res.status(401).json({ error: 'Unauthorized' });
  }

  console.log('[mock-callback] callback received');
  console.log(JSON.stringify({
    headers: {
      'x-api-key': providedApiKey || null,
      'content-type': req.headers['content-type'] || null,
    },
    body: req.body,
  }, null, 2));

  return res.status(200).json({ ok: true, received: true });
});

app.listen(port, () => {
  console.log(`[mock-callback] listening on http://localhost:${port}`);
  console.log('[mock-callback] endpoint: POST /internal/ai-feedback/recommendation-callback');
});

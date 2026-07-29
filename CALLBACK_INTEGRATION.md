# Callback Integration

This file documents the callback contract between `signal_backend` and the
production application that receives Gen 2 recommendations.

## Local Testing

The repo includes a mock callback receiver so you can test the full flow
without running the real upstream application.

### Expected local `.env`

```env
ASPIRE_CALLBACK_URL=http://localhost:2575/internal/ai-feedback/recommendation-callback
SIGNAL_TO_ASPIRE_KEY=local-callback-key-123
```

### Start the mock receiver

```bash
npm run mock:callback
```

It listens on:

```text
http://localhost:2575/internal/ai-feedback/recommendation-callback
```

When `signal_backend` sends the Gen 2 callback, the mock server prints the
headers and JSON body to the terminal and returns `200 OK`.

## Production Contract

The production application must expose an HTTP endpoint that `signal_backend`
can call after the recommendation finishes.

### Required endpoint

```text
POST /internal/ai-feedback/recommendation-callback
```

The full URL of that endpoint becomes `ASPIRE_CALLBACK_URL` inside
`signal_backend`.

### Required auth

`signal_backend` sends:

```text
x-api-key: {SIGNAL_TO_ASPIRE_KEY}
Content-Type: application/json
```

The production app should reject requests with the wrong `x-api-key`.

### Payloads

Success payload:

```json
{
  "feedbackId": "123:45:1:1785311230312",
  "recommendation": "Nice work! Next time, include the exact client objection and the final decision so the update shows both your action and the result clearly.",
  "status": "ready"
}
```

Failure payload:

```json
{
  "feedbackId": "123:45:1:1785311230312",
  "status": "failed"
}
```

### What the production app should do

1. Validate `x-api-key`.
2. Parse the JSON body.
3. Find the pending recommendation record using `feedbackId`.
4. If `status === "ready"`, persist the recommendation and mark it ready.
5. If `status === "failed"`, mark the pending recommendation as failed.
6. Return `200` quickly after persisting.

### Operational notes

- `signal_backend` retries the callback a few times on network error or non-2xx.
- If the production app returns non-2xx repeatedly, the recommendation is lost.
- Keep this endpoint lightweight and reachable from the deployed `signal_backend`.

## Deployment Checklist

For the production application:

1. Implement `POST /internal/ai-feedback/recommendation-callback`.
2. Configure the shared secret used as `SIGNAL_TO_ASPIRE_KEY`.
3. Deploy the endpoint.
4. Share the full callback URL with `signal_backend` as `ASPIRE_CALLBACK_URL`.
5. Test once from staging before enabling real traffic.

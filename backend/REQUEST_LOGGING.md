# Request Logging Middleware

## Summary

The backend now includes request logging middleware that records one log line per request with:

- HTTP method
- Request path (query string removed)
- Response status code
- Request duration
- Request ID (`X-Request-Id`; incoming IDs are propagated, otherwise a UUID is generated)
- Remote IP and user agent

## Structured fields

In addition to the base fields above, each request log line carries stable,
machine-readable fields so logs and metrics can be filtered without parsing
free-form messages:

- `requestId` — correlation ID for the request (`X-Request-Id`)
- `campaignId` — campaign identifier when the request is scoped to a campaign
- `operation` — operation name (e.g. `campaign.create`, `campaign.update`)
- `outcome` — normalized result (`success`, `client_error`, `server_error`)
- `latencyMs` — request latency in milliseconds (numeric)

These fields are emitted as top-level keys in production JSON logs and as
`key=value` pairs in development text logs, so both can be filtered by
`operation` and `requestId` directly.

## Safety

Request and response payloads are intentionally not logged. This prevents accidental exposure of sensitive data in logs.

## Output format

- Development (`NODE_ENV != production`): readable single-line text logs
- Production (`NODE_ENV = production`): JSON logs suitable for Render log streams and structured parsing

## Integration

Middleware is registered in `backend/src/index.ts` after request ID assignment:

```ts
app.use(requestLoggingMiddleware);
```

For operator troubleshooting guidance and runbook actions, see `OPERATOR_REQUEST_LOGGING_RUNBOOK.md` in the same directory.

## Example development log

```txt
[2026-03-27T22:00:00.000Z] GET /api/health status=200 duration=3.12ms requestId=abc operation=health.check outcome=success latencyMs=3.12 ip=127.0.0.1
```

## Example production log

```json
{
  "level": "info",
  "timestamp": "2026-03-27T22:00:00.000Z",
  "method": "GET",
  "path": "/api/health",
  "statusCode": 200,
  "durationMs": 3.12,
  "duration": "3.12ms",
  "requestId": "abc",
  "campaignId": "cmp_123",
  "operation": "campaign.update",
  "outcome": "success",
  "latencyMs": 3.12
}
```

## API outcome records

The campaign detail (`GET /api/campaigns/:id`) and pledge creation
(`POST /api/campaigns/:id/pledges`) APIs emit one structured `api_outcome`
record per request (issues #1444 and #1449) so operators can distinguish
success, rejection, and failure without parsing messages.

- `outcome` values:
  - `success` — the operation completed (`cache: "hit"|"miss"` for detail reads).
  - `rejected` — refused at the boundary: `VALIDATION_ERROR`, `NOT_FOUND`,
    `CAMPAIGN_FUNDING_CAP_EXCEEDED`, `MAX_PER_CONTRIBUTOR_EXCEEDED`, etc.
    `errorCode` carries the machine-readable reason.
  - `failed` — the operation could not complete. `failureKind` is
    `transient_timeout` (storage lock/busy exhausted after bounded retries;
    logged at warn — retry may succeed) or `permanent`.
  - `idempotency_key_reused` — a repeated `Idempotency-Key` arrived with a
    changed request body on pledge creation (HTTP 422).
- `requestId` correlates with `http_request` log lines.
- `campaignRef`, `contributorRef`, and `idempotencyKeyRef` are redacted
  references; full identifiers are never logged.

Example production log:

```json
{
  "level": "info",
  "event": "api_outcome",
  "api": "pledge_create",
  "outcome": "idempotency_key_reused",
  "requestId": "9f1c2ab4-…",
  "campaignRef": "***",
  "contributorRef": "GABC...WXYZ",
  "idempotencyKeyRef": "idem...0001",
  "errorCode": "IDEMPOTENCY_KEY_REUSED"
}
```

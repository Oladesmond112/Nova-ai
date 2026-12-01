# NOVA AI 2.0 Worker API

This is a new backend implementation. It is isolated from the existing production Worker and is developed on the `nova-ai-v2-backend` Git branch.

## Current milestone

- Health endpoint: `GET /health`
- Gemini chat endpoint: `POST /v1/chat/messages`
- Request validation and bounded conversation history
- Provider timeout and normalized errors
- Request IDs and latency measurement
- Temporary `reply` compatibility field for the current Android client

## Local setup

Requirements: Node.js 20+.

```bash
npm install
npx wrangler secret put GEMINI_API_KEY
npm run dev
```

Set the secret when prompted. Never paste an API key into source code, GitHub, screenshots, or `wrangler.toml`.

## Test

Health:

```bash
curl http://localhost:8787/health
```

Chat:

```bash
curl -X POST http://localhost:8787/v1/chat/messages \
  -H "Content-Type: application/json" \
  -d '{"message":"Hello NOVA","history":[]}'
```

## Deployment safety

Do not deploy this Worker over the existing production Worker. First create a separate Cloudflare Worker named `nova-ai-v2-api`, add its `GEMINI_API_KEY` secret, test health and chat, and only then plan Android cutover.

## D1 database foundation

The first schema migration is in `migrations/0001_initial_schema.sql`. It defines users, secure-session token records, verification/reset tokens, conversations, messages, generation jobs, private media metadata, credit wallets and ledger, subscriptions, payments, provider usage, webhook idempotency, and audit logs.

Create the database once:

```bash
npx wrangler d1 create nova-ai-v2-db
```

Copy the returned database ID into a D1 binding named `DB` in `wrangler.toml`, then apply the migration:

```bash
npx wrangler d1 migrations apply nova-ai-v2-db --remote
```

Do not invent or reuse a database ID. The D1 binding is intentionally not configured until the real database has been created in the target Cloudflare account.

## Planned stages

1. Gemini chat validation, performance and streaming.
2. D1 schema, email authentication and sessions.
3. Private R2 media storage and signed access.
4. Image provider integration after provider selection and credential setup.
5. Kling video jobs using Queues/Workflows and idempotent credit reservations.
6. Voice, billing, subscriptions, observability and security hardening.
NOVA AI backend deployment update.
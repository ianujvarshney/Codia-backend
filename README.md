# CodiaBackend

Backend API service for Codia authentication verification, Dodo Payments subscription billing (Test Mode), PostgreSQL persistence, and Ed25519-signed entitlement tokens.

## Local Setup

1. Install dependencies:
   ```bash
   npm install
   ```
2. Copy `.env.example` to `.env` and fill in values (never commit `.env` or private keys).
3. Generate an Ed25519 keypair for entitlement signing:
   ```bash
   node -e "const c=require('crypto');const {publicKey,privateKey}=c.generateKeyPairSync('ed25519',{publicKeyEncoding:{type:'spki',format:'pem'},privateKeyEncoding:{type:'pkcs8',format:'pem'}});console.log(privateKey);console.log(publicKey);"
   ```
4. Apply database migrations:
   ```bash
   npm run migrate
   ```
5. Start the server:
   ```bash
   npm start
   ```
6. Run automated tests:
   ```bash
   npm test
   ```

## PostgreSQL Setup & Migrations

- Migrations live in `db/migrations/` and run transactionally via `db/migrate.js`, tracked in `schema_migrations`.
- Initial schema (`db/migrations/001_initial_schema.sql`) provisions:
  - `users`: Supabase user UUID (`id`), email, unique `dodo_customer_id`.
  - `plans`: `free`, `pro`, `team` with `dodo_product_id`, `ai_mode` (`byok` default), `features` JSONB, `quota` JSONB.
  - `subscriptions`: linked to `users` and `plans`, unique `dodo_subscription_id`, status, period end, `last_event_id`, `last_event_at`.
  - `payment_webhook_events`: unique `webhook_id` (`webhook-id` header) for idempotent delivery tracking.
  - `entitlements`: current user entitlement state synced atomically inside webhook transactions.
- `db/migrations/002_checkout_locks.sql` adds `checkout_attempts` for multi-instance concurrent checkout lease coordination.
- `db/migrations/003_checkout_attempt_outcomes.sql` extends `checkout_attempts` with `'reconciliation_required'` status and diagnostic columns for ambiguous checkout timeouts/failures.
- `db/migrations/004_checkout_dispatched_state.sql` adds the `'dispatched'` post-dispatch crash-safe state so worker crashes after sending a Dodo request never auto-expire into duplicate sessions.

### Recovering `CHECKOUT_RECONCILIATION_REQUIRED`
If a checkout request crashes post-dispatch (`dispatched`) or times out/disconnects (`reconciliation_required`), the user's `checkout_attempts` row blocks further checkout retries so duplicate Dodo Checkout Sessions are not created:
1. If the user completed payment on Dodo anyway, a verified non-stale webhook carrying an exact matching UUID `metadata.codia_attempt_id` automatically clears the unresolved lock inside the webhook transaction (unrelated subscriptions never clear it).
2. Otherwise, check the Dodo Test Mode dashboard (by customer email or `codia_attempt_id`) to verify no active unpaid/completed session needs attention, then clear only the verified attempt row (`DELETE FROM checkout_attempts WHERE user_id = $1 AND attempt_token = $2 AND status IN ('dispatched', 'reconciliation_required')`).

## Supabase Configuration

- Configure `SUPABASE_URL` and `SUPABASE_JWT_AUDIENCE` (default `authenticated`).
- The backend verifies incoming `Authorization: Bearer <jwt>` headers against Supabase's JWKS endpoint (`${SUPABASE_URL}/auth/v1/.well-known/jwks.json`) using `RS256` / `ES256` with strict `issuer` and `audience` checks.
- Electron obtains the user's Supabase token externally via system-browser OAuth PKCE (`codia://`) and never handles backend secrets.

## Dodo Payments Test Mode & Webhooks

- Task 5.2 restricts Dodo integration strictly to **Test Mode** (`DODO_ENVIRONMENT=test`, `DODO_API_BASE_URL=https://test.dodopayments.com`, rejecting `dp_live_` / `dodo_live_` keys).
- Configure `DODO_API_KEY`, `DODO_WEBHOOK_SECRET`, `DODO_PRO_PRODUCT_ID`, `DODO_TEAM_PRODUCT_ID`, `DODO_DEFAULT_RETURN_URL`, and `DODO_ALLOWED_RETURN_ORIGINS`.
- Point your Dodo Payments Test Mode webhook endpoint to `POST /v1/webhooks/dodo`.
- Incoming webhooks are parsed via `express.raw({ type: 'application/json' })` before JSON parsing and verified using the Standard Webhooks headers (`webhook-id`, `webhook-timestamp`, `webhook-signature` with `v1,<hmac-sha256-base64>` and timestamp replay tolerance).
- Entitlements are **never** granted from the checkout `returnUrl`; only verified webhooks update `subscriptions` and `entitlements` inside a PostgreSQL transaction.

## Entitlement Signing & Verification

- Backend signs canonical entitlement payloads (`userId`, `plan`, `status`, `aiMode`, `features`, `quota`, `issuedAt`, `expiresAt`, `graceUntil`, `tokenMetadata`) with Ed25519 (`ENTITLEMENT_PRIVATE_KEY_PEM`), binding `kid` (`ENTITLEMENT_KEY_ID`), `iss` (`ENTITLEMENT_ISSUER`), and `aud` (`ENTITLEMENT_AUDIENCE`).
- Electron pins **only** the public key (`ENTITLEMENT_PUBLIC_KEY_PEM`, also inspectable via `GET /v1/entitlements/public-key`), expected `kid`, `iss`, and `aud`, and rejects non-`Ed25519` or missing-audience tokens (requiring re-issuance from `GET /v1/entitlements/me` for any legacy tokens without `aud`).

## Environment Variables Reference

See `.env.example` for the complete list of required and optional variables (`NODE_ENV`, `PORT`, `TRUST_PROXY`, `ALLOWED_ORIGINS`, `DATABASE_URL`, `SUPABASE_URL`, `SUPABASE_JWT_AUDIENCE`, `DODO_*`, `ENTITLEMENT_*`).

## Rate Limiting & Reverse Proxy Deployment Notes

- Protected routes apply a lightweight pre-auth IP rate limiter (`preauth-ip` using Express `req.ip`) before `requireAuth` to protect JWT verification against unauthenticated floods, followed by post-auth per-user buckets (`u:<userId>`).
- Public endpoints (`/v1/entitlements/public-key`, `/v1/webhooks/dodo`) limit by Express-resolved `req.ip`.
- Behind a reverse proxy, set `TRUST_PROXY` explicitly (for example `1` hop, `loopback`, or proxy CIDR/IP). `TRUST_PROXY=true` is rejected at startup so arbitrary `X-Forwarded-For` headers cannot spoof client IPs.
- **Single-process limitation:** The built-in rate limiter ([middleware/rate-limit.middleware.js](middleware/rate-limit.middleware.js)) stores counters in process memory. Multi-instance or clustered production deployments must replace it with a shared distributed store (such as Redis).

## Unresolved Product Decisions

- Concrete `features` JSONB flags and numeric `quota` limits per tier (`free`, `pro`, `team`) remain empty `{}` placeholders pending product pricing finalization.
- Exact `ENTITLEMENT_GRACE_SECONDS` offline/past-due grace window policy is configurable via environment rather than hardcoded.
- Dodo Test Mode product IDs (`DODO_PRO_PRODUCT_ID`, `DODO_TEAM_PRODUCT_ID`) must be populated once created in the Dodo Test dashboard.

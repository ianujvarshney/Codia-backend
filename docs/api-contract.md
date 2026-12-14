# CodiaBackend API Contract

All authenticated routes require `Authorization: Bearer <supabase_access_jwt>`, protected by a pre-auth IP rate limiter (`req.ip` honoring validated `TRUST_PROXY`) followed by post-auth per-user rate limiting (`u:<userId>`).
Client-supplied `userId`, `plan` prices, `productId`, `status`, and `entitlement` objects are rejected or ignored; the backend derives identity from verified Supabase JWT claims and product/plan metadata from PostgreSQL.

## 1. Health Check
- `GET /health`
- Response `200 OK`: `{ "ok": true, "service": "codia-backend", "timestamp": "<iso>" }`

## 2. Authenticated Session Sync
- `GET /v1/auth/session` (Auth required)
- Response `200 OK`:
  ```json
  {
    "authenticated": true,
    "user": {
      "userId": "uuid",
      "email": "user@example.com",
      "dodoCustomerLinked": false
    }
  }
  ```

## 3. Dodo Hosted Checkout Session (Test Mode)
- `POST /v1/billing/checkout-session` (Auth required)
- Request body:
  ```json
  {
    "plan": "pro",
    "returnUrl": "https://codia.example.com/billing/return"
  }
  ```
- Note: Rejects client-supplied `userId`, `price`, `amount`, `status`, `entitlement`, `productId`, `dodoCustomerId`. `returnUrl` origin must match `DODO_ALLOWED_RETURN_ORIGINS`.
- Checkout eligibility & concurrency:
  - Rejects with `409 SUBSCRIPTION_ALREADY_ACTIVE` if the user already has an `active` or `trialing` subscription, or a `past_due` subscription with an unexpired `grace_until` (`grace_until >= NOW()`).
  - Allows a new checkout session when a `past_due` subscription has a missing or expired `grace_until`, or after `canceled` / `expired`.
  - Acquires a short-lived pre-dispatch PostgreSQL lease in `checkout_attempts` (`in_progress`, 30s TTL) and transitions it to durable `'dispatched'` immediately before calling Dodo (`POST /checkouts`), so concurrent requests across multiple backend instances fail with `409 CHECKOUT_IN_PROGRESS`.
  - Complete HTTP timeout (`15s`) covers both response headers and JSON body parsing.
  - Pre-dispatch expiration (`in_progress` older than `30s`) recovers safely on next attempt. Post-dispatch crashes (`dispatched`) and ambiguous post-dispatch outcomes (`reconciliation_required` after request/body timeout, network drop, `5xx`, or malformed `2xx` response) never auto-expire into duplicate sessions and block retries with `409 CHECKOUT_RECONCILIATION_REQUIRED` until reconciled.
  - Definite pre-dispatch errors and `4xx` provider rejections release the lease (`attempt_token`-fenced) so the user can retry immediately.
- Calls Dodo `POST /checkouts` with server-resolved `product_id`, existing `customer.customer_id` (or `email`), and `metadata: { codia_user_id, plan_code, codia_attempt_id }`.
- Response `201 Created`:
  ```json
  {
    "sessionId": "cks_...",
    "checkoutUrl": "https://test.checkout.dodopayments.com/..."
  }
  ```
- Errors: `409 SUBSCRIPTION_ALREADY_ACTIVE`, `409 CHECKOUT_IN_PROGRESS`, `409 CHECKOUT_RECONCILIATION_REQUIRED`, `404 CHECKOUT_FAILED`, `502 BILLING_UNAVAILABLE`, `503 CHECKOUT_FAILED`.
- **Does NOT grant entitlements.**

### Unresolved Attempt Recovery (`dispatched` / `reconciliation_required`)
1. **Automatic Webhook Reconciliation:** If Dodo actually created the session and the user completes payment, an incoming verified non-stale subscription webhook carrying an **exact, valid UUID** `metadata.codia_attempt_id` matching `attempt_token` clears the `checkout_attempts` lock inside its PostgreSQL transaction after updating `subscriptions` and `entitlements`. Unrelated subscription events or missing/malformed `codia_attempt_id` values never clear unresolved locks.
2. **Manual Operator Recovery:** Since Dodo Checkout Sessions have no provider-side idempotency lookup key, inspect the Dodo Merchant Dashboard by customer email or `metadata.codia_attempt_id`. Once confirmed that no pending payment/session exists (or after closing it out in Dodo), clear the scoped attempt in PostgreSQL:
   `DELETE FROM checkout_attempts WHERE user_id = '<uuid>' AND attempt_token = '<codia_attempt_id>' AND status IN ('dispatched', 'reconciliation_required');`

## 4. Dodo Customer Portal Session (Test Mode)
- `POST /v1/billing/portal-session` (Auth required)
- Request body (optional `returnUrl`): `{ "returnUrl": "https://codia.example.com/billing/return" }`
- Looks up `users.dodo_customer_id` in PostgreSQL and calls `POST /customers/{customer_id}/customer-portal/session?return_url=<encoded>` with no JSON body.
- Response `200 OK`: `{ "url": "https://..." }`
- Errors: `404 PORTAL_UNAVAILABLE` if user has no linked Dodo customer record.

## 5. Signed Entitlement Endpoint
- `GET /v1/entitlements/me` (Auth required)
- Matches Electron `src/contracts/auth.contract.js` (`validateEntitlementPayload`):
  ```json
  {
    "entitlement": {
      "userId": "uuid",
      "plan": "free | pro | team",
      "status": "active | trialing | past_due | canceled | expired | grace_period | unlicensed",
      "aiMode": "byok",
      "features": {},
      "quota": {},
      "issuedAt": 1700000000000,
      "expiresAt": 1700003600000,
      "graceUntil": 1700090000000,
      "tokenMetadata": {
        "alg": "Ed25519",
        "kid": "codia-ent-2026-01",
        "typ": "codia-entitlement+jwt",
        "iss": "https://api.codia.example.com",
        "aud": "codia-desktop"
      }
    },
    "token": "<base64url(header)>.<base64url(payload)>.<base64url(ed25519_sig)>"
  }
  ```
- **Required Audience Claim (`aud`) & Re-issuance:** `tokenMetadata.aud` (sourced from `ENTITLEMENT_AUDIENCE`) is required in every signed entitlement token. Older entitlement tokens issued without `aud` are never accepted by Electron or backend verifiers; upgraded clients re-fetch `GET /v1/entitlements/me` with a valid Supabase session to obtain a newly signed token.

## 6. Ed25519 Public Verification Key
- `GET /v1/entitlements/public-key`
- Response `200 OK`: `{ "alg": "Ed25519", "kid": "...", "typ": "codia-entitlement+jwt", "iss": "...", "aud": "codia-desktop", "publicKeyPem": "-----BEGIN PUBLIC KEY-----..." }`

## 7. Dodo Webhook Receiver
- `POST /v1/webhooks/dodo` (Raw body `express.raw({ type: 'application/json' })`)
- Verifies Standard Webhooks headers (`webhook-id`, `webhook-timestamp`, `webhook-signature`) before JSON parsing.
- Supported subscription lifecycle events: `subscription.active`, `subscription.renewed`, `subscription.plan_changed`, `subscription.on_hold`, `subscription.paused`, `subscription.cancelled`, `subscription.expired`, `subscription.failed`, `subscription.updated`.
- Product resolution matches `plans.dodo_product_id` or configured `DODO_PRO_PRODUCT_ID` / `DODO_TEAM_PRODUCT_ID`; unmatched product IDs fail closed (`422 UNMAPPED_WEBHOOK_PRODUCT`, transaction rolled back).
- Unsupported event types are recorded with `processing_status = 'ignored'` and return `200 OK` `{ "received": true, "ignored": true }` (duplicate deliveries remain idempotent).
- Event ordering prefers payload `event.timestamp` over retry delivery headers; equal-timestamp conflicts follow a deterministic safe-state policy (higher restriction status, higher event specificity, then fail-closed lower privilege tier — never random `webhook-id` string order).
- Multiple subscriptions per user reconcile entitlements deterministically to the highest-priority active subscription (`active > trialing > past_due > canceled > expired`).
- `past_due` subscriptions preserve paid `plan`, `features`, and `quota` while within `ENTITLEMENT_GRACE_SECONDS`, and revoke dynamically to `expired` / `free` once grace lapses (`GET /v1/entitlements/me`).
- Duplicate `webhook-id` deliveries return `200 OK` `{ "received": true, "duplicate": true }` without mutating state.

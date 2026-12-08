# RevenueCat Billing Setup

This guide covers configuring the backend environment for RevenueCat subscription verification, webhooks, and safe production go-live.

## 1. Environment Variables

Set these variables in your server environment (never commit real values to git and never ship server secrets to Flutter):

| Variable | Required | Description |
| --- | --- | --- |
| `NODE_ENV` | Yes | Set to `production` in production. |
| `BILLING_TEST_MODE` | Yes | Set to `false` for real billing. **Important:** `config/env.js` defaults this to `true` when unset or empty, which allows self-granted test subscriptions. |
| `REVENUECAT_SECRET_API_KEY` | Yes | RevenueCat **v1 Secret API key** (`sk_...`). Server-only; never put this in the Flutter app. |
| `REVENUECAT_ENTITLEMENT_ID` | Yes | RevenueCat entitlement identifier checked by the backend (default in `.env.example`: `premium`). If empty, backend RevenueCat sync is skipped. |
| `REVENUECAT_MONTHLY_PRODUCT_IDS` | Recommended | Comma-separated App Store / Google Play monthly product IDs. |
| `REVENUECAT_ANNUAL_PRODUCT_IDS` | Recommended | Comma-separated App Store / Google Play annual product IDs. |
| `REVENUECAT_WEBHOOK_AUTH` | Recommended | Exact `Authorization` header value expected on incoming RevenueCat webhooks. Leaving this empty disables the webhook route (`404`), while authenticated client sync/freshness continue to work. |
| `REVENUECAT_WEBHOOK_HMAC_SECRET` | Optional | Shared secret for verifying RevenueCat's `X-RevenueCat-Webhook-Signature` HMAC-SHA256 header (`t=<ts>,v1=<hex>` within a 300-second window). |

## 2. RevenueCat Webhook Configuration

- **Webhook URL:** `POST https://<your-api-host>/webhooks/revenuecat`
  - Confirmed from `app.js`: this route is mounted directly at `/webhooks/revenuecat` (not under `/api/v1`) before `express.json()` so the handler receives raw JSON wire bytes for signature verification.
- **Authorization header value (in RevenueCat dashboard):**
  - Generate a long random token, for example:
    ```bash
    echo "Bearer $(openssl rand -hex 32)"
    ```
  - Set `REVENUECAT_WEBHOOK_AUTH` on the backend to that **exact** string (for example, `Bearer <64-hex-chars>`).
  - Enter that **exact same string** in RevenueCat under **Project Settings → Integrations → Webhooks → Authorization header value**.
  - The backend compares `req.headers.authorization` directly against `REVENUECAT_WEBHOOK_AUTH` in constant time—it does **not** automatically prepend or strip `Bearer `.
- **Optional HMAC verification:**
  - If you enable webhook signing in RevenueCat, set `REVENUECAT_WEBHOOK_HMAC_SECRET` to the signing secret. Requests without a valid `X-RevenueCat-Webhook-Signature` header (or outside the 300-second replay window) will be rejected with `401`.
- **Testing the webhook:**
  - RevenueCat `TEST` events return `200 OK` immediately after passing `Authorization` (and optional HMAC) checks without writing to MongoDB.

## 3. Verifying Configuration (`billing:doctor`)

Run the read-only doctor script from `backend-l_masoli/` to verify environment variables and RevenueCat API connectivity without printing any secrets:

```bash
# Check environment table + validate REVENUECAT_SECRET_API_KEY against RevenueCat v1
npm run billing:doctor

# Inspect the mapped subscription state for a real user ID (read-only; no DB writes)
npm run billing:doctor -- --user <mongoUserId>
```

- Default mode prints the non-secret configuration table, probes `GET /v1/subscribers/doctor-check-<random>`, and finishes with `PASS` / `WARN` / `FAIL` lines (exits non-zero on any `FAIL`).
- User mode fetches the RevenueCat v1 subscriber for `<mongoUserId>` and prints only the mapped fields (`status`, `accessLevel`, `lockReason`, `billingPeriod`, `store`, `isSandbox`, `autoRenew`, `trialEndsAt`, `expiresAt`) with no raw payload, no secrets, and no database writes.

## 4. Production Go-Live Order

Follow this sequence when enabling real billing in production:

1. **Set environment variables** in production (`REVENUECAT_SECRET_API_KEY`, `REVENUECAT_ENTITLEMENT_ID`, `REVENUECAT_MONTHLY_PRODUCT_IDS`, `REVENUECAT_ANNUAL_PRODUCT_IDS`, `REVENUECAT_WEBHOOK_AUTH`, optional `REVENUECAT_WEBHOOK_HMAC_SECRET`, `NODE_ENV=production`). Keep `BILLING_TEST_MODE=true` only until verification completes, or set it to `false` in step 4.
2. **Restart the backend server** so the running process loads the updated environment variables.
3. **Run the doctor & verify webhooks:**
   - Run `npm run billing:doctor` and confirm there are no `FAIL` lines and the RevenueCat v1 key probe returns `PASS`.
   - Optionally run `npm run billing:doctor -- --user <userId>` against a known test account to confirm mapped fields (`status`, `accessLevel`, `billingPeriod`, `store`).
   - Send a test webhook from the RevenueCat dashboard to `POST https://<your-api-host>/webhooks/revenuecat` and confirm a `200 OK` response.
4. **Disable test mode:**
   - Set `BILLING_TEST_MODE=false` in the production environment.
   - Restart the backend server.
   - Re-run `npm run billing:doctor` and confirm `BILLING_TEST_MODE` reports `PASS` with no production warning.

import { randomBytes } from 'node:crypto';
import env from '../config/env.js';
import { mapSubscriber, revenueCatConfig } from '../services/revenuecat.service.js';

const REVENUECAT_V1_BASE = 'https://api.revenuecat.com/v1/subscribers';
const REQUEST_TIMEOUT_MS = 5000;
const OBJECT_ID_RE = /^[a-f\d]{24}$/i;
const PLACEHOLDER_PRODUCT_IDS = new Set([
  'your_ios_monthly_product',
  'your_android_monthly_product',
  'your_ios_annual_product',
  'your_android_annual_product'
]);

const parseArgs = (argv) => {
  let userId = null;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--user') {
      const value = argv[i + 1];
      if (!value || value.startsWith('--')) {
        return { error: 'Missing value for --user. Usage: npm run billing:doctor -- --user <userId>' };
      }
      userId = value.trim();
      i += 1;
    } else if (arg.startsWith('--user=')) {
      const value = arg.slice('--user='.length).trim();
      if (!value) {
        return { error: 'Missing value for --user. Usage: npm run billing:doctor -- --user <userId>' };
      }
      userId = value;
    } else if (arg === '-h' || arg === '--help') {
      return { help: true };
    } else {
      return { error: `Unknown argument "${arg}". Usage: npm run billing:doctor [-- --user <userId>]` };
    }
  }
  return { userId };
};

const formatTable = (rows) => {
  const keyWidth = Math.max(...rows.map(([key]) => key.length), 8);
  const valWidth = Math.max(...rows.map(([, val]) => String(val).length), 5);
  const sep = `${'-'.repeat(keyWidth)}-+-${'-'.repeat(valWidth)}`;
  const lines = [
    `${'Setting'.padEnd(keyWidth)} | ${'Value'.padEnd(valWidth)}`,
    sep,
    ...rows.map(([key, val]) => `${key.padEnd(keyWidth)} | ${String(val)}`)
  ];
  return lines.join('\n');
};

const describeNetworkError = (error) => {
  if (error?.name === 'TimeoutError' || error?.name === 'AbortError') {
    return `Request timed out after ${REQUEST_TIMEOUT_MS / 1000}s while contacting api.revenuecat.com.`;
  }
  const code = error?.cause?.code || error?.code;
  switch (code) {
    case 'ENOTFOUND':
    case 'EAI_AGAIN':
      return `DNS lookup failed for api.revenuecat.com (${code}). Check internet access and DNS configuration.`;
    case 'ECONNREFUSED':
      return 'Connection refused by api.revenuecat.com (ECONNREFUSED). Check outbound firewall or proxy rules.';
    case 'ECONNRESET':
      return 'Connection reset by peer while contacting api.revenuecat.com (ECONNRESET).';
    case 'ETIMEDOUT':
    case 'UND_ERR_CONNECT_TIMEOUT':
      return `Network connection timed out while contacting api.revenuecat.com (${code}).`;
    case 'UNABLE_TO_VERIFY_LEAF_SIGNATURE':
    case 'CERT_HAS_EXPIRED':
    case 'DEPTH_ZERO_SELF_SIGNED_CERT':
      return `TLS certificate verification failed while contacting api.revenuecat.com (${code}).`;
    default:
      return code
        ? `Network error while contacting api.revenuecat.com (${code}).`
        : 'Network error while contacting api.revenuecat.com. Check outbound HTTPS connectivity.';
  }
};

const probeRevenueCat = async (appUserId, apiKey) => {
  let response;
  try {
    response = await fetch(`${REVENUECAT_V1_BASE}/${encodeURIComponent(String(appUserId))}`, {
      headers: {
        Authorization: `Bearer ${apiKey}`,
        Accept: 'application/json'
      },
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
    });
  } catch (error) {
    return { ok: false, reason: describeNetworkError(error) };
  }

  if (response.status === 401) {
    return {
      ok: false,
      status: 401,
      reason: 'RevenueCat rejected REVENUECAT_SECRET_API_KEY (HTTP 401 Unauthorized). Verify it is a valid v1 Secret API key, not a public SDK key.'
    };
  }
  if (response.status === 403) {
    return {
      ok: false,
      status: 403,
      reason: 'RevenueCat denied access for REVENUECAT_SECRET_API_KEY (HTTP 403 Forbidden). Verify the key has v1 subscriber read permissions.'
    };
  }
  if (!response.ok) {
    return {
      ok: false,
      status: response.status,
      reason: `RevenueCat returned an unexpected HTTP ${response.status} response.`
    };
  }

  let payload;
  try {
    payload = await response.json();
  } catch {
    return {
      ok: false,
      status: response.status,
      reason: `RevenueCat returned HTTP ${response.status}, but the response body was not valid JSON.`
    };
  }

  if (!payload?.subscriber || typeof payload.subscriber !== 'object' || Array.isArray(payload.subscriber)) {
    return {
      ok: false,
      status: response.status,
      reason: `RevenueCat returned HTTP ${response.status}, but the subscriber object was missing or invalid.`
    };
  }

  return { ok: true, status: response.status, payload };
};

// Mirrors models/user.model.js (accessLevel virtual) and services/plan.service.js (planSnapshot)
// without touching MongoDB.
const computeAccess = (mapped, now = new Date()) => {
  const status = mapped.status || 'none';
  const nowMs = now.getTime();
  let accessLevel = 'locked';

  if (status === 'trialing') {
    const trialEndsAt = mapped.trialEndsAt ? new Date(mapped.trialEndsAt) : null;
    accessLevel = trialEndsAt && trialEndsAt.getTime() > nowMs ? 'limited' : 'locked';
  } else if (status === 'active' && mapped.tier === 'premium') {
    const expiresAt = mapped.expiresAt ? new Date(mapped.expiresAt) : null;
    accessLevel = !expiresAt || expiresAt.getTime() > nowMs ? 'full' : 'locked';
  }

  let lockReason = null;
  if (accessLevel === 'locked') {
    if (status === 'none') {
      lockReason = 'never_started';
    } else if (
      status === 'trialing' &&
      mapped.trialEndsAt &&
      new Date(mapped.trialEndsAt).getTime() <= nowMs
    ) {
      lockReason = 'trial_ended';
    } else {
      lockReason = 'subscription_ended';
    }
  }

  return { accessLevel, lockReason };
};

const formatDate = (value) => (value instanceof Date && !Number.isNaN(value.getTime()) ? value.toISOString() : 'null');

const formatList = (items) => (items.length ? items.join(', ') : '(missing)');

const printConfigTable = (rcConfig) => {
  const apiKeyStatus = rcConfig.apiKey ? `set (length ${rcConfig.apiKey.length})` : 'missing';
  const webhookAuthStatus = process.env.REVENUECAT_WEBHOOK_AUTH ? 'set' : 'missing';
  const webhookHmacStatus = process.env.REVENUECAT_WEBHOOK_HMAC_SECRET ? 'set' : 'missing';
  const testModeRaw = process.env.BILLING_TEST_MODE;
  const testModeDisplay =
    testModeRaw === undefined || testModeRaw === ''
      ? `${env.BILLING_TEST_MODE} (default; env unset)`
      : String(env.BILLING_TEST_MODE);

  const rows = [
    ['REVENUECAT_SECRET_API_KEY', apiKeyStatus],
    ['REVENUECAT_ENTITLEMENT_ID', rcConfig.entitlementId || '(missing)'],
    ['REVENUECAT_MONTHLY_PRODUCT_IDS', formatList(rcConfig.monthlyProductIds)],
    ['REVENUECAT_ANNUAL_PRODUCT_IDS', formatList(rcConfig.annualProductIds)],
    ['REVENUECAT_WEBHOOK_AUTH', webhookAuthStatus],
    ['REVENUECAT_WEBHOOK_HMAC_SECRET', webhookHmacStatus],
    ['BILLING_TEST_MODE', testModeDisplay],
    ['NODE_ENV', env.NODE_ENV]
  ];

  console.log('Billing Configuration');
  console.log(formatTable(rows));
};

const collectConfigChecks = (rcConfig) => {
  const results = [];

  if (!rcConfig.apiKey) {
    results.push({ level: 'FAIL', message: 'REVENUECAT_SECRET_API_KEY is missing.' });
  } else if (/^(appl|goog|amzn|rcb)_/i.test(rcConfig.apiKey)) {
    results.push({
      level: 'WARN',
      message: 'REVENUECAT_SECRET_API_KEY prefix looks like a public SDK key rather than a server Secret key.'
    });
  }

  if (!rcConfig.entitlementId) {
    results.push({
      level: 'FAIL',
      message: 'REVENUECAT_ENTITLEMENT_ID is missing; backend RevenueCat sync will be skipped.'
    });
  } else {
    results.push({
      level: 'PASS',
      message: `REVENUECAT_ENTITLEMENT_ID is set (${rcConfig.entitlementId}).`
    });
  }

  const allProductIds = [...rcConfig.monthlyProductIds, ...rcConfig.annualProductIds];
  const placeholderFound = allProductIds.some((id) => PLACEHOLDER_PRODUCT_IDS.has(id));
  if (!rcConfig.monthlyProductIds.length || !rcConfig.annualProductIds.length) {
    results.push({
      level: 'WARN',
      message: 'REVENUECAT_MONTHLY_PRODUCT_IDS or REVENUECAT_ANNUAL_PRODUCT_IDS is empty; billingPeriod will fall back to product ID name matching.'
    });
  } else if (placeholderFound) {
    results.push({
      level: 'WARN',
      message: 'Product ID settings still contain .env.example placeholder values.'
    });
  } else {
    results.push({
      level: 'PASS',
      message: 'Monthly and annual RevenueCat product IDs are configured.'
    });
  }

  if (!process.env.REVENUECAT_WEBHOOK_AUTH) {
    results.push({
      level: 'WARN',
      message: 'REVENUECAT_WEBHOOK_AUTH is not set; POST /webhooks/revenuecat is disabled (returns 404). Authenticated sync still works.'
    });
  } else {
    const hmacNote = process.env.REVENUECAT_WEBHOOK_HMAC_SECRET
      ? 'with HMAC signature verification enabled'
      : 'without optional HMAC signature verification';
    results.push({
      level: 'PASS',
      message: `REVENUECAT_WEBHOOK_AUTH is set (${hmacNote}).`
    });
  }

  if (env.NODE_ENV === 'production' && env.BILLING_TEST_MODE) {
    results.push({
      level: 'WARN',
      message: 'BILLING_TEST_MODE is true in production; self-granted subscriptions are enabled. Set BILLING_TEST_MODE=false before go-live.'
    });
  } else if (env.BILLING_TEST_MODE) {
    results.push({
      level: 'WARN',
      message: `BILLING_TEST_MODE is true (NODE_ENV=${env.NODE_ENV}).`
    });
  } else {
    results.push({
      level: 'PASS',
      message: 'BILLING_TEST_MODE is false.'
    });
  }

  return results;
};

const printResults = (results) => {
  console.log('\nChecks');
  for (const item of results) {
    console.log(`${item.level.padEnd(4)}  ${item.message}`);
  }
  return results.some((item) => item.level === 'FAIL');
};

const runDoctor = async (rcConfig) => {
  printConfigTable(rcConfig);
  const results = collectConfigChecks(rcConfig);

  if (rcConfig.apiKey) {
    const probeUserId = `doctor-check-${randomBytes(6).toString('hex')}`;
    const probe = await probeRevenueCat(probeUserId, rcConfig.apiKey);

    if (!probe.ok) {
      results.push({ level: 'FAIL', message: `RevenueCat v1 check failed: ${probe.reason}` });
    } else {
      const sub = probe.payload.subscriber;
      const entitlementCount = Object.keys(sub.entitlements || {}).length;
      const subscriptionCount = Object.keys(sub.subscriptions || {}).length;
      if (probe.status === 200 || probe.status === 201) {
        if (entitlementCount === 0 && subscriptionCount === 0) {
          results.push({
            level: 'PASS',
            message: `RevenueCat v1 key validated (HTTP ${probe.status}, empty subscriber for throwaway ID).`
          });
        } else {
          results.push({
            level: 'WARN',
            message: `RevenueCat v1 key validated (HTTP ${probe.status}), but throwaway subscriber was unexpectedly non-empty.`
          });
        }
      } else {
        results.push({
          level: 'WARN',
          message: `RevenueCat v1 probe succeeded with unexpected HTTP ${probe.status}.`
        });
      }
    }
  }

  const failed = printResults(results);
  process.exitCode = failed ? 1 : 0;
};

const runUserMode = async (userId, rcConfig) => {
  const results = [];

  if (!OBJECT_ID_RE.test(userId)) {
    results.push({
      level: 'WARN',
      message: 'Provided user ID is not a 24-character hex MongoDB ObjectId (backend sync/webhooks require a 24-char ObjectId).'
    });
  }
  if (!rcConfig.apiKey) {
    results.push({ level: 'FAIL', message: 'REVENUECAT_SECRET_API_KEY is missing; cannot fetch subscriber.' });
    printResults(results);
    process.exitCode = 1;
    return;
  }
  if (!rcConfig.entitlementId) {
    results.push({
      level: 'WARN',
      message: 'REVENUECAT_ENTITLEMENT_ID is missing; subscriber will map to status=none.'
    });
  }

  const probe = await probeRevenueCat(userId, rcConfig.apiKey);
  if (!probe.ok) {
    results.push({ level: 'FAIL', message: `RevenueCat lookup failed for user ${userId}: ${probe.reason}` });
    printResults(results);
    process.exitCode = 1;
    return;
  }

  const now = new Date();
  const mapped = mapSubscriber(probe.payload, rcConfig, now);
  const { accessLevel, lockReason } = computeAccess(mapped, now);

  const rows = [
    ['userId', userId],
    ['status', mapped.status],
    ['accessLevel', accessLevel],
    ['lockReason', lockReason ?? 'null'],
    ['billingPeriod', mapped.billingPeriod ?? 'null'],
    ['store', mapped.store ?? 'null'],
    ['isSandbox', String(mapped.isSandbox)],
    ['autoRenew', String(mapped.autoRenew)],
    ['trialEndsAt', formatDate(mapped.trialEndsAt)],
    ['expiresAt', formatDate(mapped.expiresAt)]
  ];

  console.log('Mapped Subscriber (read-only; database untouched)');
  console.log(formatTable(rows));

  results.push({
    level: 'PASS',
    message: `Fetched and mapped RevenueCat subscriber for user ${userId} (HTTP ${probe.status}, no DB write).`
  });

  const failed = printResults(results);
  process.exitCode = failed ? 1 : 0;
};

const main = async () => {
  const parsed = parseArgs(process.argv.slice(2));
  if (parsed.help) {
    console.log('Usage:');
    console.log('  npm run billing:doctor');
    console.log('  npm run billing:doctor -- --user <userId>');
    return;
  }
  if (parsed.error) {
    console.error(`FAIL  ${parsed.error}`);
    process.exitCode = 1;
    return;
  }

  const rcConfig = revenueCatConfig();
  if (parsed.userId) {
    await runUserMode(parsed.userId, rcConfig);
  } else {
    await runDoctor(rcConfig);
  }
};

main().catch((error) => {
  console.error(`FAIL  Unexpected error in billing doctor (${error?.name || 'Error'}).`);
  process.exitCode = 1;
});

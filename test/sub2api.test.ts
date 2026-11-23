import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createSub2ApiAdapter, parseSub2ApiUsage, sub2ApiUsageUrl } from '../src/query/sub2api.ts';
import { validateSnapshot } from '../src/query/registry.ts';
import { QuotaError } from '../src/query/types.ts';
import type { QueryContext, QuotaState } from '../src/query/types.ts';
import { renderFooter, renderUsage } from '../src/bar/quota.ts';

const now = Date.parse('2026-09-07T04:00:00Z');
const wallet = { mode: 'unrestricted', isValid: true, unit: 'USD', planName: '钱包余额',
  balance: 940, remaining: 940, usage: { today: { actual_cost: 2.5 }, total: { actual_cost: 80 } } };
const context = (overrides: Partial<QueryContext> = {}): QueryContext => ({
  provider: 'gateway', signal: new AbortController().signal, now: () => now,
  getAuth: async () => ({ apiKey: 'SECRET', baseUrl: 'https://host.test/gateway/v1' }),
  getJson: async () => wallet, postJson: async () => { throw new Error('unexpected POST'); }, ...overrides,
});

function state(payload: unknown): QuotaState {
  return { kind: 'ready', provider: 'gateway', label: 'gateway', snapshot: validateSnapshot({
    ...parseSub2ApiUsage(payload, now), fetchedAt: now,
  }) };
}

test('wallet balance and API-key spend have different labels; spend stays out of footer', () => {
  const result = state(wallet);
  assert.deepEqual(result.kind === 'ready' && result.snapshot, {
    limits: [], balances: [{ id: 'wallet', label: 'Balance', currency: 'USD', remaining: 940 }],
    spending: [
      { id: 'key-today', label: 'API key spend', currency: 'USD', amount: 2.5, period: 'today' },
      { id: 'key-lifetime', label: 'API key spend', currency: 'USD', amount: 80, period: 'lifetime' },
    ], fetchedAt: now,
  });
  assert.equal(renderFooter(result), 'Bal $940.00 ');
  assert.deepEqual(renderUsage(result), [
    'gateway', '', '  Balance   $940.00', '', '  Today     $2.50',
  ]);
});

test('finite key quota and rate windows stay separate; no invented reset for fixed quota', () => {
  const result = state({ mode: 'quota_limited', isValid: true, unit: 'USD',
    quota: { limit: 100, used: 15, remaining: 85, unit: 'USD' },
    rate_limits: [{ window: '5h', limit: 40, used: 10, remaining: 30, reset_at: '2026-09-07T08:00:00Z' }],
  });
  assert.equal(result.kind, 'ready');
  if (result.kind !== 'ready') return;
  assert.deepEqual(result.snapshot.limits[0], { id: 'key-quota', label: 'Key quota', resetAt: null,
    remainingPercent: 85, amounts: { unit: 'USD', limit: 100, used: 15, remaining: 85 } });
  assert.deepEqual(result.snapshot.limits.slice(1).map(w => [w.id, w.durationSeconds, w.remainingPercent]), [['rate-5h', 18000, 75]]);
  assert.equal(renderFooter(result, undefined, now), 'Key quota [▇] $85.00 · 5h [▆] 75% ↺ 4h ');
  assert.ok(renderUsage(result, undefined, now).some(line => line.includes('$30.00/$40.00')));
});

test('rate-only key needs no top-level unit; subscription zero caps are not fabricated windows', () => {
  const rateOnly = state({ mode: 'quota_limited', isValid: true,
    rate_limits: [{ window: '7d', limit: 100, used: 20, remaining: 80 }],
  });
  assert.equal(rateOnly.kind, 'ready');
  if (rateOnly.kind !== 'ready') return;
  assert.equal(rateOnly.snapshot.limits[0].amounts?.unit, 'USD');
  assert.equal(rateOnly.snapshot.limits[0].resetAt, null);
  const subscription = state({ mode: 'unrestricted', isValid: true, unit: 'USD',
    subscription: { daily_usage_usd: 2, daily_limit_usd: 10, weekly_usage_usd: 5, weekly_limit_usd: 20,
      monthly_usage_usd: 0, monthly_limit_usd: null, weekly_window_start: '2026-09-01T00:00:00Z' },
  });
  assert.equal(subscription.kind, 'ready');
  if (subscription.kind !== 'ready') return;
  assert.deepEqual(subscription.snapshot.limits.map(w => [w.label, w.remainingPercent]), [['1d', null], ['1w', 75]]);
  assert.equal(subscription.snapshot.limits[0].resetAt, null, 'daily reset needs the server timezone');
  assert.equal(subscription.snapshot.limits[0].amounts, undefined, 'unanchored daily amounts must not look current');
  assert.equal(subscription.snapshot.limits[1].resetAt, Date.parse('2026-09-08T00:00:00Z'));
});

test('subscription weekly reset follows its reported anchor, not plan expiry or calendar weeks', () => {
  const payload = { mode: 'unrestricted', isValid: true, unit: 'USD', subscription: {
    daily_usage_usd: 2, daily_limit_usd: 100, weekly_usage_usd: 158, weekly_limit_usd: 200,
    monthly_usage_usd: 158, monthly_limit_usd: 400,
    weekly_window_start: '2026-10-19T14:33:11.126437+08:00', expires_at: '2026-11-18T12:46:37+08:00',
  } };
  const fetchedAt = Date.parse('2026-10-20T12:00:00+08:00');
  const limits = parseSub2ApiUsage(payload, fetchedAt).limits;
  assert.deepEqual(limits.map(limit => limit.resetAt), [null, Date.parse('2026-10-26T14:33:11.126+08:00'), null]);
  assert.equal(limits[1].amounts?.used, 158, 'an ongoing weekly window keeps the reported usage');
  for (const anchor of [undefined, null, 'invalid']) {
    assert.equal(parseSub2ApiUsage({ ...payload, subscription: { ...payload.subscription,
      weekly_window_start: anchor } }, fetchedAt).limits[1].resetAt, null);
  }
});

test('expired subscription week is normalized on a fresh API-key query; daily stays unknown, monthly is retained', async () => {
  const fetchedAt = Date.parse('2026-11-01T16:00:00+08:00');
  const payload = { mode: 'unrestricted', isValid: true, unit: 'USD', subscription: {
    daily_usage_usd: 27.45613296, daily_limit_usd: 100,
    weekly_usage_usd: 198.68180354, weekly_limit_usd: 200,
    monthly_usage_usd: 198.68180354, monthly_limit_usd: 400,
    weekly_window_start: '2026-10-19T14:33:11.126437+08:00', expires_at: '2026-11-18T12:46:37+08:00',
  }, usage: { today: { actual_cost: 0 } } };
  const original = structuredClone(payload);
  const snapshot = validateSnapshot(await createSub2ApiAdapter('gateway').query(context({
    now: () => fetchedAt, getJson: async () => payload,
  })));
  assert.deepEqual(payload, original, 'normalization must not mutate a shared response');
  assert.equal(snapshot.fetchedAt, fetchedAt);
  const [daily, weekly, monthly] = snapshot.limits;
  assert.equal(daily.remainingPercent, null, 'zero spend for this key cannot establish subscription-wide daily usage');
  assert.equal(daily.amounts, undefined);
  assert.equal(weekly.remainingPercent, 100);
  assert.deepEqual(weekly.amounts, { unit: 'USD', limit: 200, used: 0, remaining: 200 });
  assert.equal(weekly.resetAt, null, 'the next window anchor is unknown');
  assert.equal(monthly.amounts?.used, 198.68180354);
  assert.equal(monthly.amounts?.remaining, 201.31819646);
  const result: QuotaState = { kind: 'ready', provider: 'gateway', label: 'gateway', snapshot };
  assert.equal(renderFooter(result, undefined, fetchedAt), '1d [?] ? ↺ ? · 1w [█] 100% ↺ ? +1 ');
  const details = renderUsage(result, undefined, fetchedAt).join('\n');
  assert.ok(details.includes('$201.32/$400.00'));
  assert.equal(/27\.46|1\.32\/\$200|due/.test(details), false, details);
});

test('expired weekly counters are not replenished without proof the plan can renew that window', () => {
  const fetchedAt = Date.parse('2026-11-01T16:00:00+08:00');
  const resetAt = Date.parse('2026-10-26T14:33:11+08:00');
  for (const expiresAt of [undefined, 'invalid', '2026-10-26T14:33:11+08:00', '2026-11-01T16:00:00+08:00']) {
    const weekly = parseSub2ApiUsage({ mode: 'unrestricted', isValid: true, unit: 'USD', subscription: {
      weekly_usage_usd: 198, weekly_limit_usd: 200,
      weekly_window_start: '2026-10-19T14:33:11+08:00', expires_at: expiresAt,
    } }, fetchedAt).limits[0];
    assert.equal(weekly.amounts?.used, 198);
    assert.equal(weekly.resetAt, resetAt);
  }
});

test('malformed limits and unknown windows never become a made-up daily quota', () => {
  for (const payload of [
    {}, { mode: 'quota_limited', isValid: true, rate_limits: [{ window: '9h', limit: 10, used: 1, remaining: 9 }] },
    { mode: 'quota_limited', isValid: true, rate_limits: [{ window: '5h', limit: 0, used: 0, remaining: 0 }] },
    { mode: 'quota_limited', isValid: true, usage: { total: { actual_cost: 'corrupt' } } },
    { mode: 'unrestricted', isValid: true, unit: 'USD', subscription: { daily_limit_usd: 10 } },
  ]) assert.throws(() => parseSub2ApiUsage(payload), QuotaError);
});

test('adapter uses the selected provider auth and derived URL, never returns credentials', async () => {
  const result = await createSub2ApiAdapter('gateway').query(context({
    getAuth: async provider => {
      assert.equal(provider, 'gateway');
      return { apiKey: 'OLD', baseUrl: 'https://host.test/gateway/v1', headers: { authorization: 'Bearer SECRET' } };
    },
    getJson: async (url, headers) => {
      assert.equal(url, 'https://host.test/gateway/v1/usage');
      assert.deepEqual(headers, { Authorization: 'Bearer SECRET' });
      return wallet;
    },
  }));
  assert.equal(result.fetchedAt, now);
  assert.equal(JSON.stringify(result).includes('SECRET'), false);
  await assert.rejects(createSub2ApiAdapter('gateway').query(context({
    getAuth: async () => ({ apiKey: 'SECRET', baseUrl: 'https://user:pass@host.test/v1' }),
    getJson: async () => assert.fail('Must not send credentials'),
  })), QuotaError);
});

test('usage URL preserves subpath, accepts loopback, rejects unsafe origins and URL secrets', () => {
  assert.equal(sub2ApiUsageUrl('https://host.test'), 'https://host.test/v1/usage');
  assert.equal(sub2ApiUsageUrl('https://host.test/'), 'https://host.test/v1/usage');
  assert.equal(sub2ApiUsageUrl('https://host.test/v1'), 'https://host.test/v1/usage');
  assert.equal(sub2ApiUsageUrl('https://host.test/gateway/v1/'), 'https://host.test/gateway/v1/usage');
  assert.equal(sub2ApiUsageUrl('http://127.0.0.1:3000/v1'), 'http://127.0.0.1:3000/v1/usage');
  for (const url of [undefined, 'http://remote.test/v1', 'https://user:pass@host.test/v1',
    'https://host.test/v1?x=secret', 'https://host.test/v1#secret']) {
    assert.throws(() => sub2ApiUsageUrl(url), QuotaError);
  }
});

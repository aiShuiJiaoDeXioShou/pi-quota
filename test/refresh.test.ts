import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readdir, readFile, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseQuotaConfig, QuotaConfigError } from '../src/config.ts';
import { QuotaController } from '../src/query/controller.ts';
import { AdapterRegistry } from '../src/query/registry.ts';
import { createFileStore, createMemoryStore, storeKey } from '../src/query/store.ts';
import type { SnapshotStore } from '../src/query/store.ts';
import { QuotaError } from '../src/query/types.ts';
import type { QuotaAdapter, QuotaSnapshot, QuotaState } from '../src/query/types.ts';

const snapshot = (remainingPercent = 72): QuotaSnapshot => ({ fetchedAt: 100000,
  balances: [], limits: [{ id: '5h', label: '5h', remainingPercent, resetAt: null, durationSeconds: 18000 }], spending: [],
});
const auth = async () => ({ apiKey: 'SECRET-KEY' });

function counting(result: () => Promise<QuotaSnapshot> = async () => snapshot()) {
  const adapter = { calls: 0, provider: 'p', label: 'P', query: () => { adapter.calls++; return result(); } };
  return adapter;
}
function controller(adapter: QuotaAdapter, clock: { t: number }, extra: { store?: SnapshotStore; intervalMs?: number; providerIntervalMs?: Record<string, number> } = {}) {
  const c = new QuotaController({ registry: new AdapterRegistry([adapter]), now: () => clock.t,
    getJson: async () => ({}), postJson: async () => ({ body: {}, setCookie: [] }), onState() {}, ...extra });
  c.select(adapter.provider);
  return c;
}

test('refresh config: global interval, idle pause and per-provider overrides including built-in IDs', () => {
  const config = parseQuotaConfig({ providers: {}, refresh: {
    intervalSeconds: 300, idleAfterMinutes: 15, providers: { 'openai-codex': { intervalSeconds: 600 } },
  } });
  assert.deepEqual({ ...config.refresh, providerIntervalMs: { ...config.refresh?.providerIntervalMs } },
    { intervalMs: 300000, idleAfterMs: 900000, providerIntervalMs: { 'openai-codex': 600000 } });
  assert.equal(parseQuotaConfig({ providers: {} }).refresh, undefined);
  assert.deepEqual(parseQuotaConfig({ providers: {}, refresh: { idleAfterMinutes: 0 } }).refresh, { idleAfterMs: 0 });
  for (const refresh of [null, [], { intervalSeconds: 29 }, { intervalSeconds: '300' }, { intervalSeconds: 86401 },
    { idleAfterMinutes: -1 }, { idleAfterMinutes: Infinity }, { pollMs: 1 },
    { providers: { p: { intervalSeconds: 10 } } }, { providers: { p: { intervalSeconds: 60, adapter: 'exec' } } },
    { providers: { '-bad': { intervalSeconds: 60 } } }]) {
    assert.throws(() => parseQuotaConfig({ providers: {}, refresh }), QuotaConfigError);
  }
});

test('per-provider interval overrides the global throttle', async () => {
  const clock = { t: 1000 };
  const adapter = counting();
  const c = controller(adapter, clock, { intervalMs: 60000, providerIntervalMs: { p: 300000 } });
  await c.refresh(auth);
  clock.t += 299999;
  await c.refresh(auth);
  assert.equal(adapter.calls, 1);
  clock.t += 1;
  await c.refresh(auth);
  assert.equal(adapter.calls, 2);
});

test('windows sharing a store make one upstream query; the second shows the cached snapshot', async () => {
  const clock = { t: 1000 };
  const store = createMemoryStore();
  const a = counting(async () => snapshot(40));
  const b = counting();
  const first = controller(a, clock, { store });
  const second = controller(b, clock, { store });
  await first.refresh(auth);
  await second.refresh(auth);
  assert.equal(a.calls + b.calls, 1);
  assert.equal(second.state.kind === 'ready' && second.state.snapshot.limits[0].remainingPercent, 40);
  clock.t += 60000; // interval over: exactly one of them queries again
  await second.refresh(auth);
  await first.refresh(auth);
  assert.equal(a.calls + b.calls, 2);
});

test('a running query is a lease: other windows wait instead of querying in parallel', async () => {
  const clock = { t: 1000 };
  const store = createMemoryStore();
  let release!: (value: QuotaSnapshot) => void;
  const slow = counting(() => new Promise(resolve => { release = resolve; }));
  const other = counting();
  const first = controller(slow, clock, { store });
  const second = controller(other, clock, { store });
  const running = first.refresh(auth);
  await new Promise(resolve => setImmediate(resolve));
  await second.refresh(auth);
  assert.equal(other.calls, 0);
  assert.equal(second.state.kind, 'loading');
  release(snapshot(55));
  await running;
  clock.t += 10000; // lease (timeout) expired: the waiter reads the result, still no query
  await second.refresh(auth);
  assert.equal(other.calls, 0);
  const after = second.state as QuotaState; // re-read: refresh mutated it after the 'loading' check
  assert.equal(after.kind === 'ready' && after.snapshot.limits[0].remainingPercent, 55);
});

test('rate-limit backoff and the retained snapshot are shared; force still queries', async () => {
  const clock = { t: 1000 };
  const store = createMemoryStore();
  let fail = false;
  const a = counting(async () => { if (fail) throw new QuotaError('rate-limit', 600000); return snapshot(30); });
  const b = counting();
  const first = controller(a, clock, { store });
  const second = controller(b, clock, { store });
  await first.refresh(auth);
  fail = true;
  clock.t += 60000;
  await first.refresh(auth);
  clock.t += 300000; // past the interval, inside Retry-After
  await second.refresh(auth);
  assert.equal(b.calls, 0);
  assert.equal(second.state.kind, 'error');
  if (second.state.kind === 'error') {
    assert.equal(second.state.code, 'rate-limit');
    assert.equal(second.state.snapshot?.limits[0].remainingPercent, 30);
  }
  await second.refresh(auth, true);
  assert.equal(b.calls, 1);
});

test('store keys are per account and leak no secret; file store is atomic, private and tolerant', async () => {
  const key = storeKey('p', { apiKey: 'SECRET-KEY', baseUrl: 'https://a' });
  assert.match(key, /^[0-9a-f]{32}$/);
  assert.notEqual(key, storeKey('p', { apiKey: 'OTHER', baseUrl: 'https://a' }));
  assert.notEqual(key, storeKey('q', { apiKey: 'SECRET-KEY', baseUrl: 'https://a' }));

  const dir = join(await mkdtemp(join(tmpdir(), 'pi-quota-')), 'cache');
  const store = createFileStore(dir);
  assert.equal(await store.read(key), undefined);
  await store.write(key, { nextAttempt: 5, failures: 0, snapshot: snapshot() });
  assert.deepEqual(await store.read(key), { nextAttempt: 5, failures: 0, snapshot: snapshot() });
  assert.deepEqual(await readdir(dir), [`${key}.json`]); // temp file renamed away
  assert.equal((await stat(join(dir, `${key}.json`))).mode & 0o777, 0o600);
  assert.equal((await readFile(join(dir, `${key}.json`), 'utf8')).includes('SECRET'), false);
  for (const junk of ['{', '[]', '{"nextAttempt":"5","failures":0}', '{"nextAttempt":5,"failures":0,"code":"boom"}']) {
    await writeFile(join(dir, `${key}.json`), junk);
    assert.equal(await store.read(key), undefined);
  }
});

test('a broken store never breaks queries', async () => {
  const clock = { t: 1000 };
  const adapter = counting();
  const broken: SnapshotStore = { read: async () => { throw new Error('EACCES'); }, write: async () => { throw new Error('EACCES'); } };
  const c = controller(adapter, clock, { store: broken });
  await c.refresh(auth);
  assert.equal(c.state.kind, 'ready');
  assert.equal(adapter.calls, 1);
});

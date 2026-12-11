import { AdapterRegistry, validateSnapshot } from './registry.ts';
import { QuotaError } from './types.ts';
import { storeKey } from './store.ts';
import type { SnapshotStore, StoreEntry } from './store.ts';
import type { QueryContext, QuotaAdapter, QuotaSnapshot, QuotaState } from './types.ts';

type AuthResolver = QueryContext['getAuth'];
interface ControllerOptions {
  registry: AdapterRegistry;
  getJson: QueryContext['getJson'];
  postJson: QueryContext['postJson'];
  onState(state: QuotaState): void;
  now?: () => number;
  intervalMs?: number;
  providerIntervalMs?: Record<string, number>; // overrides intervalMs per provider ID
  timeoutMs?: number;
  store?: SnapshotStore; // shares results, leases and backoff with other controllers (Pi windows)
}

const TRANSIENT = ['network', 'timeout', 'rate-limit', 'http'];

// Waiting is bounded even if a custom adapter or auth resolver ignores abort.
async function abortable<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  signal.throwIfAborted();
  let rejectAbort: () => void = () => {};
  const aborted = new Promise<never>((_resolve, reject) => {
    rejectAbort = () => reject(signal.reason);
    signal.addEventListener('abort', rejectAbort, { once: true });
  });
  try { return await Promise.race([work, aborted]); }
  finally { signal.removeEventListener('abort', rejectAbort); }
}

export class QuotaController {
  state: QuotaState = { kind: 'hidden' };
  private provider?: string;
  private generation = 0;
  private request?: { abort: AbortController; promise: Promise<void> };
  private nextAttempt = 0;
  private failures = 0;
  private readonly options: ControllerOptions;
  private readonly now: () => number;
  private readonly interval: number;
  private readonly timeout: number;

  constructor(options: ControllerOptions) {
    this.options = options;
    this.now = options.now ?? Date.now;
    this.interval = options.intervalMs ?? 60000;
    this.timeout = options.timeoutMs ?? 10000;
    if (!Number.isFinite(this.interval) || this.interval <= 0
      || !Number.isFinite(this.timeout) || this.timeout <= 0
      || Object.values(options.providerIntervalMs ?? {}).some(ms => !Number.isFinite(ms) || ms <= 0)) {
      throw new Error('Invalid quota timing');
    }
  }

  private intervalFor(provider: string): number {
    return this.options.providerIntervalMs?.[provider] ?? this.interval;
  }

  // Store I/O is best-effort: a broken cache directory must never break the footer.
  private async readShared(key: string): Promise<StoreEntry | undefined> {
    try { return await this.options.store?.read(key); } catch { return undefined; }
  }

  private writeShared(key: string | undefined, entry: StoreEntry): Promise<void> {
    if (!key || !this.options.store) return Promise.resolve();
    return this.options.store.write(key, entry).catch(() => {});
  }

  // Show what another window already fetched (or is fetching) instead of asking again.
  private adopt(adapter: QuotaAdapter, entry: StoreEntry): void {
    this.nextAttempt = entry.nextAttempt;
    this.failures = entry.failures;
    const snapshot = cachedSnapshot(entry);
    if (entry.code) {
      this.publish({ kind: 'error', provider: adapter.provider, label: adapter.label, code: entry.code,
        ...(snapshot && TRANSIENT.includes(entry.code) ? { snapshot } : {}) });
    } else if (snapshot) {
      this.publish({ kind: 'ready', provider: adapter.provider, label: adapter.label, snapshot });
    }
    // Otherwise another window holds the lease with nothing cached yet: stay loading until it expires.
  }

  private publish(state: QuotaState): void {
    this.state = state;
    this.options.onState(state);
  }

  select(provider: string | undefined): void {
    this.generation++;
    this.request?.abort.abort();
    this.request = undefined;
    this.provider = provider;
    this.nextAttempt = 0;
    this.failures = 0;
    const adapter = this.options.registry.get(provider);
    // Clear old values synchronously, before auth resolution or any network I/O.
    this.publish(adapter
      ? { kind: 'loading', provider: adapter.provider, label: adapter.label }
      : { kind: 'hidden' });
  }

  stop(): void { this.select(undefined); }

  refresh(getAuth: AuthResolver, force = false): Promise<void> {
    const adapter = this.options.registry.get(this.provider);
    if (!adapter) return Promise.resolve();
    if (this.request && !force) return this.request.promise;
    if (!force && this.now() < this.nextAttempt) return Promise.resolve();
    if (force) {
      this.generation++;
      this.request?.abort.abort();
      this.request = undefined;
    }
    const generation = this.generation;
    const abort = new AbortController();
    const active = () => this.generation === generation && this.request?.abort === abort;
    // Keep the last result visible during refresh; selection already clears it.
    if (this.state.kind !== 'ready' && this.state.kind !== 'loading'
      && !(this.state.kind === 'error' && this.state.snapshot)) {
      this.publish({ kind: 'loading', provider: adapter.provider, label: adapter.label });
    }
    const deadline = setTimeout(() => abort.abort(new QuotaError('timeout')), this.timeout);
    let key: string | undefined;
    const promise = Promise.resolve().then(async () => {
      try {
        abort.signal.throwIfAborted();
        if (this.options.store) {
          key = storeKey(adapter.provider, await abortable(getAuth(adapter.provider), abort.signal));
          const shared = await abortable(this.readShared(key), abort.signal);
          if (!active()) return;
          if (!force && shared && this.now() < shared.nextAttempt) return this.adopt(adapter, shared);
          if (shared) {
            this.failures = shared.failures;
            const snapshot = cachedSnapshot(shared);
            // A new window shows the shared snapshot while it refreshes, rather than a spinner.
            if (snapshot && this.state.kind === 'loading') {
              this.publish({ kind: 'ready', provider: adapter.provider, label: adapter.label, snapshot });
            }
          }
          // shortcut: read-then-write lease is not atomic; two windows racing within milliseconds may both query.
          await this.writeShared(key, { ...shared, failures: this.failures, nextAttempt: this.now() + this.timeout });
        }
        const result = await abortable(adapter.query({
          provider: adapter.provider, signal: abort.signal, now: this.now,
          getAuth, getJson: this.options.getJson, postJson: this.options.postJson,
        }), abort.signal);
        if (!active()) return;
        const snapshot = validateSnapshot(result);
        this.failures = 0;
        this.nextAttempt = this.now() + this.intervalFor(adapter.provider);
        this.publish({ kind: 'ready', provider: adapter.provider, label: adapter.label, snapshot });
        await this.writeShared(key, { snapshot, failures: 0, nextAttempt: this.nextAttempt });
      } catch (error) {
        if (!active()) return;
        const safe = error instanceof QuotaError ? error : new QuotaError('network');
        this.failures++;
        const backoff = Math.min(900000, this.intervalFor(adapter.provider) * 2 ** Math.min(this.failures - 1, 4));
        this.nextAttempt = this.now() + Math.max(backoff, safe.retryAfterMs ?? 0);
        // Only transient failures retain values; auth/config/schema errors invalidate them.
        const snapshot = TRANSIENT.includes(safe.code)
          && (this.state.kind === 'ready' || this.state.kind === 'error') ? this.state.snapshot : undefined;
        this.publish({ kind: 'error', provider: adapter.provider, label: adapter.label, code: safe.code,
          ...(snapshot ? { snapshot } : {}) });
        await this.writeShared(key, { ...(snapshot ? { snapshot } : {}), failures: this.failures, code: safe.code,
          nextAttempt: this.nextAttempt });
      } finally {
        clearTimeout(deadline);
        if (active()) this.request = undefined;
      }
    });
    this.request = { abort, promise };
    return promise;
  }
}

function cachedSnapshot(entry: StoreEntry): QuotaSnapshot | undefined {
  try { return entry.snapshot === undefined ? undefined : validateSnapshot(entry.snapshot); }
  catch { return undefined; }
}

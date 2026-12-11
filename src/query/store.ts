import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { ProviderAuth, QuotaErrorCode, QuotaSnapshot } from './types.ts';

// What the last query of one provider account left behind, shared by every Pi
// window that uses the same store, so N windows cost one upstream request.
export interface StoreEntry {
  nextAttempt: number; // epoch ms; no window queries before it. Also the lease while a query runs.
  failures: number; // consecutive failures, so backoff is shared too
  snapshot?: QuotaSnapshot; // last good snapshot; readers must validate it again
  code?: QuotaErrorCode; // last failure, absent after a success
}

export interface SnapshotStore {
  read(key: string): Promise<StoreEntry | undefined>;
  write(key: string, entry: StoreEntry): Promise<void>;
}

const CODES: readonly string[] = ['auth', 'unsupported-auth', 'account-access', 'network', 'timeout', 'rate-limit', 'http', 'schema'];

// Keyed per account, never by a readable secret: a hash of provider, credential and endpoint.
// shortcut: rotating OAuth tokens (Codex) change the key, costing one extra query per rotation.
export function storeKey(provider: string, auth: ProviderAuth | undefined): string {
  const headers = auth?.headers ?? {};
  const credential = auth?.apiKey ?? headers.authorization ?? headers.Authorization ?? '';
  return createHash('sha256').update([provider, credential, auth?.baseUrl ?? ''].join('\0')).digest('hex').slice(0, 32);
}

// Disk content is untrusted: anything malformed reads as "no entry".
export function parseStoreEntry(value: unknown): StoreEntry | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const data = value as Record<string, unknown>;
  if (!Number.isFinite(data.nextAttempt) || !Number.isSafeInteger(data.failures) || (data.failures as number) < 0
    || (data.code !== undefined && !CODES.includes(data.code as string))) return undefined;
  return {
    nextAttempt: data.nextAttempt as number, failures: data.failures as number,
    ...(data.snapshot !== undefined ? { snapshot: data.snapshot as QuotaSnapshot } : {}),
    ...(data.code !== undefined ? { code: data.code as QuotaErrorCode } : {}),
  };
}

export function createMemoryStore(): SnapshotStore {
  const entries = new Map<string, string>();
  return {
    async read(key) { const raw = entries.get(key); return raw === undefined ? undefined : parseStoreEntry(JSON.parse(raw)); },
    async write(key, entry) { entries.set(key, JSON.stringify(entry)); },
  };
}

// One JSON file per account. Writes go through a temp file and rename, so a
// concurrent reader sees the old or the new entry, never half of one.
export function createFileStore(dir: string): SnapshotStore {
  const file = (key: string) => join(dir, `${key}.json`);
  return {
    async read(key) {
      try { return parseStoreEntry(JSON.parse(await readFile(file(key), 'utf8'))); }
      catch { return undefined; }
    },
    async write(key, entry) {
      const tmp = `${file(key)}.${process.pid}.${randomUUID()}.tmp`;
      try {
        await mkdir(dir, { recursive: true, mode: 0o700 });
        await writeFile(tmp, JSON.stringify(entry), { mode: 0o600 });
        await rename(tmp, file(key));
      } catch (error) {
        await unlink(tmp).catch(() => {});
        throw error;
      }
    },
  };
}

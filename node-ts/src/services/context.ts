import type { Clock, DataStore, Notifier } from '../ports.ts';

export interface ServiceConfig {
  idempotencyTtlSeconds: number; // 24h, Couchbase doc expiry / Mongo TTL
  sessionTtlSeconds: number; // 15m
  payoutLockSeconds: number; // getAndLock max 30s
  reinstatementWindowDays: number;
  maxInvoicesPerGenerate: number;
  statementDir: string | null;
  checkoutBaseUrl: string;
}

export const DEFAULT_CONFIG: ServiceConfig = {
  idempotencyTtlSeconds: 24 * 3600,
  sessionTtlSeconds: 15 * 60,
  payoutLockSeconds: 15,
  reinstatementWindowDays: 90,
  maxInvoicesPerGenerate: 36,
  statementDir: null,
  checkoutBaseUrl: 'https://gateway.mock/checkout',
};

export interface Ctx {
  store: DataStore;
  clock: Clock;
  notifier: Notifier;
  config: ServiceConfig;
}

export const nowIso = (ctx: Ctx): string => ctx.clock().toISOString();
export const todayOf = (ctx: Ctx): string => ctx.clock().toISOString().slice(0, 10);

export const consoleNotifier: Notifier = {
  async notify(e) {
    if (process.env.LOG_EVENTS) console.log(`[notify] ${e.type} ${e.aggregateId}`);
  },
};

/** Removes adapter-internal fields (`_rev`, lock tokens) before returning an entity from the API. */
export function publicView<T>(v: T): T {
  if (Array.isArray(v)) return v.map(publicView) as T;
  if (v === null || typeof v !== 'object') return v;
  const out: Record<string, unknown> = {};
  for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
    if (k.startsWith('_')) continue;
    out[k] = val !== null && typeof val === 'object' ? publicView(val) : val;
  }
  return out as T;
}

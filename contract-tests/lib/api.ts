/*
 * Contract-test client. Target selection:
 *   CONTRACT_BASE_URL=http://localhost:8080  -> any running PremiumPay API (Node or Java track)
 *   otherwise                                -> starts node-ts in-process with DATA_BACKEND (default memory)
 * The tests never touch the database directly: same assertions for Couchbase, Atlas and memory.
 */

import { after } from 'node:test';

export interface Res<T = any> { status: number; body: T; headers: Headers }

let baseUrl: Promise<string> | null = null;
let started: { server: { close(): void }; store: { close(): Promise<void> } } | null = null;

async function start(): Promise<string> {
  if (process.env.CONTRACT_BASE_URL) return process.env.CONTRACT_BASE_URL.replace(/\/$/, '');
  const { createApp, createStore } = await import('../../node-ts/src/app.ts');
  const { loadConfig } = await import('../../node-ts/src/config.ts');
  const env = { ...process.env, DATA_BACKEND: process.env.DATA_BACKEND ?? 'memory', ADMIN_ENABLED: 'true' };
  const store = await createStore(loadConfig(env), env);
  const { server } = createApp(store, { admin: true });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  started = { server, store };
  server.unref();
  return `http://127.0.0.1:${(server.address() as { port: number }).port}`;
}

// Runs after every test of the file (node:test top-level hook). The store must be closed
// deterministically: the MongoDB driver holds ref'd connections, so process 'beforeExit' would
// never fire and the test-file process would hang until the runner gives up.
after(async () => {
  if (!started) return;
  const s = started;
  started = null;
  s.server.close();
  await s.store.close();
});
process.once('beforeExit', () => {
  // Fallback if the after() hook did not run (e.g. an import-time crash mid-file).
  if (!started) return;
  const s = started;
  started = null;
  s.server.close();
  void s.store.close();
});

export async function call<T = any>(method: string, path: string, body?: unknown, headers: Record<string, string> = {}): Promise<Res<T>> {
  baseUrl ??= start();
  const res = await fetch(`${await baseUrl}${path}`, {
    method,
    headers: { ...(body !== undefined ? { 'content-type': 'application/json' } : {}), ...headers },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null, headers: res.headers };
}

/** Polls until check() passes: Eventing (legacy), FTS / Atlas Search indexing are asynchronous. */
export async function eventually<T>(fn: () => Promise<T>, check: (v: T) => boolean, timeoutMs = Number(process.env.CONTRACT_EVENTUAL_MS ?? 15000)): Promise<T> {
  const until = Date.now() + timeoutMs;
  let v = await fn();
  while (!check(v) && Date.now() < until) {
    await new Promise((r) => setTimeout(r, 250));
    v = await fn();
  }
  return v;
}

/** Unique, format-valid identifiers per run, so shared clusters can be re-tested. */
export function ids(market: 'SG' | 'ID' = 'SG') {
  const n = `${Date.now() % 1e9}${Math.floor(Math.random() * 90 + 10)}`;
  return { n, customerId: `${market}-${n}`, policyNo: `${market}-POL-${n}`, policyNo2: `${market}-POL-${n}1`, claimId: `${market}-CLM-${n}` };
}

export const today = () => new Date().toISOString().slice(0, 10);
export const thisPeriod = () => today().slice(0, 7);
export function monthsAgo(n: number, day = 5): string {
  const d = new Date();
  const t = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() - n, day));
  return t.toISOString().slice(0, 10);
}
export const minor = (s: string, digits = 2) => Math.round(Number(s) * 10 ** digits);

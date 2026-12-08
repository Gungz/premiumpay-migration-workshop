import { createServer, type Server } from 'node:http';
import { buildRouter } from './api/routes.ts';
import { toHttpHandler } from './api/router.ts';
import { type AppConfig, loadConfig } from './config.ts';
import type { Clock, DataStore, Notifier } from './ports.ts';
import { consoleNotifier, type Ctx } from './services/context.ts';

/*
 * DATA_BACKEND is the cutover switch (plan section 5.3): the API, services and contract
 * tests are identical; only the repository layer changes.
 * Drivers are imported lazily so the memory backend needs no npm packages at all.
 */
export async function createStore(cfg: AppConfig, env: NodeJS.ProcessEnv = process.env): Promise<DataStore> {
  switch (cfg.backend) {
    case 'memory': {
      const { MemoryStore } = await import('./adapters/inmemory/memoryStore.ts');
      return new MemoryStore();
    }
    case 'couchbase': {
      const { connectCouchbase } = await import('./adapters/couchbase/couchbaseStore.ts');
      return connectCouchbase(env);
    }
    case 'mongodb': {
      const { connectMongo } = await import('./adapters/mongodb/mongoStore.ts');
      return connectMongo(env);
    }
  }
}

export function createApp(store: DataStore, opts: { admin?: boolean; clock?: Clock; notifier?: Notifier; config?: Partial<Ctx['config']>; log?: (l: string) => void } = {}): { server: Server; ctx: Ctx } {
  const base = loadConfig({ ...process.env, DATA_BACKEND: store.name });
  const ctx: Ctx = {
    store,
    clock: opts.clock ?? (() => new Date()),
    notifier: opts.notifier ?? consoleNotifier,
    config: { ...base.service, ...(opts.config ?? {}) },
  };
  const router = buildRouter(ctx, { admin: opts.admin ?? base.admin });
  return { server: createServer(toHttpHandler(router, opts.log)), ctx };
}

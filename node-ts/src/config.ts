import { DEFAULT_CONFIG, type ServiceConfig } from './services/context.ts';

export interface AppConfig {
  port: number;
  backend: 'memory' | 'couchbase' | 'mongodb';
  admin: boolean;
  service: ServiceConfig;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const backend = (env.DATA_BACKEND ?? 'memory') as AppConfig['backend'];
  if (!['memory', 'couchbase', 'mongodb'].includes(backend)) throw new Error(`DATA_BACKEND must be memory, couchbase or mongodb (got ${backend})`);
  return {
    port: Number(env.PORT ?? 8080),
    backend,
    admin: (env.ADMIN_ENABLED ?? 'true') === 'true',
    service: { ...DEFAULT_CONFIG, statementDir: env.STATEMENT_DIR ?? null },
  };
}

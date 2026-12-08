import { readFileSync } from 'node:fs';
import { asset } from '../../../node-ts/tools/lib/env.ts';

/*
 * Kafka Connect connector definitions of the Lab 6 pipeline: infra/kafka/connectors/*.json are
 * templates; ${UPPER_CASE} placeholders are filled from the infra/env profiles (secrets never live
 * in the repo), while the connector's own lower-case placeholders (couchbase.topic's ${bucket})
 * are left alone.
 */
export const CONNECTORS = {
  source: { name: 'premiumpay-couchbase-source', template: 'infra/kafka/connectors/couchbase-source.json' },
  sink: { name: 'premiumpay-atlas-sink', template: 'infra/kafka/connectors/mongodb-sink.json' },
} as const;
export type ConnectorKind = keyof typeof CONNECTORS;
export const DLQ_TOPIC = 'premiumpay-atlas-dlq';
/** Kafka Connect names a sink connector's consumer group connect-<connector name>. */
export const SINK_GROUP = `connect-${CONNECTORS.sink.name}`;
export const TRANSFORM_GROUP = 'premiumpay-cdc-transform';

export function render(template: string, vars: Record<string, string | undefined>): Record<string, string> {
  const text = template.replace(/\$\{([A-Z][A-Z0-9_]*)\}/g, (_, k: string) => {
    const v = vars[k];
    if (v === undefined || v === '') throw new Error(`${k} is not set (infra/env profile or environment)`);
    return JSON.stringify(v).slice(1, -1);
  });
  return JSON.parse(text);
}

/** The source reads DCP, which the app user cannot: use the admin user when the profile has one. */
export function sourceVars(env: Record<string, string | undefined>) {
  return { CB_HOST: env.CB_HOST, CB_TLS: env.CB_TLS ?? 'false', CB_CDC_USERNAME: env.CB_ADMIN_USERNAME ?? env.CB_USERNAME, CB_CDC_PASSWORD: env.CB_ADMIN_PASSWORD ?? env.CB_PASSWORD };
}

export function sinkVars(env: Record<string, string | undefined>) {
  return { MONGODB_URI: env.MONGODB_URI, MONGODB_DB_PREFIX: (env.MONGODB_DB_PREFIX ?? 'premiumpay_').trim() };
}

export function connectorConfig(kind: ConnectorKind, env: Record<string, string | undefined>): Record<string, string> {
  return render(readFileSync(asset(CONNECTORS[kind].template), 'utf8'), kind === 'source' ? sourceVars(env) : sinkVars(env));
}

export function masked(cfg: Record<string, string>): Record<string, string> {
  return Object.fromEntries(Object.entries(cfg).map(([k, v]) => [k, /password/.test(k) ? '*****' : k === 'connection.uri' ? v.replace(/\/\/[^@/]*@/, '//*****@') : v]));
}

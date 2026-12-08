/*
 * Builds Couchbase Eventing function definitions (the JSON accepted by
 * POST /api/v1/functions/{name}?bucket=&scope= and by Capella's Import) from
 * couchbase-assets/eventing/functions.json. Pure, so it is unit-tested.
 */
export interface Descriptor {
  name: string;
  code: string;
  perScope: boolean;
  source: { bucket: string; scope: string; collection: string };
  buckets: Array<{ alias: string; bucket: string; scope: string; collection: string; access: 'r' | 'rw' }>;
  curl: Array<{ alias: string; urlEnv: string }>;
  timers: boolean;
}
export interface Manifest {
  metadata: { bucket: string; scope: string; collection: string };
  functions: Descriptor[];
}

const sub = (s: string, scope: string) => s.replace(/\$\{SCOPE\}/g, scope);

/**
 * boundary: 'everything' processes every existing document on deploy (the lab default);
 * 'from_now' only sees mutations after deploy, which is how Eventing comes back after a Lab 6
 * rollback (the reverse sync has rewritten documents whose side effects already happened).
 */
export function buildDefinitions(m: Manifest, code: (file: string) => string, env: Record<string, string | undefined>, scopes = ['sg', 'id'], boundary: 'everything' | 'from_now' = 'everything') {
  const out: Array<{ name: string; functionScope: { bucket: string; scope: string }; def: Record<string, unknown> }> = [];
  for (const f of m.functions) {
    for (const scope of f.perScope ? scopes : ['_default']) {
      const name = sub(f.name, scope);
      const curl = f.curl.map((c) => {
        const url = env[c.urlEnv];
        if (!url) throw new Error(`${name}: ${c.urlEnv} must be set for cURL binding '${c.alias}'`);
        return { hostname: url, value: c.alias, auth_type: 'no-auth', allow_cookies: false, validate_ssl_certificate: url.startsWith('https://') };
      });
      const src = { bucket: f.source.bucket, scope: sub(f.source.scope, scope), collection: f.source.collection };
      const functionScope = { bucket: src.bucket, scope: src.scope };
      out.push({
        name,
        functionScope,
        def: {
          appname: name,
          appcode: code(f.code),
          function_scope: functionScope,
          depcfg: {
            source_bucket: src.bucket, source_scope: src.scope, source_collection: src.collection,
            metadata_bucket: m.metadata.bucket, metadata_scope: m.metadata.scope, metadata_collection: m.metadata.collection,
            buckets: f.buckets.map((b) => ({ alias: b.alias, bucket_name: b.bucket, scope_name: sub(b.scope, scope), collection_name: b.collection, access: b.access })),
            curl,
          },
          settings: {
            dcp_stream_boundary: boundary,
            deployment_status: false,
            processing_status: false,
            language_compatibility: '7.2.0',
            log_level: 'INFO',
            worker_count: 1,
            execution_timeout: 60,
            timer_context_size: 1024,
            description: f.timers ? 'PremiumPay legacy function (uses timers)' : 'PremiumPay legacy function',
          },
        },
      });
    }
  }
  return out;
}

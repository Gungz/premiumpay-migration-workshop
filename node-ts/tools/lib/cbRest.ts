/*
 * Couchbase REST helpers for the setup tools (Node 22 fetch, no SDK needed).
 * Endpoints as in infra/lib/cb-env.sh: Query 8093/18093, Search 8094/18094, Eventing 8096/18096.
 */
export interface CbRest {
  queryUrl: string;
  ftsUrl: string;
  eventingUrl: string;
  auth: string;
}

export function cbRest(env: Record<string, string | undefined>): CbRest {
  const host = env.CB_HOST;
  if (!host) throw new Error('CB_HOST is required');
  const tls = (env.CB_TLS ?? 'false') === 'true';
  const user = env.CB_ADMIN_USERNAME ?? env.CB_USERNAME;
  const pass = env.CB_ADMIN_PASSWORD ?? env.CB_PASSWORD;
  if (!user || !pass) throw new Error('CB_USERNAME/CB_PASSWORD (or CB_ADMIN_*) are required');
  // CB_PORT_OVERRIDE sends every service to one port (tests use a single mock server).
  const one = env.CB_PORT_OVERRIDE;
  const base = (p: number) => `${tls ? 'https' : 'http'}://${host}:${one ?? (tls ? p + 10000 : p)}`;
  return { queryUrl: base(8093), ftsUrl: base(8094), eventingUrl: base(8096), auth: `Basic ${Buffer.from(`${user}:${pass}`).toString('base64')}` };
}

/** Splits a SQL++ file into statements: drops `--` comment lines, honours quotes and { } bodies. */
export function splitStatements(sql: string): string[] {
  const text = sql.split(/\r?\n/).filter((l) => !l.trim().startsWith('--')).join('\n');
  const parts: string[] = [];
  let cur = '';
  let depth = 0;
  let quote: string | null = null;
  for (const ch of text) {
    cur += ch;
    if (quote) {
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') quote = ch;
    else if (ch === '{') depth++;
    else if (ch === '}') depth--;
    else if (ch === ';' && depth === 0) {
      parts.push(cur.trim());
      cur = '';
    }
  }
  if (cur.trim()) parts.push(cur.trim());
  return parts.map((p) => p.replace(/;\s*$/, '').trim()).filter(Boolean);
}

const CERT_CODES = /CERT|SELF_SIGNED|UNABLE_TO_(VERIFY|GET_ISSUER)|ERR_TLS/;

/**
 * Turns Node's bare "fetch failed" into the fix for the usual Capella / VM set-up mistakes.
 * The SDK trusts Capella's CA on its own; Node's fetch (these REST tools) does not.
 */
export function connectionHint(err: unknown, url: string): Error {
  const cause = (err as { cause?: { code?: string; message?: string } })?.cause;
  const code = cause?.code ?? (err as { code?: string })?.code ?? '';
  const host = (() => {
    try {
      return new URL(url).host;
    } catch {
      return url;
    }
  })();
  let hint: string;
  if (CERT_CODES.test(code)) hint = `TLS certificate not trusted (${code}). Point Node at the cluster CA: export NODE_EXTRA_CA_CERTS="$CB_CACERT" (Capella: cluster > Settings > Security Certificate, saved as .pem)`;
  else if (code === 'ENOTFOUND' || code === 'EAI_AGAIN') hint = `cannot resolve ${host} (${code}). The Capella connection host is a DNS SRV name; for REST calls set CB_HOST to a node: dig +short SRV _couchbases._tcp.<connection host>`;
  else if (code === 'ECONNREFUSED' || code === 'ECONNRESET' || code === 'ETIMEDOUT' || code === 'UND_ERR_CONNECT_TIMEOUT') hint = `cannot connect to ${host} (${code}). Check the allowed IP list (Capella) or firewall (VM), CB_TLS (TLS ports are 18091-18096) and that the service runs on this cluster`;
  else hint = `request to ${host} failed: ${cause?.message ?? (err as Error)?.message ?? String(err)}`;
  return new Error(hint, { cause: err });
}

async function send(url: string, init: RequestInit): Promise<Response> {
  try {
    return await fetch(url, init);
  } catch (e) {
    throw connectionHint(e, url);
  }
}

export async function query(r: CbRest, statement: string, queryContext: string, args?: unknown[]): Promise<{ status: string; results: unknown[]; errors: Array<{ code: number; msg: string }> }> {
  const res = await send(`${r.queryUrl}/query/service`, {
    method: 'POST',
    headers: { Authorization: r.auth, 'Content-Type': 'application/json' },
    body: JSON.stringify({ statement, query_context: queryContext, ...(args ? { args } : {}) }),
  });
  const body = (await res.json()) as { status: string; results?: unknown[]; errors?: Array<{ code: number; msg: string }> };
  return { status: body.status, results: body.results ?? [], errors: body.errors ?? [] };
}

export async function http(r: CbRest, method: string, url: string, body?: string, contentType = 'application/json'): Promise<{ ok: boolean; status: number; text: string }> {
  const res = await send(url, { method, headers: { Authorization: r.auth, ...(body !== undefined ? { 'Content-Type': contentType } : {}) }, body });
  return { ok: res.ok, status: res.status, text: await res.text() };
}

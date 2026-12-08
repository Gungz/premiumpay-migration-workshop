import type { IncomingMessage, ServerResponse } from 'node:http';
import { AppError, ValidationError } from '../errors.ts';

export interface Req {
  method: string;
  path: string;
  params: Record<string, string>;
  query: Record<string, string | undefined>;
  headers: IncomingMessage['headers'];
  body: Record<string, unknown>;
}

export interface Res {
  status: number;
  body: unknown;
  headers?: Record<string, string>;
}

type Handler = (req: Req) => Promise<Res>;

interface Route {
  method: string;
  parts: string[];
  handler: Handler;
}

/** Minimal router: literal segments and :params. Segments such as "invoices:generate" are literal. */
export class Router {
  private routes: Route[] = [];

  add(method: string, pattern: string, handler: Handler): this {
    this.routes.push({ method, parts: pattern.split('/').filter(Boolean), handler });
    return this;
  }

  match(method: string, path: string): { handler: Handler; params: Record<string, string> } | 'METHOD' | null {
    const segs = path.split('/').filter(Boolean).map(decodeURIComponent);
    let methodMismatch = false;
    for (const r of this.routes) {
      if (r.parts.length !== segs.length) continue;
      const params: Record<string, string> = {};
      const ok = r.parts.every((p, i) => {
        if (p.startsWith(':') && !p.includes(':', 1)) {
          params[p.slice(1)] = segs[i];
          return true;
        }
        return p === segs[i];
      });
      if (!ok) continue;
      if (r.method !== method) {
        methodMismatch = true;
        continue;
      }
      return { handler: r.handler, params };
    }
    return methodMismatch ? 'METHOD' : null;
  }
}

const MAX_BODY = 2 * 1024 * 1024;

async function readJson(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const c of req) {
    size += (c as Buffer).length;
    if (size > MAX_BODY) throw new AppError(413, 'PAYLOAD_TOO_LARGE', 'request body exceeds 2 MB');
    chunks.push(c as Buffer);
  }
  if (size === 0) return {};
  const raw = Buffer.concat(chunks).toString('utf8');
  try {
    const v = JSON.parse(raw);
    if (v === null || typeof v !== 'object' || Array.isArray(v)) throw new Error('not an object');
    return v;
  } catch {
    throw new ValidationError('request body must be a JSON object');
  }
}

export function toHttpHandler(router: Router, log: (line: string) => void = () => undefined) {
  return async (req: IncomingMessage, res: ServerResponse) => {
    const started = Date.now();
    const url = new URL(req.url ?? '/', 'http://localhost');
    let out: Res;
    try {
      const m = router.match(req.method ?? 'GET', url.pathname);
      if (m === null) out = { status: 404, body: { error: { code: 'NO_ROUTE', message: `no route for ${url.pathname}` } } };
      else if (m === 'METHOD') out = { status: 405, body: { error: { code: 'METHOD_NOT_ALLOWED', message: `${req.method} not allowed` } } };
      else {
        const body = req.method === 'GET' || req.method === 'HEAD' ? {} : await readJson(req);
        out = await m.handler({
          method: req.method ?? 'GET',
          path: url.pathname,
          params: m.params,
          query: Object.fromEntries(url.searchParams.entries()),
          headers: req.headers,
          body,
        });
      }
    } catch (e) {
      if (e instanceof AppError) out = { status: e.status, body: { error: { code: e.code, message: e.message } } };
      else {
        console.error(e);
        out = { status: 500, body: { error: { code: 'INTERNAL', message: 'internal error' } } };
      }
    }
    const payload = JSON.stringify(out.body, (_k, v) => (typeof v === 'bigint' ? v.toString() : v));
    res.writeHead(out.status, { 'content-type': 'application/json; charset=utf-8', ...(out.headers ?? {}) });
    res.end(payload);
    log(`${req.method} ${url.pathname} ${out.status} ${Date.now() - started}ms`);
  };
}

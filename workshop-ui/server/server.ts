import { createReadStream, existsSync, statSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadAgenda, loadSession, loadAll, UI_ROOT, type Session } from './content.ts';
import { LIVE } from './live/index.ts';

/** Print view: every slide stacked in order — open in any browser and print to PDF (Cmd+P). */
function printHtml(sessions: Session[]): string {
  const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);
  const slides = sessions
    .map((s) =>
      `<h1 class="print-session">${esc(s.title)} <span class="print-time">${esc(s.start)}–${esc(s.end)}</span></h1>` +
      s.slides.map((sl, i) => `<section class="print-slide"><div class="print-label">${esc(s.id)} · slide ${i + 1}</div>${sl.html}</section>`).join(''),
    )
    .join('');
  return `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><title>PremiumPay workshop — slides</title>` +
    `<link rel="stylesheet" href="/style.css"><link rel="stylesheet" href="/print.css"></head>` +
    `<body class="print-view">${slides}</body></html>`;
}

/*
 * npm start  ->  http://localhost:4173
 *   /                      the single-page app (public/): home + agenda, attendee guide, presenter, speaker console
 *   GET  /api/agenda       the agenda (content/*.md front matter)
 *   GET  /api/session/:id  one session rendered to slides (re-read on every request: edit Markdown, press reload)
 *   POST /api/live/:name   the live panels (server/live/), offline on the repository's own code
 * No dependencies, no build step: Node >= 22.6 with --experimental-strip-types, like the rest of the repo.
 */
const PUBLIC = path.join(UI_ROOT, 'public');
const TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon', '.json': 'application/json',
};

function send(res: ServerResponse, status: number, body: unknown) {
  const text = JSON.stringify(body, (_k, v) => (typeof v === 'bigint' ? v.toString() : v));
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(text);
}

async function readBody(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const c of req) {
    size += (c as Buffer).length;
    if (size > 1024 * 1024) throw Object.assign(new Error('request body too large'), { status: 413 });
    chunks.push(c as Buffer);
  }
  if (!size) return {};
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw Object.assign(new Error('request body must be JSON'), { status: 400 });
  }
}

function serveStatic(pathname: string, res: ServerResponse) {
  const rel = pathname === '/' ? 'index.html' : decodeURIComponent(pathname.slice(1));
  const file = path.resolve(PUBLIC, rel);
  if (!file.startsWith(PUBLIC + path.sep) || !existsSync(file) || !statSync(file).isFile()) {
    res.writeHead(404, { 'content-type': 'text/plain' });
    res.end('not found');
    return;
  }
  res.writeHead(200, { 'content-type': TYPES[path.extname(file)] ?? 'application/octet-stream', 'cache-control': 'no-cache' });
  createReadStream(file).pipe(res);
}

export function createUiServer(log: (s: string) => void = () => undefined): Server {
  return createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://localhost');
    const p = url.pathname;
    const t0 = Date.now();
    try {
      if (req.method === 'GET' && p === '/api/agenda') return send(res, 200, { agenda: loadAgenda() });
      const pr = /^\/print\/([\w-]+)$/.exec(p);
      if (req.method === 'GET' && pr) {
        const session = loadSession(pr[1]);
        if (!session) {
          res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
          return res.end(`no session ${pr[1]}`);
        }
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        return res.end(printHtml([session]));
      }
      if (req.method === 'GET' && p === '/print') {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        return res.end(printHtml(loadAll()));
      }
      const s = /^\/api\/session\/([\w-]+)$/.exec(p);
      if (req.method === 'GET' && s) {
        const session = loadSession(s[1]);
        return session ? send(res, 200, session) : send(res, 404, { error: `no session ${s[1]}` });
      }
      const l = /^\/api\/live\/([\w/-]+)$/.exec(p);
      if (l) {
        if (req.method !== 'POST') return send(res, 405, { error: 'POST only' });
        const h = LIVE[l[1]];
        if (!h) return send(res, 404, { error: `no live panel ${l[1]}` });
        const out = await h(await readBody(req));
        log(`live ${l[1]} ${Date.now() - t0} ms`);
        return send(res, 200, out);
      }
      if (p.startsWith('/api/')) return send(res, 404, { error: `no route ${p}` });
      if (req.method !== 'GET' && req.method !== 'HEAD') return send(res, 405, { error: 'method not allowed' });
      return serveStatic(p, res);
    } catch (e) {
      const status = (e as { status?: number }).status ?? 500;
      log(`error ${p}: ${(e as Error).stack ?? e}`);
      return send(res, status, { error: (e as Error).message });
    }
  });
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  const port = Number(process.env.PORT ?? 4173);
  const host = process.env.HOST ?? '127.0.0.1';
  createUiServer((s) => console.log(s)).listen(port, host, () => {
    console.log(`PremiumPay workshop UI on http://${host === '0.0.0.0' ? 'localhost' : host}:${port}`);
    console.log('  attendee guide: /#/guide/welcome    presenter: /#/present/welcome    speaker console: /#/speaker');
    console.log('  HOST=0.0.0.0 to serve attendees on the venue network');
  });
}

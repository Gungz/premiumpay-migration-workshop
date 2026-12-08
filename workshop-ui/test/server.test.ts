import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { after, before, describe, it } from 'node:test';
import { close as closeTour } from '../server/live/tour.ts';
import { createUiServer } from '../server/server.ts';

describe('HTTP server', () => {
  const server = createUiServer();
  let base = '';
  before(async () => {
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  after(async () => {
    await closeTour();
    await new Promise((r) => server.close(r));
  });

  it('serves the app, the agenda and rendered sessions', async () => {
    const index = await fetch(`${base}/`);
    assert.equal(index.status, 200);
    assert.match(await index.text(), /<script type="module" src="\/app.js">/);
    assert.match((await fetch(`${base}/app.js`)).headers.get('content-type')!, /javascript/);
    const { agenda } = await (await fetch(`${base}/api/agenda`)).json();
    assert.equal(agenda.length, 13);
    const s = await (await fetch(`${base}/api/session/lab-3`)).json();
    assert.ok(s.slides.length > 5 && s.panels.includes('rehearse'));
    assert.equal((await fetch(`${base}/api/session/nope`)).status, 404);
  });

  it('refuses path traversal and unknown routes', async () => {
    for (const p of ['/../package.json', '/%2e%2e/package.json', '/..%2fserver/server.ts']) assert.equal((await fetch(`${base}${p}`)).status, 404, p);
    assert.equal((await fetch(`${base}/api/nope`)).status, 404);
    assert.equal((await fetch(`${base}/api/live/golden`)).status, 405);
    assert.equal((await fetch(`${base}/api/live/nope`, { method: 'POST' })).status, 404);
    assert.equal((await fetch(`${base}/api/live/transform`, { method: 'POST', body: '{bad' })).status, 400);
  });

  it('runs a live panel over HTTP', async () => {
    const r = await fetch(`${base}/api/live/transform`, { method: 'POST', body: JSON.stringify({ key: 'tmp::x', scope: '_default', collection: '_default', value: '{"note":"x"}' }) });
    assert.deepEqual(await r.json(), { kind: 'reject', reason: 'UNKNOWN_TYPE', detail: 'type null is not an application entity' });
  });
});

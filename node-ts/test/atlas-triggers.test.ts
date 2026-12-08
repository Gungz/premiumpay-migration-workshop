import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { connectMongo } from '../src/adapters/mongodb/mongoStore.ts';
import { DEFAULT_CONFIG, type Ctx } from '../src/services/context.ts';
import { seedBasic } from './helpers.ts';
import { fakeMongoDriver } from './fakes/fakeMongo.ts';
import { generateInvoices } from '../src/services/billing.ts';
import { createPayment, handleGatewayEvent } from '../src/services/payments.ts';
import { runLapseSweep } from '../src/services/policies.ts';

/* Lab 5 answer key: the Atlas Trigger functions reach the same outcome as the app services. */
const TRIGGERS = new URL('../../atlas-assets/triggers/', import.meta.url);

async function world() {
  const nowMs = Date.parse('2026-11-19T02:00:00.000Z');
  const { driver } = fakeMongoDriver();
  const store = await connectMongo({ MONGODB_URI: 'mongodb://fake' }, driver, { now: () => nowMs });
  const ctx: Ctx = { store, clock: () => new Date(nowMs), notifier: { notify: async () => undefined }, config: { ...DEFAULT_CONFIG } };
  await seedBasic(ctx);
  const client = new driver.MongoClient('mongodb://fake');
  return { ctx, client };
}

function loadTrigger(file: string, client: unknown, posts: unknown[], status = 200) {
  const atlasContext = {
    services: { get: () => client },
    values: { get: (k: string) => ({ crmUrl: 'https://crm.mock', markets: ['sg', 'id'], dbPrefix: 'premiumpay_' } as Record<string, unknown>)[k] },
    http: { post: async (req: unknown) => (posts.push(req), { statusCode: status }) },
  };
  // No BSON in the sandbox: the trigger runtime does not provide it, and the functions must not rely on it.
  const sandbox = vm.createContext({ context: atlasContext, exports: null, Date, Number, Object, Error, String });
  vm.runInContext(readFileSync(new URL(file, TRIGGERS), 'utf8'), sandbox, { filename: file });
  return sandbox.exports as (arg?: unknown) => Promise<Record<string, unknown>>;
}

test('lapseSweep Scheduled Trigger lapses the same policies, on the same date, as runLapseSweep()', async () => {
  const a = await world();
  const b = await world();
  for (const w of [a, b]) {
    await generateInvoices(w.ctx, 'SG-POL-000124', { throughPeriod: '2026-11' });
    await generateInvoices(w.ctx, 'SG-POL-000123', { throughPeriod: '2026-11' });
    const { payment } = await createPayment(w.ctx, { policyNo: 'SG-POL-000123', amount: '1687.18', method: 'CARD' }, 'all');
    await handleGatewayEvent(w.ctx, { type: 'PAYMENT', id: payment.paymentId, status: 'SETTLED', gatewayRef: 'G', at: '2026-11-19T01:00:00Z' });
  }
  const app = await runLapseSweep(a.ctx, { asOf: '2026-11-19' });
  const trig = await loadTrigger('lapseSweep.js', b.client, [])('2026-11-19T02:00:00Z');
  assert.deepEqual({ ...trig, lapsed: [...(trig.lapsed as string[])] }, { asOf: '2026-11-19', lapsed: app.lapsed });
  assert.deepEqual(app.lapsed, ['SG-POL-000124']);
  const pa = (await a.ctx.store.repos.policies.get('SG-POL-000124'))!;
  const pb = (await b.ctx.store.repos.policies.get('SG-POL-000124'))!;
  assert.equal(pb.status, 'LAPSED');
  assert.equal(pb.lapsedAt, pa.lapsedAt);
  const lapseEvent = async (w: typeof a) => (await w.ctx.store.repos.outbox.listUnpublished('SG', 10)).find((e) => e.type === 'PolicyLapsed')!;
  const ea = await lapseEvent(a);
  const eb = await lapseEvent(b);
  assert.equal(eb.type, ea.type);
  assert.deepEqual({ ...eb.payload }, { ...ea.payload });
  // a second run is a no-op (policy no longer IN_FORCE)
  const again = await loadTrigger('lapseSweep.js', b.client, [])('2026-11-19T02:05:00Z');
  assert.deepEqual([...(again.lapsed as string[])], []);
  // the scheduled runtime calls the function with a truthy non-date argument: it must mean "now", not throw
  const withJunk = await loadTrigger('lapseSweep.js', b.client, [])({ schedule: '0/5 * * * *' });
  assert.deepEqual([...(withJunk.lapsed as string[])], []);
});

test('lapseSweep without session support: CAS-guarded writes lapse the same policy with a deterministic event id', async () => {
  const w = await world();
  await generateInvoices(w.ctx, 'SG-POL-000124', { throughPeriod: '2026-11' });
  const noTx = Object.create(w.client) as { startSession?: unknown };
  noTx.startSession = undefined; // like the trigger runtime, if it offers no sessions
  const trig = await loadTrigger('lapseSweep.js', noTx, [])('2026-11-19T02:00:00Z');
  assert.deepEqual({ ...trig, lapsed: [...(trig.lapsed as string[])] }, { asOf: '2026-11-19', lapsed: ['SG-POL-000124'] });
  const pb = (await w.ctx.store.repos.policies.get('SG-POL-000124'))!;
  assert.equal(pb.status, 'LAPSED');
  const eb = (await w.ctx.store.repos.outbox.listUnpublished('SG', 10)).find((e) => e.type === 'PolicyLapsed')!;
  assert.equal(eb.payload.policyNo, 'SG-POL-000124');
  assert.match(String(eb.eventId), /^PolicyLapsed:SG-POL-000124:/);
  // a re-run re-inserts the same event id instead of duplicating it
  await loadTrigger('lapseSweep.js', noTx, [])('2026-11-19T02:05:00Z');
  const events = (await w.ctx.store.repos.outbox.listUnpublished('SG', 10)).filter((e) => e.type === 'PolicyLapsed');
  assert.equal(events.length, 1);
});

test('outboxRelay Database Trigger posts once per event and marks it published', async () => {
  const w = await world();
  await generateInvoices(w.ctx, 'SG-POL-000123', { throughPeriod: '2026-01' });
  const { payment } = await createPayment(w.ctx, { policyNo: 'SG-POL-000123', amount: '153.38', method: 'CARD' }, 'ob');
  await handleGatewayEvent(w.ctx, { type: 'PAYMENT', id: payment.paymentId, status: 'SETTLED', gatewayRef: 'G', at: '2026-11-19T01:00:00Z' });
  const client = w.client as { db: (n: string) => { collection: (c: string) => { findOne: (f: unknown) => Promise<Record<string, unknown>> } } };
  const [ev] = await w.ctx.store.repos.outbox.listUnpublished('SG', 10);
  assert.equal(ev.type, 'PaymentSettled');
  const full = await client.db('premiumpay_sg').collection('outbox').findOne({ _id: ev.eventId });
  const changeEvent = { operationType: 'insert', ns: { db: 'premiumpay_sg', coll: 'outbox' }, fullDocument: full };

  const failing = loadTrigger('outboxRelay.js', w.client, [], 503);
  await assert.rejects(failing(changeEvent), /503/); // trigger retries, event stays unpublished
  assert.equal((await w.ctx.store.repos.outbox.listUnpublished('SG', 10)).length, 1);

  const posts: Array<{ body: Record<string, unknown>; headers: Record<string, string[]> }> = [];
  const relay = loadTrigger('outboxRelay.js', w.client, posts);
  assert.deepEqual({ ...(await relay(changeEvent)) }, { published: true });
  assert.deepEqual({ ...(await relay(changeEvent)) }, { published: false }); // redelivered change event
  assert.equal(posts[0].body.type, 'PaymentSettled');
  assert.deepEqual([...posts[0].headers['Idempotency-Key']], [ev.eventId]);
  assert.equal((await w.ctx.store.repos.outbox.listUnpublished('SG', 10)).length, 0);
});

import { arg, flag, loadProfile } from '../../../node-ts/tools/lib/env.ts';
import { RECON_CHUNKS } from '../../../node-ts/src/adapters/mongodb/mongoStore.ts';
import { CONNECTORS } from './connectors.ts';
import { type CouchbaseWrite, type MongoChange, reverseChange } from './reverse.ts';

/*
 * npm run cdc:reverse -- [--profile atlas] [--cb-profile ee|capella] [--dry-run]
 *
 * Rollback path of the Lab 6 cutover (plan section 5.3, step 6). Start it at the flip, BEFORE the
 * MongoDB app takes its first write, and keep it running for the agreed rollback window:
 *   MongoDB change streams on <prefix>sg / <prefix>id  -> reverseChange() -> Couchbase KV
 * The resume token is saved in <prefix>migration.cdc_reverse_state, so a restart continues where it
 * stopped (replays are harmless: upserts and removes by key). Writes use the Couchbase admin user
 * when the profile has one, because the app user is read-only after the freeze.
 * Before it writes anything, Couchbase Eventing must be undeployed: otherwise pp_payment_settled
 * would fire again for payments the MongoDB app already settled (see infra/kafka/README.md).
 * The forward pipeline must be gone first: with the Couchbase source connector still running, every
 * reverse write would flow back to Atlas as version 1 of the document. The service refuses to start
 * while Kafka Connect (CONNECT_URL, default http://localhost:8083) still has that connector.
 * --dry-run prints the Couchbase writes instead of applying them; --force skips the connector check.
 */
const atlasEnv = process.env.MONGODB_URI ? (process.env as Record<string, string>) : loadProfile(arg('profile', 'atlas')!);
const prefix = (atlasEnv.MONGODB_DB_PREFIX ?? 'premiumpay_').trim();
const dryRun = flag('dry-run');

if (!flag('force') && !dryRun) {
  const url = `${process.env.CONNECT_URL ?? 'http://localhost:8083'}/connectors/${CONNECTORS.source.name}/status`;
  const r = await fetch(url).catch(() => null);
  if (r?.ok) {
    console.error(`${CONNECTORS.source.name} still exists (${url}): npm run cdc -- delete source, then start the reverse sync`);
    process.exit(2);
  }
  if (!r) console.log(`Kafka Connect not reachable at ${url}: assuming the forward pipeline is stopped`);
}

const m = await import('mongodb' as string).catch(() => {
  throw new Error('the mongodb package is not installed: run `npm install` in migration-toolkit/');
});
const client = new m.MongoClient(atlasEnv.MONGODB_URI, { appName: 'premiumpay-reverse-sync' });
await client.connect();
const state = client.db(`${prefix}migration`).collection('cdc_reverse_state');

let apply: (w: CouchbaseWrite) => Promise<void> = async (w) => console.log(JSON.stringify(w));
let closeCb = async () => undefined as unknown;
if (!dryRun) {
  const raw = loadProfile(arg('cb-profile', process.env.CB_PROFILE ?? 'ee')!);
  const cbEnv = { ...raw, CB_USERNAME: raw.CB_ADMIN_USERNAME ?? raw.CB_USERNAME, CB_PASSWORD: raw.CB_ADMIN_PASSWORD ?? raw.CB_PASSWORD };
  const { couchbaseOptions } = await import('../../../node-ts/src/adapters/couchbase/couchbaseStore.ts');
  const o = couchbaseOptions(cbEnv);
  const cb = await import('couchbase' as string).catch(() => {
    throw new Error('the couchbase package is not installed: run `npm install` in migration-toolkit/');
  });
  const cluster = await cb.connect(o.connStr, { username: o.username, password: o.password, ...(o.wan ? { configProfile: 'wanDevelopment' } : {}) });
  const bucket = cluster.bucket(cbEnv.CB_BUCKET ?? 'premiumpay');
  const notFound = (e: unknown) => (cb.DocumentNotFoundError && e instanceof cb.DocumentNotFoundError) || /DocumentNotFound/.test(String((e as Error)?.name ?? (e as object)?.constructor?.name));
  const ignoreNotFound = (e: unknown) => {
    if (!notFound(e)) throw e;
  };
  apply = async (w) => {
    const c = bucket.scope(w.scope).collection(w.collection);
    if (w.op === 'upsert') await c.upsert(w.key, w.value, w.expiry ? { expiry: w.expiry } : {});
    else if (w.op === 'remove') await c.remove(w.key).catch(ignoreNotFound);
    else {
      // Set a binary counter to an exact value (same as data-generator load:couchbase).
      await c.remove(w.key).catch(ignoreNotFound);
      await c.binary().increment(w.key, 1, { initial: w.value });
    }
  };
  closeCb = () => cluster.close();
}

const saved = await state.findOne({ _id: 'reverse' });
const pipeline = [{ $match: { 'ns.db': { $in: [`${prefix}sg`, `${prefix}id`] }, operationType: { $in: ['insert', 'update', 'replace', 'delete'] } } }];
const stream = client.watch(pipeline, { fullDocument: 'updateLookup', ...(saved?.token ? { startAfter: saved.token } : {}) });
console.log(`reverse sync ${prefix}sg/${prefix}id -> Couchbase${dryRun ? ' (dry run)' : ''}, ${saved?.token ? `resuming after ${saved.at?.toISOString?.() ?? 'saved token'}` : 'starting now'}`);

let applied = 0;
let lagSeconds = 0;
let lastToken: unknown = null;
let lastSave = 0;
let stopping = false;
const timer = setInterval(() => console.log(`${new Date().toISOString()} applied ${applied}, lag ${lagSeconds}s`), 10_000);
const stop = async () => {
  if (stopping) return;
  stopping = true;
  clearInterval(timer);
  await stream.close().catch(() => undefined);
};
process.on('SIGINT', stop);
process.on('SIGTERM', stop);

try {
  for await (const ev of stream as AsyncIterable<MongoChange & { _id: unknown; clusterTime?: { high?: number; getHighBits?: () => number } }>) {
    let doc = ev.fullDocument ?? null;
    if (ev.ns.coll === 'recon_runs' && doc?.resultChunks) {
      const chunks = await client.db(ev.ns.db).collection(RECON_CHUNKS).find({ runId: doc._id }).sort({ chunk: 1 }).toArray();
      const { resultChunks: _n, ...header } = doc;
      void _n;
      doc = { ...header, results: chunks.flatMap((c: { results: unknown[] }) => c.results) };
    }
    const w = reverseChange({ ...ev, fullDocument: doc }, { dbPrefix: prefix, now: Date.now() });
    if (w) await apply(w);
    applied++;
    const ct = ev.clusterTime;
    if (ct) lagSeconds = Math.max(0, Math.round(Date.now() / 1000 - (ct.getHighBits?.() ?? ct.high ?? 0)));
    lastToken = ev._id;
    if (Date.now() - lastSave > 1000) {
      await state.updateOne({ _id: 'reverse' }, { $set: { token: ev._id, at: new Date() } }, { upsert: true });
      lastSave = Date.now();
    }
  }
} finally {
  clearInterval(timer);
  if (lastToken) await state.updateOne({ _id: 'reverse' }, { $set: { token: lastToken, at: new Date() } }, { upsert: true });
  await closeCb();
  await client.close();
  console.log(`reverse sync stopped after ${applied} changes`);
}

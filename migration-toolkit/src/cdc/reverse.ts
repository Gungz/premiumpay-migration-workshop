import { COLLECTION as CB_COLLECTION } from '../../../node-ts/src/adapters/couchbase/couchbaseStore.ts';
import { keyOf, toLegacy } from '../../../node-ts/src/adapters/couchbase/legacyCodec.ts';
import type { EntityName } from '../../../node-ts/src/adapters/entitySpecs.ts';
import { fromMongo } from '../../../node-ts/src/adapters/mongodb/mongoCodec.ts';
import { COLLECTIONS, RECON_CHUNKS } from '../../../node-ts/src/adapters/mongodb/mongoStore.ts';
import type { Doc } from '../source.ts';

/*
 * Lab 6 rollback path (plan section 5.3, step 6): a MongoDB change event -> one Couchbase write, so
 * Couchbase keeps up with the MongoDB app after the flip and DATA_BACKEND=couchbase stays possible.
 * Uses the apps' own codecs in reverse (fromMongo -> toLegacy): Couchbase receives exactly the shape
 * the legacy app writes (key prefixes, `type`, float money, dd/MM/yyyy dates, cust:: references),
 * in the app's canonical keyspace (<market scope>.<collection>), with expiry from expiresAt.
 *   counters          -> the binary counter _default.control counter::<name>
 *   recon_run_results -> nothing (the runner reassembles a split run before calling this)
 * Not reversed: GridFS receipts (the MongoDB app does not write receipts).
 */
export const ENTITY_OF_TARGET: Record<string, EntityName> = Object.fromEntries(Object.entries(COLLECTIONS).map(([e, c]) => [c, e as EntityName]));
const TTL_ENTITIES = new Set<EntityName>(['idempotency', 'session']);

export interface MongoChange {
  operationType: string;
  ns: { db: string; coll: string };
  documentKey: { _id: unknown };
  fullDocument?: Doc | null;
}

export type CouchbaseWrite =
  | { op: 'upsert'; scope: string; collection: string; key: string; value: Doc; expiry?: number }
  | { op: 'remove'; scope: string; collection: string; key: string }
  | { op: 'counter'; scope: '_default'; collection: 'control'; key: string; value: number };

export function reverseChange(ev: MongoChange, o: { dbPrefix: string; now: number }): CouchbaseWrite | null {
  if (!ev.ns?.db?.startsWith(o.dbPrefix)) return null;
  const scope = ev.ns.db.slice(o.dbPrefix.length);
  if (scope !== 'sg' && scope !== 'id') return null;
  const id = String(ev.documentKey._id);
  const upsertLike = ev.operationType === 'insert' || ev.operationType === 'update' || ev.operationType === 'replace';
  if (!upsertLike && ev.operationType !== 'delete') return null;

  if (ev.ns.coll === 'counters') {
    const key = `counter::${id}`;
    if (ev.operationType === 'delete') return { op: 'remove', scope: '_default', collection: 'control', key } as CouchbaseWrite;
    const seq = Number(ev.fullDocument?.seq);
    return Number.isInteger(seq) && seq >= 0 ? { op: 'counter', scope: '_default', collection: 'control', key, value: seq } : null;
  }
  if (ev.ns.coll === RECON_CHUNKS) return null;
  const entity = ENTITY_OF_TARGET[ev.ns.coll];
  if (!entity) return null;
  const where = { scope, collection: CB_COLLECTION[entity], key: keyOf(entity, id) };
  if (ev.operationType === 'delete') return { op: 'remove', ...where };

  const doc = ev.fullDocument;
  if (!doc) return null; // updateLookup found nothing: the document is gone, its delete event follows
  if (doc.resultChunks) throw new Error(`recon run ${id} is split into ${RECON_CHUNKS}: reassemble results before reversing it`);
  let expiry: number | undefined;
  if (TTL_ENTITIES.has(entity)) {
    const at = doc.expiresAt instanceof Date ? doc.expiresAt.getTime() : Date.parse(String(doc.expiresAt));
    expiry = Math.ceil((at - o.now) / 1000);
    if (!(expiry > 0)) return { op: 'remove', ...where };
  }
  const value = toLegacy(entity, fromMongo<Doc>(entity, doc));
  return { op: 'upsert', ...where, value, ...(expiry ? { expiry } : {}) };
}

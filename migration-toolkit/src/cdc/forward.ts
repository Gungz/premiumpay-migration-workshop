import { COLLECTION as CB_COLLECTION } from '../../../node-ts/src/adapters/couchbase/couchbaseStore.ts';
import { idOfKey, KEY_PREFIX } from '../../../node-ts/src/adapters/couchbase/legacyCodec.ts';
import type { EntityName } from '../../../node-ts/src/adapters/entitySpecs.ts';
import { COLLECTIONS } from '../../../node-ts/src/adapters/mongodb/mongoStore.ts';
import { migrationDb } from '../load.ts';
import type { Doc, SourceRecord } from '../source.ts';
import { MemDecimal, type MongoTarget } from '../target.ts';
import { dbOf, ENTITY_OF_COLLECTION, transformRecord } from '../transform.ts';
import { ejsonString, fromEjson } from './ejson.ts';

/*
 * Lab 6 CDC transform (plan section 5.2): one Couchbase change -> MongoDB change events.
 *
 *   Couchbase --DCP--> kafka-connect-couchbase (RawJsonWithMetadataSourceHandler)
 *     topics premiumpay.<scope>.<collection>, value {event, key, expiration, revSeqno, ..., content}
 *   --> this transform (npm run cdc:transform)  -- the SAME transformRecord as the bulk loader --
 *     topic premiumpay-atlas-changes, value = a MongoDB change event in canonical Extended JSON:
 *     {operationType: replace|delete, ns: {db, coll}, documentKey: {_id}, fullDocument}
 *   --> mongo-kafka-connect sink, ChangeStreamHandler: replace = replaceOne(_id, upsert), delete = deleteOne(_id);
 *     FieldPathNamespaceMapper routes on ns.db / ns.coll
 *
 * Outcomes, mirroring the bulk loader so both paths converge on the same documents:
 *   mutation, transform writes   -> replace (an oversized recon run -> header + recon_run_results chunks)
 *   mutation, transform rejects  -> replace into <prefix>migration.migration_rejects, and delete the target
 *                                   document (the bulk loader would not have written it either)
 *   mutation, already expired    -> delete
 *   deletion / expiration        -> delete, routed by key prefix (a deletion carries no document body)
 * Not carried (copied at cutover with `migrate --binary-only`): non-JSON receipts (the source handler drops
 * them) and the binary counters in _default.control (not streamed).
 */
export const MARKET_COLLECTIONS = Object.values(CB_COLLECTION);
/** couchbase.collections of the source connector: every application keyspace, not _default.control / eventing_meta. */
export const STREAMED_KEYSPACES = [...['sg', 'id'].flatMap((s) => MARKET_COLLECTIONS.map((c) => `${s}.${c}`)), '_default._default'];
export const SOURCE_BUCKET = 'premiumpay';
export const OUT_TOPIC = 'premiumpay-atlas-changes';
export const topicOf = (keyspace: string, bucket = SOURCE_BUCKET) => `${bucket}.${keyspace}`;

export function keyspaceOfTopic(topic: string): { scope: string; collection: string } {
  const parts = topic.split('.');
  if (parts.length !== 3) throw new Error(`topic ${topic} is not <bucket>.<scope>.<collection> (couchbase.topic default)`);
  return { scope: parts[1], collection: parts[2] };
}

/** The RawJsonWithMetadataSourceHandler envelope (content only on mutations). */
export interface DcpEnvelope {
  event: 'mutation' | 'deletion' | 'expiration';
  key: string;
  expiration?: number;
  revSeqno?: number;
  content?: unknown;
}

export interface ChangeEvent {
  operationType: 'replace' | 'delete';
  ns: { db: string; coll: string };
  documentKey: { _id: unknown };
  fullDocument?: Doc;
  /** Provenance for people reading the topic; the sink ignores it. */
  source: { keyspace: string; key: string; event: DcpEnvelope['event']; revSeqno?: number };
}

export interface CdcOptions {
  dbPrefix: string;
  /** Wall clock for TTL decisions (epoch ms), Date.now() in the service. */
  now: number;
  validators: Record<string, unknown>;
}

export type Outcome = 'write' | 'reject' | 'expired' | 'delete' | 'ignored';

/** Target namespace and _id of a Couchbase key without its body (deletions), or null. */
export function routeKey(scope: string, collection: string, key: string, prefix: string): { db: string; coll: string; _id: string } | null {
  const entity: EntityName | undefined = collection === '_default'
    ? (Object.keys(KEY_PREFIX) as EntityName[]).find((e) => key.startsWith(KEY_PREFIX[e]))
    : ENTITY_OF_COLLECTION[collection];
  if (!entity || !key.startsWith(KEY_PREFIX[entity])) return null;
  const id = idOfKey(key);
  const market = scope !== '_default' ? scope.toUpperCase() : /^(SG|ID)-/.exec(id)?.[1];
  if (market !== 'SG' && market !== 'ID') return null;
  return { db: dbOf(prefix, market), coll: COLLECTIONS[entity], _id: id };
}

export function changeEventsFor(topic: string, ev: DcpEnvelope, o: CdcOptions): { outcome: Outcome; reason?: string; events: ChangeEvent[] } {
  const { scope, collection } = keyspaceOfTopic(topic);
  const source = { keyspace: `${scope}.${collection}`, key: ev.key, event: ev.event, ...(ev.revSeqno !== undefined ? { revSeqno: ev.revSeqno } : {}) };
  const route = routeKey(scope, collection, ev.key, o.dbPrefix);
  const del = (): ChangeEvent[] => (route ? [{ operationType: 'delete', ns: { db: route.db, coll: route.coll }, documentKey: { _id: route._id }, source }] : []);

  if (ev.event === 'deletion' || ev.event === 'expiration') return route ? { outcome: 'delete', events: del() } : { outcome: 'ignored', reason: 'unroutable key', events: [] };
  if (ev.event !== 'mutation') throw new Error(`unknown DCP event ${String(ev.event)} for ${ev.key}`);

  // cbexport turns a non-object JSON value into {"value": ...}; do the same so both paths agree.
  const content = ev.content;
  const value = content && typeof content === 'object' && !Array.isArray(content) ? (content as Doc) : { value: content };
  const record: SourceRecord = { key: ev.key, scope, collection, value, bytes: Buffer.byteLength(JSON.stringify(content)) };
  const expiry = new Map<string, number>(ev.expiration ? [[`${scope}.${collection}|${ev.key}`, ev.expiration]] : []);
  const out = transformRecord(record, { D: MemDecimal, dbPrefix: o.dbPrefix, expiry, now: o.now, validators: o.validators });

  if (out.kind === 'write') {
    return { outcome: 'write', events: out.writes.map((w) => ({ operationType: 'replace', ns: { db: w.db, coll: w.collection }, documentKey: { _id: w.doc._id }, fullDocument: w.doc, source })) };
  }
  if (out.kind === 'reject') {
    const rej: ChangeEvent = { operationType: 'replace', ns: { db: migrationDb(o.dbPrefix), coll: 'migration_rejects' }, documentKey: { _id: out.reject._id }, fullDocument: { ...out.reject, runId: 'cdc' }, source };
    return { outcome: 'reject', reason: out.reject.reason, events: [rej, ...del()] };
  }
  if (out.reason === 'EXPIRED') return { outcome: 'expired', events: del() };
  return { outcome: 'ignored', reason: out.reason, events: [] };
}

export interface CdcStats {
  messages: number;
  outcomes: Record<string, number>;
  events: number;
}
export const newStats = (): CdcStats => ({ messages: 0, outcomes: {}, events: 0 });

export interface InMessage {
  topic: string;
  value: Buffer | string | null;
}
export interface OutMessage {
  /** {"ns":"<db>.<coll>","_id":...}: one partition per target document keeps its changes in order. */
  key: string;
  value: string;
}

/** A batch of source-connector records -> sink records. Unparseable input stops the pipeline (never guess). */
export function transformMessages(msgs: InMessage[], o: CdcOptions, stats: CdcStats = newStats()): OutMessage[] {
  const out: OutMessage[] = [];
  for (const m of msgs) {
    stats.messages++;
    if (m.value === null || m.value === undefined) {
      // Initial-offset / black-hole tombstones of the source connector, if configured.
      stats.outcomes.ignored = (stats.outcomes.ignored ?? 0) + 1;
      continue;
    }
    let ev: DcpEnvelope;
    try {
      ev = JSON.parse(m.value.toString());
    } catch {
      throw new Error(`${m.topic}: record is not JSON; the source connector must use RawJsonWithMetadataSourceHandler + ByteArrayConverter`);
    }
    const r = changeEventsFor(m.topic, ev, o);
    const label = r.reason ? `${r.outcome}:${r.reason}` : r.outcome;
    stats.outcomes[label] = (stats.outcomes[label] ?? 0) + 1;
    for (const e of r.events) {
      out.push({ key: JSON.stringify({ ns: `${e.ns.db}.${e.ns.coll}`, _id: e.documentKey._id }), value: ejsonString(e) });
      stats.events++;
    }
  }
  return out;
}

/**
 * What the MongoDB sink connector does with one record (ChangeStreamHandler + FieldPathNamespaceMapper
 * on ns.db / ns.coll), against a MongoTarget. Used by the offline CDC rehearsal in the tests.
 */
export async function applyToTarget(target: MongoTarget, value: string): Promise<void> {
  const e = fromEjson(JSON.parse(value), target.D) as ChangeEvent;
  if (e.operationType === 'replace') {
    const errs = await target.bulkReplace(e.ns.db, e.ns.coll, [e.fullDocument!]);
    if (errs.length) throw new Error(`sink write error on ${e.ns.db}.${e.ns.coll} ${String(e.documentKey._id)}: ${errs[0].message}`);
  } else await target.deleteOne(e.ns.db, e.ns.coll, e.documentKey._id);
}

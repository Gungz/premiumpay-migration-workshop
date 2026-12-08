import type { KvTarget } from '../../../data-generator/src/load-couchbase.ts';
import { BINARY_KEYSPACES, type CouchbaseSource, STATEMENTS, TTL_KEYSPACES } from '../../src/export-extras.ts';

/*
 * A Couchbase bucket in memory, just enough to stand in for the lab cluster offline:
 *   kv()           what `npm run load:couchbase` writes through (data-generator loadExport)
 *   cbexportLines  what `cbexport json --format lines --include-key _cbkey --scope-field _scope
 *                  --collection-field _collection --include-data <scope.collection>` prints
 *   source()       the CouchbaseSource export-extras reads (answers exactly its SQL++ statements)
 *   dcp()          the change stream the Kafka source connector would see (Lab 6)
 * Expiry is stored as absolute epoch seconds, like META().expiration.
 */
export interface Item {
  scope: string;
  collection: string;
  key: string;
  value: Record<string, unknown> | Buffer;
  /** Absolute epoch seconds, 0 = no expiry. */
  expiry: number;
  counter?: boolean;
  /** Per-document revision, like DCP revSeqno. */
  rev: number;
}

export interface DcpRecord {
  topic: string;
  key: string;
  value: Buffer;
}

export class FakeCluster {
  readonly items = new Map<string, Item>();
  /** Changes since startStream(), in order: what the Kafka source connector would publish. */
  stream: DcpRecord[] | null = null;
  now: number;
  constructor(now: number) {
    this.now = now;
  }

  private nowSec() {
    return Math.floor(this.now / 1000);
  }

  private put(i: Omit<Item, 'rev'>) {
    const k = `${i.scope}.${i.collection}|${i.key}`;
    const item = { ...i, rev: (this.items.get(k)?.rev ?? 0) + 1 };
    this.items.set(k, item);
    // RawJsonWithMetadataSourceHandler does not propagate non-JSON values.
    if (this.stream && !Buffer.isBuffer(item.value)) this.stream.push({ topic: `premiumpay.${i.scope}.${i.collection}`, key: i.key, value: dcpMutation(item) });
  }

  startStream() {
    this.stream = [];
  }

  upsert(scope: string, collection: string, key: string, value: Record<string, unknown> | Buffer, expiry = 0) {
    this.put({ scope, collection, key, value, expiry });
  }

  /** Read-modify-write of a JSON document (a plain upsert, so expiry is reset like the SDK does). */
  mutate(scope: string, collection: string, key: string, fn: (d: Record<string, unknown>) => void) {
    const i = this.items.get(`${scope}.${collection}|${key}`);
    if (!i || Buffer.isBuffer(i.value)) throw new Error(`no JSON document ${scope}.${collection}|${key}`);
    const d = structuredClone(i.value);
    fn(d);
    this.put({ scope, collection, key, value: d, expiry: 0 });
  }

  remove(scope: string, collection: string, key: string, event: 'deletion' | 'expiration' = 'deletion') {
    if (!this.items.delete(`${scope}.${collection}|${key}`)) throw new Error(`no document ${scope}.${collection}|${key}`);
    if (this.stream) this.stream.push({ topic: `premiumpay.${scope}.${collection}`, key, value: dcpDeletion(key, event) });
  }

  find(keyspace: string, pred: (d: Record<string, unknown>, key: string) => boolean): Item | undefined {
    return this.live().find((i) => `${i.scope}.${i.collection}` === keyspace && !Buffer.isBuffer(i.value) && pred(i.value as Record<string, unknown>, i.key));
  }

  kv(): KvTarget {
    return {
      upsert: async (scope, collection, key, value, opts) => {
        this.put({ scope, collection, key, value: opts.binary ? Buffer.from(value as Buffer) : structuredClone(value as Record<string, unknown>), expiry: opts.expiry ? this.nowSec() + opts.expiry : 0 });
      },
      // Couchbase keeps a binary counter as its ASCII digits.
      counter: async (scope, collection, key, value) => {
        this.put({ scope, collection, key, value: Buffer.from(String(value)), expiry: 0, counter: true });
      },
    };
  }

  /** Documents a reader sees now (expired ones are invisible, as on the server). */
  live(): Item[] {
    return [...this.items.values()].filter((i) => i.expiry === 0 || i.expiry > this.nowSec());
  }

  cbexportLines(keyspace: string): string[] {
    return this.live()
      .filter((i) => `${i.scope}.${i.collection}` === keyspace && !Buffer.isBuffer(i.value))
      .map((i) => JSON.stringify({ _cbkey: i.key, _scope: i.scope, _collection: i.collection, ...(i.value as Record<string, unknown>) }));
  }

  source(): CouchbaseSource {
    const handlers = new Map<string, () => unknown[]>();
    const ks = (i: Item) => `${i.scope}.${i.collection}`;
    for (const k of TTL_KEYSPACES) handlers.set(STATEMENTS.expiry(k), () => this.live().filter((i) => ks(i) === k && i.expiry > 0).map((i) => ({ id: i.key, scope: i.scope, collection: i.collection, expiration: i.expiry })));
    for (const k of BINARY_KEYSPACES) handlers.set(STATEMENTS.binary(k), () => this.live().filter((i) => ks(i) === k && Buffer.isBuffer(i.value) && !i.counter && !i.key.startsWith('_txn:')).map((i) => i.key));
    handlers.set(STATEMENTS.counters(), () => this.live().filter((i) => ks(i) === '_default.control' && i.key.startsWith('counter::')).map((i) => i.key));
    return {
      query: async <T,>(statement: string) => {
        const h = handlers.get(statement);
        if (!h) throw new Error(`fake cluster: unexpected statement ${statement}`);
        return h() as T[];
      },
      getBinary: async (scope, collection, key) => {
        const i = this.items.get(`${scope}.${collection}|${key}`);
        if (!i) throw new Error(`DocumentNotFoundError ${scope}.${collection}|${key}`);
        return Buffer.isBuffer(i.value) ? i.value : Buffer.from(JSON.stringify(i.value));
      },
      getCounter: async (scope, collection, key) => {
        const i = this.items.get(`${scope}.${collection}|${key}`);
        if (!i) throw new Error(`DocumentNotFoundError ${scope}.${collection}|${key}`);
        return Buffer.isBuffer(i.value) ? i.value.toString('utf8') : String(i.value);
      },
    };
  }

  /**
   * The DCP view of the bucket for the given keyspaces, as RawJsonWithMetadataSourceHandler
   * publishes it: one mutation per live JSON document (non-JSON values are not propagated).
   * Returns Kafka-like records: topic premiumpay.<scope>.<collection>, key = document id.
   */
  dcp(keyspaces: string[]): DcpRecord[] {
    const out: DcpRecord[] = [];
    for (const k of keyspaces) {
      for (const i of this.live()) {
        if (`${i.scope}.${i.collection}` !== k || Buffer.isBuffer(i.value)) continue;
        out.push({ topic: `premiumpay.${k}`, key: i.key, value: dcpMutation(i) });
      }
    }
    return out;
  }
}

/** The JSON envelope of kafka-connect-couchbase RawJsonWithMetadataSourceHandler for a mutation. */
export function dcpMutation(i: Pick<Item, 'key' | 'value' | 'expiry' | 'rev'>): Buffer {
  const meta = { event: 'mutation', bucket: 'premiumpay', partition: 0, vBucketUuid: 1, key: i.key, cas: 1, bySeqno: i.rev, revSeqno: i.rev, expiration: i.expiry, flags: 33554432, lockTime: 0 };
  return Buffer.from(`${JSON.stringify(meta).slice(0, -1)},"content":${JSON.stringify(i.value)}}`);
}

export function dcpDeletion(key: string, event: 'deletion' | 'expiration' = 'deletion'): Buffer {
  return Buffer.from(JSON.stringify({ event, bucket: 'premiumpay', partition: 0, vBucketUuid: 1, key, cas: 2, bySeqno: 2, revSeqno: 2 }));
}

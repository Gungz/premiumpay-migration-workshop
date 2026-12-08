import { loadValidators } from '../load.ts';
import { TRANSFORM_GROUP } from './connectors.ts';
import { type CdcOptions, newStats, OUT_TOPIC, STREAMED_KEYSPACES, topicOf, transformMessages } from './forward.ts';

/*
 * npm run cdc:transform        (infra/kafka/docker-compose.yml runs it as the `cdc-transform` service)
 *
 * Consumes the Couchbase source connector's topics, runs the bulk loader's transformRecord on every
 * change (src/cdc/forward.ts) and produces MongoDB change events for the sink connector.
 * At-least-once: a batch's offsets are committed only after its output is acknowledged (acks=all),
 * and replays are harmless because the sink replaces / deletes by _id. Changes to one document
 * stay in order: input partition = Couchbase key, output partition = target ns + _id.
 *
 * Environment:
 *   KAFKA_BROKERS       localhost:9092 (compose: kafka:29092)
 *   MONGODB_DB_PREFIX   premiumpay_    (must match the sink's target databases)
 *   CDC_GROUP           premiumpay-cdc-transform (consumer group; its lag is one of the cutover gauges)
 *   CDC_PARTITIONS      3              (partitions of the topics this service creates if missing)
 */
const env = process.env;
const brokers = (env.KAFKA_BROKERS ?? 'localhost:9092').split(',');
const group = env.CDC_GROUP ?? TRANSFORM_GROUP;
const partitions = Number(env.CDC_PARTITIONS ?? 3);
const prefix = (env.MONGODB_DB_PREFIX ?? 'premiumpay_').trim();
const inTopics = STREAMED_KEYSPACES.map((k) => topicOf(k));
const MAX_MESSAGE = 26 * 1024 * 1024; // Couchbase items go up to 20 MB (the oversized recon run is 17 MB)

const { Kafka, logLevel } = await import('kafkajs' as string).catch(() => {
  throw new Error('kafkajs is not installed: run `npm install` in migration-toolkit/ (or use the compose service)');
});
const kafka = new Kafka({ clientId: 'premiumpay-cdc-transform', brokers, logLevel: logLevel.WARN, retry: { retries: 10 } });

// Create every topic up front: the source connector only creates a topic when its collection changes,
// and a consumer subscribes to topics that exist.
const admin = kafka.admin();
await admin.connect();
const created = await admin.createTopics({
  waitForLeaders: true,
  topics: [...inTopics, OUT_TOPIC].map((topic) => ({ topic, numPartitions: partitions, replicationFactor: 1, configEntries: [{ name: 'max.message.bytes', value: String(MAX_MESSAGE) }] })),
});
await admin.disconnect();
console.log(`topics ${created ? 'created' : 'already present'}: ${inTopics.length} source topics + ${OUT_TOPIC}`);

const producer = kafka.producer({ idempotent: true, maxInFlightRequests: 1 });
const consumer = kafka.consumer({ groupId: group, maxBytesPerPartition: MAX_MESSAGE, maxBytes: 2 * MAX_MESSAGE });
await producer.connect();
await consumer.connect();
await consumer.subscribe({ topics: inTopics, fromBeginning: true });

const validators = loadValidators();
const stats = newStats();
const opts = (): CdcOptions => ({ dbPrefix: prefix, now: Date.now(), validators });

await consumer.run({
  eachBatchAutoResolve: false,
  eachBatch: async ({ batch, resolveOffset, heartbeat, isRunning, isStale }: any) => {
    if (!isRunning() || isStale()) return;
    const out = transformMessages(batch.messages.map((m: { value: Buffer | null }) => ({ topic: batch.topic, value: m.value })), opts(), stats);
    if (out.length) await producer.send({ topic: OUT_TOPIC, acks: -1, messages: out });
    resolveOffset(batch.lastOffset());
    await heartbeat();
  },
});
console.log(`cdc-transform: ${inTopics.length} topics -> ${OUT_TOPIC} (group ${group}, prefix ${prefix})`);

let last = '';
const timer = setInterval(() => {
  const s = JSON.stringify(stats);
  if (s !== last) console.log(`${new Date().toISOString()} ${s}`);
  last = s;
}, 10_000);

const stop = async () => {
  clearInterval(timer);
  await consumer.disconnect().catch(() => undefined);
  await producer.disconnect().catch(() => undefined);
  console.log(`stopped ${JSON.stringify(stats)}`);
  process.exit(0);
};
process.on('SIGINT', stop);
process.on('SIGTERM', stop);

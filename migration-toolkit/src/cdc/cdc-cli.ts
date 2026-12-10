import { arg, loadProfile } from '../../../node-ts/tools/lib/env.ts';
import { type ConnectorKind, CONNECTORS, connectorConfig, DLQ_TOPIC, masked, SINK_GROUP, TRANSFORM_GROUP } from './connectors.ts';
import { OUT_TOPIC, STREAMED_KEYSPACES, topicOf } from './forward.ts';

/*
 * npm run cdc -- <command>          Lab 6 pipeline control (infra/kafka/README.md)
 *   render source|sink              print the connector config (secrets masked)
 *   source [--cb-profile ee]        create/update the Couchbase source connector (starts streaming from NOW)
 *   sink   [--profile atlas]        create/update the MongoDB sink connector (start it AFTER the snapshot load)
 *   status                          connectors and tasks
 *   pause|resume|restart|delete source|sink
 *   lag [--wait <seconds>] [--quiet <seconds>]
 *                                   consumer lag of the transform and the sink, and the DLQ size; with --wait,
 *                                   exits 0 once both lags are 0 and the source topics stayed unchanged for
 *                                   --quiet seconds (default 10), i.e. the source connector has nothing in flight
 * Environment: CONNECT_URL (http://localhost:8083), KAFKA_BROKERS (localhost:9092)
 */
const CONNECT = process.env.CONNECT_URL ?? 'http://localhost:8083';
const [cmd, which] = process.argv.slice(2);

async function rest(method: string, path: string, body?: unknown): Promise<any> {
  const r = await fetch(`${CONNECT}${path}`, { method, headers: { 'content-type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}) });
  const text = await r.text();
  if (!r.ok) throw new Error(`${method} ${path}: ${r.status} ${text.slice(0, 500)}`);
  return text ? JSON.parse(text) : null;
}

const kindOf = (w: string | undefined): ConnectorKind => {
  if (w !== 'source' && w !== 'sink') throw new Error('name the connector: source or sink');
  return w;
};
const envFor = (kind: ConnectorKind) => (kind === 'source' ? loadProfile(arg('cb-profile', process.env.CB_PROFILE ?? 'ee')!) : process.env.MONGODB_URI ? (process.env as Record<string, string>) : loadProfile(arg('profile', 'atlas')!));

async function lagOnce(admin: any) {
  const inTopics = STREAMED_KEYSPACES.map((k) => topicOf(k));
  const existing = new Set<string>(await admin.listTopics());
  const ends = async (t: string) => (existing.has(t) ? (await admin.fetchTopicOffsets(t)) as Array<{ partition: number; high: string; low: string }> : []);
  const groupLag = async (groupId: string, topics: string[]) => {
    let lag = 0;
    const present = topics.filter((t) => existing.has(t));
    const committed = present.length ? ((await admin.fetchOffsets({ groupId, topics: present })) as Array<{ topic: string; partitions: Array<{ partition: number; offset: string }> }>) : [];
    for (const t of present) {
      for (const p of await ends(t)) {
        const c = Number(committed.find((x) => x.topic === t)?.partitions.find((x) => x.partition === p.partition)?.offset ?? -1);
        lag += c < 0 ? Number(p.high) - Number(p.low) : Number(p.high) - c;
      }
    }
    return lag;
  };
  let sourceEnd = 0;
  for (const t of inTopics) for (const p of await ends(t)) sourceEnd += Number(p.high);
  let dlq = 0;
  for (const p of await ends(DLQ_TOPIC)) dlq += Number(p.high) - Number(p.low);
  return { transformLag: await groupLag(TRANSFORM_GROUP, inTopics), sinkLag: await groupLag(SINK_GROUP, [OUT_TOPIC]), sourceEnd, dlq };
}

switch (cmd) {
  case 'render': {
    const k = kindOf(which);
    console.log(JSON.stringify(masked(connectorConfig(k, envFor(k))), null, 2));
    break;
  }
  case 'source':
  case 'sink': {
    const k = cmd as ConnectorKind;
    const r = await rest('PUT', `/connectors/${CONNECTORS[k].name}/config`, connectorConfig(k, envFor(k)));
    console.log(`${r.name}: config applied (npm run cdc -- status)`);
    break;
  }
  case 'status': {
    const all = (await rest('GET', '/connectors?expand=status')) as Record<string, { status: { connector: { state: string; trace?: string }; tasks: Array<{ id: number; state: string; trace?: string }> } }>;
    if (!Object.keys(all).length) console.log('no connectors (npm run cdc -- source)');
    for (const [name, { status }] of Object.entries(all)) {
      console.log(`${name}: ${status.connector.state}, tasks ${status.tasks.map((t) => `${t.id}:${t.state}`).join(' ') || '-'}`);
      for (const t of status.tasks) if (t.trace) console.log(`  task ${t.id}: ${t.trace.split('\n')[0]}`);
      if (status.connector.state === 'UNASSIGNED' || status.tasks.some((t) => t.state === 'UNASSIGNED')) {
        const kind = name === CONNECTORS.source.name ? 'source' : 'sink';
        console.log(`  UNASSIGNED: no worker holds it — wait out the rebalance (~30 s), check docker compose ps, or re-apply: npm run cdc -- ${kind}`);
      }
    }
    break;
  }
  case 'pause':
  case 'resume':
  case 'delete':
  case 'restart': {
    const name = CONNECTORS[kindOf(which)].name;
    if (cmd === 'delete') await rest('DELETE', `/connectors/${name}`);
    else if (cmd === 'restart') await rest('POST', `/connectors/${name}/restart?includeTasks=true&onlyFailed=true`);
    else await rest('PUT', `/connectors/${name}/${cmd}`);
    console.log(`${name}: ${cmd} requested`);
    break;
  }
  case 'lag': {
    const { Kafka, logLevel } = await import('kafkajs' as string).catch(() => {
      throw new Error('kafkajs is not installed: npm install in migration-toolkit/, or run inside the stack: docker compose -f infra/kafka/docker-compose.yml exec cdc-transform node --experimental-strip-types src/cdc/cdc-cli.ts lag');
    });
    const admin = new Kafka({ clientId: 'premiumpay-cdc-lag', brokers: (process.env.KAFKA_BROKERS ?? 'localhost:9092').split(','), logLevel: logLevel.WARN }).admin();
    await admin.connect();
    const wait = arg('wait') ? Number(arg('wait')) * 1000 : 0;
    const quiet = Number(arg('quiet', '10')) * 1000;
    const t0 = Date.now();
    let settledSince = 0;
    let lastEnd = -1;
    try {
      for (;;) {
        const s = await lagOnce(admin);
        const zero = s.transformLag === 0 && s.sinkLag === 0;
        if (!zero || s.sourceEnd !== lastEnd) settledSince = Date.now();
        lastEnd = s.sourceEnd;
        const settled = zero && Date.now() - settledSince >= quiet;
        console.log(`${new Date().toISOString()}  transform lag ${s.transformLag}  sink lag ${s.sinkLag}  source records ${s.sourceEnd}  DLQ ${s.dlq}${settled ? '  -> settled' : ''}`);
        if (s.dlq > 0) console.log(`  ${s.dlq} records in ${DLQ_TOPIC}: inspect them before the cutover`);
        if (!wait) {
          process.exitCode = zero && !s.dlq ? 0 : 1;
          break;
        }
        if (settled) {
          process.exitCode = s.dlq ? 1 : 0;
          break;
        }
        if (Date.now() - t0 > wait) {
          console.log('timed out waiting for lag 0');
          process.exitCode = 1;
          break;
        }
        await new Promise((r) => setTimeout(r, 2000));
      }
    } finally {
      await admin.disconnect();
    }
    break;
  }
  default:
    console.error('usage: npm run cdc -- render|source|sink|status|pause|resume|restart|delete|lag (see src/cdc/cdc-cli.ts)');
    process.exitCode = 2;
}

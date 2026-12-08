import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { compareTotals } from '../../node-ts/src/domain/controlTotals.ts';
import { loadExport } from '../../data-generator/src/load-couchbase.ts';
import { profileOf } from '../../data-generator/src/profiles.ts';
import { simulate } from '../../data-generator/src/simulate.ts';
import { writeWorld } from '../../data-generator/src/write.ts';
import { assess } from '../src/assess.ts';
import { BINARY_KEYSPACES, exportExtras, sdkSource, STATEMENTS, TTL_KEYSPACES } from '../src/export-extras.ts';
import { load } from '../src/load.ts';
import { readCounters, readManifest } from '../src/source.ts';
import { memoryTarget } from '../src/target.ts';
import { sourceTotals } from '../src/totals.ts';
import { validate } from '../src/validate.ts';
import { FakeCluster } from './fakes/fakeCluster.ts';

/*
 * The export path of Lab 3 / Lab 6 without a cluster:
 *   generator dataset -> load:couchbase (into a fake bucket) -> "cbexport" + export-extras + totals
 *   -> the export directory must be as good as the generator's own output (migrate + validate pass).
 */
const run = promisify(execFile);
const TOOLKIT = fileURLToPath(new URL('..', import.meta.url));
const REPO = path.resolve(TOOLKIT, '..');
const NOW = Date.parse('2026-11-15T12:00:00Z');
const MARKET_COLLECTIONS = ['customers', 'policies', 'invoices', 'payments', 'claims', 'ledger', 'recon', 'outbox', 'idempotency', 'sessions'];
/** Same keyspaces, same order as scripts/export.sh. */
const EXPORT_KEYSPACES = [...['sg', 'id'].flatMap((s) => MARKET_COLLECTIONS.map((c) => `${s}.${c}`)), '_default._default'];

let gen: string;
let exp: string;
let cluster: FakeCluster;
const lines = async (f: string) => (await readFile(f, 'utf8')).split('\n').filter((l) => l.trim());

before(async () => {
  gen = (await writeWorld(await simulate(profileOf('tiny')), await mkdtemp(path.join(tmpdir(), 'mt-exp-gen-')))).dir;
  cluster = new FakeCluster(NOW);
  await loadExport(gen, cluster.kv(), { now: NOW });
  exp = await mkdtemp(path.join(tmpdir(), 'mt-exp-'));
  await mkdir(path.join(exp, 'export'), { recursive: true });
  await writeFile(path.join(exp, 'export', 'premiumpay.jsonl'), `${EXPORT_KEYSPACES.flatMap((k) => cluster.cbexportLines(k)).join('\n')}\n`);
  await exportExtras(exp, cluster.source());
  await writeFile(path.join(exp, 'control-totals.json'), JSON.stringify(await sourceTotals(exp, { now: NOW })));
});

describe('export-extras', () => {
  it('recovers expiry metadata, non-JSON receipts and binary counters exactly', async () => {
    const live = (await lines(path.join(gen, 'export', 'expiry.jsonl'))).filter((l) => JSON.parse(l).expiration > NOW / 1000);
    assert.ok(live.length > 0, 'the tiny dataset has live TTL documents');
    assert.deepEqual((await lines(path.join(exp, 'export', 'expiry.jsonl'))).sort(), live.sort());

    const want = await readManifest(gen);
    const got = await readManifest(exp);
    assert.equal(got.length, want.length);
    assert.ok(got.length > 0);
    const byKey = new Map(want.map((b) => [b.key, b]));
    for (const b of got) {
      const w = byKey.get(b.key)!;
      assert.deepEqual([b.sha256, b.bytes, b.contentType, b.scope, b.collection], [w.sha256, w.bytes, 'application/pdf', '_default', '_default']);
      assert.ok((await readFile(path.join(exp, 'export', 'binary', b.file))).equals(await readFile(path.join(gen, 'export', 'binary', w.file))));
    }
    assert.deepEqual(await readCounters(exp), await readCounters(gen));
  });

  it('source control totals of the export equal the generator ground truth', async () => {
    const truth = JSON.parse(await readFile(path.join(gen, 'control-totals.json'), 'utf8'));
    const src = JSON.parse(await readFile(path.join(exp, 'control-totals.json'), 'utf8'));
    assert.deepEqual(compareTotals(truth, src), []);
    assert.deepEqual(src.meta.rejected, { UNKNOWN_TYPE: 1, INVALID_AMOUNT: 1 });
  });

  it('the exported directory migrates and validates like the generator output', async () => {
    const t = memoryTarget();
    const rep = await load(exp, t, { now: NOW });
    assert.ok(rep.files > 0 && rep.counters > 0);
    const v = await validate(exp, t, { now: NOW, sampleRate: 0.05 });
    assert.ok(v.ok, JSON.stringify(v.checks.filter((c) => !c.ok)));
  });

  it('--binary-only tops up a CDC-synced target with receipts and counters, nothing else', async () => {
    const full = memoryTarget();
    await load(exp, full, { now: NOW });
    // What the Kafka pipeline delivers: every JSON document, but no GridFS files and no counters.
    const synced = memoryTarget();
    for (const [db, colls] of full.dbs) for (const [c, x] of colls) if (c !== 'counters') await synced.bulkReplace(db, c, [...x.docs.values()]);
    const before = await validate(exp, synced, { now: NOW, sampleRate: 0 });
    assert.deepEqual(before.checks.filter((c) => !c.ok).map((c) => c.name).sort(), ['GridFS receipts (sha256)', 'counters']);

    const payments = await synced.count('premiumpay_sg', 'payments');
    const rep = await load(exp, synced, { now: NOW, binaryOnly: true });
    assert.equal(rep.read, 0);
    assert.deepEqual(rep.written, {});
    assert.equal(await synced.count('premiumpay_sg', 'payments'), payments);
    assert.ok((await validate(exp, synced, { now: NOW })).ok);
    const runs = [...synced.dbs.get('premiumpay_migration')!.get('migration_runs')!.docs.values()];
    assert.ok(runs.some((r) => r.mode === 'binary-only'));
  });

  it('Couchbase transaction records in _default._default are neither receipts nor rejects', async () => {
    const c = new FakeCluster(NOW);
    await loadExport(gen, c.kv(), { now: NOW });
    c.upsert('_default', '_default', '_txn:atr-12-#3f', {});
    c.upsert('_default', '_default', '_txn:client-record', Buffer.from([0, 1, 2]));
    const d = await mkdtemp(path.join(tmpdir(), 'mt-txn-'));
    await mkdir(path.join(d, 'export'), { recursive: true });
    await writeFile(path.join(d, 'export', 'premiumpay.jsonl'), `${EXPORT_KEYSPACES.flatMap((k) => c.cbexportLines(k)).join('\n')}\n`);
    await exportExtras(d, c.source());
    assert.match(STATEMENTS.binary('_default._default'), /NOT REGEXP_CONTAINS\(META\(d\)\.id, "\^_txn:"\)/);
    assert.ok(!(await readManifest(d)).some((b) => b.key.startsWith('_txn:')));
    const inv = await assess(d);
    assert.equal(inv.txnRecords, 1);
    assert.ok(!inv.unknown.some((u) => u.key.startsWith('_txn:')));
    const rep = await load(d, memoryTarget(), { now: NOW });
    assert.equal(rep.skipped.SYSTEM, 1);
    assert.deepEqual(rep.rejected, { UNKNOWN_TYPE: 1, INVALID_AMOUNT: 1 });
  });

  it('every export statement is backed by a migration-support index', async () => {
    const sql = await readFile(path.join(REPO, 'couchbase-assets', 'gsi', 'migration-support.sql'), 'utf8');
    for (const k of TTL_KEYSPACES) {
      const [s, c] = k.split('.');
      assert.match(sql, new RegExp(`ON \`premiumpay\`\\.\`${s}\`\\.\`${c}\`\\(META\\(\\)\\.expiration\\) WHERE META\\(\\)\\.expiration > 0`), k);
      assert.match(STATEMENTS.expiry(k), /WHERE META\(d\)\.expiration > 0$/);
      // `scope` and `collection` are reserved words on Server 8.0: the aliases must be backtick-quoted.
      assert.match(STATEMENTS.expiry(k), /AS `scope`/);
      assert.match(STATEMENTS.expiry(k), /AS `collection`/);
    }
    assert.match(sql, /CREATE PRIMARY INDEX IF NOT EXISTS `#primary` ON `premiumpay`\.`_default`\.`control`/);
    // _default._default already has a primary index (couchbase-assets/gsi/default-collection.sql).
    assert.deepEqual(BINARY_KEYSPACES, ['_default._default']);
    assert.match(await readFile(path.join(REPO, 'couchbase-assets', 'gsi', 'default-collection.sql'), 'utf8'), /PRIMARY INDEX[^;]*`_default`\.`_default`/);
  });

  it('sdkSource: WAN profile for couchbases://, the bucket, RawBinaryTranscoder, query rows', async () => {
    const calls: unknown[][] = [];
    class RawBinaryTranscoder {}
    const sdk = {
      RawBinaryTranscoder,
      async connect(connStr: string, o: Record<string, unknown>) {
        calls.push(['connect', connStr, o.configProfile]);
        return {
          bucket: (b: string) => {
            calls.push(['bucket', b]);
            return { scope: (s: string) => ({ collection: (c: string) => ({ get: async (k: string, opts?: { transcoder: unknown }) => {
              const rawTranscoder = opts !== undefined && opts.transcoder instanceof RawBinaryTranscoder;
              calls.push(['get', `${s}.${c}`, k, rawTranscoder]);
              if (!rawTranscoder) {
                // plain get = the default JSON transcoder: raw-format counters cannot be decoded
                if (k === 'counter::raw') throw new TypeError('unsupported flags');
                return { content: '41' }; // JSON-format counter, as binary().increment leaves on Server 8.0
              }
              return { content: Buffer.from('42') };
            } }) }) };
          },
          query: async (statement: string, opts: { timeout: number }) => {
            calls.push(['query', statement.slice(0, 6), opts.timeout]);
            return { rows: ['counter::invoice::SG'] };
          },
          close: async () => calls.push(['close']),
        };
      },
    };
    const src = await sdkSource({ CB_CONNSTR: 'couchbases://cb.example.cloud.couchbase.com', CB_USERNAME: 'u', CB_PASSWORD: 'p' }, sdk);
    assert.deepEqual(await src.query(STATEMENTS.counters()), ['counter::invoice::SG']);
    assert.equal(await src.getCounter('_default', 'control', 'counter::invoice::SG'), '41'); // JSON format: plain get
    assert.equal(await src.getCounter('_default', 'control', 'counter::raw'), '42'); // raw format: fallback after the plain get failed
    assert.equal((await src.getBinary('_default', 'control', 'receipt')).toString(), '42'); // receipts always read raw
    await src.close();
    assert.deepEqual(calls, [
      ['connect', 'couchbases://cb.example.cloud.couchbase.com', 'wanDevelopment'], ['bucket', 'premiumpay'],
      ['query', 'SELECT', 600_000],
      ['get', '_default.control', 'counter::invoice::SG', false],
      ['get', '_default.control', 'counter::raw', false], ['get', '_default.control', 'counter::raw', true],
      ['get', '_default.control', 'receipt', true], ['close'],
    ]);
  });
});

describe('cli', () => {
  const cli = (...a: string[]) => run(process.execPath, ['--experimental-strip-types', 'src/cli.ts', ...a], { cwd: TOOLKIT }).then(
    (r) => ({ code: 0, out: r.stdout + r.stderr }),
    (e) => ({ code: e.code as number, out: String(e.stdout) + String(e.stderr) }),
  );

  it('totals writes control-totals.json from an export, and never overwrites ground truth silently', async () => {
    const d = await mkdtemp(path.join(tmpdir(), 'mt-cli-'));
    await mkdir(path.join(d, 'export'));
    await writeFile(path.join(d, 'export', 'premiumpay.jsonl'), await readFile(path.join(exp, 'export', 'premiumpay.jsonl')));
    const r = await cli('totals', '--dir', d, '--now', new Date(NOW).toISOString());
    assert.equal(r.code, 0, r.out);
    const t = JSON.parse(await readFile(path.join(d, 'control-totals.json'), 'utf8'));
    assert.deepEqual(compareTotals(JSON.parse(await readFile(path.join(gen, 'control-totals.json'), 'utf8')), t), []);
    const again = await cli('totals', '--dir', gen);
    assert.match(again.out, /exists \(kept/);
  });

  it('migrate refuses --fresh together with --binary-only (before connecting anywhere)', async () => {
    const r = await cli('migrate', '--dir', exp, '--fresh', '--binary-only');
    assert.equal(r.code, 2);
    assert.match(r.out, /use one of them/);
  });
});

describe('scripts/export.sh (stubbed cbexport, curl and npm)', () => {
  const profile = `zz-test-export-${process.pid}`;
  const envFile = path.join(REPO, 'infra', 'env', `${profile}.env`);
  let bin: string;
  let work: string;
  before(async () => {
    work = await mkdtemp(path.join(tmpdir(), 'mt-sh-'));
    bin = path.join(work, 'bin');
    await mkdir(path.join(work, 'parts'), { recursive: true });
    await mkdir(bin);
    // Real cbexport does not end its output with a newline (export.sh must normalise that).
    for (const k of EXPORT_KEYSPACES) await writeFile(path.join(work, 'parts', `${k}.jsonl`), cluster.cbexportLines(k).join('\n'));
    const stub = async (name: string, body: string) => {
      await writeFile(path.join(bin, name), `#!/usr/bin/env bash\n${body}\n`);
      await chmod(path.join(bin, name), 0o755);
    };
    await stub('curl', 'echo "curl $*" >> "$FAKE_LOG"; echo \'{"status":"success"}\'');
    await stub('npm', 'echo "npm $*" >> "$FAKE_LOG"');
    await stub('cbexport', [
      'echo "cbexport $*" >> "$FAKE_LOG"',
      '[ "$CB_PASSWORD" = "admin-secret" ] || { echo "cbexport: CB_PASSWORD not in the environment" >&2; exit 9; }',
      'while [ $# -gt 0 ]; do case "$1" in -o) OUT="$2"; shift 2;; --include-data) KS="$2"; shift 2;; *) shift;; esac; done',
      'cp "$FAKE_PARTS/$KS.jsonl" "$OUT"',
    ].join('\n'));
    await writeFile(envFile, 'CB_CONNSTR=couchbase://10.0.0.5\nCB_USERNAME=premiumpay_app\nCB_PASSWORD=app-secret\nCB_ADMIN_USERNAME=Administrator\nCB_ADMIN_PASSWORD=admin-secret\nCB_HOST=10.0.0.5\nCB_TLS=false\n');
  });
  after(async () => {
    await rm(envFile, { force: true });
  });
  const sh = (extraEnv: Record<string, string>) => run('bash', ['scripts/export.sh', '--out', path.join(work, 'out')], {
    cwd: TOOLKIT,
    env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, CB_PROFILE: profile, FAKE_LOG: path.join(work, 'log'), FAKE_PARTS: path.join(work, 'parts'), ...extraEnv },
  });

  it('indexes, one cbexport per keyspace (password via env), concatenation, then export-extras and totals', async (t) => {
    if (!existsSync('/bin/bash')) return t.skip('no bash');
    const r = await sh({});
    const log = (await readFile(path.join(work, 'log'), 'utf8')).trim().split('\n');
    const cbx = log.filter((l) => l.startsWith('cbexport'));
    assert.deepEqual(cbx.map((l) => /--include-data (\S+)/.exec(l)![1]), EXPORT_KEYSPACES);
    for (const l of cbx) {
      assert.match(l, /json -c couchbase:\/\/10\.0\.0\.5 -u Administrator -b premiumpay -f lines -o \S+ --include-key _cbkey --scope-field _scope --collection-field _collection/);
      assert.doesNotMatch(l, /secret/);
    }
    assert.equal(log.filter((l) => l.startsWith('curl')).length, 5, 'five migration-support statements');
    const out = path.join(work, 'out');
    assert.equal(await readFile(path.join(out, 'export', 'premiumpay.jsonl'), 'utf8'), await readFile(path.join(exp, 'export', 'premiumpay.jsonl'), 'utf8'));
    assert.deepEqual(log.filter((l) => l.startsWith('npm')), [`npm run --silent export:extras -- --dir ${out}`, `npm run --silent totals -- --dir ${out}`]);
    assert.match(r.stdout, /sg\.payments\s+\d+ documents/);
  });

  it('TLS without a CA certificate stops before exporting anything', async () => {
    await rm(path.join(work, 'log'), { force: true });
    // cb-env.sh sources the profile over the environment, so TLS is switched on in the profile.
    await writeFile(envFile, (await readFile(envFile, 'utf8')).replace('CB_TLS=false', 'CB_TLS=true'));
    const e = await sh({}).then(() => null, (x) => x);
    assert.ok(e, 'export.sh must fail');
    assert.match(String(e.stdout), /set CB_CACERT/);
    assert.ok(!existsSync(path.join(work, 'log')), 'nothing was called');
  });
});

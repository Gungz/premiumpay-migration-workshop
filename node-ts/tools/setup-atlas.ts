import { readFileSync } from 'node:fs';
import { arg, asset, flag, loadProfile } from './lib/env.ts';
import { atlasPlan } from './lib/atlasPlan.ts';

/*
 * npm run setup:atlas [-- --dry-run]
 * Applies atlas-assets/ to premiumpay_sg and premiumpay_id: collections + $jsonSchema
 * validators (collMod when they exist), indexes.json, and the Atlas Search indexes.
 * Idempotent. Atlas Search index builds are asynchronous (check status in the Atlas UI).
 */
const env = loadProfile(arg('profile', 'atlas')!);
const plan = atlasPlan((rel) => JSON.parse(readFileSync(asset(rel), 'utf8')), env.MONGODB_DB_PREFIX ?? 'premiumpay_');
if (flag('dry-run')) {
  for (const op of plan) console.log(JSON.stringify(op));
  process.exit(0);
}
const { MongoClient } = await import('mongodb' as string);
const client = new MongoClient(env.MONGODB_URI, { appName: 'premiumpay-setup' });
await client.connect();
try {
  for (const op of plan) {
    const db = client.db(op.db);
    if (op.kind === 'collection') {
      const exists = (await db.listCollections({ name: op.collection }).toArray()).length > 0;
      if (!exists) await db.createCollection(op.collection, op.validator ? { validator: op.validator, validationLevel: 'strict', validationAction: 'error' } : {});
      else if (op.validator) await db.command({ collMod: op.collection, validator: op.validator, validationLevel: 'strict', validationAction: 'error' });
      console.log(`${op.db}.${op.collection}: ${exists ? 'exists' : 'created'}${op.validator ? ' + validator' : ''}`);
    } else if (op.kind === 'index') {
      await db.collection(op.collection).createIndex(op.key, op.options);
      console.log(`${op.db}.${op.collection}: index ${op.options.name}`);
    } else {
      const existing = await db.collection(op.collection).listSearchIndexes(op.name).toArray();
      if (existing.length) await db.collection(op.collection).updateSearchIndex(op.name, op.definition);
      else await db.collection(op.collection).createSearchIndex({ name: op.name, definition: op.definition });
      console.log(`${op.db}.${op.collection}: search index ${op.name} ${existing.length ? 'updated' : 'created'}`);
    }
  }
} finally {
  await client.close();
}

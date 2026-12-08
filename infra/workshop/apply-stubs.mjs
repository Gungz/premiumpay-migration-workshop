#!/usr/bin/env node
/*
 * Applies a directory of .stub files to the working tree (used by create-branches.sh).
 * Format, in any order, any number per file:
 *   === FILE: <path>      followed by one or more === FROM / === TO pairs.
 *                         FROM must match the current file content exactly once,
 *                         otherwise the script aborts loudly: a drifted repo must
 *                         never get a silently broken start branch.
 *   === DELETE: <path>
 *   === CREATE: <path>    content until the next marker is the new file body.
 */
import { readFileSync, writeFileSync, rmSync, mkdirSync, readdirSync } from 'node:fs';
import { join, dirname } from 'node:path';

const dir = process.argv[2];
if (!dir) {
  console.error('usage: node apply-stubs.mjs <stubs-dir>');
  process.exit(1);
}
for (const f of readdirSync(dir).filter((n) => n.endsWith('.stub')).sort()) {
  const lines = readFileSync(join(dir, f), 'utf8').split('\n');
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (line.startsWith('=== DELETE: ')) {
      const p = line.slice('=== DELETE: '.length).trim();
      rmSync(p);
      console.log(`  deleted ${p}`);
      i++;
    } else if (line.startsWith('=== CREATE: ')) {
      const p = line.slice('=== CREATE: '.length).trim();
      const body = [];
      i++;
      while (i < lines.length && !lines[i].startsWith('=== ')) body.push(lines[i++]);
      mkdirSync(dirname(p), { recursive: true });
      writeFileSync(p, `${body.join('\n')}\n`);
      console.log(`  created ${p}`);
    } else if (line.startsWith('=== FILE: ')) {
      const p = line.slice('=== FILE: '.length).trim();
      let body = readFileSync(p, 'utf8');
      i++;
      while (i < lines.length && lines[i].trim() === '=== FROM') {
        const from = [];
        i++;
        while (i < lines.length && lines[i].trim() !== '=== TO') from.push(lines[i++]);
        i++;
        const to = [];
        while (i < lines.length && !lines[i].startsWith('=== ')) to.push(lines[i++]);
        const fromText = from.join('\n');
        const n = body.split(fromText).length - 1;
        if (n !== 1) {
          console.error(`${f}: anchor in ${p} found ${n} times (expected exactly 1). Repo has drifted from the branch base:\n${fromText.slice(0, 300)}`);
          process.exit(1);
        }
        body = body.replace(fromText, to.join('\n'));
      }
      writeFileSync(p, body);
      console.log(`  patched ${p}`);
    } else {
      i++;
    }
  }
}

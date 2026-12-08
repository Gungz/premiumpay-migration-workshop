import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

/*
 * The Couchbase adapter runs the exact SQL++ files the labs show (couchbase-assets/queries),
 * so attendees migrate the queries they read, not a hidden copy.
 */
const QUERY_DIR = fileURLToPath(new URL('../../../../couchbase-assets/queries/', import.meta.url));

/** Removes `--` comments outside string literals and the trailing semicolon. */
export function stripSqlComments(sql: string): string {
  let out = '';
  let quote: string | null = null;
  for (let i = 0; i < sql.length; i++) {
    const ch = sql[i];
    if (quote) {
      out += ch;
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      quote = ch;
      out += ch;
      continue;
    }
    if (ch === '-' && sql[i + 1] === '-') {
      while (i < sql.length && sql[i] !== '\n') i++;
      out += '\n';
      continue;
    }
    out += ch;
  }
  return out.trim().replace(/;\s*$/, '');
}

const cache = new Map<string, string>();
export function sqlFile(name: 'policy360' | 'aging' | 'collections' | 'recon-candidates'): string {
  let s = cache.get(name);
  if (!s) {
    s = stripSqlComments(readFileSync(`${QUERY_DIR}${name}.sql`, 'utf8'));
    cache.set(name, s);
  }
  return s;
}

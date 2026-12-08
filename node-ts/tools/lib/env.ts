import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

export const REPO = fileURLToPath(new URL('../../../', import.meta.url));
export const asset = (rel: string) => `${REPO}${rel}`;

/** Parses KEY=value lines (inline `# comments` allowed), like the shell scripts' `source`. */
export function parseEnvFile(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.replace(/\s+#.*$/, '').trim();
    if (!line || line.startsWith('#')) continue;
    const m = /^([A-Z0-9_]+)=(.*)$/.exec(line);
    if (m) out[m[1]] = m[2].replace(/^["']|["']$/g, '');
  }
  return out;
}

/** process.env wins over infra/env/<profile>.env, so CI can override single values. */
export function loadProfile(profile: string): Record<string, string> {
  const file = asset(`infra/env/${profile}.env`);
  if (!existsSync(file)) throw new Error(`missing ${file}: copy infra/env/${profile}.env.example and fill it in`);
  return { ...parseEnvFile(readFileSync(file, 'utf8')), ...(process.env as Record<string, string>), CB_PROFILE: profile };
}

export function arg(name: string, fallback?: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  if (i >= 0 && process.argv[i + 1] && !process.argv[i + 1].startsWith('--')) return process.argv[i + 1];
  const eq = process.argv.find((a) => a.startsWith(`--${name}=`));
  return eq ? eq.split('=').slice(1).join('=') : fallback;
}
export const flag = (name: string) => process.argv.includes(`--${name}`);

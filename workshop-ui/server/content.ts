import { existsSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { type CodeSnippet, parseFrontMatter, renderSlide, type Slide, splitSlides } from './markdown.ts';

/*
 * Loads content/*.md (one file per agenda row, ordered by file name) and renders each into slides.
 * The front matter is the agenda: id, start, end, title, type (as printed in the plan), kind.
 * ```code fences are resolved against the repository here, so a renamed function or a moved
 * file breaks `npm test` instead of a slide in front of the customer.
 */
export const UI_ROOT = fileURLToPath(new URL('..', import.meta.url));
export const REPO = path.resolve(UI_ROOT, '..');
export const CONTENT_DIR = path.join(UI_ROOT, 'content');

export type Kind = 'session' | 'lab' | 'break' | 'demo' | 'discussion';

export interface SessionMeta {
  id: string;
  file: string;
  start: string;
  end: string;
  title: string;
  /** As printed in the agenda: "Slides", "Hands-on", "Slides + demo", ... */
  type: string;
  kind: Kind;
  summary: string;
}

export interface Session extends SessionMeta {
  slides: Slide[];
  tasks: number;
  panels: string[];
}

const LANG: Record<string, string> = {
  '.ts': 'ts', '.js': 'js', '.sql': 'sql', '.json': 'json', '.sh': 'bash', '.yml': 'yaml', '.yaml': 'yaml',
  '.md': 'md', '.properties': 'ini', '.env': 'ini', '.example': 'ini', '': 'text',
};
const MAX_LINES = 140;

/** ```code file=... [from="text"] [to="exact line" | lines=N] [title="..."] */
export function resolveCode(attrs: Record<string, string>): CodeSnippet {
  const file = attrs.file;
  if (!file) throw new Error('```code needs file=<repo path>');
  const abs = path.resolve(REPO, file);
  if (!abs.startsWith(REPO + path.sep)) throw new Error(`${file} is outside the repository`);
  if (!existsSync(abs)) throw new Error(`${file} does not exist`);
  const all = readFileSync(abs, 'utf8').replace(/\r\n/g, '\n').split('\n');
  let start = 0;
  if (attrs.from) {
    start = all.findIndex((l) => l.includes(attrs.from));
    if (start < 0) throw new Error(`${file}: anchor from="${attrs.from}" not found`);
  }
  let end = all.length - 1;
  if (attrs.to) {
    const k = all.findIndex((l, n) => n > start && l.trimEnd() === attrs.to);
    if (k < 0) throw new Error(`${file}: end line to="${attrs.to}" not found after "${attrs.from ?? 'start'}"`);
    end = k;
  } else if (attrs.lines) end = Math.min(all.length - 1, start + Number(attrs.lines) - 1);
  while (end > start && !all[end].trim()) end--;
  if (end - start + 1 > MAX_LINES) throw new Error(`${file}: snippet of ${end - start + 1} lines is longer than ${MAX_LINES}; narrow it with from/to`);
  const lines = all.slice(start, end + 1);
  const ind = Math.min(...lines.filter((l) => l.trim()).map((l) => /^ */.exec(l)![0].length));
  const code = lines.map((l) => l.slice(Number.isFinite(ind) ? ind : 0)).join('\n');
  const ext = path.extname(file);
  const where = `\`${file}\`${attrs.from || attrs.to || attrs.lines ? ` L${start + 1}–${end + 1}` : ''}`;
  return { code, lang: attrs.lang ?? LANG[ext] ?? 'text', caption: attrs.title ? `**${attrs.title}** · ${where}` : where };
}

function metaOf(file: string, raw: Record<string, string>): SessionMeta {
  for (const k of ['id', 'start', 'end', 'title', 'kind']) if (!raw[k]) throw new Error(`${file}: front matter needs ${k}`);
  if (!raw.type && raw.kind !== 'break') throw new Error(`${file}: front matter needs type`);
  if (!['session', 'lab', 'break', 'demo', 'discussion'].includes(raw.kind)) throw new Error(`${file}: unknown kind ${raw.kind}`);
  if (!/^\d\d:\d\d$/.test(raw.start) || !/^\d\d:\d\d$/.test(raw.end)) throw new Error(`${file}: start/end must be HH:MM`);
  return { id: raw.id, file, start: raw.start, end: raw.end, title: raw.title, type: raw.type ?? '', kind: raw.kind as Kind, summary: raw.summary ?? '' };
}

export function renderSession(file: string, src: string): Session {
  const { meta, body } = parseFrontMatter(src);
  const m = metaOf(file, meta);
  const carry = { tasks: 0, panels: [] as string[] };
  const slides = splitSlides(body).map((s, i) => {
    try {
      return renderSlide(s, { code: resolveCode, taskPrefix: m.id }, carry);
    } catch (e) {
      throw new Error(`${file} slide ${i + 1}: ${(e as Error).message}`);
    }
  });
  return { ...m, slides, tasks: carry.tasks, panels: [...new Set(carry.panels)] };
}

export function contentFiles(dir = CONTENT_DIR): string[] {
  return readdirSync(dir).filter((f) => /^\d\d-.*\.md$/.test(f)).sort();
}

export function loadAgenda(dir = CONTENT_DIR): SessionMeta[] {
  return contentFiles(dir).map((f) => metaOf(f, parseFrontMatter(readFileSync(path.join(dir, f), 'utf8')).meta));
}

export function loadSession(id: string, dir = CONTENT_DIR): Session | null {
  const meta = loadAgenda(dir).find((s) => s.id === id);
  return meta ? renderSession(meta.file, readFileSync(path.join(dir, meta.file), 'utf8')) : null;
}

export function loadAll(dir = CONTENT_DIR): Session[] {
  return contentFiles(dir).map((f) => renderSession(f, readFileSync(path.join(dir, f), 'utf8')));
}

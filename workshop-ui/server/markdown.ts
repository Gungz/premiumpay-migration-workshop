/*
 * The workshop's Markdown dialect, rendered on the server so content tests can check it.
 * One file per agenda session (content/*.md) feeds two views: presenter slides and the
 * attendee guide. Plain CommonMark-ish Markdown plus a few workshop extensions:
 *
 *   ---                          (a line on its own) starts a new slide
 *   <!-- class: title -->        CSS class for the current slide
 *   <!-- eyebrow: text -->       small label above a heading
 *   :::notes ... :::             speaker notes (presenter console only, never in the slide)
 *   :::guide-only / :::slides-only   content for one view only
 *   :::option-a / :::option-b    Capella (A) / Enterprise Edition (B) call-outs
 *   :::tip|info|warn|checkpoint [title]   call-outs
 *   :::compare + :::col          side-by-side columns
 *   :::live <panel> [k=v ...]    an interactive panel (public/panels.js); the inner Markdown is the fallback
 *   ```code file=<repo path> from="<text>" to="<line>" | lines=N title="..."
 *                                a snippet read from the repository at render time, so slides cannot drift
 *                                from the code (content.test.ts fails if an anchor disappears)
 *   - [ ] task                   a checkbox the attendee view remembers
 * Raw HTML is escaped (content is text, not markup).
 */
export interface CodeSnippet {
  code: string;
  lang: string;
  caption: string;
}

export interface RenderOptions {
  /** Resolves ```code fences. */
  code?: (attrs: Record<string, string>) => CodeSnippet;
  /** Prefix for task checkbox ids (session id). */
  taskPrefix?: string;
}

export interface Slide {
  html: string;
  /** Speaker notes (HTML). */
  notes: string;
  title: string;
  cls: string;
}

interface State {
  opts: RenderOptions;
  notes: string[];
  title: string;
  cls: string;
  tasks: number;
  panels: string[];
}

const CALLOUTS: Record<string, string> = {
  tip: 'Tip',
  info: 'Note',
  warn: 'Watch out',
  checkpoint: 'Checkpoint',
  'option-a': 'Option A · Capella',
  'option-b': 'Option B · Enterprise Edition 8.0',
  answer: 'Answer key',
};
const CONTAINERS = new Set([...Object.keys(CALLOUTS), 'notes', 'guide-only', 'slides-only', 'compare', 'col', 'live', 'image']);

export const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
export const slug = (s: string) => s.toLowerCase().replace(/<[^>]+>/g, '').replace(/&[a-z]+;/g, '').replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');

/** key=value, key="quoted value" or key='quoted' pairs; bare words become { word: 'true' }. */
export function parseAttrs(s: string): Record<string, string> {
  const out: Record<string, string> = {};
  const re = /([A-Za-z][\w-]*)(?:=(?:"([^"]*)"|'([^']*)'|(\S+)))?/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(s))) out[m[1]] = m[2] ?? m[3] ?? m[4] ?? 'true';
  return out;
}

export function parseFrontMatter(src: string): { meta: Record<string, string>; body: string } {
  const text = src.replace(/\r\n/g, '\n');
  const m = /^---\n([\s\S]*?)\n---\n?/.exec(text);
  if (!m) return { meta: {}, body: text };
  const meta: Record<string, string> = {};
  for (const line of m[1].split('\n')) {
    const kv = /^([A-Za-z][\w-]*):\s*(.*)$/.exec(line.trim());
    if (kv) meta[kv[1]] = kv[2].replace(/^["']|["']$/g, '');
  }
  return { meta, body: text.slice(m[0].length) };
}

const FENCE = /^(\s*)(`{3,}|~{3,})(.*)$/;

/** Splits on `---` lines outside code fences. */
export function splitSlides(body: string): string[] {
  const out: string[] = [];
  let cur: string[] = [];
  let fence: string | null = null;
  for (const line of body.split('\n')) {
    const f = FENCE.exec(line);
    if (f && (fence === null || (f[2][0] === fence[0] && f[2].length >= fence.length && !f[3].trim()))) fence = fence === null ? f[2] : null;
    if (fence === null && line.trim() === '---' && !f) {
      out.push(cur.join('\n'));
      cur = [];
      continue;
    }
    cur.push(line);
  }
  out.push(cur.join('\n'));
  return out.filter((s) => s.trim());
}

// ---- inline ------------------------------------------------------------------

export function inline(text: string): string {
  const codes: string[] = [];
  let s = text.replace(/(`+)([\s\S]*?[^`])\1(?!`)/g, (_, _t, c: string) => {
    codes.push(`<code>${esc(c.trim() === '' ? c : c.replace(/^ (.*) $/, '$1'))}</code>`);
    return `\u0000${codes.length - 1}\u0000`;
  });
  s = esc(s);
  s = s.replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, (_, t: string, url: string) => {
    const ext = /^https?:/.test(url);
    return `<a href="${url}"${ext ? ' target="_blank" rel="noopener"' : ''}>${t}</a>`;
  });
  s = s.replace(/\[\[([^\]]+)\]\]/g, '<kbd>$1</kbd>');
  s = s.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
  s = s.replace(/(^|[^\w*])\*([^*\s][^*]*?)\*(?![\w*])/g, '$1<em>$2</em>');
  s = s.replace(/(^|[^\w])_([^_\s][^_]*?)_(?![\w])/g, '$1<em>$2</em>');
  s = s.replace(/~~([^~]+)~~/g, '<del>$1</del>');
  s = s.replace(/\\\n/g, '<br>');
  return s.replace(/\u0000(\d+)\u0000/g, (_, i: string) => codes[Number(i)]);
}

// ---- blocks ------------------------------------------------------------------

const indentOf = (l: string) => /^ */.exec(l)![0].length;
const LIST_ITEM = /^( *)([-*+]|\d+[.)])\s+(.*)$/;
const isTableSep = (l: string | undefined) => !!l && /^\s*\|?\s*:?-+:?\s*(\|\s*:?-+:?\s*)*\|?\s*$/.test(l) && l.includes('|');

function dedent(lines: string[]): string[] {
  const n = Math.min(...lines.filter((l) => l.trim()).map(indentOf));
  return Number.isFinite(n) && n > 0 ? lines.map((l) => l.slice(Math.min(n, indentOf(l)))) : lines;
}

function startsBlock(line: string, next: string | undefined): boolean {
  return FENCE.test(line) || /^:::/.test(line) || /^#{1,4}\s/.test(line) || LIST_ITEM.test(line) || /^\s*>/.test(line) || (/^\s*\|/.test(line) && isTableSep(next)) || /^<!--/.test(line.trim());
}

function splitRow(l: string): string[] {
  const cells: string[] = [];
  let cur = '';
  let inCode = false;
  const s = l.trim().replace(/^\|/, '').replace(/\|$/, '');
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (c === '`') inCode = !inCode;
    if (c === '\\' && s[i + 1] === '|') {
      cur += '|';
      i++;
      continue;
    }
    if (c === '|' && !inCode) {
      cells.push(cur.trim());
      cur = '';
      continue;
    }
    cur += c;
  }
  cells.push(cur.trim());
  return cells;
}

function codeBlock(info: string, body: string[], st: State): string {
  const m = /^(\S*)\s*([\s\S]*)$/.exec(info.trim())!;
  const lang = m[1];
  const attrs = parseAttrs(m[2]); // raw text: quoted values keep their spaces (to="  }")
  if (lang === 'code') {
    if (!st.opts.code) throw new Error('```code needs a code resolver');
    const s = st.opts.code(attrs);
    return `<figure class="code" data-lang="${esc(s.lang)}"><figcaption>${inline(s.caption)}</figcaption><pre><code class="lang-${esc(s.lang)}">${esc(s.code)}</code></pre></figure>`;
  }
  const caption = attrs.title ? `<figcaption>${inline(attrs.title)}</figcaption>` : '';
  return `<figure class="code" data-lang="${esc(lang || 'text')}">${caption}<pre><code class="lang-${esc(lang || 'text')}">${esc(dedent(body).join('\n'))}</code></pre></figure>`;
}

function renderList(lines: string[], st: State): string {
  const first = LIST_ITEM.exec(lines[0])!;
  const base = first[1].length;
  const ordered = /\d/.test(first[2]);
  const items: string[][] = [];
  for (const l of lines) {
    const m = LIST_ITEM.exec(l);
    if (m && m[1].length === base) items.push([l]);
    else items[items.length - 1].push(l);
  }
  const start = ordered ? Number.parseInt(first[2], 10) : 1;
  const out = items.map((it) => {
    const m = LIST_ITEM.exec(it[0])!;
    const contentIndent = m[1].length + m[2].length + 1;
    let text = m[3];
    let task = '';
    const t = /^\[( |x|X)\]\s+(.*)$/.exec(text);
    if (t) {
      st.tasks++;
      task = `<input type="checkbox" class="task" data-task="${esc(`${st.opts.taskPrefix ?? 'task'}:${st.tasks}`)}"${t[1] === ' ' ? '' : ' checked'}> `;
      text = t[2];
    }
    const rest = it.slice(1).map((l) => (indentOf(l) >= contentIndent ? l.slice(contentIndent) : l.trimStart()));
    while (rest.length && !rest[rest.length - 1].trim()) rest.pop();
    // Continuation lines of the first paragraph (no blank line, not a block) join the text.
    while (rest.length && rest[0].trim() && !startsBlock(rest[0], rest[1])) text += `\n${rest.shift()}`;
    const inner = rest.length ? renderBlocks(rest, st) : '';
    return `<li${task ? ' class="task-item"' : ''}>${task}${inline(text.trim())}${inner}</li>`;
  });
  return ordered ? `<ol${start !== 1 ? ` start="${start}"` : ''}>${out.join('')}</ol>` : `<ul>${out.join('')}</ul>`;
}

function container(name: string, args: string, inner: string[], st: State): string {
  if (!CONTAINERS.has(name)) throw new Error(`unknown container :::${name}`);
  if (name === 'notes') {
    st.notes.push(renderBlocks(inner, st));
    return '';
  }
  if (name === 'live') {
    const [panel, ...rest] = args.trim().split(/\s+/);
    if (!panel) throw new Error(':::live needs a panel name');
    st.panels.push(panel);
    const a = parseAttrs(rest.join(' '));
    return `<div class="live" data-panel="${esc(panel)}" data-args="${esc(JSON.stringify(a))}"><div class="live-fallback">${renderBlocks(inner, st)}</div></div>`;
  }
  if (name === 'image') {
    // :::image <name-in-public> [qr] [title="…"] — serves public/<name>.svg; inner markdown is the caption.
    const [img, ...rest] = args.trim().split(/\s+/);
    if (!img) throw new Error(':::image needs a file name from public/');
    if (!/^[\w.-]+$/.test(img)) throw new Error(`:::image: invalid file name ${img}`);
    const a = parseAttrs(rest.join(' '));
    const caption = inner.length ? renderBlocks(inner, st) : '';
    const cls = a.qr ? ' diagram-qr' : '';
    return `<figure class="diagram${cls}"><img src="/${esc(img)}.svg" alt="${esc(a.title ?? img)}">${a.title ? `<figcaption>${inline(a.title)}</figcaption>` : ''}${caption}</figure>`;
  }
  const body = renderBlocks(inner, st);
  if (name === 'compare') return `<div class="compare">${body}</div>`;
  if (name === 'col') return `<div class="col">${args.trim() ? `<div class="col-title">${inline(args.trim())}</div>` : ''}${body}</div>`;
  if (name === 'guide-only' || name === 'slides-only') return `<div class="${name}">${body}</div>`;
  const title = args.trim() || CALLOUTS[name];
  const opt = name.startsWith('option-') ? ` data-option="${name.slice(-1)}"` : '';
  return `<aside class="callout ${name}"${opt}><div class="callout-title">${inline(title)}</div>${body}</aside>`;
}

export function renderBlocks(lines: string[], st: State): string {
  const out: string[] = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (!line.trim()) {
      i++;
      continue;
    }
    const f = FENCE.exec(line);
    if (f) {
      const fence = f[2];
      const body: string[] = [];
      i++;
      while (i < lines.length) {
        const c = FENCE.exec(lines[i]);
        if (c && c[2][0] === fence[0] && c[2].length >= fence.length && !c[3].trim()) break;
        body.push(lines[i]);
        i++;
      }
      if (i >= lines.length) throw new Error(`unclosed code fence: ${line.trim()}`);
      i++;
      out.push(codeBlock(f[3], body, st));
      continue;
    }
    const c = /^:::\s*([a-z][\w-]*)(.*)$/.exec(line.trim());
    if (c) {
      let depth = 1;
      const inner: string[] = [];
      let fence: string | null = null;
      i++;
      for (; i < lines.length; i++) {
        const l = lines[i];
        const ff = FENCE.exec(l);
        if (ff && (fence === null || (ff[2][0] === fence[0] && !ff[3].trim()))) fence = fence === null ? ff[2] : null;
        if (fence === null && /^:::\s*[a-z]/.test(l.trim())) depth++;
        if (fence === null && /^:::\s*$/.test(l.trim())) {
          depth--;
          if (depth === 0) break;
        }
        inner.push(l);
      }
      if (depth !== 0) throw new Error(`unclosed :::${c[1]}`);
      i++;
      out.push(container(c[1], c[2], dedent(inner), st));
      continue;
    }
    const cm = /^<!--\s*(.*?)\s*-->$/.exec(line.trim());
    if (cm) {
      const cls = /^class:\s*(.+)$/.exec(cm[1]);
      if (cls) st.cls = `${st.cls} ${cls[1]}`.trim();
      const eb = /^eyebrow:\s*(.+)$/.exec(cm[1]);
      if (eb) out.push(`<div class="eyebrow">${inline(eb[1])}</div>`);
      i++;
      continue;
    }
    const h = /^(#{1,4})\s+(.*)$/.exec(line);
    if (h) {
      const level = h[1].length;
      const html = inline(h[2].trim());
      if (!st.title && level <= 2) st.title = h[2].replace(/`/g, '').replace(/\*\*/g, '').trim();
      out.push(`<h${level} id="${slug(html)}">${html}</h${level}>`);
      i++;
      continue;
    }
    if (/^\s*\|/.test(line) && isTableSep(lines[i + 1])) {
      const head = splitRow(line);
      const align = splitRow(lines[i + 1]).map((a) => (/^:-+:$/.test(a) ? 'center' : /-+:$/.test(a) ? 'right' : ''));
      i += 2;
      const rows: string[][] = [];
      while (i < lines.length && /^\s*\|/.test(lines[i])) rows.push(splitRow(lines[i++]));
      const td = (tag: string, s: string, k: number) => `<${tag}${align[k] ? ` style="text-align:${align[k]}"` : ''}>${inline(s)}</${tag}>`;
      out.push(`<div class="table"><table><thead><tr>${head.map((x, k) => td('th', x, k)).join('')}</tr></thead><tbody>${rows.map((r) => `<tr>${head.map((_, k) => td('td', r[k] ?? '', k)).join('')}</tr>`).join('')}</tbody></table></div>`);
      continue;
    }
    if (/^\s*>/.test(line)) {
      const q: string[] = [];
      while (i < lines.length && /^\s*>/.test(lines[i])) q.push(lines[i++].replace(/^\s*> ?/, ''));
      out.push(`<blockquote>${renderBlocks(q, st)}</blockquote>`);
      continue;
    }
    const li = LIST_ITEM.exec(line);
    if (li) {
      const base = li[1].length;
      const block: string[] = [line];
      i++;
      while (i < lines.length) {
        const l = lines[i];
        const m = LIST_ITEM.exec(l);
        if (l.trim() === '') {
          // A blank line continues the list only if more of it follows.
          let j = i + 1;
          while (j < lines.length && !lines[j].trim()) j++;
          const n = lines[j];
          const nm = n !== undefined ? LIST_ITEM.exec(n) : null;
          if (n !== undefined && ((nm && nm[1].length === base) || indentOf(n) > base)) {
            block.push(l);
            i++;
            continue;
          }
          break;
        }
        if (m && m[1].length < base) break;
        if (!m && indentOf(l) <= base && startsBlock(l, lines[i + 1])) break;
        block.push(l);
        i++;
      }
      out.push(renderList(block, st));
      continue;
    }
    const para: string[] = [];
    while (i < lines.length && lines[i].trim() && (para.length === 0 || !startsBlock(lines[i], lines[i + 1]))) para.push(lines[i++].trim());
    out.push(`<p>${inline(para.join('\n'))}</p>`);
  }
  return out.join('\n');
}

export function renderSlide(md: string, opts: RenderOptions = {}, carry: { tasks: number; panels: string[] } = { tasks: 0, panels: [] }): Slide {
  const st: State = { opts, notes: [], title: '', cls: '', tasks: carry.tasks, panels: carry.panels };
  const html = renderBlocks(md.replace(/\r\n/g, '\n').split('\n'), st);
  carry.tasks = st.tasks;
  return { html, notes: st.notes.join('\n'), title: st.title, cls: st.cls };
}

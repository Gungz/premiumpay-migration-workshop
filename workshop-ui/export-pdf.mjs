#!/usr/bin/env node
/*
 * npm run pdf  ->  out/pdf/premiumpay-workshop.pdf
 *
 * Renders the WHOLE DAY's slides into one PDF — no Chrome: pdfkit (pure JS) draws a
 * "print deck" from the sessions the workshop UI already renders server-side
 * (server/content.ts loadAll). Slides only; speaker notes are not exported.
 * The architecture diagrams (SVG in public/) are embedded as PNG via macOS qlmanage.
 * For a pixel-perfect copy of the web slides instead, open /print in any browser (Cmd+P).
 */
import { PDFDocument } from 'pdfkit';
import { execFileSync } from 'node:child_process';
import { createWriteStream, existsSync, mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const UI = path.dirname(fileURLToPath(import.meta.url));
const OUT_DIR = process.env.PDF_OUT ?? path.join(UI, '..', 'out', 'pdf');
const OUT_FILE = process.argv[2] ?? path.join(OUT_DIR, 'premiumpay-workshop.pdf');
const W = 1280, H = 720, M = 56;

const FONT_FILES = {
  deck: ['/System/Library/Fonts/Supplemental/Arial.ttf', 'Helvetica'],
  'deck-bold': ['/System/Library/Fonts/Supplemental/Arial Bold.ttf', 'Helvetica-Bold'],
  'deck-italic': ['/System/Library/Fonts/Supplemental/Arial Italic.ttf', 'Helvetica-Oblique'],
  'deck-mono': ['/System/Library/Fonts/Supplemental/Courier New.ttf', 'Courier'],
};
const F = { regular: 'deck', bold: 'deck-bold', italic: 'deck-italic', mono: 'deck-mono' };
const S = { h1: 32, h2: 24, p: 16.5, li: 16.5, th: 13, td: 13, code: 11, caption: 12.5, label: 11 };
const LINE = 1.32;
const BOTTOM = H - 38;

// ---------- minimal HTML parser for the renderer's own markup (whitespace preserved) ----------
const ENTITIES = { '&amp;': '&', '&lt;': '<', '&gt;': '>', '&quot;': '"', '&#39;': "'", '&nbsp;': ' ' };
const unesc = (s) => s.replace(/&(?:amp|lt|gt|quot|#39|nbsp);/g, (e) => ENTITIES[e]);
const VOID = new Set(['br', 'img', 'input', 'hr']);

function parseNodes(html) {
  const root = { tag: '#root', attrs: {}, children: [] };
  const stack = [root];
  const re = /<(\/?)([\w-]+)((?:"[^"]*"|[^>])*?)>/g;
  let m, last = 0;
  const pushText = (t) => {
    if (t) stack[stack.length - 1].children.push({ tag: '#text', attrs: {}, text: unesc(t) });
  };
  while ((m = re.exec(html))) {
    pushText(html.slice(last, m.index));
    last = re.lastIndex;
    const tag = m[2].toLowerCase();
    if (m[1] === '/') {
      for (let i = stack.length - 1; i > 0; i--) if (stack[i].tag === tag) { stack.length = i; break; }
      continue;
    }
    const attrs = {};
    for (const a of m[3].matchAll(/([\w-]+)(?:="([^"]*)"|=(\S*))?/g)) attrs[a[1].toLowerCase()] = a[2] ?? a[3] ?? 'true';
    const node = { tag, attrs, children: [] };
    stack[stack.length - 1].children.push(node);
    if (!VOID.has(tag)) stack.push(node);
  }
  pushText(html.slice(last));
  return root.children;
}

// inline content as styled segments
function segments(nodes, style = {}, out = []) {
  for (const n of nodes) {
    if (n.tag === '#text') { if (n.text) out.push({ text: n.text, ...style }); continue; }
    if (n.tag === 'br') { out.push({ text: '\n', ...style }); continue; }
    const s = { ...style };
    if (n.tag === 'strong' || n.tag === 'b') s.bold = true;
    if (n.tag === 'em' || n.tag === 'i') s.italic = true;
    if (n.tag === 'code' || n.tag === 'kbd') s.mono = true;
    if (n.tag === 'a') s.link = true;
    segments(n.children, s, out);
  }
  return out;
}
const textOf = (nodes) => segments(nodes).map((s) => s.text).join('').replace(/[ \t]+/g, ' ').replace(/[▶◀]/g, (g) => (g === '▶' ? '→' : '←')).trim();
const plainOf = (node) => textOf(node?.children ?? []);
const fontFor = (s) => (s.mono ? F.mono : s.bold ? F.bold : s.italic ? F.italic : F.regular);

// ---------- the deck ----------
export function buildDeck(sessions, outFile) {
  const doc = new PDFDocument({ size: [W, H], margins: { top: 0, bottom: 0, left: 0, right: 0 }, autoFirstPage: false });
  doc.pipe(createWriteStream(outFile));
  for (const [name, [file, builtin]] of Object.entries(FONT_FILES)) doc.registerFont(name, file && existsSync(file) ? file : builtin);

  const contentW = W - 2 * M;
  let y = M;
  let label = '';

  const bottom = () => BOTTOM;
  const newPage = () => {
    doc.addPage({ size: [W, H], margins: { top: 0, bottom: 0, left: 0, right: 0 } });
    y = M;
    if (label) {
      doc.font(F.regular).fontSize(S.label).fillColor('#8a989e').text(label, M, 18, { lineBreak: false });
      doc.moveTo(M, 36).lineTo(W - M, 36).strokeColor('#e1e7ea').lineWidth(1).stroke();
      y = M + 8;
    }
  };
  const ensure = (h) => { if (y + h > bottom()) { newPage(); return true; } return false; };

  // greedy wrap of plain text; returns lines
  function wrapLines(text, width, font, size) {
    doc.font(font).fontSize(size);
    const out = [];
    for (const para of String(text).split('\n')) {
      const words = para.split(/\s+/).filter(Boolean);
      if (!words.length) { out.push(''); continue; }
      let line = '';
      for (const w of words) {
        const tryLine = line ? `${line} ${w}` : w;
        if (doc.widthOfString(tryLine) > width && line) { out.push(line); line = w; }
        else line = tryLine;
      }
      if (line) out.push(line);
    }
    return out;
  }

  // wrap styled inline segments into lines at a width
  function inlineLines(segs, width, size) {
    const tokens = [];
    for (const s of segs) for (const word of s.text.split(/(\s+)/)) if (word) tokens.push({ ...s, word });
    const lines = [];
    let cur = [], w = 0;
    const spaceW = doc.font(F.regular).fontSize(size).widthOfString(' ');
    for (const t of tokens) {
      doc.font(fontFor(t)).fontSize(size);
      if (/^\s+$/.test(t.word)) { if (cur.length) w += spaceW; continue; }
      const tw = doc.widthOfString(t.word);
      if (w + tw > width && cur.length) { lines.push(cur); cur = []; w = 0; }
      cur.push(t);
      w += tw + spaceW;
    }
    if (cur.length) lines.push(cur);
    return lines;
  }

  function drawLine(tokens, x, y, size) {
    let cx = x;
    for (const t of tokens) {
      doc.font(fontFor(t)).fontSize(size).fillColor(t.link ? '#00684a' : '#001e2b');
      doc.text(t.word, cx, y, { lineBreak: false });
      cx += doc.widthOfString(t.word) + doc.widthOfString(' ');
    }
  }

  function richBlock(segs, size = S.p, indent = 0) {
    const lh = size * LINE;
    for (const ln of inlineLines(segs, contentW - indent, size)) {
      ensure(lh + 2);
      drawLine(ln, M + indent, y, size);
      y += lh;
    }
    y += 8;
  }

  function heading(text, size, color) {
    const lines = wrapLines(text, contentW, F.bold, size);
    const lh = size * LINE;
    ensure(lh + 12);
    doc.font(F.bold).fontSize(size).fillColor(color);
    for (const l of lines) { ensure(lh + 2); doc.text(l, M, y, { lineBreak: false }); y += lh; }
    y += 10;
  }

  function codeBlock(text) {
    const lines = text.replace(/\n$/, '').split('\n');
    const size = 10.5, lh = size * 1.35, charW = doc.font(F.mono).fontSize(size).widthOfString('M');
    const fit = Math.max(8, Math.floor((contentW - 24) / charW));
    const wrapped = [];
    for (const line of lines) for (let i = 0; i < Math.max(line.length, 1); i += fit) wrapped.push(line.slice(i, i + fit));
    let remaining = wrapped;
    while (remaining.length) {
      const room = Math.floor((bottom() - y - 20) / lh);
      if (room < 2) { newPage(); continue; }
      const chunk = remaining.slice(0, room);
      remaining = remaining.slice(room);
      const ch = chunk.length * lh + 20;
      doc.roundedRect(M, y, contentW, ch, 6).fill('#f4f7f6');
      doc.font(F.mono).fontSize(size).fillColor('#001e2b');
      chunk.forEach((l, i) => doc.text(l, M + 12, y + 10 + i * lh, { lineBreak: false }));
      y += ch + 10;
    }
  }

  function table(rows) {
    const cols = Math.max(...rows.map((r) => r.length), 0);
    if (!cols) return;
    const widths = new Array(cols).fill(contentW / cols);
    const rowH = (cells, head) => {
      let h = 22;
      cells.forEach((c, i) => {
        const t = textOf(c?.children ?? []);
        h = Math.max(h, doc.font(head ? F.bold : F.regular).heightOfString(t || ' ', { width: widths[i] - 12, fontSize: S.td }) + 12);
      });
      return h;
    };
    const drawRow = (cells, head, repeat) => {
      const h = rowH(cells, head);
      if (y + h > bottom()) {
        newPage();
        if (!head) drawRow(header, true);          // repeat the table header on a new page
        return drawRow(cells, head);
      }
      const y0 = y;
      if (head) doc.rect(M, y0, contentW, h).fill('#eef7f2');
      cells.forEach((c, i) => {
        doc.font(head ? F.bold : F.regular).fontSize(S.td).fillColor(head ? '#00684a' : '#001e2b');
        doc.text(textOf(c?.children ?? []), M + i * widths[i] + 6, y0 + 6, { width: widths[i] - 12, height: h - 8, lineBreak: true, ellipsis: true });
      });
      for (let i = 1; i < cols; i++) { const x = M + i * widths[i]; doc.moveTo(x, y0).lineTo(x, y0 + h).strokeColor('#e1e7ea').lineWidth(0.5).stroke(); }
      doc.moveTo(M, y0 + h).lineTo(W - M, y0 + h).strokeColor('#d4dde1').lineWidth(1).stroke();
      y = y0 + h;
    };
    const header = rows[0];
    rows.forEach((r, i) => drawRow(r, i === 0));
    y += 12;
  }

  function figure(node) {
    const img = node.children.find((c) => c.tag === 'img');
    if (!img) return;
    const src = (img.attrs.src ?? '').replace(/^\//, '');
    const abs = path.join(UI, 'public', src);
    const small = (node.attrs.class ?? '').includes('diagram-qr');
    let png = null;
    if (src.endsWith('.svg') && existsSync(abs)) {
      png = path.join(tmpDir, path.basename(abs) + '.png');
      if (!existsSync(png)) {
        try { execFileSync('qlmanage', ['-t', '-s', '1600', '-o', tmpDir, abs]); } catch { png = null; }
      }
    }
    const caption = node.children.filter((c) => c.tag !== 'img').map((c) => textOf(c.children ?? [])).filter(Boolean).join(' ');
    if (png && existsSync(png)) {
      const w = small ? 180 : 900, h = small ? 180 : 460;
      ensure(h + (caption ? 34 : 12));
      doc.image(png, M + (contentW - w) / 2, y, { fit: [w, h] });
      y += h + 8;
      if (caption) { ensure(28); doc.font(F.italic).fontSize(S.caption).fillColor('#5c6c75').text(caption, M, y, { width: contentW }); y = doc.y + 6; }
    } else {
      ensure(30);
      doc.font(F.italic).fontSize(S.caption).fillColor('#5c6c75').text(`[diagram: ${src}]`, M, y, { width: contentW });
      y += 20;
    }
  }

  function drawNode(node) {
    const kids = node.children ?? [];
    switch (node.tag) {
      case '#text': return;
      case 'h1': heading(textOf(kids), S.h1, '#00684a'); return;
      case 'h2': heading(textOf(kids), S.h2, '#001e2b'); return;
      case 'p': { const segs = segments(kids); if (segss(segs)) richBlock(segs, S.p); return; }
      case 'ul': case 'ol': {
        let n = 0;
        const items = kids.filter((k) => k.tag === 'li').map((li) => {
          const segs = segments(li.children);
          return { li, segs, h: inlineLines(segs, contentW - 30, S.li).length * (S.li * LINE) + 4 };
        }).filter((x) => segss(x.segs));
        // widow control: if the whole list fits on one page, keep it together
        const total = items.reduce((a, x) => a + x.h, 0) + 8;
        if (total <= bottom() - M - 8) ensure(total + 4);
        for (const { li, segs } of items) {
          const isTask = (li.attrs.class ?? '').includes('task-item');
          const checked = li.children.some((c) => c.tag === 'input' && c.attrs.checked !== undefined);
          const bullet = node.tag === 'ol' ? `${++n}.` : isTask ? (checked ? '[x]' : '[ ]') : '•';
          const segs = segments(li.children);
          if (!segss(segs)) continue;
          const lines = inlineLines(segs, contentW - 30, S.li);
          lines.forEach((ln, i) => {
            ensure(S.li * LINE);
            if (i === 0) { doc.font(F.regular).fontSize(S.li).fillColor('#00684a').text(bullet, M, y, { lineBreak: false }); }
            drawLine(ln, M + 26, y, S.li);
            y += S.li * LINE;
          });
          y += 4;
        }
        y += 8;
        return;
      }
      case 'table': {
        const rows = kids.filter((k) => k.tag === 'tr').map((tr) => tr.children.filter((c) => c.tag === 'td' || c.tag === 'th'));
        for (const part of kids.filter((k) => k.tag === 'thead' || k.tag === 'tbody'))
          for (const tr of part.children.filter((k) => k.tag === 'tr')) rows.push(tr.children.filter((c) => c.tag === 'td' || c.tag === 'th'));
        table(rows);
        return;
      }
      case 'pre': codeBlock(textOf(kids)); return;
      case 'figure': {
        const cls = node.attrs.class ?? '';
        if (cls.includes('code')) {
          const pre = node.children.find((c) => c.tag === 'pre');
          if (pre) codeBlock(textOf(pre.children));
          const cap = node.children.find((c) => c.tag === 'figcaption');
          if (cap) { ensure(24); doc.font(F.italic).fontSize(S.caption).fillColor('#5c6c75').text(textOf(cap.children), M, y, { width: contentW }); y = doc.y + 8; }
          return;
        }
        if (cls.includes('diagram')) { figure(node); return; }
        for (const c of kids) drawNode(c);
        return;
      }
      case 'aside': {
        const cls = node.attrs.class ?? '';
        const kind = ['warn', 'answer', 'checkpoint'].find((k) => cls.includes(k)) ?? (cls.includes('option-a') ? 'option-a' : cls.includes('option-b') ? 'option-b' : 'info');
        const color = kind === 'warn' ? '#b4451f' : kind === 'answer' || kind === 'checkpoint' ? '#00684a' : '#5c6c75';
        const titleNode = kids.find((c) => c.tag === 'div' && (c.attrs.class ?? '').includes('callout-title'));
        ensure(48);
        const y0 = y;
        doc.font(F.bold).fontSize(14).fillColor(color).text(titleNode ? textOf(titleNode.children) : kind.toUpperCase(), M + 16, y, { width: contentW - 32 });
        y = doc.y + 4;
        for (const b of kids.filter((c) => c !== titleNode)) drawNode(b);
        doc.rect(M, y0 - 4, 3, Math.min(y - y0 + 10, bottom() - y0 + 4)).fill(color);
        y += 10;
        return;
      }
      case 'div': {
        const cls = node.attrs.class ?? '';
        if (cls.includes('compare')) { for (const c of kids) drawNode(c); return; }
        if (cls.includes('col')) {
          const t = kids.find((c) => c.tag === 'div' && (c.attrs.class ?? '').includes('col-title'));
          if (t) { ensure(32); doc.font(F.bold).fontSize(15).fillColor('#00684a').text(textOf(t.children), M, y, { width: contentW }); y = doc.y + 6; }
          for (const c of kids.filter((x) => x !== t)) drawNode(c);
          return;
        }
        if (cls.includes('live')) { const fb = kids.find((c) => (c.attrs.class ?? '').includes('live-fallback')); if (fb) for (const c of fb.children) drawNode(c); return; }
        for (const c of kids) drawNode(c);
        return;
      }
      default: for (const c of kids) drawNode(c);
    }
  }
  const segss = (segs) => segs.some((s) => s.text.trim());

  for (const s of sessions) {
    s.slides.forEach((sl, i) => {
      label = `${s.id} · slide ${i + 1}`;
      newPage();
      try {
        for (const n of parseNodes(sl.html)) drawNode(n);
      } catch (e) {
        throw new Error(`export failed in ${s.id} slide ${i + 1}: ${e.message}`, { cause: e });
      }
    });
  }
  doc.end();
}

// ---------- main ----------
const { loadAll } = await import('./server/content.ts');
mkdirSync(OUT_DIR, { recursive: true });
const tmpDir = mkdtempSync(path.join(tmpdir(), 'pp-pdf-'));
buildDeck(loadAll(), OUT_FILE, tmpDir);
console.log(`wrote ${OUT_FILE}`);
rmSync(tmpDir, { recursive: true, force: true });

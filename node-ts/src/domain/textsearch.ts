/*
 * Tiny fuzzy matcher used ONLY by the in-memory reference backend so the contract
 * tests can run without Couchbase FTS or Atlas Search. Semantics are deliberately
 * close to both engines: standard-analyzer style tokens, fuzziness = max edit distance
 * (1 for terms of 4+ characters, 0 for shorter ones).
 */
export function tokenize(s: string | null | undefined): string[] {
  return (s ?? '')
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
}

export function editDistance(a: string, b: string, max = 2): number {
  if (Math.abs(a.length - b.length) > max) return max + 1;
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    let rowMin = i;
    for (let j = 1; j <= b.length; j++) {
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
      rowMin = Math.min(rowMin, cur[j]);
    }
    if (rowMin > max) return max + 1;
    prev = cur;
  }
  return prev[b.length];
}

export function fuzzinessFor(term: string): number {
  return term.length >= 4 ? 1 : 0;
}

/** Score: +2 per exact term, +1 per fuzzy term; 0 if any query term is unmatched (AND semantics). */
export function fuzzyScore(query: string, text: string): { score: number; matched: string[] } {
  const q = tokenize(query);
  const t = tokenize(text);
  if (q.length === 0) return { score: 0, matched: [] };
  let score = 0;
  const matched: string[] = [];
  for (const term of q) {
    if (t.includes(term)) {
      score += 2;
      matched.push(term);
      continue;
    }
    const f = fuzzinessFor(term);
    const near = f > 0 ? t.find((w) => editDistance(term, w, f) <= f || (w.startsWith(term) && term.length >= 4)) : undefined;
    if (!near) return { score: 0, matched: [] };
    score += 1;
    matched.push(near);
  }
  return { score, matched };
}

export function highlight(text: string, words: string[], maxFragments = 2): string[] {
  const out: string[] = [];
  for (const w of new Set(words)) {
    const re = new RegExp(`\\b(${w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')})\\b`, 'i');
    const m = re.exec(text);
    if (!m) continue;
    const start = Math.max(0, m.index - 30);
    const end = Math.min(text.length, m.index + m[0].length + 30);
    out.push(`${start > 0 ? '…' : ''}${text.slice(start, m.index)}<mark>${m[0]}</mark>${text.slice(m.index + m[0].length, end)}${end < text.length ? '…' : ''}`);
    if (out.length >= maxFragments) break;
  }
  return out;
}

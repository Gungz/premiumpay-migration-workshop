import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { inline, parseAttrs, parseFrontMatter, renderSlide, splitSlides } from '../server/markdown.ts';

const html = (md: string, opts = {}) => renderSlide(md, opts).html;

describe('markdown: blocks', () => {
  it('headings, paragraphs, emphasis, code spans, links, keys; raw HTML is escaped', () => {
    const h = html('## Money: `Decimal128`\n\nUse **exact** types, *not* <b>floats</b> [docs](https://example.com) [[N]]\nsecond line');
    assert.match(h, /<h2 id="money-decimal128">Money: <code>Decimal128<\/code><\/h2>/);
    assert.match(h, /<strong>exact<\/strong>/);
    assert.match(h, /<em>not<\/em>/);
    assert.match(h, /&lt;b&gt;floats&lt;\/b&gt;/);
    assert.match(h, /<a href="https:\/\/example.com" target="_blank" rel="noopener">docs<\/a>/);
    assert.match(h, /<kbd>N<\/kbd>/);
    assert.equal(inline('snake_case_name and _id'), 'snake_case_name and _id');
    assert.equal(inline('`a | b`'), '<code>a | b</code>');
  });

  it('nested lists, task items with stable ids, code inside list items', () => {
    const s = renderSlide('1. Run:\n   ```bash\n   npm test\n   ```\n2. Check\n   - [ ] passes\n   - [x] done\n', { taskPrefix: 'lab-9' });
    assert.match(s.html, /<ol><li>Run:<figure class="code" data-lang="bash">/);
    assert.match(s.html, /<code class="lang-bash">npm test<\/code>/);
    assert.match(s.html, /data-task="lab-9:1"/);
    assert.match(s.html, /data-task="lab-9:2" checked/);
  });

  it('tables with alignment and escaped pipes', () => {
    const h = html('| a | b |\n|---|--:|\n| `x \\| y` | 2 |');
    assert.match(h, /<th>a<\/th><th style="text-align:right">b<\/th>/);
    assert.match(h, /<td><code>x \| y<\/code><\/td>/);
  });

  it('containers: notes are extracted, call-outs, options, compare, live panels, view-only blocks', () => {
    const s = renderSlide([
      '## T', ':::notes', 'say **this**', ':::', ':::tip Custom', 'x', ':::', ':::option-b', 'ee', ':::',
      ':::compare', ':::col Left', 'l', ':::', ':::col Right', 'r', ':::', ':::', ':::live cdc view=messages', 'fallback', ':::', ':::guide-only', 'g', ':::',
    ].join('\n'));
    assert.equal(s.title, 'T');
    assert.match(s.notes, /say <strong>this<\/strong>/);
    assert.doesNotMatch(s.html, /say/);
    assert.match(s.html, /<aside class="callout tip"><div class="callout-title">Custom<\/div>/);
    assert.match(s.html, /class="callout option-b" data-option="b"/);
    assert.match(s.html, /<div class="compare"><div class="col"><div class="col-title">Left<\/div>/);
    assert.match(s.html, /data-panel="cdc" data-args="\{&quot;view&quot;:&quot;messages&quot;\}"/);
    assert.match(s.html, /<div class="guide-only">/);
    assert.throws(() => html(':::typo\nx\n:::'), /unknown container :::typo/);
    assert.throws(() => html(':::tip\nnever closed'), /unclosed :::tip/);
  });

  it('```code fences go to the resolver with raw attributes (spaces kept)', () => {
    let got: Record<string, string> = {};
    const h = html('```code file=a.ts from="x  y" to="  }" title="T"\n```', { code: (a: Record<string, string>) => ((got = a), { code: 'let a = 1 < 2;', lang: 'ts', caption: '`a.ts`' }) });
    assert.deepEqual(got, { file: 'a.ts', from: 'x  y', to: '  }', title: 'T' });
    assert.match(h, /<figcaption><code>a.ts<\/code><\/figcaption><pre><code class="lang-ts">let a = 1 &lt; 2;<\/code>/);
  });

  it('slide separators, slide classes, eyebrows, front matter', () => {
    assert.deepEqual(splitSlides('a\n---\nb\n```\n---\n```\n---\nc'), ['a', 'b\n```\n---\n```', 'c']);
    const s = renderSlide('<!-- class: title -->\n<!-- eyebrow: Lab 1 -->\n# Hi');
    assert.equal(s.cls, 'title');
    assert.match(s.html, /<div class="eyebrow">Lab 1<\/div>/);
    const f = parseFrontMatter('---\nid: x\ntitle: "Lab 1: Assess"\ntype: ""\n---\nbody');
    assert.deepEqual(f, { meta: { id: 'x', title: 'Lab 1: Assess', type: '' }, body: 'body' });
    assert.deepEqual(parseAttrs(`a=1 b="two words" c='it' d`), { a: '1', b: 'two words', c: 'it', d: 'true' });
  });
});

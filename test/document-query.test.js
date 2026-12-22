// The document reader answers as cheerio 1.2 did, method by method. cheerio
// stays a development dependency for this comparison only.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const cheerio = require('cheerio');
const { load } = require('../dist/html/document-query.js');

const DOCUMENTS = {
  listing: `<!doctype html><html><head><title>Shop &amp; more</title><base href="/base/">
    <meta charset="utf-8"><script type="application/ld+json">{"@type":"Product","name":"A"}</script>
    <style>.x{color:red}</style></head><body>
    <div id="main" class="wrap"><h1>Results <span>(3)</span></h1>
    <ul class="items"><li data-id="1" class="item first"><a href="/p/1" title="One">One <b>new</b></a><time datetime="2026-01-01">Jan</time></li>
    <li data-id="2" class="item"><a href="/p/2">Two</a><span class="price">12,50</span></li>
    <li data-id="3" class="item last" hidden><a href="/p/3" aria-label="Third">Three</a></li></ul>
    <p>First paragraph</p><p class="note">Second <em>paragraph</em></p><!-- a comment -->
    <form action="/search"><input type="checkbox" name="c" checked><input type="radio" name="r">
    <input type="text" name="q" value="v" disabled><select><option value="x">Ex</option><option selected>Why</option></select></form>
    </div><noscript><img src="/n.png" alt="n"></noscript><template><p>inside template</p></template>
    <script>var a = "<p>not markup</p>";</script></body></html>`,
  table: `<table id="t"><tr><th scope="col">Name</th><th>Qty</th></tr><tr class="r"><td><a href="#a">A</a></td><td>1</td></tr>
    <tr class="r"><td><a href="#b">B</a><a href="#b2">B2</a></td><td>2</td></tr></table><p>after</p>`,
  broken: `<div><p>unclosed <b>bold <i>both</p><p>next</div></span><li>stray<li>items
    <a href=x>one<a href=y>two</a><table><div>misplaced</div><tr><td>cell</table>text &nbsp;&lt;tail`,
  nested: `<section><article class="card"><header><h2><a href="/1">T1</a></h2></header><div class="body"><p>b1</p><div><p>deep1</p></div></div></article>
    <article class="card"><header><h2><a href="/2">T2</a></h2></header><div class="body"><p>b2</p></div><footer><a href="/more">more</a></footer></article></section>`,
  fragment: `plain text, then <span id="only">a span</span> and <br> a break`,
};
for (const [name, file] of [
  ['saved_page', new URL('./fixtures/document-query-page.html', import.meta.url)],
]) {
  if (fs.existsSync(file)) DOCUMENTS[name] = fs.readFileSync(file, 'utf8');
}

const SELECTORS = [
  'a',
  'a[href]',
  'li',
  'li.item',
  'ul > li',
  'li:first-child',
  'li:nth-child(2)',
  'li:not(.first)',
  'li:has(time)',
  ':is(h1,h2,p)',
  'p',
  'p.note',
  '#main',
  '.wrap',
  'div',
  'span',
  'td',
  'tr.r',
  'th[scope]',
  'table',
  'input',
  'input[type="checkbox"]',
  'option',
  'article',
  'article.card',
  '.body p',
  'header a',
  'section',
  'script',
  'script:not([src])',
  'head > title',
  'base[href]',
  'meta[charset]',
  'time[datetime]',
  '[data-id]',
  '[hidden]',
  'template',
  'noscript',
  'b',
  'i',
  '*',
  'body',
  'html',
  'nothing-here',
  'a[href^="/p/"]',
  'a[href$="2"]',
  'a[href*="more"]',
  'li ~ li',
  'li + li',
  'h2 a, footer a',
  '[aria-label]',
  'form',
  'select',
];
const WITHIN = [
  'a',
  'p',
  'span, b',
  '> a',
  '> li',
  ':scope > a',
  ':scope > *',
  '*',
  'td, th',
  'li:first-child',
  '+ li',
  '~ p',
];
const FILTERS = [undefined, 'li', 'div', 'p', 'a', '.item', 'article', 'tr'];
const CLOSEST = [
  'li',
  'div',
  'li,tr',
  'article',
  'form',
  'template,noscript,[hidden]',
  'body',
  'table',
];
const ATTRIBUTES = [
  'href',
  'class',
  'id',
  'hidden',
  'checked',
  'disabled',
  'selected',
  'value',
  'title',
  'datetime',
  'missing',
];

/** A node described well enough to tell two apart, the same for both libraries. */
function describe(node) {
  if (!node) return 'none';
  const at = node.sourceCodeLocation;
  return [
    node.type,
    node.name ?? '',
    at ? `${at.startOffset}-${at.endOffset}` : '',
    (node.data ?? '').slice(0, 24),
  ].join('|');
}
const list = (selection) => selection.toArray().map(describe);

for (const [name, html] of Object.entries(DOCUMENTS)) {
  test(`${name}: selecting, walking and reading match cheerio`, () => {
    const theirs = cheerio.load(html, { sourceCodeLocationInfo: true });
    const ours = load(html, { sourceCodeLocationInfo: true });
    assert.equal(ours.root().text(), theirs.root().text(), 'text of the document');
    assert.equal(ours.html(), theirs.html(), 'markup of the document');

    for (const selector of SELECTORS) {
      const a = ours(selector);
      const b = theirs(selector);
      const where = `${name} ${selector}`;
      assert.deepEqual(list(a), list(b), where);
      assert.equal(a.length, b.length, `${where} length`);
      assert.equal(describe(a[0]), describe(b[0]), `${where} [0]`);
      assert.equal(describe(a.get(0)), describe(b.get(0)), `${where} get(0)`);
      assert.equal(a.text(), b.text(), `${where} text`);
      assert.equal(a.first().text(), b.first().text(), `${where} first text`);
      for (const attribute of ATTRIBUTES) {
        assert.equal(a.attr(attribute), b.attr(attribute), `${where} attr ${attribute}`);
        assert.equal(
          a.first().attr(attribute),
          b.first().attr(attribute),
          `${where} first attr ${attribute}`,
        );
      }
      for (const inner of WITHIN) {
        assert.deepEqual(list(a.find(inner)), list(b.find(inner)), `${where} find ${inner}`);
        assert.deepEqual(
          list(a.first().find(inner)),
          list(b.first().find(inner)),
          `${where} first find ${inner}`,
        );
        // `:has()` no longer looks inside `template`; see the test at the end.
        const insideTemplate = (selection) =>
          selection.toArray().filter((node) => node.name !== 'template');
        const having = inner.replace(/^[>+~]\s*/, '');
        assert.deepEqual(
          insideTemplate(a.has(having)).map(describe),
          insideTemplate(b.has(having)).map(describe),
          `${where} has ${inner}`,
        );
      }
      for (const filter of FILTERS) {
        assert.deepEqual(
          list(a.children(filter)),
          list(b.children(filter)),
          `${where} children ${filter}`,
        );
        assert.deepEqual(
          list(a.parents(filter)),
          list(b.parents(filter)),
          `${where} parents ${filter}`,
        );
        assert.deepEqual(
          list(a.siblings(filter)),
          list(b.siblings(filter)),
          `${where} siblings ${filter}`,
        );
        assert.deepEqual(list(a.next(filter)), list(b.next(filter)), `${where} next ${filter}`);
        assert.deepEqual(
          list(a.first().parents(filter)),
          list(b.first().parents(filter)),
          `${where} first parents ${filter}`,
        );
        if (filter) {
          assert.equal(a.is(filter), b.is(filter), `${where} is ${filter}`);
          assert.deepEqual(
            list(a.filter(filter)),
            list(b.filter(filter)),
            `${where} filter ${filter}`,
          );
          assert.deepEqual(list(a.add(filter)), list(b.add(filter)), `${where} add ${filter}`);
        }
      }
      for (const ancestor of CLOSEST) {
        assert.deepEqual(
          list(a.closest(ancestor)),
          list(b.closest(ancestor)),
          `${where} closest ${ancestor}`,
        );
      }
      assert.deepEqual(list(a.contents()), list(b.contents()), `${where} contents`);
      assert.deepEqual(
        list(a.find('*').addBack().contents()),
        list(b.find('*').addBack().contents()),
        `${where} every text node`,
      );
      assert.deepEqual(
        a
          .contents()
          .toArray()
          .map((node) => ours(node).text()),
        b
          .contents()
          .toArray()
          .map((node) => theirs(node).text()),
        `${where} text of each child`,
      );
      assert.equal(ours.html(a), theirs.html(b), `${where} markup`);
      assert.equal(ours.html(a.clone()), theirs.html(b.clone()), `${where} markup of a copy`);
      const seenOurs = [];
      const seenTheirs = [];
      a.each((index, node) => void seenOurs.push(`${index}:${ours(node).text()}`));
      b.each((index, node) => void seenTheirs.push(`${index}:${theirs(node).text()}`));
      assert.deepEqual(seenOurs, seenTheirs, `${where} each`);
    }
  });

  test(`${name}: removing nodes leaves the same document as in cheerio`, () => {
    for (const selector of ['script,style,template,noscript', 'li:first-child', 'a', 'p', 'td']) {
      const theirs = cheerio.load(html);
      const ours = load(html);
      ours(selector).remove();
      theirs(selector).remove();
      assert.equal(ours.html(), theirs.html(), `${name} after removing ${selector}`);
      assert.equal(
        ours.root().text(),
        theirs.root().text(),
        `${name} text after removing ${selector}`,
      );
      assert.deepEqual(
        list(ours('*')),
        list(theirs('*')),
        `${name} elements after removing ${selector}`,
      );
    }
  });
}

test('a document without location tracking has no positions, and a buffer is read as text', () => {
  const $ = load(Buffer.from('<p id="a">hi</p>'));
  assert.equal($('p').text(), 'hi');
  assert.equal($('p')[0].sourceCodeLocation, undefined);
  assert.equal($('p').attr('id'), 'a');
});

test('a copy is detached: changing it leaves the document alone', () => {
  const $ = load('<ul><li>a<span>x</span></li><li>b</li></ul>');
  const copy = $('li').first().clone();
  copy.find('span').remove();
  assert.equal($.html(copy), '<li>a</li>');
  assert.equal($('li').first().text(), 'ax');
});

test('the one known difference from cheerio: :has() does not look inside a template', () => {
  const html = '<div id="d"><template><p>held</p></template></div><div id="e"><p>shown</p></div>';
  const ours = load(html);
  const theirs = cheerio.load(html);
  // An ordinary search finds the held paragraph in both, which is what the
  // runtime uses to discard it. Neither reaches it through an ancestor outside.
  for (const [selector, count] of [
    ['p', 2],
    ['template p', 0],
    ['#d p', 0],
  ]) {
    assert.equal(ours(selector).length, count, selector);
    assert.equal(theirs(selector).length, count, selector);
  }
  // The content of a template is not part of the page, and the selector engine
  // now treats it that way inside :has(). cheerio 1.2 counted it.
  assert.deepEqual(
    ours('div:has(p)')
      .toArray()
      .map((node) => node.attribs.id),
    ['e'],
  );
  assert.deepEqual(
    theirs('div:has(p)')
      .toArray()
      .map((node) => node.attribs.id),
    ['d', 'e'],
  );
});

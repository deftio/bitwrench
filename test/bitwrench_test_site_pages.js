/**
 * Site pages: what a crawler sees without running JavaScript.
 *
 * Every page under pages/ and blog/ mounts its content with bw.DOM at load
 * time. Googlebot renders scripts, queued and late; the scrapers behind link
 * previews (Slack, LinkedIn, Mastodon, Discord) and the LLM crawlers do not.
 * Until 2.1.17 they received a <title> and about thirty bytes of text per
 * page: two pages had a description, none had a canonical URL or a social
 * card, there was no robots.txt and no sitemap. This file holds the static
 * contract that fixed that:
 *
 *  1. Every page has a description, a canonical URL under the site root, and
 *     the Open Graph and Twitter tags that make a shared link show a card.
 *  2. Every indexable page has its h1 and lead paragraph in static HTML, so
 *     the title and the one-sentence summary are readable without a script
 *     engine (the same words the mount-time hero used to render). Pages
 *     that only make sense with scripts (self-load-test, state-debug,
 *     src-sizes) say so with robots=noindex instead.
 *  3. sitemap.xml lists exactly the indexable pages, and robots.txt points to
 *     it and keeps crawlers out of the directories that are source, not site.
 *
 * The page's own words are the source: the description and the static lead
 * are written in the page, and this test only checks that they are there.
 */

import assert from 'assert';
import { readFileSync, readdirSync, existsSync } from 'fs';
import { resolve, dirname } from 'path';
import { fileURLToPath } from 'url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const read = (p) => readFileSync(resolve(root, p), 'utf8');
const SITE = 'https://deftio.github.io/bitwrench/';

const html = (dir) => readdirSync(resolve(root, dir)).filter((f) => f.endsWith('.html')).sort().map((f) => dir + '/' + f);
const PAGES = html('pages').concat(html('blog'));

function head(src) {
  const m = /<head>([\s\S]*?)<\/head>/i.exec(src);
  return m ? m[1] : '';
}
function tag(src, re) {
  const m = re.exec(src);
  return m ? m[1] : null;
}
const meta = (h, name) => tag(h, new RegExp('<meta\\s+name="' + name + '"\\s+content="([^"]*)"', 'i'));
const prop = (h, name) => tag(h, new RegExp('<meta\\s+property="' + name + '"\\s+content="([^"]*)"', 'i'));
const canonical = (h) => tag(h, /<link\s+rel="canonical"\s+href="([^"]*)"/i);
const title = (h) => tag(h, /<title>([^<]*)<\/title>/i);
const noindex = (h) => /<meta\s+name="robots"\s+content="[^"]*noindex/i.test(h);

// The body with scripts and styles removed: what a non-rendering crawler reads.
function staticBody(src) {
  const m = /<body[^>]*>([\s\S]*)<\/body>/i.exec(src);
  return (m ? m[1] : '').replace(/<script\b[\s\S]*?<\/script>/gi, '').replace(/<style\b[\s\S]*?<\/style>/gi, '');
}
const textOf = (frag) => frag.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();

describe('Site pages: head metadata for crawlers and link previews', function () {
  PAGES.forEach(function (page) {
    describe(page, function () {
      const src = read(page);
      const h = head(src);
      const url = SITE + page.replace(/(^|\/)index\.html$/, '$1');

      it('has a title', function () {
        assert.ok(title(h) && title(h).trim().length > 0, 'no <title>');
      });
      it('has a description of 50 to 160 characters', function () {
        const d = meta(h, 'description');
        assert.ok(d, 'no <meta name="description">');
        assert.ok(d.length >= 50 && d.length <= 160, 'description is ' + d.length + ' chars: ' + d);
      });
      it('has a canonical URL under the site root', function () {
        const c = canonical(h);
        assert.ok(c, 'no <link rel="canonical">');
        assert.ok(c.startsWith(SITE), 'canonical not under ' + SITE + ': ' + c);
        if (c !== url) {
          assert.ok(noindex(h), 'canonical points elsewhere (' + c + ') but the page is not noindex');
          const target = c.slice(SITE.length);
          assert.ok(existsSync(resolve(root, target || 'index.html')), 'canonical target does not exist: ' + target);
        }
      });
      it('has Open Graph and Twitter card tags that agree with the head', function () {
        assert.strictEqual(prop(h, 'og:title'), title(h), 'og:title != <title>');
        assert.strictEqual(prop(h, 'og:description'), meta(h, 'description'), 'og:description != description');
        assert.strictEqual(prop(h, 'og:url'), canonical(h), 'og:url != canonical');
        const img = prop(h, 'og:image');
        assert.ok(img && img.startsWith(SITE), 'og:image missing or not under the site root');
        assert.ok(existsSync(resolve(root, img.slice(SITE.length))), 'og:image file missing: ' + img);
        assert.ok(prop(h, 'og:type'), 'no og:type');
        assert.ok(meta(h, 'twitter:card'), 'no twitter:card');
      });
      it('has its h1 and lead in static HTML, or is marked noindex', function () {
        if (noindex(h)) return;
        const body = staticBody(src);
        const h1 = tag(body, /<h1[^>]*>([\s\S]*?)<\/h1>/i);
        assert.ok(h1 && textOf(h1).length > 0, 'no static <h1> outside <script>');
        const leads = [...body.matchAll(/<p[^>]*>([\s\S]*?)<\/p>/gi)].map((m) => textOf(m[1])).filter((t) => t.length >= 40);
        assert.ok(leads.length > 0, 'no static lead paragraph (a <p> of 40+ characters) outside <script>');
      });
    });
  });

  it('the root index is a redirect that names pages/ as canonical', function () {
    const h = head(read('index.html'));
    assert.ok(/http-equiv="refresh"\s+content="0;\s*url=pages\/"/i.test(h), 'root index should redirect to pages/');
    assert.strictEqual(canonical(h), SITE + 'pages/');
    assert.ok(meta(h, 'description'), 'root index has no description');
  });

  it('404.html exists and is noindex', function () {
    const h = head(read('404.html'));
    assert.ok(title(h), '404.html has no title');
    assert.ok(noindex(h), '404.html must be noindex');
  });
});

describe('Site pages: sitemap.xml and robots.txt', function () {
  it('sitemap.xml lists exactly the indexable pages', function () {
    const sm = read('sitemap.xml');
    const locs = [...sm.matchAll(/<loc>([^<]+)<\/loc>/g)].map((m) => m[1]).sort();
    const expected = PAGES
      .filter((p) => !noindex(head(read(p))))
      .map((p) => SITE + p.replace(/(^|\/)index\.html$/, '$1'))
      .sort();
    assert.deepStrictEqual(locs, expected);
    locs.forEach((l) => assert.ok(l.startsWith(SITE), 'loc not under site root: ' + l));
  });
  it('robots.txt names the sitemap and keeps crawlers out of the source directories', function () {
    const r = read('robots.txt');
    assert.ok(/^Sitemap:\s*https:\/\/deftio\.github\.io\/bitwrench\/sitemap\.xml\s*$/m.test(r), 'no Sitemap line');
    ['/dev/', '/dbg/', '/test/', '/tests/', '/tools/', '/releases/'].forEach(function (dir) {
      assert.ok(new RegExp('^Disallow:\\s*' + dir.replace(/\//g, '\\/') + '\\s*$', 'm').test(r), 'robots.txt does not disallow ' + dir);
    });
  });
});

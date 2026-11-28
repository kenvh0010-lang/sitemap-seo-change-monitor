import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { parseSitemapXml, extractSitemapsFromRobots, runMonitor } from '../src/main.js';

test('parses robots.txt, sitemapindex, and detects added, updated, and removed URLs', async () => {
  let phase = 1;
  const srv = http.createServer((req, res) => {
    if (req.url === '/robots.txt') {
      res.end('User-agent: *\nSitemap: http://127.0.0.1/sitemap_index.xml\n');
      return;
    }
    if (req.url === '/sitemap_index.xml') {
      res.end('<sitemapindex><sitemap><loc>https://mock.test/sitemap_1.xml</loc></sitemap></sitemapindex>');
      return;
    }
    res.setHeader('content-type', 'application/xml');
    if (phase === 1) {
      res.end(`<urlset>
        <url><loc>https://mock.test/a</loc><lastmod>2026-11-01</lastmod></url>
        <url><loc>https://mock.test/b</loc><lastmod>2026-11-01</lastmod></url>
      </urlset>`);
    } else {
      res.end(`<urlset>
        <url><loc>https://mock.test/a</loc><lastmod>2026-11-28</lastmod></url>
        <url><loc>https://mock.test/c</loc><lastmod>2026-11-28</lastmod></url>
      </urlset>`);
    }
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const port = srv.address().port;
  const mem = new Map();
  const kvs = { getValue: async (k) => mem.get(k), setValue: async (k, v) => mem.set(k, v) };
  const deps = {
    kvs,
    validatePublicUrl: async (u) => ({ valid: true, url: u, hostname: 'mock.test' }),
    fetchText: async (u) => {
      const p = new URL(u).pathname;
      const r = await fetch(`http://127.0.0.1:${port}${p}`);
      return { ok: r.ok, status: r.status, text: await r.text() };
    },
    pushData: async () => ({ chargedCount: 1 }),
  };

  try {
    const r1 = await runMonitor({ sitemapUrls: ['https://mock.test/sitemap_index.xml'], onlyChanges: true }, deps);
    assert.equal(r1.pushed.length, 2);
    assert.ok(r1.pushed.every((x) => x.eventType === 'added'));

    phase = 2;
    const r2 = await runMonitor({ sitemapUrls: ['https://mock.test/sitemap_index.xml'], onlyChanges: true }, deps);
    const types = Object.fromEntries(r2.pushed.map((x) => [x.url, x.eventType]));
    assert.equal(types['https://mock.test/a'], 'updated');
    assert.equal(types['https://mock.test/c'], 'added');
    assert.equal(types['https://mock.test/b'], 'removed');
    assert.deepEqual(extractSitemapsFromRobots('Sitemap: https://x.test/s.xml'), ['https://x.test/s.xml']);
    assert.equal(parseSitemapXml('<urlset><url><loc>https://x.test/</loc></url></urlset>').urls.length, 1);

    // Owner/free run with chargedCount === 0 and eventChargeLimitReached === false must NOT abort
    phase = 1;
    const r3 = await runMonitor(
      { sitemapUrls: ['https://mock.test/sitemap_index.xml'], onlyChanges: false },
      {
        ...deps,
        kvs: { getValue: async () => undefined, setValue: async () => {} },
        pushData: async () => ({ chargedCount: 0, eventChargeLimitReached: false }),
      }
    );
    assert.equal(r3.pushed.length, 2);

    // PPE budget stop when eventChargeLimitReached === true
    let count4 = 0;
    const r4 = await runMonitor(
      { sitemapUrls: ['https://mock.test/sitemap_index.xml'], onlyChanges: false },
      {
        ...deps,
        kvs: { getValue: async () => undefined, setValue: async () => {} },
        pushData: async () => (++count4 > 1 ? { chargedCount: 0, eventChargeLimitReached: true } : { chargedCount: 1, eventChargeLimitReached: false }),
      }
    );
    assert.equal(r4.pushed.length, 1);
  } finally {
    srv.close();
  }
});

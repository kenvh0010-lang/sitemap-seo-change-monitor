import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { validatePublicUrl } from './url-guard.js';

const EVENT_NAME = 'sitemap-change';

const unescapeXml = (s) => String(s || '')
  .replace(/&amp;/g, '&')
  .replace(/&lt;/g, '<')
  .replace(/&gt;/g, '>')
  .replace(/&quot;/g, '"')
  .replace(/&#39;|&apos;/g, "'");

export function parseSitemapXml(xml) {
  const sitemaps = [];
  const urls = [];
  for (const m of String(xml || '').matchAll(/<sitemap\b[^>]*>([\s\S]*?)<\/sitemap>/gi)) {
    const loc = m[1].match(/<loc\b[^>]*>([\s\S]*?)<\/loc>/i);
    if (loc) sitemaps.push(unescapeXml(loc[1].trim()));
  }
  for (const m of String(xml || '').matchAll(/<url\b[^>]*>([\s\S]*?)<\/url>/gi)) {
    const loc = m[1].match(/<loc\b[^>]*>([\s\S]*?)<\/loc>/i);
    if (!loc) continue;
    const mod = m[1].match(/<lastmod\b[^>]*>([\s\S]*?)<\/lastmod>/i);
    urls.push({ loc: unescapeXml(loc[1].trim()), lastmod: mod ? mod[1].trim() : '' });
  }
  return { sitemaps, urls };
}

export function extractSitemapsFromRobots(txt) {
  const out = [];
  for (const line of String(txt || '').split(/\r?\n/)) {
    const m = line.match(/^\s*Sitemap:\s*(\S+)/i);
    if (m) out.push(m[1].trim());
  }
  return out;
}

export function diffUrlMaps(prevMap, nextEntries) {
  const nextMap = {};
  const events = [];
  for (const e of nextEntries) nextMap[e.loc] = e.lastmod || '';

  for (const [loc, lastmod] of Object.entries(nextMap)) {
    if (!(loc in prevMap)) events.push({ eventType: 'added', url: loc, lastmod, previousLastmod: null });
    else if (prevMap[loc] !== lastmod) events.push({ eventType: 'updated', url: loc, lastmod, previousLastmod: prevMap[loc] });
    else events.push({ eventType: 'unchanged', url: loc, lastmod, previousLastmod: prevMap[loc] });
  }
  for (const [loc, oldMod] of Object.entries(prevMap)) {
    if (!(loc in nextMap)) events.push({ eventType: 'removed', url: loc, lastmod: null, previousLastmod: oldMod });
  }
  return { events, nextMap };
}

async function defaultFetchText(url) {
  const res = await fetch(url, { headers: { 'user-agent': 'SitemapSeoMonitor/1.0' }, signal: AbortSignal.timeout(15000) });
  return { ok: res.ok, status: res.status, text: await res.text() };
}

export async function runMonitor(rawInput, deps = {}) {
  const src = rawInput && typeof rawInput === 'object' ? rawInput : {};
  const targets = Array.isArray(src.sitemapUrls) ? src.sitemapUrls : [];
  const maxUrls = Math.max(10, Math.min(10000, Number(src.maxUrlsPerSite) || 1000));
  const onlyChanges = src.onlyChanges !== undefined ? Boolean(src.onlyChanges) : true;

  const validateUrl = deps.validatePublicUrl || validatePublicUrl;
  const fetchText = deps.fetchText || defaultFetchText;
  const kvs = deps.kvs || { getValue: async () => undefined, setValue: async () => {} };
  const pushData = deps.pushData || (async () => ({ chargedCount: 1 }));
  const setValue = deps.setValue || (async () => {});

  const pushed = [];
  const summaries = [];

  for (const rawUrl of targets) {
    const g = await validateUrl(rawUrl);
    if (!g.valid) { summaries.push({ url: rawUrl, skipped: true, reason: g.reason }); continue; }

    const snapKey = `sitemap_${crypto.createHash('sha256').update(g.hostname + g.url).digest('hex').slice(0, 16)}`;
    const prevMap = (await kvs.getValue(snapKey)) || {};

    const first = await fetchText(g.url);
    if (!first.ok) { summaries.push({ url: g.url, error: `HTTP ${first.status}` }); continue; }

    const queue = g.url.toLowerCase().endsWith('robots.txt')
      ? extractSitemapsFromRobots(first.text).slice(0, 5)
      : [g.url];
    const collected = [];
    const visited = new Set();

    for (const smUrl of queue) {
      if (visited.has(smUrl) || collected.length >= maxUrls) continue;
      visited.add(smUrl);
      const sg = await validateUrl(smUrl);
      if (!sg.valid) continue;
      const body = smUrl === g.url ? first.text : (await fetchText(sg.url)).text;
      const parsed = parseSitemapXml(body);
      for (const child of parsed.sitemaps.slice(0, 5)) if (!visited.has(child)) queue.push(child);
      for (const u of parsed.urls) {
        if (collected.length >= maxUrls) break;
        collected.push(u);
      }
    }

    const { events, nextMap } = diffUrlMaps(prevMap, collected);
    let sitePushed = 0;
    for (const ev of events) {
      if (ev.eventType === 'unchanged' && onlyChanges) continue;
      const item = { source: g.url, domain: g.hostname, ...ev, checkedAt: new Date().toISOString() };
      const cr = await pushData(item, EVENT_NAME);
      const chargeLimitHit = Boolean(
        cr && (
          cr.eventChargeLimitReached === true ||
          (!('eventChargeLimitReached' in cr) && 'chargedCount' in cr && cr.chargedCount === 0)
        )
      );
      if (chargeLimitHit) break;
      pushed.push(item);
      sitePushed++;
    }
    await kvs.setValue(snapKey, nextMap);
    summaries.push({ url: g.url, totalUrls: collected.length, pushedCount: sitePushed });
  }

  const output = { pushedEvents: pushed.length, sites: summaries };
  await setValue('OUTPUT', output);
  console.log(JSON.stringify(output));
  return { output, pushed };
}

async function runCli() {
  const { Actor } = await import('apify');
  await Actor.init();
  try {
    const input = await Actor.getInput();
    const kvs = await Actor.openKeyValueStore();
    const res = await runMonitor(input, {
      kvs,
      pushData: (item, ev) => Actor.pushData(item, ev),
      setValue: (k, v) => Actor.setValue(k, v),
    });
    Actor.log.info('Run summary', res.output);
    await Actor.exit();
  } catch (err) {
    Actor.log.error('Actor failed', { error: err?.message || String(err) });
    await Actor.fail(err?.message || String(err));
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  runCli().catch((e) => { console.error(e); process.exitCode = 1; });
}

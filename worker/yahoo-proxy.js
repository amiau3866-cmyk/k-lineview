// tukang-yahoo-proxy — CORS proxy for Yahoo Finance Bursa (.KL) data only.
// Whitelist: query1/query2.finance.yahoo.com chart + search paths, Bursa
// symbols, GET only. Not an open proxy. Deployed on Cloudflare (free tier)
// as Pages project tukang-yahoo-proxy (_worker.js) ->
// https://tukang-yahoo-proxy.pages.dev (also Worker tukang-yahoo-proxy).
const ALLOWED_ORIGINS = new Set(['https://amiau3866-cmyk.github.io']);
const INTERVALS = new Set(['1m', '5m', '15m', '30m', '60m', '1h', '1d', '1wk', '1mo']);
const RANGES = new Set(['1d', '5d', '1mo', '3mo', '6mo', '1y', '2y', '5y', '10y', 'ytd', 'max']);
const SYMBOL = /^(\^KLSE|[A-Z0-9]{3,10}\.KL)$/;

function corsHeaders(origin) {
  const ok = origin && (ALLOWED_ORIGINS.has(origin) || /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin));
  return ok
    ? { 'Access-Control-Allow-Origin': origin, Vary: 'Origin' }
    : { Vary: 'Origin' };
}

function json(body, status, origin, extra = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', ...corsHeaders(origin), ...extra },
  });
}

/** Validate + rebuild the upstream Yahoo URL, or return null. */
function upstreamUrl(url) {
  const p = url.pathname;
  const chart = p.match(/^\/v8\/finance\/chart\/([^/]+)$/);
  if (chart) {
    const symbol = decodeURIComponent(chart[1]).toUpperCase();
    if (!SYMBOL.test(symbol)) return null;
    const out = new URL(`https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol)}`);
    const interval = url.searchParams.get('interval') || '1d';
    if (!INTERVALS.has(interval)) return null;
    out.searchParams.set('interval', interval);
    const range = url.searchParams.get('range');
    if (range) {
      if (!RANGES.has(range)) return null;
      out.searchParams.set('range', range);
    } else {
      for (const k of ['period1', 'period2']) {
        const v = url.searchParams.get(k);
        if (!v || !/^\d{1,12}$/.test(v)) return null;
        out.searchParams.set(k, v);
      }
    }
    return { url: out, ttl: interval === '1d' || interval === '1wk' || interval === '1mo' ? 300 : 60 };
  }
  if (p === '/v1/finance/search') {
    const q = (url.searchParams.get('q') || '').trim();
    if (!q || q.length > 40) return null;
    const out = new URL('https://query1.finance.yahoo.com/v1/finance/search');
    out.searchParams.set('q', q);
    out.searchParams.set('quotesCount', '20');
    out.searchParams.set('newsCount', '0');
    return { url: out, ttl: 3600 };
  }
  return null;
}

function stripTags(html) {
  return html.replace(/<[^>]*>/g, ' ').replace(/&amp;/g, '&').replace(/&nbsp;/g, ' ').replace(/\s+/g, ' ').trim();
}

/** KLSE Screener quote table -> compact Bursa roster JSON. Volume lots -> shares. */
function parseBursaRoster(page) {
  const rows = [];
  for (const row of page.match(/<tr[\s\S]*?<\/tr>/g) || []) {
    const cells = [...row.matchAll(/<td[\s\S]*?<\/td>/g)].map((m) => stripTags(m[0]));
    if (cells.length < 16 || !/^\d{4}$/.test(cells[1])) continue;
    const price = Number(cells[3].replace(/,/g, ''));
    const changePct = Number(cells[5].replace('%', ''));
    const volume = Number(cells[7].replace(/,/g, '')) * 100;
    if (!Number.isFinite(price)) continue;
    rows.push({
      name: cells[0].replace(/\[s\]/g, '').trim(),
      code: cells[1],
      price,
      changePct: Number.isFinite(changePct) ? changePct : 0,
      volume: Number.isFinite(volume) ? volume : 0,
    });
  }
  return rows;
}

export default {
  async fetch(request, env, ctx) {
    const origin = request.headers.get('Origin');
    if (request.method === 'OPTIONS') {
      return new Response(null, {
        status: 204,
        headers: { ...corsHeaders(origin), 'Access-Control-Allow-Methods': 'GET, OPTIONS', 'Access-Control-Max-Age': '86400' },
      });
    }
    if (request.method !== 'GET') return json({ error: 'GET only' }, 405, origin);
    if (new URL(request.url).pathname === '/healthz') return json({ ok: true, service: 'tukang-yahoo-proxy' }, 200, origin);
    if (new URL(request.url).pathname === '/bursa-roster') {
      const cache = caches.default;
      const cacheKey = new Request('https://tukang-yahoo-proxy.pages.dev/bursa-roster');
      const hit = await cache.match(cacheKey);
      if (hit) {
        const res = new Response(hit.body, hit);
        for (const [k, v] of Object.entries(corsHeaders(origin))) res.headers.set(k, v);
        return res;
      }
      let upstream = null;
      try {
        upstream = await fetch('https://www.klsescreener.com/v2/screener/quote_results', {
          headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36', Accept: 'text/html' },
        });
      } catch { upstream = null; }
      if (!upstream || !upstream.ok) return json({ error: 'Bursa roster unreachable' }, 502, origin);
      const rows = parseBursaRoster(await upstream.text());
      if (rows.length < 500) return json({ error: 'Bursa roster parse too small' }, 502, origin);
      const res = json({ rows, fetchedAt: Date.now() }, 200, origin, { 'Cache-Control': 'public, max-age=300' });
      ctx.waitUntil(cache.put(cacheKey, res.clone()));
      return res;
    }
    const target = upstreamUrl(new URL(request.url));
    if (!target) return json({ error: 'Path not allowed: Bursa Yahoo chart/search only' }, 403, origin);

    const cache = caches.default;
    const cacheKey = new Request(target.url.toString());
    const hit = await cache.match(cacheKey);
    if (hit) {
      const res = new Response(hit.body, hit);
      for (const [k, v] of Object.entries(corsHeaders(origin))) res.headers.set(k, v);
      res.headers.set('X-Proxy-Cache', 'hit');
      return res;
    }

    let upstream = null;
    // Yahoo sometimes 403/429s one host; try query1 then query2.
    for (const host of ['query1.finance.yahoo.com', 'query2.finance.yahoo.com']) {
      const u = new URL(target.url);
      u.hostname = host;
      try {
        upstream = await fetch(u, {
          headers: {
            'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36',
            Accept: 'application/json,text/plain,*/*',
            'Accept-Language': 'en-US,en;q=0.9',
          },
        });
      } catch {
        upstream = null;
      }
      if (upstream && upstream.ok) break;
    }
    if (!upstream) return json({ error: 'Yahoo unreachable' }, 502, origin);
    const body = await upstream.text();
    const res = new Response(body, {
      status: upstream.status,
      headers: {
        'Content-Type': upstream.headers.get('Content-Type') || 'application/json',
        'Cache-Control': upstream.ok ? `public, max-age=${target.ttl}` : 'no-store',
        'X-Proxy-Cache': 'miss',
        ...corsHeaders(origin),
      },
    });
    if (upstream.ok) ctx.waitUntil(cache.put(cacheKey, res.clone()));
    return res;
  },
};

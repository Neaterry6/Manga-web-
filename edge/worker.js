/**
 * MangaVerse edge worker.
 *
 * Two jobs in one place:
 *
 *   1. Serve the app (static files come from the ASSETS binding).
 *   2. Proxy the manga APIs and image CDNs, so live data does not depend on
 *      public CORS proxies that break. The client already knows how to use a
 *      worker: it calls `/?url=<encoded target>` (see js/api.js).
 *
 * Only an allow-list of hosts can be proxied, so this never becomes an open
 * proxy that someone else can point anywhere.
 */

import { catalogue as toonCatalogue, series as toonSeries, episode as toonEpisode } from './webtoons.mjs';

// Hosts the app legitimately needs. Add one only with a reason.
const ALLOWED = [
  // MangaDex: JSON API, cover and page images.
  'api.mangadex.org',
  'uploads.mangadex.org',
  'mangadex.org',
  // Chapter page images are served from a rotating CDN host like
  // cmdxd98sb0x3yprd.mangadex.network, not from uploads.mangadex.org. Without
  // this every page image was refused by the proxy and the reader sat on
  // "Loading pages…".
  'mangadex.network',
  // Comick: JSON API and its picture CDN.
  'api.comick.fun',
  'api.comick.io',
  'meo.comick.pictures',
  'meo3.comick.pictures',
  // An image resizer the client uses for covers.
  'images.weserv.nl',
];

// A short in-memory cache: the catalogue changes slowly, and WEBTOON's page
// is a full HTML fetch.
const toonsCache = new Map();

function corsHeaders(extra) {
  const headers = new Headers(extra || {});
  headers.set('Access-Control-Allow-Origin', '*');
  headers.set('Access-Control-Allow-Methods', 'GET,HEAD,POST,OPTIONS');
  headers.set('Access-Control-Allow-Headers', '*');
  headers.set('Access-Control-Max-Age', '86400');
  return headers;
}

/** Proxy one request, with the host allow-list. */
async function proxy(request, target) {
  if (request.method === 'OPTIONS') {
    return new Response(null, { status: 204, headers: corsHeaders() });
  }

  let url;
  try {
    url = new URL(target);
  } catch {
    return new Response('Bad target url.', { status: 400, headers: corsHeaders() });
  }

  if (!ALLOWED.some((host) => url.hostname === host || url.hostname.endsWith('.' + host))) {
    return new Response('Host not allowed: ' + url.hostname, {
      status: 403,
      headers: corsHeaders({ 'Content-Type': 'text/plain' }),
    });
  }

  // No Referer is forwarded on purpose: MangaDex's image CDN serves a
  // "view on mangadex.org" placeholder when it sees an external one.
  const upstream = new Request(url.toString(), {
    method: request.method === 'POST' ? 'POST' : 'GET',
    headers: { 'User-Agent': 'MangaVerse/1.0 (+cloudflare-worker)' },
    redirect: 'follow',
    body: request.method === 'POST' ? request.body : undefined,
  });

  let response;
  try {
    response = await fetch(upstream, { cf: { cacheTtl: 300, cacheEverything: true } });
  } catch (e) {
    return new Response('Upstream fetch failed: ' + e.message, {
      status: 502,
      headers: corsHeaders({ 'Content-Type': 'text/plain' }),
    });
  }

  const headers = corsHeaders();
  for (const name of ['Content-Type', 'Cache-Control', 'Content-Length', 'Accept-Ranges']) {
    const value = response.headers.get(name);
    if (value) headers.set(name, value);
  }
  return new Response(response.body, { status: response.status, headers });
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const target = url.searchParams.get('url');

    // `/?url=...` is the proxy contract the client already uses.
    if (target && (url.pathname === '/' || url.pathname === '/proxy')) {
      return proxy(request, target);
    }

    /*
     * The WEBTOON catalogue as an API, so the app (and anything else) can read
     * it as JSON instead of scraping HTML itself:
     *
     *   GET /api/toons?genre=romance   the series list, newest cached for 10 min
     *   GET /api/toons/series?url=…    one series: details and episodes
     */
    if (url.pathname === '/api/toons' || url.pathname === '/api/toons/series' || url.pathname === '/api/toons/episode') {
      const cors = { 'Content-Type': 'application/json; charset=utf-8', 'Access-Control-Allow-Origin': '*' };
      try {
        if (url.pathname === '/api/toons/series') {
          const target = url.searchParams.get('url') || '';
          if (!target) return new Response(JSON.stringify({ ok: false, error: 'url is required' }), { status: 400, headers: cors });
          const data = await toonSeries(target);
          return new Response(JSON.stringify({ ok: true, ...data }), { headers: cors });
        }

        // One episode's panels, so the app can read it without leaving.
        if (url.pathname === '/api/toons/episode') {
          const target = url.searchParams.get('url') || '';
          if (!target) return new Response(JSON.stringify({ ok: false, error: 'url is required' }), { status: 400, headers: cors });
          const data = await toonEpisode(target);
          return new Response(JSON.stringify({ ok: true, ...data }), { headers: cors });
        }

        const genre = (url.searchParams.get('genre') || '').trim().toLowerCase();
        const cacheKey = 'toons:v1:' + genre;
        let cached = null;
        if (env && env.ASSETS) {
          // No KV in this worker, so the cache lives for the life of the isolate.
          cached = toonsCache.get(cacheKey);
        }
        if (cached && Date.now() - cached.at < 10 * 60 * 1000) {
          return new Response(JSON.stringify({ ok: true, series: cached.series, cached: true }), { headers: cors });
        }

        const list = await toonCatalogue({ genre });
        toonsCache.set(cacheKey, { at: Date.now(), series: list });
        return new Response(JSON.stringify({ ok: true, series: list, count: list.length }), { headers: cors });
      } catch (e) {
        return new Response(JSON.stringify({ ok: false, error: String(e.message || e).slice(0, 200) }), { status: 502, headers: cors });
      }
    }

    if (env && env.ASSETS) {
      // The APK is a binary: force a download instead of letting the phone
      // decide to open (and try to install) it.
      if (url.pathname.endsWith('.apk')) {
        const file = await env.ASSETS.fetch(request);
        if (file.status !== 404) {
          const headers = new Headers(file.headers);
          headers.set('Content-Type', 'application/vnd.android.package-archive');
          headers.set('Content-Disposition', `attachment; filename="${url.pathname.split('/').pop()}"`);
          return new Response(file.body, { status: file.status, headers });
        }
      }

      const asset = await env.ASSETS.fetch(request);
      if (asset.status !== 404) return asset;
      // The client router owns paths like /manga/abc, so fall back to the shell.
      return env.ASSETS.fetch(new URL('/index.html', request.url).toString());
    }

    return new Response('Not found', { status: 404 });
  },
};

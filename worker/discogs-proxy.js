// Discogs proxy for the cassette J-card creator.
//
// Discogs only answers database searches that carry a token. This Cloudflare
// Worker keeps the site owner's token as a secret (DISCOGS_TOKEN) and adds it
// to two kinds of request, so visitors never see it:
//
//   GET /search?q=<query>[&format=Cassette]   -> /database/search (releases)
//   GET /releases/<numeric id>                 -> /releases/<id>
//
// Anything else is refused. Browsers are only let in from ALLOWED_ORIGINS,
// and answers are cached at Cloudflare's edge so repeat searches don't spend
// the token's 60 requests/minute Discogs limit.

const DISCOGS = 'https://api.discogs.com';
const USER_AGENT = 'CassetteJCardCreator/1.0 +https://tapes.yilmazk.com';
// Discogs' API terms don't allow showing content that is more than six hours
// old, so the edge copy plus the browser copy has to stay well under that.
const SEARCH_TTL = 60 * 60;       // 1 hour at the edge
const RELEASE_TTL = 60 * 60 * 4;  // 4 hours at the edge
const BROWSER_TTL = 60 * 5;       // 5 minutes in the visitor's browser
const MAX_QUERY = 200;

export default {
  async fetch(request, env, ctx) {
    const origin = request.headers.get('Origin') || '';
    const allowed = (env.ALLOWED_ORIGINS || '')
      .split(',').map(s => s.trim()).filter(Boolean);
    const originOk = allowed.includes(origin);
    const cors = originOk
      ? { 'Access-Control-Allow-Origin': origin, 'Vary': 'Origin' }
      : { 'Vary': 'Origin' };

    if (request.method === 'OPTIONS') {
      return new Response(null, {
        status: originOk ? 204 : 403,
        headers: { ...cors, 'Access-Control-Allow-Methods': 'GET', 'Access-Control-Max-Age': '86400' },
      });
    }
    if (request.method !== 'GET') return reply(405, { error: 'method not allowed' }, cors);
    // Only the site itself may use the token. (A non-browser client can fake
    // this header; the cache and Discogs's own rate limit bound the damage.)
    if (!originOk) return reply(403, { error: 'origin not allowed' }, cors);
    if (!env.DISCOGS_TOKEN) return reply(500, { error: 'proxy has no Discogs token' }, cors);

    const url = new URL(request.url);
    let upstream, ttl;
    if (url.pathname === '/search') {
      const q = (url.searchParams.get('q') || '').trim();
      if (!q || q.length > MAX_QUERY) return reply(400, { error: 'bad query' }, cors);
      const params = new URLSearchParams({ q, type: 'release', per_page: '12' });
      // only the one format filter the site uses
      if (url.searchParams.get('format') === 'Cassette') params.set('format', 'Cassette');
      upstream = `${DISCOGS}/database/search?${params}`;
      ttl = SEARCH_TTL;
    } else {
      const m = /^\/releases\/(\d{1,12})$/.exec(url.pathname);
      if (!m) return reply(404, { error: 'not found' }, cors);
      upstream = `${DISCOGS}/releases/${m[1]}`;
      ttl = RELEASE_TTL;
    }

    // Cache by the upstream URL (without the token), shared by all visitors.
    const cache = caches.default;
    const cacheKey = new Request(upstream, { method: 'GET' });
    let res = await cache.match(cacheKey);
    if (!res) {
      const up = await fetch(upstream, {
        headers: {
          'User-Agent': USER_AGENT,
          'Accept': 'application/json',
          'Authorization': `Discogs token=${env.DISCOGS_TOKEN}`,
        },
      });
      const body = await up.text();
      res = new Response(body, {
        status: up.status,
        headers: { 'Content-Type': 'application/json', 'Cache-Control': up.ok ? `public, max-age=${ttl}` : 'no-store' },
      });
      if (up.ok) ctx.waitUntil(cache.put(cacheKey, res.clone()));
    }
    const out = new Response(res.body, res);
    if (res.ok) out.headers.set('Cache-Control', `private, max-age=${BROWSER_TTL}`);
    for (const [k, v] of Object.entries(cors)) out.headers.set(k, v);
    return out;
  },
};

function reply(status, obj, headers) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { ...headers, 'Content-Type': 'application/json' },
  });
}

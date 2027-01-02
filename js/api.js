// Album metadata + cover art, all from free key-less sources:
//   - iTunes Search API (JSONP, so CORS never matters)
//   - MusicBrainz + Cover Art Archive (CORS-enabled JSON APIs)
//   - Discogs (CORS-enabled). Its search endpoint needs a token. Searches go
//     through the site's own proxy (DISCOGS_PROXY, see worker/), which holds
//     the owner's token; a visitor who pastes their own token talks to
//     Discogs directly instead. With neither, Discogs isn't searched.
//   - wsrv.nl as an image proxy fallback for hosts without CORS headers,
//     so cover art can be embedded into the exported PNG.

import { parseDuration } from './util.js';

const DISCOGS_TOKEN_KEY = 'jcard-discogs-token';

// URL of the Discogs proxy Worker (worker/discogs-proxy.js), no trailing
// slash, e.g. 'https://cassette-discogs-proxy.example.workers.dev'.
// Leave empty to search Discogs only for visitors with their own token.
export const DISCOGS_PROXY = 'https://cassette-discogs-proxy.yilmazkayla.workers.dev';

export function getDiscogsToken() {
  try { return (localStorage.getItem(DISCOGS_TOKEN_KEY) || '').trim(); } catch { return ''; }
}

export function setDiscogsToken(token) {
  try {
    if (token) localStorage.setItem(DISCOGS_TOKEN_KEY, token.trim());
    else localStorage.removeItem(DISCOGS_TOKEN_KEY);
  } catch { /* storage blocked */ }
}

function discogsAuth() {
  const t = getDiscogsToken();
  return t ? `&token=${encodeURIComponent(t)}` : '';
}

/** Discogs can be searched with the visitor's own token or via the proxy */
export function discogsAvailable() {
  return !!getDiscogsToken() || !!DISCOGS_PROXY;
}

function discogsSearchUrl(q, cassetteOnly) {
  if (!getDiscogsToken() && DISCOGS_PROXY) {
    return `${DISCOGS_PROXY}/search?q=${encodeURIComponent(q)}${cassetteOnly ? '&format=Cassette' : ''}`;
  }
  const fmt = cassetteOnly ? '&format=Cassette' : '';
  return `https://api.discogs.com/database/search?q=${encodeURIComponent(q)}&type=release${fmt}&per_page=12${discogsAuth()}`;
}

function discogsReleaseUrl(id) {
  if (!getDiscogsToken() && DISCOGS_PROXY) return `${DISCOGS_PROXY}/releases/${encodeURIComponent(id)}`;
  return `https://api.discogs.com/releases/${encodeURIComponent(id)}?${discogsAuth().replace(/^&/, '')}`;
}

const JSONP_TIMEOUT = 12000;

function jsonp(url) {
  return new Promise((resolve, reject) => {
    const cb = `__jcard_cb_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
    const script = document.createElement('script');
    const timer = setTimeout(() => { cleanup(); reject(new Error('request timed out')); }, JSONP_TIMEOUT);
    function cleanup() {
      clearTimeout(timer);
      delete window[cb];
      script.remove();
    }
    window[cb] = data => { cleanup(); resolve(data); };
    script.onerror = () => { cleanup(); reject(new Error('network error')); };
    script.src = `${url}${url.includes('?') ? '&' : '?'}callback=${cb}`;
    document.head.appendChild(script);
  });
}

async function getJSON(url) {
  const res = await fetch(url, { headers: { Accept: 'application/json' } });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

/* ---------------- MusicBrainz pacing ---------------- */

// MusicBrainz allows about one request a second per IP address. Past that, or
// when its servers are full, it answers 503, and while an address is over the
// limit *every* request from it is refused. So requests are spaced out, and a
// refusal holds back all of them for a while instead of trying again at once.
// https://musicbrainz.org/doc/MusicBrainz_API/Rate_Limiting
const MB_SPACING = 1100;                  // ms between requests
const MB_RETRY_WAITS = [2000, 4000, 8000]; // ms before tries 2, 3 and 4

const MB_UNREACHABLE = 'MusicBrainz was unreachable. Check your connection and try again.';

let mbNextSlot = 0;

function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) { reject(signal.reason); return; }
    const onAbort = () => { clearTimeout(timer); reject(signal.reason); };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/** wait for this request's turn; a refusal elsewhere can push the turn back */
async function mbTurn(signal) {
  signal?.throwIfAborted();
  for (;;) {
    const wait = mbNextSlot - Date.now();
    if (wait <= 0) break;
    await sleep(wait, signal);
  }
  mbNextSlot = Date.now() + MB_SPACING;
}

/**
 * GET from MusicBrainz, waiting and trying again when it is busy.
 * onBusy({ waitMs }) is called before each wait, so the page can say so.
 */
async function mbJSON(url, { signal, onBusy } = {}) {
  for (let attempt = 0; ; attempt++) {
    await mbTurn(signal);
    let res = null;
    try {
      res = await fetch(url, { headers: { Accept: 'application/json' }, signal });
    } catch (err) {
      // a refusal without CORS headers looks like a network error here, so
      // that is retried too, unless the browser knows it is offline
      if (signal?.aborted) throw err;
      if (navigator.onLine === false) throw new Error(MB_UNREACHABLE);
    }
    if (res?.ok) return res.json();
    if (res && res.status !== 503 && res.status !== 429) throw new Error(`HTTP ${res.status}`);
    if (attempt >= MB_RETRY_WAITS.length) {
      throw new Error(res
        ? 'MusicBrainz is still busy. Wait a minute, then try again.'
        : MB_UNREACHABLE);
    }
    const waitMs = MB_RETRY_WAITS[attempt] + Math.round(Math.random() * 500);
    mbNextSlot = Math.max(mbNextSlot, Date.now() + waitMs);
    onBusy?.({ waitMs });
  }
}

/* ---------------- search ---------------- */

async function searchItunes(q) {
  const data = await jsonp(`https://itunes.apple.com/search?term=${encodeURIComponent(q)}&media=music&entity=album&limit=12`);
  return (data.results || []).map(r => ({
    source: 'itunes',
    id: String(r.collectionId),
    title: r.collectionName || '',
    artist: r.artistName || '',
    year: (r.releaseDate || '').slice(0, 4),
    trackCount: r.trackCount || null,
    thumb: r.artworkUrl100 || null,
    artUrl: r.artworkUrl100 ? r.artworkUrl100.replace(/100x100bb/, '1200x1200bb') : null,
  }));
}

async function searchMusicBrainz(q, cassetteOnly = false, opts = {}) {
  const query = cassetteOnly ? `(${q}) AND format:cassette` : q;
  const data = await mbJSON(`https://musicbrainz.org/ws/2/release/?query=${encodeURIComponent(query)}&fmt=json&limit=12`, opts);
  return (data.releases || []).map(r => {
    const formats = [...new Set((r.media || []).map(m => m.format).filter(Boolean))];
    const rgId = r['release-group']?.id;
    return {
      // when the release itself has no art, fall back to the album's
      // release-group art so the card is never left blank
      rgArtUrls: rgId ? [
        `https://coverartarchive.org/release-group/${rgId}/front-1200`,
        `https://coverartarchive.org/release-group/${rgId}/front-500`,
      ] : [],
      source: 'mb',
      id: r.id,
      title: r.title || '',
      artist: (r['artist-credit'] || []).map(c => (c.name || '') + (c.joinphrase || '')).join('') || 'Unknown artist',
      year: (r.date || '').slice(0, 4),
      trackCount: r['track-count'] || null,
      country: r.country || '',
      formats,
      isCassette: formats.some(f => /cassette/i.test(f)),
      thumb: `https://coverartarchive.org/release/${r.id}/front-250`,
      artUrl: `https://coverartarchive.org/release/${r.id}/front-1200`,
      // older CAA uploads sometimes lack the 1200px thumbnail
      artUrls: [
        `https://coverartarchive.org/release/${r.id}/front-1200`,
        `https://coverartarchive.org/release/${r.id}/front-500`,
      ],
      thumbMayFail: true,
    };
  });
}

async function searchDiscogs(q, cassetteOnly = false) {
  const data = await getJSON(discogsSearchUrl(q, cassetteOnly));
  return (data.results || []).map(r => {
    // Discogs titles come as "Artist - Title"
    const dash = (r.title || '').indexOf(' - ');
    const artist = dash > 0 ? r.title.slice(0, dash) : '';
    const title = dash > 0 ? r.title.slice(dash + 3) : (r.title || '');
    const formats = r.format || [];
    return {
      source: 'discogs',
      id: String(r.id),
      title,
      artist,
      year: r.year ? String(r.year) : '',
      trackCount: null,
      country: r.country || '',
      formats,
      isCassette: formats.some(f => /cassette/i.test(f)),
      thumb: r.thumb || null, // only present on authenticated requests
      artUrl: null,           // resolved from the release detail at pick time
      artUrls: null,
    };
  });
}

async function discogsTracks(id) {
  const d = await getJSON(discogsReleaseUrl(id));
  const items = (d.tracklist || []).filter(t => (t.type_ || 'track') === 'track');
  const sideOf = pos => {
    const m = /^([A-Za-z])/.exec(String(pos || '').trim());
    return m ? m[1].toUpperCase() : null;
  };
  const sides = new Set(items.map(t => sideOf(t.position)).filter(Boolean));
  const hasSides = sides.has('A') && sides.has('B');
  const tracks = items.map(t => ({
    title: t.title || 'Untitled',
    duration: parseDuration(t.duration),
    side: hasSides && sideOf(t.position) === 'B' ? 'B' : (hasSides ? 'A' : undefined),
  }));
  // prefer the machine-readable barcode variant
  const barcodes = (d.identifiers || []).filter(i => i.type === 'Barcode').map(i => String(i.value || ''));
  const barcode = barcodes.find(b => [12, 13].includes(b.replace(/\D/g, '').length)) || barcodes[0] || '';
  const images = (d.images || []).map((img, i) => ({
    label: img.type === 'primary' ? 'Front' : `Scan ${i + 1}`,
    front: img.type === 'primary',
    thumb: img.uri150 || null,
    urls: [img.uri].filter(Boolean),
  })).filter(im => im.urls.length);
  return {
    tracks,
    hasSides,
    barcode,
    year: d.year ? String(d.year) : '',
    images,
    artUrls: images.length ? images[0].urls : [],
  };
}

/**
 * Search the sources in parallel and merge (iTunes first — it has inline
 * artwork and durations — then MusicBrainz results not already covered).
 * With cassetteOnly, MusicBrainz and Discogs are searched: both catalog
 * physical editions, so the artwork is the real tape J-card where a scan
 * exists. Discogs search needs a token (the visitor's own or the site's
 * proxy), so without either only MusicBrainz is searched.
 *
 * opts:
 *   signal    stops the search
 *   onBusy    called each time MusicBrainz is busy and gets another try
 *   onPartial called with the other source's results while MusicBrainz waits;
 *             the final list starts with those same results
 *
 * Resolves { results, mbError }. mbError is set when MusicBrainz failed but
 * the other source answered.
 */
export async function searchAlbums(q, { cassetteOnly = false, signal, onBusy, onPartial } = {}) {
  const useDiscogs = cassetteOnly && discogsAvailable();
  let mbWaiting = false;
  let mbDone = false;
  let other = null; // the other source's results, once it has answered
  let shown = false;

  const showPartial = () => {
    if (!mbWaiting || mbDone || shown || !other?.length || signal?.aborted) return;
    shown = true;
    onPartial?.(other);
  };
  const otherSearch = !cassetteOnly ? searchItunes(q)
    : useDiscogs ? searchDiscogs(q, true)
    : Promise.resolve([]);

  const [mb, ot] = await Promise.allSettled([
    searchMusicBrainz(q, cassetteOnly, {
      signal,
      onBusy: info => { mbWaiting = true; onBusy?.(info); showPartial(); },
    }).finally(() => { mbDone = true; }),
    otherSearch.then(r => { other = r; showPartial(); return r; }),
  ]);
  signal?.throwIfAborted();

  const mbResults = mb.status === 'fulfilled' ? mb.value : [];
  const otherResults = ot.status === 'fulfilled' ? ot.value : [];
  const mbError = mb.status === 'rejected' ? mb.reason : null;

  if (cassetteOnly) {
    // MusicBrainz first, unless the Discogs results are already on screen
    const results = shown ? [...otherResults, ...mbResults] : [...mbResults, ...otherResults];
    if (!results.length && mbError && (!useDiscogs || ot.status === 'rejected')) throw mbError;
    return { results, mbError };
  }
  const results = [];
  const seen = new Set();
  const keyOf = r => `${r.title}::${r.artist}`.toLowerCase().replace(/\s+/g, ' ');
  for (const r of otherResults) {
    results.push(r); seen.add(keyOf(r));
  }
  for (const r of mbResults) {
    if (!seen.has(keyOf(r))) { results.push(r); seen.add(keyOf(r)); }
  }
  if (!results.length && mbError && ot.status === 'rejected') {
    throw new Error('Both music databases were unreachable. Check your connection and try again.');
  }
  return { results, mbError };
}

/* ---------------- album details ---------------- */

async function itunesTracks(id) {
  const data = await jsonp(`https://itunes.apple.com/lookup?id=${encodeURIComponent(id)}&entity=song&limit=200`);
  const tracks = (data.results || [])
    .filter(r => r.wrapperType === 'track' && r.kind === 'song')
    .sort((a, b) => (a.discNumber - b.discNumber) || (a.trackNumber - b.trackNumber))
    .map(r => ({
      title: r.trackName || 'Untitled',
      duration: r.trackTimeMillis ? Math.round(r.trackTimeMillis / 1000) : null,
    }));
  return { tracks, hasSides: false, barcode: '' };
}

async function musicBrainzTracks(id, opts) {
  const data = await mbJSON(`https://musicbrainz.org/ws/2/release/${encodeURIComponent(id)}?inc=recordings&fmt=json`, opts);
  const media = (data.media || []).slice().sort((a, b) => (a.position || 0) - (b.position || 0));
  // A two-media sided release (cassette / vinyl) carries the real A/B split.
  const hasSides = media.length === 2 &&
    media.every(m => /cassette|vinyl|lp|\b7"|10"|12"|reel/i.test(m.format || ''));
  const tracks = [];
  media.forEach((medium, mi) => {
    for (const t of medium.tracks || []) {
      tracks.push({
        title: t.title || t.recording?.title || 'Untitled',
        duration: t.length ? Math.round(t.length / 1000) : (t.recording?.length ? Math.round(t.recording.length / 1000) : null),
        side: hasSides ? (mi === 0 ? 'A' : 'B') : undefined,
      });
    }
  });
  return { tracks, hasSides, barcode: (data.barcode || '').trim() };
}

/**
 * result item from searchAlbums() -> {tracks[], hasSides, barcode, images?, artUrls?}
 * opts: { signal, onBusy } as in mbJSON(), used for MusicBrainz releases
 */
export async function getAlbumTracks(result, opts = {}) {
  const info = result.source === 'itunes' ? await itunesTracks(result.id)
    : result.source === 'discogs' ? await discogsTracks(result.id)
    : await musicBrainzTracks(result.id, opts);
  if (!info.tracks.length) throw new Error('No tracks found for that release.');
  return info;
}

/* ---------------- cover art ---------------- */

function blobToDataUrl(blob) {
  return new Promise((resolve, reject) => {
    const fr = new FileReader();
    fr.onload = () => resolve(fr.result);
    fr.onerror = () => reject(new Error('could not read image'));
    fr.readAsDataURL(blob);
  });
}

function imageDims(dataUrl) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve({ w: img.naturalWidth, h: img.naturalHeight });
    img.onerror = () => reject(new Error('bad image'));
    img.src = dataUrl;
  });
}

async function fetchImage(url) {
  const res = await fetch(url, { mode: 'cors' });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const blob = await res.blob();
  if (!blob.type.startsWith('image/')) throw new Error('not an image');
  return blobToDataUrl(blob);
}

/**
 * Load remote art as a data URL (needed so PNG export isn't blocked by
 * canvas tainting). Tries a direct CORS fetch, then the wsrv.nl proxy.
 * Resolves {dataUrl, w, h} or, as a last resort, {srcUrl} (preview only).
 */
export async function loadArt(url) {
  let dataUrl = null;
  try {
    dataUrl = await fetchImage(url);
  } catch {
    try {
      dataUrl = await fetchImage(`https://wsrv.nl/?url=${encodeURIComponent(url)}&w=1400&h=1400&fit=inside&output=jpg&q=88`);
    } catch { /* fall through */ }
  }
  if (!dataUrl) return { srcUrl: url, dataUrl: null, w: 0, h: 0 };
  try {
    let { w, h } = await imageDims(dataUrl);
    // full-resolution CAA scans can be huge; 2200px ≈ 540 dpi on a J-card,
    // plenty for print while keeping localStorage happy
    const MAX = 2200;
    if (Math.max(w, h) > MAX) {
      const scale = MAX / Math.max(w, h);
      const canvas = document.createElement('canvas');
      canvas.width = Math.round(w * scale);
      canvas.height = Math.round(h * scale);
      canvas.getContext('2d').drawImage(await loadImg(dataUrl), 0, 0, canvas.width, canvas.height);
      dataUrl = canvas.toDataURL('image/jpeg', 0.88);
      w = canvas.width; h = canvas.height;
    }
    return { dataUrl, srcUrl: url, w, h };
  } catch {
    // undecodable payload — fall back to preview-by-URL
    return { srcUrl: url, dataUrl: null, w: 0, h: 0 };
  }
}

/**
 * All artwork the Cover Art Archive holds for a release (front, back, spine,
 * booklet scans…), each with a thumbnail and a best-first list of fetch URLs.
 * The full original scan is preferred: replica printing wants resolution.
 */
export async function getReleaseImages(mbid) {
  const data = await getJSON(`https://coverartarchive.org/release/${encodeURIComponent(mbid)}`);
  const https = u => (u ? u.replace(/^http:/, 'https:') : null);
  return (data.images || []).map(img => {
    const t = img.thumbnails || {};
    return {
      label: (img.types || []).join(' + ') || 'Image',
      front: !!img.front,
      thumb: https(t['250'] || t.small || t['500'] || t.large),
      urls: [...new Set([https(img.image), https(t['1200'] || t.large), https(t['500'])].filter(Boolean))],
    };
  }).filter(im => im.urls.length);
}

/** try several candidate URLs (best first); first one that embeds wins */
export async function loadBestArt(urls) {
  for (const url of urls) {
    const art = await loadArt(url);
    if (art.dataUrl) return art;
  }
  return { srcUrl: urls[0] || null, dataUrl: null, w: 0, h: 0 };
}

/** an uploaded File -> {dataUrl, w, h}, downscaled to keep localStorage happy */
export async function loadUpload(file) {
  const rawUrl = await blobToDataUrl(file);
  const { w, h } = await imageDims(rawUrl);
  const MAX = 1600;
  if (Math.max(w, h) <= MAX) return { dataUrl: rawUrl, w, h };
  const scale = MAX / Math.max(w, h);
  const canvas = document.createElement('canvas');
  canvas.width = Math.round(w * scale);
  canvas.height = Math.round(h * scale);
  canvas.getContext('2d').drawImage(await loadImg(rawUrl), 0, 0, canvas.width, canvas.height);
  return { dataUrl: canvas.toDataURL('image/jpeg', 0.9), w: canvas.width, h: canvas.height };
}

function loadImg(src) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error('bad image'));
    img.src = src;
  });
}

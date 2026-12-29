import { $, $$, esc, mmss, parseDuration, toast, debounce, uid, clamp } from './util.js';
import { defaultState, loadSaved, save, clearSaved, mergeState, autoBalance, sideSeconds, FONTS, PRESETS } from './state.js';
import { renderJCard } from './jcard.js';
import { searchAlbums, getAlbumTracks, loadBestArt, loadUpload, getReleaseImages, getDiscogsToken, setDiscogsToken } from './api.js';
import { exportPNG, printCard, saveDesign, readDesignFile } from './export.js';
import { extractPalette, contrastText } from './palette.js';
import { demoState } from './demo.js';

let state = loadSaved() || defaultState();

/* ================= preview ================= */

const cardHolder = $('#card-holder');
let renderQueued = false;

function renderPreview() {
  if (renderQueued) return;
  renderQueued = true;
  requestAnimationFrame(() => {
    renderQueued = false;
    cardHolder.innerHTML = renderJCard(state, { placeholders: true, idPrefix: 'jc' });
  });
}

const persist = debounce(() => save(state), 400);

function changed({ tracksDom = false, form = false } = {}) {
  if (form) syncFormFromState();
  if (tracksDom) buildTrackLists();
  updateSideTotals();
  renderPreview();
  persist();
}

/* ================= form <-> state ================= */

const fields = {
  '#f-album': ['album'], '#f-artist': ['artist'], '#f-year': ['year'],
  '#f-note': ['noteLine'], '#f-spine': ['spineText'], '#f-barcodenum': ['barcode'],
};

// Discogs' API terms ask for this notice, with this link, next to its data
const discogsCredit = id => `<a href="https://www.discogs.com/release/${encodeURIComponent(id)}" rel="noopener" target="_blank">Data provided by Discogs.</a>`;

function syncFormFromState() {
  for (const [sel, [key]] of Object.entries(fields)) $(sel).value = state[key];
  for (const el of $$('.discogs-credit')) {
    el.hidden = !state.discogsId;
    el.innerHTML = state.discogsId ? discogsCredit(state.discogsId) : '';
  }
  $('#c-bg').value = state.design.bg;
  $('#c-text').value = state.design.text;
  $('#c-accent').value = state.design.accent;
  $('#f-font').value = state.design.font;
  $$('input[name="layout"]').forEach(r => { r.checked = r.value === state.design.layout; });
  $('#f-durations').checked = state.design.showDurations;
  $('#f-spineinvert').checked = state.design.spineInvert;
  $('#f-stripes').checked = state.design.stripes;
  $('#f-barcode').checked = state.design.showBarcode;
  $('#f-uppercase').checked = state.design.uppercase;
  $('#f-sidelabels').checked = state.design.showSideLabels;
  $('#f-foldlines').checked = state.design.showFoldLines;
  $('#art-zoom').value = state.cover.zoom;
  $('#art-x').value = state.cover.x;
  $('#art-y').value = state.cover.y;
  updateArtThumb();
  buildLayerList();
  updateScanStripHint();
}

for (const [sel, [key]] of Object.entries(fields)) {
  $(sel).addEventListener('input', e => { state[key] = e.target.value; changed(); });
}

/* ================= design controls ================= */

const fontSelect = $('#f-font');
for (const [key, f] of Object.entries(FONTS)) {
  const opt = document.createElement('option');
  opt.value = key;
  opt.textContent = f.label;
  fontSelect.appendChild(opt);
}
fontSelect.addEventListener('change', async e => {
  state.design.font = e.target.value;
  await ensureFontLoaded(state.design.font);
  changed();
});

/** make sure a webfont is actually loaded before we measure/wrap text with it */
async function ensureFontLoaded(key) {
  const f = FONTS[key];
  const family = f?.css.match(/'([^']+)'/)?.[1];
  if (!family || !document.fonts?.load) return;
  try {
    await Promise.all([
      document.fonts.load(`400 16px "${family}"`),
      document.fonts.load(`700 16px "${family}"`),
    ]);
  } catch { /* fall back to whatever is available */ }
}

const presetRow = $('#preset-row');
for (const p of PRESETS) {
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'preset';
  btn.title = p.name;
  btn.setAttribute('aria-label', `Color preset: ${p.name}`);
  btn.innerHTML = `<svg viewBox="0 0 54 34"><rect width="54" height="34" fill="${p.bg}"/><rect y="24" width="54" height="10" fill="${p.accent}"/><rect x="6" y="7" width="30" height="4" rx="2" fill="${p.text}"/><rect x="6" y="14" width="20" height="3" rx="1.5" fill="${p.text}" opacity=".6"/></svg>`;
  btn.addEventListener('click', () => {
    Object.assign(state.design, { bg: p.bg, text: p.text, accent: p.accent });
    changed({ form: true });
  });
  presetRow.appendChild(btn);
}

$('#c-bg').addEventListener('input', e => { state.design.bg = e.target.value; changed(); });
$('#c-text').addEventListener('input', e => { state.design.text = e.target.value; changed(); });
$('#c-accent').addEventListener('input', e => { state.design.accent = e.target.value; changed(); });

$$('input[name="layout"]').forEach(r =>
  r.addEventListener('change', () => {
    if (r.checked) { state.design.layout = r.value; updateScanStripHint(); changed(); }
  }));

const toggleMap = {
  '#f-durations': 'showDurations', '#f-spineinvert': 'spineInvert', '#f-stripes': 'stripes',
  '#f-barcode': 'showBarcode', '#f-uppercase': 'uppercase',
  '#f-sidelabels': 'showSideLabels', '#f-foldlines': 'showFoldLines',
};
for (const [sel, key] of Object.entries(toggleMap)) {
  $(sel).addEventListener('change', e => { state.design[key] = e.target.checked; changed(); });
}

/* ================= tracks ================= */

function trackRow(t, i) {
  const li = document.createElement('li');
  li.dataset.id = t.id;
  li.innerHTML = `
    <span class="t-num">${i + 1}.</span>
    <input class="t-title" type="text" value="${esc(t.title)}" aria-label="Track title">
    <input class="t-dur" type="text" value="${esc(mmss(t.duration))}" placeholder="m:ss" aria-label="Track length">
    <span class="t-btns">
      <button type="button" data-act="up" title="Move up">▲</button>
      <button type="button" data-act="down" title="Move down">▼</button>
      <button type="button" data-act="flip" title="Move to the other side">⇄</button>
      <button type="button" data-act="del" title="Remove">✕</button>
    </span>`;
  return li;
}

function buildTrackLists() {
  for (const side of ['A', 'B']) {
    const ul = $(`#side${side}-list`);
    ul.innerHTML = '';
    const tracks = state.tracks.filter(t => t.side === side);
    if (!tracks.length) {
      ul.innerHTML = `<li class="empty-side">no tracks yet</li>`;
      continue;
    }
    tracks.forEach((t, i) => ul.appendChild(trackRow(t, i)));
  }
}

function updateSideTotals() {
  for (const side of ['A', 'B']) {
    const { sum, missing } = sideSeconds(state, side);
    const n = state.tracks.filter(t => t.side === side).length;
    $(`#side${side}-total`).textContent = n
      ? `— ${n} track${n === 1 ? '' : 's'}${sum ? ` · ${mmss(sum)}${missing ? '+' : ''}` : ''}`
      : '';
  }
}

function findTrack(li) {
  return state.tracks.find(t => t.id === li.dataset.id);
}

for (const ul of $$('.track-list')) {
  ul.addEventListener('input', e => {
    const li = e.target.closest('li[data-id]');
    if (!li) return;
    const t = findTrack(li);
    if (!t) return;
    if (e.target.classList.contains('t-title')) t.title = e.target.value;
    if (e.target.classList.contains('t-dur')) t.duration = parseDuration(e.target.value);
    changed();
  });
  ul.addEventListener('click', e => {
    const btn = e.target.closest('button[data-act]');
    if (!btn) return;
    const li = btn.closest('li[data-id]');
    const t = findTrack(li);
    if (!t) return;
    const idx = state.tracks.indexOf(t);
    const act = btn.dataset.act;
    if (act === 'del') state.tracks.splice(idx, 1);
    if (act === 'flip') t.side = t.side === 'A' ? 'B' : 'A';
    if (act === 'up' || act === 'down') {
      // swap with the neighbour on the same side
      const dir = act === 'up' ? -1 : 1;
      const sameSide = state.tracks.filter(x => t.side === x.side);
      const pos = sameSide.indexOf(t);
      const other = sameSide[pos + dir];
      if (other) {
        const j = state.tracks.indexOf(other);
        [state.tracks[idx], state.tracks[j]] = [state.tracks[j], state.tracks[idx]];
      }
    }
    changed({ tracksDom: true });
  });
}

for (const form of $$('.add-track')) {
  form.addEventListener('submit', e => {
    e.preventDefault();
    const input = form.querySelector('input');
    const title = input.value.trim();
    if (!title) return;
    state.tracks.push({ id: uid(), title, duration: null, side: form.dataset.side });
    input.value = '';
    changed({ tracksDom: true });
  });
}

$('#autobalance-btn').addEventListener('click', () => {
  if (!state.tracks.length) { toast('Add some tracks first.'); return; }
  autoBalance(state);
  changed({ tracksDom: true });
  toast('Sides balanced by running time.');
});

/* ================= search ================= */

const searchInput = $('#search-input');
const searchStatus = $('#search-status');
const resultsList = $('#search-results');

function setStatus(msg) {
  searchStatus.hidden = !msg;
  searchStatus.textContent = msg || '';
}

const busyMsg = ({ waitMs }) => `MusicBrainz is busy. Trying again in ${Math.round(waitMs / 1000)} seconds…`;

/** list the results not shown yet; a longer list always starts with the shorter one */
function showResults(results) {
  for (const r of results.slice(resultsList.children.length)) {
    const li = document.createElement('li');
    const sub = [r.artist, r.year, r.trackCount ? `${r.trackCount} tracks` : null,
      r.isCassette ? `Cassette${r.country ? ` · ${r.country}` : ''}` : null].filter(Boolean).join(' · ');
    li.innerHTML = `<button type="button">
      ${r.thumb ? `<img src="${esc(r.thumb)}" alt="" loading="lazy">` : '<span class="noart"></span>'}
      <span class="meta"><span class="r-title">${r.isCassette ? '&#128252; ' : ''}${esc(r.title)}</span><span class="r-sub">${esc(sub)}</span></span>
      <span class="src">${r.source === 'itunes' ? 'itunes' : r.source === 'discogs' ? 'discogs' : 'mbrainz'}</span>
    </button>${r.source === 'discogs' ? `<span class="r-credit">${discogsCredit(r.id)}</span>` : ''}`;
    const img = li.querySelector('img');
    if (img && r.thumbMayFail) img.addEventListener('error', () => img.replaceWith(Object.assign(document.createElement('span'), { className: 'noart' })));
    li.querySelector('button').addEventListener('click', () => pickAlbum(r));
    resultsList.appendChild(li);
  }
  resultsList.hidden = false;
}

// a search or release lookup can now wait on MusicBrainz for a while, so a
// newer search or pick stops the one before it
let lookup = new AbortController();
function newLookup() {
  lookup.abort();
  lookup = new AbortController();
  return lookup.signal;
}

async function runSearch() {
  const q = searchInput.value.trim();
  if (!q) { searchInput.focus(); return; }
  const signal = newLookup();
  resultsList.hidden = true;
  resultsList.innerHTML = '';
  const cassetteOnly = $('#f-cassonly').checked;
  setStatus(cassetteOnly ? 'Searching MusicBrainz for cassette editions…' : 'Searching iTunes & MusicBrainz…');
  try {
    const { results, mbError } = await searchAlbums(q, {
      cassetteOnly,
      signal,
      onBusy: info => setStatus(busyMsg(info)),
      onPartial: showResults,
    });
    if (!results.length) {
      setStatus(mbError ? mbError.message
        : cassetteOnly
          ? 'No cassette editions found — try fewer words, or untick “cassette editions only”.'
          : 'No albums found — try adding the artist name.');
      return;
    }
    setStatus(mbError ? `Only showing ${cassetteOnly ? 'Discogs' : 'iTunes'} results. ${mbError.message}` : '');
    showResults(results);
  } catch (err) {
    if (!signal.aborted) setStatus(`Search failed: ${err.message}`);
  }
}

$('#search-btn').addEventListener('click', runSearch);
searchInput.addEventListener('keydown', e => { if (e.key === 'Enter') runSearch(); });

$('#f-discogs-token').value = getDiscogsToken();
$('#f-discogs-token').addEventListener('input', e => setDiscogsToken(e.target.value));

let pickToken = 0;

async function pickAlbum(r) {
  const token = ++pickToken;
  const signal = newLookup();
  setStatus(`Loading “${r.title}”…`);
  resultsList.hidden = true;
  clearScanStrip();
  try {
    const info = await getAlbumTracks(r, { signal, onBusy: b => setStatus(busyMsg(b)) });
    if (token !== pickToken || signal.aborted) return;
    state.album = r.title;
    state.artist = r.artist;
    state.year = r.year || info.year || '';
    state.barcode = info.barcode || '';
    state.discogsId = r.source === 'discogs' ? r.id : '';
    state.tracks = info.tracks.map(t => ({ id: uid(), title: t.title, duration: t.duration, side: t.side || 'A' }));
    if (!info.hasSides) autoBalance(state);
    changed({ tracksDom: true, form: true });
    setStatus('');
    toast(info.hasSides
      ? `Loaded ${info.tracks.length} tracks with the release’s real Side A/B split.`
      : `Loaded ${info.tracks.length} tracks from “${r.title}”.`);

    // offer every scan the source holds for this release
    if (info.images?.length) {
      showScanStrip(info.images);
    } else if (r.source === 'mb') {
      getReleaseImages(r.id)
        .then(images => { if (token === pickToken) showScanStrip(images); })
        .catch(() => { /* no images archived */ });
    }

    // cassette editions: prefer the full original scan over thumbnails
    let artUrls = info.artUrls || r.artUrls || (r.artUrl ? [r.artUrl] : []);
    if (r.isCassette && r.source === 'mb') {
      artUrls = [`https://coverartarchive.org/release/${r.id}/front`, ...artUrls];
    }
    // last resort for MB picks: the album's release-group art
    if (r.source === 'mb' && r.rgArtUrls?.length) {
      artUrls = [...artUrls, ...r.rgArtUrls];
    }
    if (artUrls.length) {
      // art failures must never look like the whole release failed
      try {
        setStatus(r.source === 'mb'
          ? 'Fetching cover art (the Cover Art Archive can take a little while)…'
          : 'Fetching cover art…');
        const art = await loadBestArt(artUrls);
        if (token !== pickToken) return;
        if (art.dataUrl || art.srcUrl) {
          state.cover = { ...state.cover, ...art, zoom: 1, x: 0.5, y: 0.5 };
          updateArtThumb();
          changed();
        }
        if (!art.dataUrl) {
          toast('Cover art is preview-only (its host blocked the download) — it may be missing from PNG export. Try uploading the image instead.', 6000);
        } else if (r.isCassette) {
          await applyCassetteScan(art, r);
        }
      } catch {
        toast('No cover art found for this release — you can upload an image instead.', 5000);
      }
      if (token === pickToken && !signal.aborted) setStatus('');
    }
  } catch (err) {
    if (token === pickToken && !signal.aborted) setStatus(`Couldn’t load that release: ${err.message}`);
  }
}

/**
 * A cassette scan that isn't a landscape front-panel photo is (or contains)
 * the full unfolded J-card: print it as-is via the Replica layout, and carry
 * the original's colors into the design for anything still generated.
 */
async function applyCassetteScan(art, r) {
  let replica = false;
  if (art.w && art.h && art.w / art.h <= 1.2) {
    state.design.layout = 'replica';
    replica = true;
  }
  try {
    const pal = await extractPalette(art.dataUrl);
    Object.assign(state.design, pal);
  } catch { /* keep current colors */ }
  changed({ form: true });
  toast(replica
    ? 'Original J-card scan loaded as a print replica, colors matched. Zoom/pan to align; other layouts are one click away.'
    : 'Cassette edition loaded with matched colors — try the Replica layout to print the scan as the whole card.', 6500);
}

/* ---- release scan strip ---- */

function clearScanStrip() {
  const strip = $('#scan-strip');
  strip.hidden = true;
  strip.querySelector('.scan-row').innerHTML = '';
}

function showScanStrip(images) {
  const strip = $('#scan-strip');
  const row = strip.querySelector('.scan-row');
  row.innerHTML = '';
  if (!images.length) { strip.hidden = true; return; }
  for (const im of images) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'scan-item';
    btn.title = `Use this ${im.label.toLowerCase()} scan`;
    btn.innerHTML = `${im.thumb ? `<img src="${esc(im.thumb)}" alt="" loading="lazy">` : ''}<span class="scan-label">${esc(im.label)}</span>`;
    const thumbImg = btn.querySelector('img');
    if (thumbImg) thumbImg.addEventListener('error', () => thumbImg.remove());
    btn.addEventListener('click', async () => {
      // in Replica, scans stack as layers; elsewhere a scan replaces the cover
      if (state.design.layout === 'replica') {
        await addScanLayer(im);
        return;
      }
      setStatus('Loading scan at full resolution…');
      try {
        const art = await loadBestArt(im.urls);
        if (!art.dataUrl && !art.srcUrl) throw new Error('no image');
        state.cover = { ...state.cover, ...art, zoom: 1, x: 0.5, y: 0.5, rot: 0 };
        updateArtThumb();
        changed();
        toast(`Using the ${im.label.toLowerCase()} scan${art.w ? ` (${art.w}×${art.h}px)` : ''}.`);
      } catch {
        toast('Could not load that scan.');
      }
      setStatus('');
    });
    row.appendChild(btn);
  }
  updateScanStripHint();
  strip.hidden = false;
}

function updateScanStripHint() {
  $('#scan-strip-hint').textContent = state.design.layout === 'replica'
    ? '— click to add as a layer (front + spine + back can all go on the card)'
    : '— click one to use it (originals, full resolution)';
}

$('#demo-btn').addEventListener('click', () => {
  state = demoState(state);
  clearScanStrip();
  changed({ tracksDom: true, form: true });
  toast('Demo album loaded — everything is editable.');
});

/* ================= cover art ================= */

function updateArtThumb() {
  const holder = $('#art-thumb');
  const src = state.cover.dataUrl || state.cover.srcUrl;
  holder.innerHTML = src ? `<img src="${esc(src)}" alt="cover art">` : '<span>no art</span>';
}

$('#art-upload').addEventListener('change', async e => {
  const file = e.target.files[0];
  e.target.value = '';
  if (!file) return;
  try {
    const art = await loadUpload(file);
    state.cover = { ...state.cover, ...art, srcUrl: null, zoom: 1, x: 0.5, y: 0.5 };
    updateArtThumb();
    changed({ form: true });
  } catch {
    toast('Could not read that image file.');
  }
});

$('#art-remove-btn').addEventListener('click', () => {
  state.cover = { dataUrl: null, srcUrl: null, w: 0, h: 0, zoom: 1, x: 0.5, y: 0.5 };
  updateArtThumb();
  changed({ form: true });
});

$('#art-palette-btn').addEventListener('click', async () => {
  const src = state.cover.dataUrl || state.cover.srcUrl;
  if (!src) { toast('Load or upload cover art first.'); return; }
  try {
    const pal = await extractPalette(src);
    Object.assign(state.design, pal);
    changed({ form: true });
    toast('Colors matched to the cover.');
  } catch {
    toast('Could not read colors from this image.');
  }
});

for (const [sel, key] of [['#art-zoom', 'zoom'], ['#art-x', 'x'], ['#art-y', 'y']]) {
  $(sel).addEventListener('input', e => {
    state.cover[key] = clamp(parseFloat(e.target.value) || 0, key === 'zoom' ? 0.25 : 0, key === 'zoom' ? 4 : 1);
    changed();
  });
}

$('#art-rotate-btn').addEventListener('click', () => {
  if (!state.cover.dataUrl && !state.cover.srcUrl) { toast('Load or upload an image first.'); return; }
  state.cover.rot = ((state.cover.rot || 0) + 90) % 360;
  changed();
});

/* ---- replica scan layers ---- */

const REGION_LABELS = { card: 'Full card', front: 'Front panel', spine: 'Spine', back: 'Back flap' };

/** guess which panel a scan belongs on from its label and shape */
function guessRegion(label, w, h) {
  const l = (label || '').toLowerCase();
  if (l.includes('spine') && !l.includes('front') && !l.includes('back')) return 'spine';
  if (l === 'back') return 'back';
  const ratio = w && h ? w / h : 1;
  if (ratio > 6) return 'spine';
  if (ratio > 3) return 'back';
  if (ratio > 1.25 && ratio < 2.2) return 'front';
  return 'card';
}

function buildLayerList() {
  const box = $('#layer-box');
  const list = $('#layer-list');
  list.innerHTML = '';
  if (!state.scans.length) { box.hidden = true; return; }
  for (const s of state.scans) {
    const row = document.createElement('div');
    row.className = 'layer';
    row.dataset.id = s.id;
    row.innerHTML = `
      <img class="layer-thumb" src="${esc(s.dataUrl || s.srcUrl || '')}" alt="">
      <div class="layer-controls">
        <div class="layer-top">
          <select class="l-region" aria-label="Panel this scan covers">
            ${Object.entries(REGION_LABELS).map(([v, lbl]) =>
              `<option value="${v}"${v === s.region ? ' selected' : ''}>${lbl}</option>`).join('')}
          </select>
          <button type="button" class="btn l-rot" title="Rotate 90°">&#10227;</button>
          <button type="button" class="btn btn-danger l-del" title="Remove layer">&#10005;</button>
        </div>
        <div class="layer-sliders">
          <label>zoom<input type="range" class="l-zoom" min="0.5" max="2.5" step="0.01" value="${s.zoom}"></label>
          <label>pan x<input type="range" class="l-x" min="0" max="1" step="0.01" value="${s.x}"></label>
          <label>pan y<input type="range" class="l-y" min="0" max="1" step="0.01" value="${s.y}"></label>
        </div>
      </div>`;
    list.appendChild(row);
  }
  box.hidden = false;
}

$('#layer-list').addEventListener('input', e => {
  const row = e.target.closest('.layer');
  const s = state.scans.find(x => x.id === row?.dataset.id);
  if (!s) return;
  if (e.target.classList.contains('l-zoom')) s.zoom = clamp(parseFloat(e.target.value) || 1, 0.25, 4);
  if (e.target.classList.contains('l-x')) s.x = clamp(parseFloat(e.target.value) || 0, 0, 1);
  if (e.target.classList.contains('l-y')) s.y = clamp(parseFloat(e.target.value) || 0, 0, 1);
  changed();
});

$('#layer-list').addEventListener('change', e => {
  const row = e.target.closest('.layer');
  const s = state.scans.find(x => x.id === row?.dataset.id);
  if (!s) return;
  if (e.target.classList.contains('l-region')) { s.region = e.target.value; changed(); }
});

$('#layer-list').addEventListener('click', e => {
  const btn = e.target.closest('button');
  const row = e.target.closest('.layer');
  const s = state.scans.find(x => x.id === row?.dataset.id);
  if (!btn || !s) return;
  if (btn.classList.contains('l-rot')) { s.rot = ((s.rot || 0) + 90) % 360; changed(); }
  if (btn.classList.contains('l-del')) {
    state.scans = state.scans.filter(x => x !== s);
    buildLayerList();
    changed();
  }
});

async function addScanLayer(im) {
  if (state.scans.length >= 6) { toast('Six layers is plenty — remove one first.'); return; }
  setStatus('Loading scan at full resolution…');
  try {
    const art = await loadBestArt(im.urls);
    if (!art.dataUrl && !art.srcUrl) throw new Error('no image');
    // keep the current full-card image as the base layer so adding a
    // spine or back scan builds on it instead of replacing it — but not
    // when the clicked scan IS that image (the release front), which
    // would put the same picture on the card twice
    const sameAsCover = im.front ||
      (state.cover.srcUrl && im.urls.includes(state.cover.srcUrl)) ||
      (art.dataUrl && art.dataUrl === state.cover.dataUrl);
    if (!state.scans.length && !sameAsCover && (state.cover.dataUrl || state.cover.srcUrl)) {
      state.scans.push({
        id: uid(), dataUrl: state.cover.dataUrl, srcUrl: state.cover.srcUrl,
        w: state.cover.w, h: state.cover.h, region: 'card',
        zoom: state.cover.zoom, x: state.cover.x, y: state.cover.y, rot: state.cover.rot || 0,
      });
    }
    state.scans.push({
      id: uid(), dataUrl: art.dataUrl, srcUrl: art.srcUrl, w: art.w, h: art.h,
      region: guessRegion(im.label, art.w, art.h), zoom: 1, x: 0.5, y: 0.5, rot: 0,
    });
    buildLayerList();
    changed();
    toast(`Added the ${im.label.toLowerCase()} scan as a ${REGION_LABELS[state.scans.at(-1).region].toLowerCase()} layer — adjust it under “On the card”.`, 5000);
  } catch {
    toast('Could not load that scan.');
  }
  setStatus('');
}

/* ================= export ================= */

$('#export-png').addEventListener('click', () => doExport(300));
$('#export-png-hi').addEventListener('click', () => doExport(600));

async function doExport(dpi) {
  toast(`Rendering ${dpi} dpi PNG…`, 1500);
  try {
    await exportPNG(state, { dpi, cropMarks: $('#f-cropmarks').checked });
  } catch (err) {
    toast(`Export failed: ${err.message}`);
  }
}

$('#print-btn').addEventListener('click', () => printCard(state));
window.addEventListener('beforeprint', () => {
  const area = $('#print-area');
  if (!area.innerHTML) area.innerHTML = renderJCard(state, { placeholders: false, idPrefix: 'jp' });
});
window.addEventListener('afterprint', () => { $('#print-area').innerHTML = ''; });

$('#save-json').addEventListener('click', () => saveDesign(state));

$('#load-json').addEventListener('change', async e => {
  const file = e.target.files[0];
  e.target.value = '';
  if (!file) return;
  try {
    state = mergeState(await readDesignFile(file));
    clearScanStrip();
    changed({ tracksDom: true, form: true });
    toast('Design loaded.');
  } catch (err) {
    toast(err.message);
  }
});

$('#reset-btn').addEventListener('click', () => {
  if (!confirm('Reset everything? This clears the current design.')) return;
  state = defaultState();
  clearSaved();
  clearScanStrip();
  changed({ tracksDom: true, form: true });
});

/* ================= preview toolbar ================= */

$('#rotate-btn').addEventListener('click', () => {
  $('#card-stage').classList.toggle('rotated');
});

/* ================= dark theme ================= */

function applyTheme(theme) {
  document.documentElement.dataset.theme = theme;
  $('#theme-btn').textContent = theme === 'dark' ? '☀️' : '🌙';
  $('#theme-btn').title = theme === 'dark' ? 'Switch to light theme' : 'Switch to dark theme';
}

applyTheme(document.documentElement.dataset.theme || 'light');

$('#theme-btn').addEventListener('click', () => {
  const next = document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark';
  try { localStorage.setItem('jcard-theme', next); } catch { /* storage blocked */ }
  applyTheme(next);
});

/* ================= init ================= */

syncFormFromState();
buildTrackLists();
updateSideTotals();
renderPreview();

// text metrics change once the webfonts arrive — re-render with correct wrapping
if (document.fonts?.ready) document.fonts.ready.then(renderPreview);

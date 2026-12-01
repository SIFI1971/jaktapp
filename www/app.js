/* Jakt – delt posisjon, eiendomsgrense og stier. Statisk app for GitHub Pages. */
{
'use strict';
const $ = s => document.querySelector(s);
const $$ = s => [...document.querySelectorAll(s)];
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const uid = () => Math.random().toString(36).slice(2, 10) + Date.now().toString(36).slice(-4);

// Native Android-app (Capacitor) eller vanlig nettside?
const NATIVE = !!(window.Capacitor && window.Capacitor.isNativePlatform && window.Capacitor.isNativePlatform());
const BG = NATIVE ? window.Capacitor.registerPlugin('BackgroundGeolocation') : null;
const LN = NATIVE ? window.Capacitor.registerPlugin('LocalNotifications') : null;
// Adressen til nettversjonen (brukes i invitasjonslenken fra Android-appen)
const WEB_URL = 'https://sifi1971.github.io/jaktapp/';

const COLORS = ['#ff7a1a', '#2f8cff', '#e5372b', '#9b59ff', '#16c2a3', '#f2c230', '#ff4fa3', '#ffffff'];
const DEFAULT_BROKER = 'wss://broker.hivemq.com:8884/mqtt';
const MSGS = [
  { text: 'Hjort sett' }, { text: 'Skudd løsnet' },
  { text: 'Kom hit' }, { text: 'Står på post' },
  { text: 'Går videre' }, { text: 'Alt OK' },
  { text: 'Hjort skadeskutt – sporing', warn: true }, { text: 'Trenger hjelp!', warn: true }
];
const LAYERS = {
  topo: { url: 'https://cache.kartverket.no/v1/wmts/1.0.0/topo/default/webmercator/{z}/{y}/{x}.png', attr: '© <a href="https://www.kartverket.no/">Kartverket</a>', max: 18 },
  grey: { url: 'https://cache.kartverket.no/v1/wmts/1.0.0/topograatone/default/webmercator/{z}/{y}/{x}.png', attr: '© <a href="https://www.kartverket.no/">Kartverket</a>', max: 18 },
  sat: { url: 'https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}', attr: 'Flyfoto © Esri, Maxar, Earthstar Geographics', max: 19 }
};
const TYPE_NAME = { boundary: 'Grense', hjort: 'Hjortesti', jakt: 'Jaktsti', post: 'Post / tårn' };

/* ---------- Lagring ---------- */
const store = {
  get(k, d) { try { const v = localStorage.getItem('jakt.' + k); return v == null ? d : JSON.parse(v); } catch { return d; } },
  set(k, v) { try { localStorage.setItem('jakt.' + k, JSON.stringify(v)); } catch { } }
};
const cfg = Object.assign({ id: uid(), name: '', color: COLORS[0], code: '', warn: 50, sound: true, vibrate: true, wake: false, broker: '', layer: 'topo', track: true }, store.get('cfg', {}));
store.set('cfg', cfg);
const saveCfg = () => store.set('cfg', cfg);
/* ---------- Eiendommer ----------
   data.areas = [{ id, name, src: 'kartverket'|'tegnet'|'import', mat: {knr,kommune,gnr,bnr,fnr,snr}|null,
                   parts: [{ outer: ring, holes: [ring], sameie, label, acc }] }]
   data.boundaries holdes lik yttergrensene, så eldre versjoner av appen fortsatt ser grensene. */
const ringSig = r => r.length + ':' + r[0][0] + ',' + r[0][1];
function syncBoundaries(d) {
  d.boundaries = d.areas.flatMap(a => a.parts.map(p => p.outer));
  d.bsig = d.boundaries.map(ringSig).join('|');
}
function normalizeData(d) {
  d = Object.assign({ boundaries: [], trails: [], posts: [], updated: 0 }, d || {});
  if (!Array.isArray(d.areas)) {
    d.areas = d.boundaries.length ? [{ id: uid(), name: 'Eiendomsgrense', src: 'tegnet', mat: null, parts: d.boundaries.map(r => ({ outer: r, holes: [] })) }] : [];
  } else if (d.bsig !== d.boundaries.map(ringSig).join('|')) {
    // En eldre versjon av appen har endret grensene direkte: ta med nye og fjern slettede
    const keepSig = new Set(d.boundaries.map(ringSig)), have = new Set();
    d.areas.forEach(a => { a.parts = a.parts.filter(p => keepSig.has(ringSig(p.outer))); a.parts.forEach(p => have.add(ringSig(p.outer))); });
    d.areas = d.areas.filter(a => a.parts.length);
    const extra = d.boundaries.filter(r => !have.has(ringSig(r)));
    if (extra.length) d.areas.push({ id: uid(), name: 'Tegnet grense', src: 'tegnet', mat: null, parts: extra.map(r => ({ outer: r, holes: [] })) });
  }
  syncBoundaries(d);
  return d;
}
const emptyData = () => normalizeData({});
let data = normalizeData(store.get('data', {}));
const allParts = () => data.areas.flatMap(a => a.parts);
const partArea = p => Math.max(0, Geo.ringArea(p.outer) - (p.holes || []).reduce((s, h) => s + Geo.ringArea(h), 0));
const areaArea = a => a.parts.reduce((s, p) => s + partArea(p), 0);
const matTxt = m => `${m.gnr}/${m.bnr}${m.fnr ? '/' + m.fnr : ''}${m.snr ? '/' + m.snr : ''}`;
const peers = {};          // id -> {name,color,lat,lng,acc,ts,zone,marker}
const msgLog = store.get('msglog', []);
let me = null;             // {lat,lng,acc,ts}
let zoneState = 'unknown', zoneInfo = null, zoneEnclave = false;
let follow = true;

/* ---------- Små UI-hjelpere ---------- */
function toast(html, ms = 4500) {
  const el = document.createElement('div');
  el.className = 'toast'; el.innerHTML = html;
  $('#toasts').appendChild(el);
  while ($('#toasts').children.length > 3) $('#toasts').firstElementChild.remove(); // maks tre om gangen
  setTimeout(() => el.remove(), ms);
}
function modal({ title, body = '', buttons = [{ label: 'OK', value: true, cls: 'primary' }], onOpen }) {
  return new Promise(res => {
    $('#mTitle').textContent = title;
    $('#mBody').innerHTML = body;
    $('#mBtns').innerHTML = buttons.map((b, i) => `<button class="btn ${b.cls || ''}" data-i="${i}">${esc(b.label)}</button>`).join('');
    $('#modal').hidden = false;
    const done = v => { $('#modal').hidden = true; res(v); };
    $('#mBtns').onclick = e => { const i = e.target.closest('button')?.dataset.i; if (i != null) done(buttons[i].value); };
    if (onOpen) onOpen();
    const inp = $('#mBody input'); if (inp) { inp.focus(); inp.onkeydown = e => { if (e.key === 'Enter') done(buttons[buttons.length - 1].value); }; }
  });
}
async function askName(title, def = '', segs) {
  let pick = segs ? segs[0].value : null;
  const segHtml = segs ? `<div class="seg">${segs.map((s, i) => `<button class="btn" data-v="${s.value}" aria-pressed="${i === 0}">${esc(s.label)}</button>`).join('')}</div>` : '';
  const ok = await modal({
    title, body: `<input id="mInput" maxlength="40" value="${esc(def)}" placeholder="Navn">${segHtml}`,
    buttons: [{ label: 'Avbryt', value: false, cls: 'ghost' }, { label: 'Lagre', value: true, cls: 'primary' }],
    onOpen: () => { $$('#mBody .seg button').forEach(b => b.onclick = () => { pick = b.dataset.v; $$('#mBody .seg button').forEach(x => x.setAttribute('aria-pressed', x === b)); }); }
  });
  if (!ok) return null;
  return { name: $('#mInput').value.trim() || def, pick };
}
async function copyText(text, what) {
  try { await navigator.clipboard.writeText(text); toast(what + ' kopiert'); }
  catch { modal({ title: 'Kopier', body: `<textarea style="width:100%;height:160px;background:#0f1810;color:#fff;border-radius:10px;padding:8px">${esc(text)}</textarea>` }); }
}

/* ---------- Lyd og vibrasjon ---------- */
let actx = null;
document.addEventListener('pointerdown', () => { if (!actx) { try { actx = new (window.AudioContext || window.webkitAudioContext)(); } catch { } } else if (actx.state === 'suspended') actx.resume(); }, { passive: true });
function beep(freq = 880, n = 3) {
  if (!cfg.sound || !actx) return;
  for (let i = 0; i < n; i++) {
    const o = actx.createOscillator(), g = actx.createGain(), t = actx.currentTime + i * 0.28;
    o.frequency.value = freq; o.type = 'square';
    g.gain.setValueAtTime(0.0001, t); g.gain.exponentialRampToValueAtTime(0.25, t + 0.02); g.gain.exponentialRampToValueAtTime(0.0001, t + 0.2);
    o.connect(g).connect(actx.destination); o.start(t); o.stop(t + 0.22);
  }
}
let notifId = 1;
function notify(title, body, urgent) {
  if (!NATIVE || !LN) return;
  if (document.visibilityState === 'visible' && !urgent) return; // banner vises allerede i appen
  LN.schedule({ notifications: [{ id: notifId++, title, body, channelId: 'jakt-varsel', smallIcon: 'ic_launcher_foreground' }] }).catch(() => { });
}
async function setupNotifications() {
  if (!NATIVE || !LN) return;
  try {
    const p = await LN.checkPermissions();
    if (p.display !== 'granted') await LN.requestPermissions();
    await LN.createChannel({ id: 'jakt-varsel', name: 'Jaktvarsler', description: 'Grense og meldinger fra laget', importance: 5, visibility: 1, vibration: true, sound: undefined });
  } catch { }
}
const buzz = p => { if (cfg.vibrate && navigator.vibrate) navigator.vibrate(p); };

/* ---------- Kryptering (AES-GCM, nøkkel fra gruppekode) ---------- */
let cryptoKey = null, topicBase = '';
const enc = new TextEncoder(), dec = new TextDecoder();
const b64 = u8 => btoa(String.fromCharCode(...u8));
const unb64 = s => Uint8Array.from(atob(s), c => c.charCodeAt(0));
async function initCrypto(code) {
  const base = await crypto.subtle.importKey('raw', enc.encode(code), 'PBKDF2', false, ['deriveKey']);
  cryptoKey = await crypto.subtle.deriveKey({ name: 'PBKDF2', salt: enc.encode('jaktapp-v1-salt'), iterations: 120000, hash: 'SHA-256' }, base, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
  const h = new Uint8Array(await crypto.subtle.digest('SHA-256', enc.encode('jaktapp-topic:' + code)));
  topicBase = 'jaktapp/v1/' + [...h.slice(0, 12)].map(b => b.toString(16).padStart(2, '0')).join('');
}
async function seal(obj) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, cryptoKey, enc.encode(JSON.stringify(obj))));
  const all = new Uint8Array(12 + ct.length); all.set(iv); all.set(ct, 12);
  return b64(all);
}
async function open(str) {
  const all = unb64(str);
  const pt = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: all.slice(0, 12) }, cryptoKey, all.slice(12));
  return JSON.parse(dec.decode(pt));
}

/* ---------- Kart ---------- */
const map = L.map('map', { zoomControl: false, attributionControl: true, tap: true }).setView([60.0, 10.5], 6);
L.control.scale({ imperial: false, position: 'bottomleft' }).addTo(map);
let baseLayer = null;
// Kartbiter: bruk lagret kopi (nedlastet for eiendommen) før nettet
const CachedTiles = L.TileLayer.extend({
  createTile(coords, done) {
    const img = document.createElement('img');
    img.alt = ''; img.setAttribute('role', 'presentation'); img.crossOrigin = 'anonymous';
    const url = this.getTileUrl(coords);
    img.onload = () => { if (img._blob) URL.revokeObjectURL(img.src); done(null, img); };
    img.onerror = e => done(e, img);
    const net = () => { img.src = url; };
    if (!('caches' in window)) { net(); return img; }
    caches.open('jakt-tiles').then(c => c.match(url)).then(r => r ? r.blob().then(b => { img._blob = true; img.src = URL.createObjectURL(b); }) : net()).catch(net);
    return img;
  }
});
function setLayer(k) {
  if (!LAYERS[k]) k = 'topo';
  cfg.layer = k; saveCfg();
  if (baseLayer) map.removeLayer(baseLayer);
  const L0 = LAYERS[k];
  baseLayer = new CachedTiles(L0.url, { maxNativeZoom: L0.max, maxZoom: 20, attribution: L0.attr, crossOrigin: true }).addTo(map);
  baseLayer.bringToBack();
  $$('#layerMenu button').forEach(b => b.classList.toggle('on', b.dataset.layer === k));
}
setLayer(cfg.layer);

const featLayer = L.layerGroup().addTo(map);
const peerLayer = L.layerGroup().addTo(map);
const msgLayer = L.layerGroup().addTo(map);
let meMarker = null, meAcc = null;

function hunterIcon(color, name, cls = '') {
  return L.divIcon({ className: 'hunter ' + cls, html: `<div class="pin" style="background:${esc(color)}"></div>`, iconSize: [22, 22], iconAnchor: [11, 11] });
}
const trailStyle = t => t.type === 'hjort'
  ? { color: '#8a4b20', weight: 5, dashArray: '10 8', opacity: .95 }
  : { color: '#ff7a1a', weight: 5, opacity: .95 };

function renderFeatures() {
  featLayer.clearLayers();
  const interactive = !editor && !picking && !measure;
  data.areas.forEach(a => a.parts.forEach(p => {
    // Jordsameie stiplet, egne teiger heltrukket. Enklaver blir hull med grå fyll.
    L.polygon([p.outer, ...(p.holes || [])], { color: '#e5372b', weight: p.sameie ? 3 : 4, dashArray: p.sameie ? '10 7' : null, fill: true, fillOpacity: p.sameie ? 0.03 : 0.06, interactive })
      .bindPopup(() => areaPopup(a, p)).addTo(featLayer);
    (p.holes || []).forEach(h => L.polygon(h, { color: '#e5372b', weight: 2, dashArray: '4 4', fillColor: '#000', fillOpacity: 0.2, interactive })
      .bindPopup(`<b>Annen eiendom</b><br><small>Enklave inne i ${esc(a.name)} – ikke en del av jaktområdet</small>`).addTo(featLayer));
  }));
  data.trails.forEach(t => {
    // bred usynlig linje gjør det lett å treffe med fingeren
    const hit = L.polyline(t.pts, { weight: 22, opacity: 0, interactive });
    const line = L.polyline(t.pts, Object.assign({ interactive: false }, trailStyle(t)));
    hit.bindPopup(() => popupHtml(t.name || TYPE_NAME[t.type], TYPE_NAME[t.type] + ' · ' + Geo.fmtDist(Geo.lineLength(t.pts)), 't', t.id));
    featLayer.addLayer(line); featLayer.addLayer(hit);
  });
  data.posts.forEach(p => {
    L.marker([p.lat, p.lng], { icon: L.divIcon({ className: '', html: '<div class="postpin"></div>', iconSize: [18, 18], iconAnchor: [9, 9] }), interactive })
      .bindTooltip(esc(p.name), { permanent: true, direction: 'right', offset: [10, 0], className: 'hunter-label' })
      .bindPopup(() => popupHtml(p.name || 'Post', me ? Geo.fmtDist(Geo.dist([me.lat, me.lng], [p.lat, p.lng])) + ' fra deg' : 'Post', 'p', p.id))
      .addTo(featLayer);
  });
  renderFeatList();
  updateZone();
}
function popupHtml(title, sub, kind, id, delLabel = 'Slett') {
  return `<b>${esc(title)}</b><br><small>${esc(sub)}</small><div class="row wrap">` +
    `<button class="btn ghost" data-act="rename" data-k="${kind}" data-id="${esc(id)}">Endre navn</button>` +
    `<button class="btn danger" data-act="del" data-k="${kind}" data-id="${esc(id)}">${esc(delLabel)}</button></div>`;
}
function areaPopup(a, p) {
  const sub = [p.label ? (p.sameie ? 'Jordsameie ' : 'Teig ') + p.label : (p.sameie ? 'Jordsameie' : ''), Geo.fmtArea(partArea(p)), p.acc === 'Rødt' ? 'usikker grense' : ''].filter(Boolean).join(' · ');
  return popupHtml(a.name, sub, 'a', a.id, 'Fjern eiendom');
}
map.on('popupopen', e => {
  e.popup.getElement().querySelectorAll('[data-act]').forEach(b => b.onclick = () => { map.closePopup(); featAction(b.dataset.act, b.dataset.k, b.dataset.id); });
});
async function featAction(act, k, id) {
  if (act === 'zoom') {
    if (k === 'a') { const a = data.areas.find(x => x.id === id); if (a) fitRings(a.parts.map(p => p.outer)); }
    if (k === 't') { const t = data.trails.find(x => x.id === id); if (t) map.fitBounds(L.polyline(t.pts).getBounds(), { padding: [40, 40] }); }
    if (k === 'p') { const p = data.posts.find(x => x.id === id); if (p) map.setView([p.lat, p.lng], 17); }
    follow = false; updateFollowBtn(); closeSheet(); return;
  }
  if (act === 'rename') {
    const arr = k === 'a' ? data.areas : k === 't' ? data.trails : data.posts, o = arr.find(x => x.id === id);
    if (!o) return;
    const r = await askName('Nytt navn', o.name); if (!r) return;
    o.name = r.name; commit();
  }
  if (act === 'del') {
    const a = k === 'a' && data.areas.find(x => x.id === id);
    const what = k === 'a' ? `eiendommen «${a ? a.name : ''}»` : k === 't' ? 'denne stien' : 'denne posten';
    const ok = await modal({ title: k === 'a' ? 'Fjerne eiendom?' : 'Slette?', body: `<p>Vil du fjerne ${esc(what)}? Den forsvinner også hos de andre i gruppa.</p>`, buttons: [{ label: 'Avbryt', value: false, cls: 'ghost' }, { label: k === 'a' ? 'Fjern' : 'Slett', value: true, cls: 'danger' }] });
    if (!ok) return;
    if (k === 'a') data.areas = data.areas.filter(x => x.id !== id);
    if (k === 't') data.trails = data.trails.filter(x => x.id !== id);
    if (k === 'p') data.posts = data.posts.filter(x => x.id !== id);
    commit();
  }
}
function commit() {
  syncBoundaries(data);
  data.updated = Date.now();
  store.set('data', data);
  renderFeatures();
  publishData();
}
function fitRings(rings) {
  if (!rings.length) return;
  map.fitBounds(L.featureGroup(rings.map(r => L.polygon(r))).getBounds(), { padding: [40, 40] });
  follow = false; updateFollowBtn();
}
function fitProperty() {
  const g = [];
  allParts().forEach(p => g.push(L.polygon(p.outer)));
  if (!g.length) data.trails.forEach(t => g.push(L.polyline(t.pts)));
  if (!g.length) { toast('Ingen eiendom eller stier ennå – legg til under «Område».'); return; }
  map.fitBounds(L.featureGroup(g).getBounds(), { padding: [40, 40] });
  follow = false; updateFollowBtn();
}

/* ---------- Egen posisjon og grense ---------- */
let lastPub = 0, lastPubPos = null, alarmSnoozeUntil = 0, lastAlarmAt = 0;
function onPosition(pos) {
  const c = pos.coords;
  me = { lat: c.latitude, lng: c.longitude, acc: Math.round(c.accuracy), ts: Date.now() };
  const ll = [me.lat, me.lng];
  if (!meMarker) {
    meAcc = L.circle(ll, { radius: me.acc, color: cfg.color, weight: 1, fillOpacity: .12, interactive: false }).addTo(map);
    meMarker = L.marker(ll, { icon: hunterIcon(cfg.color, cfg.name), zIndexOffset: 1000 }).bindTooltip('Meg', { permanent: true, direction: 'top', offset: [0, -12], className: 'hunter-label' })
      .on('click', () => { if (measure && me) addMeasurePoint(null, mePoint()); })
      .addTo(map);
    map.setView(ll, Math.max(map.getZoom(), 16));
  } else {
    meMarker.setLatLng(ll); meAcc.setLatLng(ll).setRadius(me.acc);
  }
  moveMeasureRef('me', ll);
  if (follow) map.panTo(ll, { animate: true });
  if (rec && me.acc <= 35) {
    const lastP = rec.pts[rec.pts.length - 1];
    if (!lastP || Geo.dist(lastP, ll) >= 8) { rec.pts.push(ll); rec.line.setLatLngs(rec.pts); updateRecInfo(); }
  }
  updateZone();
  const moved = lastPubPos ? Geo.dist(lastPubPos, ll) : Infinity;
  if (Date.now() - lastPub > 15000 || (moved > 5 && Date.now() - lastPub > 3000)) publishPos();
  if (!$('#sheet').hidden && activePanel === 'team') renderTeam();
}
function onPosError(err) {
  const t = err.code === 1 ? 'Posisjon ikke tillatt – slå på stedstjenester for nettleseren' : 'Finner ikke GPS-posisjon';
  setZoneUI('unknown', t);
  if (err.code === 1) toast(t, 8000);
}
function setZoneUI(state, text) {
  $('#zone').className = 'zone zone-' + state;
  $('#zoneText').textContent = text;
}
function updateZone() {
  if (!me) return;
  const p = [me.lat, me.lng];
  const parts = allParts();
  const z = Geo.zone(p, parts, +cfg.warn || 0);
  zoneInfo = z;
  const accTxt = me.acc > 30 ? ` (±${me.acc} m)` : '';
  if (z.state === 'none') setZoneUI('unknown', 'Ingen eiendom lagt inn' + accTxt);
  else if (z.state === 'inside') setZoneUI('inside', `Innenfor · ${Geo.fmtDist(z.edge)} til grensen${accTxt}`);
  else if (z.state === 'near') setZoneUI('near', `Nær grensen · ${Geo.fmtDist(z.edge)}${accTxt}`);
  else if (z.enclave) setZoneUI('outside', `ANNEN EIENDOM · ${Geo.fmtDist(z.edge)}${accTxt}`);
  else setZoneUI('outside', `UTENFOR · ${Geo.fmtDist(z.edge)}${accTxt}`);

  const prev = zoneState, prevEnclave = zoneEnclave; zoneState = z.state; zoneEnclave = !!z.enclave;
  const back = () => { const q = Geo.nearestEdgePoint(p, Geo.allRings(parts)); return q ? Geo.compass(Geo.bearing(p, q)) : ''; };
  if (z.state === 'outside' && (prev !== 'outside' || prevEnclave !== zoneEnclave || (Date.now() - lastAlarmAt > 30000 && Date.now() > alarmSnoozeUntil))) {
    const title = z.enclave ? 'Du er på en annen eiendom!' : 'Du er utenfor grensen!';
    const text = z.enclave ? `En enklave inne i jaktområdet. Gå mot ${back()} (${Geo.fmtDist(z.edge)}) for å komme ut av den.` : `${Geo.fmtDist(z.edge)} utenfor. Gå mot ${back()} for å komme inn igjen.`;
    showAlarm(title, text, false);
    beep(880, 4); buzz([400, 150, 400, 150, 600]); lastAlarmAt = Date.now();
    notify(title, text);
  } else if (z.state === 'near' && prev === 'inside') {
    showAlarm('Nær grensen', `${Geo.fmtDist(z.edge)} til grensen (${back()}).`, true);
    beep(660, 2); buzz([250, 120, 250]);
    notify('Nær grensen', `${Geo.fmtDist(z.edge)} til grensen (${back()}).`);
  } else if (z.state === 'inside' && (prev === 'outside' || prev === 'near')) {
    $('#alarm').hidden = true;
    if (prev === 'outside') { toast('Tilbake innenfor grensen'); buzz(120); }
  } else if (z.state === 'near' && prev === 'outside') {
    $('#alarm').hidden = true; toast('Tilbake innenfor grensen'); buzz(120);
  }
  if (prev !== z.state && prev !== 'unknown') publishPos();
}
function showAlarm(title, text, near) {
  $('#alarmTitle').textContent = title; $('#alarmText').textContent = text;
  $('#alarm').classList.toggle('near', near); $('#alarm').hidden = false;
}
$('#alarmOk').onclick = () => { $('#alarm').hidden = true; alarmSnoozeUntil = Date.now() + 120000; };

let watchId = null, bgWatcher = null;
async function startNativeGPS() {
  if (bgWatcher != null) return;
  await setupNotifications();
  try {
    bgWatcher = await BG.addWatcher({
      backgroundTitle: 'Jakt pågår', backgroundMessage: 'Deler posisjonen med laget og passer på grensen',
      requestPermissions: true, stale: false, distanceFilter: 3
    }, (loc, err) => {
      if (err) {
        if (err.code === 'NOT_AUTHORIZED') {
          setZoneUI('unknown', 'Posisjon ikke tillatt');
          modal({ title: 'Trenger posisjon', body: '<p>Appen må få bruke posisjonen. Velg «Tillat hele tiden» eller «Mens appen er i bruk».</p>', buttons: [{ label: 'Senere', value: false, cls: 'ghost' }, { label: 'Åpne innstillinger', value: true, cls: 'primary' }] })
            .then(v => { if (v) BG.openSettings(); });
        }
        return;
      }
      if (client && !client.connected) { try { client.reconnect(); } catch { } }
      onPosition({ coords: { latitude: loc.latitude, longitude: loc.longitude, accuracy: loc.accuracy } });
    });
  } catch { setZoneUI('unknown', 'Klarte ikke å starte GPS'); }
}
async function stopNativeGPS() {
  if (bgWatcher == null) return;
  try { await BG.removeWatcher({ id: bgWatcher }); } catch { }
  bgWatcher = null; setZoneUI('unknown', 'Sporing er slått av');
}
function startGPS() {
  if (NATIVE) { if (cfg.track) startNativeGPS(); else setZoneUI('unknown', 'Sporing er slått av'); return; }
  if (!navigator.geolocation) { setZoneUI('unknown', 'Telefonen støtter ikke posisjon'); return; }
  if (watchId != null) navigator.geolocation.clearWatch(watchId);
  watchId = navigator.geolocation.watchPosition(onPosition, onPosError, { enableHighAccuracy: true, maximumAge: 3000, timeout: 30000 });
}

/* ---------- Følg meg ---------- */
function updateFollowBtn() { $('#btnLocate').classList.toggle('active', follow); }
map.on('dragstart', () => { follow = false; updateFollowBtn(); });
$('#btnLocate').onclick = () => { follow = true; updateFollowBtn(); if (me) map.setView([me.lat, me.lng], Math.max(map.getZoom(), 16)); else startGPS(); };
$('#btnFit').onclick = fitProperty;
$('#btnLayers').onclick = () => { $('#layerMenu').hidden = !$('#layerMenu').hidden; };
$$('#layerMenu button').forEach(b => b.onclick = () => { setLayer(b.dataset.layer); $('#layerMenu').hidden = true; });
map.on('click', () => { $('#layerMenu').hidden = true; });

/* ---------- Andre jegere ---------- */
function peerAge(ts) {
  const s = Math.round((Date.now() - ts) / 1000);
  if (s < 60) return 'nå nettopp';
  if (s < 3600) return Math.round(s / 60) + ' min siden';
  return Math.round(s / 3600) + ' t siden';
}
function upsertPeer(p) {
  if (!p || p.id === cfg.id || typeof p.lat !== 'number') return;
  const old = peers[p.id];
  const ll = [p.lat, p.lng];
  const stale = Date.now() - p.ts > 180000;
  const cls = (stale ? 'stale ' : '') + (p.zone === 'outside' ? 'out' : '');
  if (old && old.marker) {
    old.marker.setLatLng(ll).setIcon(hunterIcon(p.color, p.name, cls));
    old.marker.setTooltipContent(esc(p.name));
  } else {
    p.marker = L.marker(ll, { icon: hunterIcon(p.color, p.name, cls), zIndexOffset: 500 })
      .bindTooltip(esc(p.name), { permanent: true, direction: 'top', offset: [0, -12], className: 'hunter-label' })
      .on('click', ev => {
        const q = peers[p.id];
        if (measure && q) return addMeasurePoint(null, peerPoint(q));
        map.setView(ev.target.getLatLng(), Math.max(map.getZoom(), 16)); follow = false; updateFollowBtn();
      })
      .addTo(peerLayer);
  }
  if (old) p.marker = p.marker || old.marker;
  // varsle når kompisen går ut av grensen
  if (old && old.zone !== 'outside' && p.zone === 'outside' && !stale) {
    toast(`<b>${esc(p.name)}</b> er utenfor grensen`); buzz([200, 100, 200]); beep(520, 2);
    notify(`${p.name} er utenfor grensen`, 'Sjekk kartet');
  }
  if (!old && !stale) toast(`<b>${esc(p.name)}</b> er med på kartet`);
  peers[p.id] = p;
  moveMeasureRef('peer:' + p.id, ll);
  if (!$('#sheet').hidden && activePanel === 'team') renderTeam();
}
function removePeer(id) {
  if (peers[id] && peers[id].marker) peerLayer.removeLayer(peers[id].marker);
  delete peers[id];
}
setInterval(() => { Object.values(peers).forEach(p => upsertPeer(Object.assign({}, p, { marker: p.marker }))); }, 30000);

/* ---------- MQTT ---------- */
let client = null, gotRemoteData = false;
function setConn(state, text) { $('#conn').className = 'conn ' + state; $('#connText').textContent = text; }
function connect() {
  if (client) { try { client.end(true); } catch { } }
  const url = cfg.broker || DEFAULT_BROKER;
  setConn('wait', 'Kobler til …');
  client = mqtt.connect(url, { clientId: 'jakt_' + cfg.id + '_' + Math.random().toString(16).slice(2, 6), keepalive: 30, reconnectPeriod: 4000, connectTimeout: 15000, clean: true });
  client.on('connect', () => {
    setConn('on', 'Tilkoblet');
    client.subscribe(topicBase + '/#', { qos: 0 });
    publishPos();
    // hvis vi har nyere data lokalt enn det som ligger på serveren, send den
    setTimeout(() => { if (!gotRemoteData && data.updated) publishData(); }, 4000);
  });
  client.on('reconnect', () => setConn('wait', 'Kobler til …'));
  client.on('offline', () => setConn('off', 'Ingen dekning'));
  client.on('close', () => { if (!client.connected) setConn('off', 'Frakoblet'); });
  client.on('error', () => setConn('off', 'Feil ved tilkobling'));
  client.on('message', async (topic, payload) => {
    const sub = topic.slice(topicBase.length + 1);
    const raw = payload.toString();
    if (!raw) { if (sub.startsWith('pos/')) removePeer(sub.slice(4)); return; }
    let m; try { m = await open(raw); } catch { return; } // feil kode / ukjent
    if (sub.startsWith('pos/')) upsertPeer(m);
    else if (sub === 'data') {
      gotRemoteData = true;
      if (m.updated > data.updated) {
        const first = !data.updated;
        data = normalizeData(m);
        store.set('data', data); renderFeatures();
        if (!first && m.by !== cfg.name) toast(`Kartet ble oppdatert av <b>${esc(m.by || 'en annen')}</b>`);
        if (first) fitProperty();
      } else if (m.updated < data.updated) publishData();
    } else if (sub === 'msg') receiveMsg(m);
  });
}
async function publish(sub, obj, retain) {
  if (!client || !cryptoKey) return;
  client.publish(topicBase + '/' + sub, await seal(obj), { qos: 0, retain: !!retain });
}
function publishPos() {
  if (!me || !client || !client.connected) return;
  lastPub = Date.now(); lastPubPos = [me.lat, me.lng];
  publish('pos/' + cfg.id, { id: cfg.id, name: cfg.name, color: cfg.color, lat: me.lat, lng: me.lng, acc: me.acc, ts: me.ts, zone: zoneState }, true);
}
function publishData() {
  if (!client || !client.connected) return;
  publish('data', Object.assign({}, data, { by: cfg.name }), true);
}
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible') { if (!NATIVE) startGPS(); if (client && !client.connected) client.reconnect(); publishPos(); if (cfg.wake) wake(true); }
});

/* ---------- Meldinger ---------- */
$('#msgGrid').innerHTML = MSGS.map((m, i) => `<button data-i="${i}" class="${m.warn ? 'warn' : ''}">${esc(m.text)}</button>`).join('');
$('#msgGrid').onclick = e => {
  const i = e.target.closest('button')?.dataset.i; if (i == null) return;
  if (!client || !client.connected) { toast('Ingen forbindelse – meldingen sendes når dekningen er tilbake'); }
  const m = { id: cfg.id, name: cfg.name, color: cfg.color, text: MSGS[i].text, lat: me?.lat, lng: me?.lng, ts: Date.now() };
  publish('msg', m, false);
  logMsg(m); toast('Sendt: ' + esc(m.text)); closeSheet();
};
function logMsg(m) {
  msgLog.unshift({ name: m.name, color: m.color, text: m.text, ts: m.ts, lat: m.lat, lng: m.lng });
  msgLog.length = Math.min(msgLog.length, 30);
  store.set('msglog', msgLog); renderMsgLog();
}
function receiveMsg(m) {
  if (m.id === cfg.id || Date.now() - m.ts > 600000) return;
  logMsg(m);
  let where = '';
  if (typeof m.lat === 'number') {
    if (me) { const ll = [me.lat, me.lng], q = [m.lat, m.lng]; where = ` · ${Geo.fmtDist(Geo.dist(ll, q))} ${Geo.compass(Geo.bearing(ll, q))}`; }
    const mk = L.marker([m.lat, m.lng], { icon: L.divIcon({ className: '', html: `<span class="msgpin">${esc(m.name)}: ${esc(m.text)}</span>`, iconSize: [0, 0] }), interactive: false }).addTo(msgLayer);
    setTimeout(() => msgLayer.removeLayer(mk), 5 * 60000);
  }
  const urgent = /hjelp|skadeskutt/i.test(m.text);
  toast(`<b>${esc(m.name)}:</b> ${esc(m.text)}${esc(where)}`, urgent ? 15000 : 7000);
  buzz(urgent ? [500, 150, 500, 150, 500] : [150, 80, 150]); beep(urgent ? 990 : 740, urgent ? 4 : 2);
  notify(`${m.name}: ${m.text}`, where.replace(/^ · /, ''), urgent);
}
function renderMsgLog() {
  $('#msgLog').innerHTML = msgLog.length ? msgLog.slice(0, 15).map(m => `<li><span class="dot" style="background:${esc(m.color)}"></span><span class="grow"><b>${esc(m.name)}: ${esc(m.text)}</b><small>${new Date(m.ts).toLocaleTimeString('no', { hour: '2-digit', minute: '2-digit' })}</small></span></li>`).join('') : '<li class="empty">Ingen meldinger ennå</li>';
}

/* ---------- Tegning ---------- */
let editor = null, picking = false;
function startDraw(mode) {
  if (measure) endMeasure();
  closeSheet();
  editor = { mode, pts: [], shape: null, verts: L.layerGroup().addTo(map) };
  renderFeatures(); // gjør eksisterende ikke-klikkbare
  $('#drawTitle').textContent = 'Tegn ' + TYPE_NAME[mode].toLowerCase();
  $('#drawHelp').textContent = mode === 'post' ? 'Trykk der posten skal stå' : mode === 'boundary' ? 'Trykk på hvert hjørne langs grensen' : 'Trykk langs stien, punkt for punkt';
  $('#dUndo').hidden = mode === 'post';
  $('#drawBar').hidden = false; $('#tabbar').style.visibility = 'hidden';
  follow = false; updateFollowBtn();
}
function redrawEditor() {
  const e = editor; if (!e) return;
  if (e.shape) map.removeLayer(e.shape);
  e.verts.clearLayers();
  if (e.mode === 'boundary') e.shape = L.polygon(e.pts, { color: '#e5372b', weight: 3, dashArray: '6 6', fillOpacity: .08, interactive: false });
  else e.shape = L.polyline(e.pts, Object.assign(trailStyle({ type: e.mode }), { interactive: false }));
  e.shape.addTo(map);
  e.pts.forEach(p => L.marker(p, { icon: L.divIcon({ className: '', html: '<div class="vertex"></div>', iconSize: [14, 14], iconAnchor: [7, 7] }), interactive: false }).addTo(e.verts));
}
async function addEditorPoint(ll) {
  if (!editor) return;
  if (editor.mode === 'post') {
    const r = await askName('Navn på posten', 'Post ' + (data.posts.length + 1));
    endDraw();
    if (r) { data.posts.push({ id: uid(), name: r.name, lat: ll[0], lng: ll[1] }); commit(); }
    return;
  }
  editor.pts.push(ll); redrawEditor();
}
map.on('click', e => {
  const ll = [e.latlng.lat, e.latlng.lng];
  if (measure) addMeasurePoint(ll); else if (picking) pickAt(ll); else if (editor) addEditorPoint(ll);
});
$('#dUndo').onclick = () => { if (editor) { editor.pts.pop(); redrawEditor(); } };
$('#dHere').onclick = () => { if (!me) return toast('Venter på GPS …'); if (picking) pickAt([me.lat, me.lng]); else addEditorPoint([me.lat, me.lng]); };
$('#dCancel').onclick = () => { if (picking) endPick(); else endDraw(); };
$('#dDone').onclick = async () => {
  const e = editor; if (!e) return;
  if (e.mode === 'post') return endDraw();
  if (e.mode === 'boundary') {
    if (e.pts.length < 3) return toast('En grense trenger minst 3 punkter');
    const pts = e.pts.slice(); endDraw(); saveBoundary(pts);
  } else {
    if (e.pts.length < 2) return toast('En sti trenger minst 2 punkter');
    const pts = e.pts.slice(), type = e.mode;
    const r = await askName('Navn på ' + TYPE_NAME[type].toLowerCase(), TYPE_NAME[type] + ' ' + (data.trails.filter(t => t.type === type).length + 1));
    endDraw();
    if (r) { data.trails.push({ id: uid(), type, name: r.name, pts, by: cfg.name }); commit(); }
  }
};
async function saveBoundary(pts) {
  const n = data.areas.filter(a => a.src === 'tegnet').length + 1;
  const r = await askName('Navn på grensen', 'Tegnet grense' + (n > 1 ? ' ' + n : ''));
  if (!r) return;
  data.areas.push({ id: uid(), name: r.name, src: 'tegnet', mat: null, parts: [{ outer: pts, holes: [] }] });
  commit(); toast(`«${esc(r.name)}» lagt til i jaktområdet`);
}
function endDraw() {
  if (editor) { if (editor.shape) map.removeLayer(editor.shape); map.removeLayer(editor.verts); }
  editor = null; $('#drawBar').hidden = true; $('#tabbar').style.visibility = '';
  renderFeatures();
}

/* ---------- Opptak mens man går ---------- */
let rec = null;
function startRec(type) {
  if (measure) endMeasure();
  closeSheet();
  if (!me) toast('Venter på GPS – opptaket starter når posisjonen er klar');
  rec = { type, pts: me ? [[me.lat, me.lng]] : [], line: null };
  rec.line = (type === 'boundary' ? L.polyline(rec.pts, { color: '#e5372b', weight: 4, dashArray: '6 6' }) : L.polyline(rec.pts, trailStyle({ type }))).addTo(map);
  $('#recTitle').textContent = type === 'boundary' ? 'Går grensen' : 'Tar opp ' + TYPE_NAME[type].toLowerCase();
  $('#recBar').hidden = false; $('#tabbar').style.visibility = 'hidden';
  follow = true; updateFollowBtn(); updateRecInfo();
  if (NATIVE && bgWatcher == null) startNativeGPS();
  if (!cfg.wake) wake(true);
}
function updateRecInfo() { if (rec) $('#recInfo').textContent = `${rec.pts.length} punkter · ${Geo.fmtDist(Geo.lineLength(rec.pts))}` + (NATIVE ? ' · fortsetter med skjermen av' : ' · hold skjermen på'); }
function stopRec() { if (rec) map.removeLayer(rec.line); rec = null; $('#recBar').hidden = true; $('#tabbar').style.visibility = ''; if (!cfg.wake) wake(false); }
$('#rCancel').onclick = stopRec;
$('#rDone').onclick = async () => {
  if (!rec) return;
  const { type, pts } = rec;
  if (type === 'boundary') {
    if (pts.length < 3) return toast('For få punkter ennå');
    stopRec(); saveBoundary(pts);
  } else {
    if (pts.length < 2) return toast('For få punkter ennå');
    stopRec();
    const r = await askName('Navn på stien', TYPE_NAME[type] + ' ' + (data.trails.filter(t => t.type === type).length + 1));
    if (r) { data.trails.push({ id: uid(), type, name: r.name, pts, by: cfg.name }); commit(); }
  }
};

/* ---------- Avstandsmåling ----------
   Punkt: { ll:[lat,lng], ref:'me'|'peer:<id>'|null, name, snap }. Punkter festet til deg eller en kompis
   følger posisjonen, så avstanden oppdateres mens dere går. */
const RINGS = [50, 100, 150, 200];
const M_PER_DEG = 6371000 * Math.PI / 180; // samme jordradius som Leaflet og Geo
const measureLayer = L.layerGroup();
let measure = null;
const mePoint = () => ({ ll: [me.lat, me.lng], ref: 'me', name: 'deg', snap: true });
const peerPoint = p => ({ ll: [p.lat, p.lng], ref: 'peer:' + p.id, name: p.name, snap: true });
const mIcon = html => L.divIcon({ className: '', html, iconSize: [0, 0] });

function startMeasure() {
  if (measure) return endMeasure();
  if (editor) endDraw();
  if (picking) endPick();
  closeSheet(); $('#layerMenu').hidden = true;
  measure = { pts: [] };
  // Er du synlig på kartet, måles det fra deg
  if (me && map.getBounds().contains([me.lat, me.lng])) measure.pts.push(mePoint());
  measureLayer.addTo(map);
  map.doubleClickZoom.disable(); // dobbelttrykk skal ikke gi to punkter og zoom
  $('#measureBar').hidden = false; $('#recBar').hidden = true; $('#tabbar').style.visibility = 'hidden';
  $('#btnMeasure').classList.add('active');
  follow = false; updateFollowBtn();
  renderFeatures(); // stier og eiendommer tar ikke imot trykk mens man måler
  renderMeasure();
}
function endMeasure() {
  measure = null;
  measureLayer.clearLayers(); measureLayer.remove();
  map.doubleClickZoom.enable();
  $('#measureBar').hidden = true; $('#btnMeasure').classList.remove('active');
  if (rec) $('#recBar').hidden = false; else $('#tabbar').style.visibility = '';
  renderFeatures();
}
// Trykk nær deg, en kompis eller en post fester punktet dit
function snapPoint(ll) {
  const at = map.latLngToContainerPoint(ll), cands = [];
  if (me) cands.push(mePoint());
  Object.values(peers).forEach(p => cands.push(peerPoint(p)));
  data.posts.forEach(p => cands.push({ ll: [p.lat, p.lng], ref: null, name: p.name || 'posten', snap: true }));
  let best = null, bd = 24;
  cands.forEach(c => { const d = at.distanceTo(map.latLngToContainerPoint(c.ll)); if (d < bd) { bd = d; best = c; } });
  return best;
}
function addMeasurePoint(ll, p) {
  if (!measure) return;
  p = p || snapPoint(ll) || { ll, ref: null, name: '' };
  const last = measure.pts[measure.pts.length - 1];
  if (last && (p.ref ? last.ref === p.ref : map.latLngToContainerPoint(last.ll).distanceTo(map.latLngToContainerPoint(p.ll)) < 8)) return;
  measure.pts.push(p);
  renderMeasure();
}
function moveMeasureRef(ref, ll) {
  if (!measure || !measure.pts.some(p => p.ref === ref)) return;
  measure.pts.forEach(p => { if (p.ref === ref) p.ll = ll; });
  renderMeasure();
}
function renderMeasure() {
  if (!measure) return;
  measureLayer.clearLayers();
  const pts = measure.pts, lls = pts.map(p => p.ll), n = pts.length;
  if (n) drawRings(lls[0]);
  if (n > 1) {
    L.polyline(lls, { color: '#fff', weight: 7, opacity: .9, interactive: false }).addTo(measureLayer);
    L.polyline(lls, { color: '#111', weight: 3, dashArray: '10 8', interactive: false }).addTo(measureLayer);
  }
  let sum = 0;
  const right = map.getSize().x - 110;
  pts.forEach((p, i) => {
    if (i) sum += Geo.dist(lls[i - 1], lls[i]);
    if (!p.snap) L.marker(p.ll, { icon: L.divIcon({ className: '', html: '<div class="mvertex"></div>', iconSize: [14, 14], iconAnchor: [7, 7] }), interactive: false, keyboard: false }).addTo(measureLayer);
    // Avstanden står til høyre for punktet, eller til venstre når punktet er nær høyre kant
    const side = map.latLngToContainerPoint(p.ll).x > right ? ' left' : '';
    if (i) L.marker(p.ll, { icon: mIcon(`<span class="mlabel${side}">${Geo.fmtDist(sum)}</span>`), interactive: false, keyboard: false, zIndexOffset: 2000 }).addTo(measureLayer);
  });
  const first = pts[0], last = pts[n - 1];
  let big = '–', info;
  if (!n) info = 'Trykk på kartet for å sette startpunkt';
  else if (n === 1) info = first.ref === 'me' ? 'Måler fra deg. Trykk der du vil vite avstanden til.' : first.name ? `Fra ${first.name}. Trykk på neste punkt.` : 'Startpunkt satt. Trykk på neste punkt.';
  else {
    const brg = Geo.bearing(lls[0], lls[n - 1]), dir = `${Geo.compass(brg)} (${Math.round(brg) % 360}°)`;
    big = Geo.fmtDist(sum);
    info = n === 2 ? `${dir} fra ${first.name || 'startpunktet'}${last.name ? ' til ' + last.name : ''}`
      : `${n - 1} strekk · luftlinje ${Geo.fmtDist(Geo.dist(lls[0], lls[n - 1]))} ${dir}`;
  }
  if (n && me && me.acc > 10 && pts.some(p => p.ref === 'me')) info += ` · GPS ±${me.acc} m`;
  $('#msDist').textContent = big; $('#msInfo').textContent = info;
  $('#msUndo').disabled = $('#msClear').disabled = !n;
}
// Ringer på 50–200 m rundt startpunktet. Tallene står i sør (navnene til jegerne står i nord)
// og skjules når ringene ligger for tett.
function drawRings(c) {
  const at = map.latLngToContainerPoint(c);
  const gap = at.distanceTo(map.latLngToContainerPoint([c[0] + 50 / M_PER_DEG, c[1]]));
  if (gap < 10) return;
  RINGS.forEach(r => {
    L.circle(c, { radius: r, color: '#000', weight: 4, opacity: .3, fill: false, interactive: false }).addTo(measureLayer);
    L.circle(c, { radius: r, color: '#fff', weight: 2, opacity: .95, dashArray: '6 7', fill: false, interactive: false }).addTo(measureLayer);
    if (gap >= 26) L.marker([c[0] - r / M_PER_DEG, c[1]], { icon: mIcon(`<span class="mring-label">${r} m</span>`), interactive: false, keyboard: false }).addTo(measureLayer);
  });
}
$('#btnMeasure').onclick = startMeasure;
$('#msUndo').onclick = () => { if (measure && measure.pts.length) { measure.pts.pop(); renderMeasure(); } };
$('#msClear').onclick = () => { if (measure) { measure.pts = []; renderMeasure(); } };
$('#msMe').onclick = () => {
  if (!measure) return;
  if (!me) return toast('Venter på GPS …');
  measure.pts = [mePoint(), ...measure.pts.filter(p => p.ref !== 'me')];
  renderMeasure();
  const lls = measure.pts.map(p => p.ll);
  if (lls.length > 1) map.fitBounds(L.latLngBounds(lls), { paddingTopLeft: [40, 80], paddingBottomRight: [70, 200], maxZoom: 17 });
  else map.panTo(lls[0]);
};
$('#msDone').onclick = endMeasure;
map.on('moveend', () => { if (measure) renderMeasure(); });
document.addEventListener('keydown', e => { if (e.key === 'Escape' && measure && $('#modal').hidden) endMeasure(); });

/* ---------- Skjerm på ---------- */
let wakeLock = null;
async function wake(on) {
  if (NATIVE) return; // appen sporer i bakgrunnen uansett
  try {
    if (on && 'wakeLock' in navigator) { if (!wakeLock) { wakeLock = await navigator.wakeLock.request('screen'); wakeLock.addEventListener('release', () => { wakeLock = null; }); } }
    else if (!on && wakeLock) { await wakeLock.release(); wakeLock = null; }
  } catch { }
}

/* ---------- Import / eksport ---------- */
$('#importFile').onchange = async e => {
  const f = e.target.files[0]; e.target.value = ''; if (!f) return;
  let res;
  try { res = Geo.parseFile(f.name, await f.text()); } catch (err) { return toast('Klarte ikke å lese filen'); }
  const nb = (res.polys || []).filter(p => p.outer.length >= 3), nl = res.lines.filter(l => l.pts.length >= 2), np = res.points;
  if (!nb.length && !nl.length && !np.length) return toast('Fant ingen grenser, stier eller punkter i filen');
  let lineType = 'jakt';
  const defName = f.name.replace(/\.[^.]+$/, '').replace(/[-_]+/g, ' ').slice(0, 40);
  const body = `<p>Fant ${nb.length} flate(r), ${nl.length} linje(r) og ${np.length} punkt(er).</p>` +
    (nb.length || nl.length ? `<label>Navn på eiendommen<input id="impName" maxlength="40" value="${esc(defName)}"></label>` : '') +
    (nb.length ? `<p class="muted small">Flatene legges til som en ny eiendom i jaktområdet.</p>` : '') +
    (data.areas.length && nb.length ? `<label class="check"><input type="checkbox" id="impReplace"> Fjern eiendommene som er lagt inn fra før</label>` : '') +
    (nl.length ? `<p><b>Linjer importeres som:</b></p><div class="seg" id="impType"><button class="btn" data-v="jakt" aria-pressed="true">Jaktsti</button><button class="btn" data-v="hjort" aria-pressed="false">Hjortesti</button><button class="btn" data-v="boundary" aria-pressed="false">Grense</button></div>` : '') +
    (np.length ? `<p>Punkter blir poster.</p>` : '');
  const ok = await modal({
    title: 'Importer ' + f.name, body, buttons: [{ label: 'Avbryt', value: false, cls: 'ghost' }, { label: 'Importer', value: true, cls: 'primary' }],
    onOpen: () => $$('#impType button').forEach(b => b.onclick = () => { lineType = b.dataset.v; $$('#impType button').forEach(x => x.setAttribute('aria-pressed', x === b)); })
  });
  if (!ok) return;
  if ($('#impReplace')?.checked) data.areas = [];
  const simp = r => Geo.simplifyRing(r, 0.5);
  const parts = nb.map(p => ({ outer: simp(p.outer), holes: (p.holes || []).filter(h => h.length >= 3).map(simp), sameie: !!p.sameie, label: p.label || '' }));
  nl.forEach((l, i) => {
    if (lineType === 'boundary') { if (l.pts.length >= 3) parts.push({ outer: simp(l.pts), holes: [] }); }
    else data.trails.push({ id: uid(), type: lineType, name: l.name || TYPE_NAME[lineType] + ' ' + (i + 1), pts: l.pts, by: cfg.name });
  });
  if (parts.length) data.areas.push({ id: uid(), name: ($('#impName')?.value || '').trim() || defName || 'Importert', src: 'import', mat: null, parts });
  np.forEach((p, i) => data.posts.push({ id: uid(), name: p.name || 'Post ' + (i + 1), lat: p.lat, lng: p.lng }));
  commit(); closeSheet(); fitProperty(); toast('Importert');
};
$('#cExport').onclick = () => copyText(JSON.stringify(Geo.toGeoJSON(data)), 'GeoJSON');

/* ---------- Lagre kart offline ---------- */
$('#cOffline').onclick = async () => {
  if (!('caches' in window)) return toast('Nettleseren støtter ikke lagring av kart');
  const MAX = 8000, mb = n => Math.round(n * 0.025);
  const b = map.getBounds();
  const choices = {
    area: allParts().length ? Geo.tilesAround(allParts().map(p => p.outer), 300, 10, 17) : null,
    screen: Geo.tilesFor([[b.getSouth(), b.getWest()], [b.getNorth(), b.getEast()]], 10, 17)
  };
  let pick = choices.area && choices.area.length <= MAX ? 'area' : 'screen';
  if (choices[pick].length > MAX) return toast(`Området er for stort (${choices[pick].length} kartbiter). Zoom inn på kartet først.`);
  const opt = (v, label) => {
    const t = choices[v]; if (!t) return '';
    const big = t.length > MAX;
    return `<button class="btn opt" data-v="${v}" aria-pressed="${pick === v}" ${big ? 'disabled' : ''}><b>${label}</b><small>${t.length} kartbiter · ca. ${mb(t.length)} MB${big ? ' – for stort, zoom inn' : ''}</small></button>`;
  };
  const ok = await modal({
    title: 'Last ned kart',
    body: `<p>Zoomnivå 10–17 i «${esc($('#layerMenu .on')?.textContent || 'Topografisk')}».</p><div class="seg col" id="offPick">${opt('area', 'Rundt eiendommene (300 m margin)')}${opt('screen', 'Det som vises på skjermen')}</div><p class="muted small">Bruk wifi om mulig.</p>`,
    buttons: [{ label: 'Avbryt', value: false, cls: 'ghost' }, { label: 'Last ned', value: true, cls: 'primary' }],
    onOpen: () => $$('#offPick button').forEach(x => x.onclick = () => { pick = x.dataset.v; $$('#offPick button').forEach(y => y.setAttribute('aria-pressed', y === x)); })
  });
  if (!ok) return;
  const tiles = choices[pick];
  const cache = await caches.open('jakt-tiles');
  const tpl = LAYERS[cfg.layer].url;
  let done = 0, fail = 0;
  $('#offProg').hidden = false;
  const queue = tiles.slice();
  async function worker() {
    while (queue.length) {
      const [z, x, y] = queue.shift();
      const url = tpl.replace('{z}', z).replace('{x}', x).replace('{y}', y);
      try {
        if (!(await cache.match(url))) { const r = await fetch(url, { mode: 'cors' }); if (r.ok) await cache.put(url, r); else fail++; }
      } catch { fail++; }
      done++;
      if (done % 10 === 0 || done === tiles.length) { $('#offProg div').style.width = (done / tiles.length * 100) + '%'; $('#offText').textContent = `${done} / ${tiles.length}`; }
    }
  }
  await Promise.all([1, 2, 3, 4, 5, 6].map(worker));
  $('#offText').textContent = fail ? `Ferdig – ${fail} av ${tiles.length} feilet. Prøv igjen for å hente resten.` : `Ferdig – ${tiles.length} kartbiter lagret på telefonen.`;
};

/* ---------- Eiendom fra Kartverket ---------- */
// Åpne API-er uten nøkkel. Svarene inneholder matrikkelnummer og grenser, ikke eiere.
const KV = 'https://api.kartverket.no';
async function kvGet(path) {
  const url = KV + path;
  try {
    const r = await fetch(url);
    if (!r.ok) throw new Error('HTTP ' + r.status);
    return await r.json();
  } catch (e) {
    // Reserve i Android-appen: hent via telefonens egen nettverksstakk
    const H = NATIVE && window.Capacitor.Plugins && window.Capacitor.Plugins.CapacitorHttp;
    if (!H) throw e;
    const r = await H.get({ url, responseType: 'json' });
    if (r.status !== 200) throw new Error('HTTP ' + r.status);
    return typeof r.data === 'string' ? JSON.parse(r.data) : r.data;
  }
}
let kommuner = store.get('kommuner', null);
async function loadKommuner() {
  if (kommuner && kommuner.list && kommuner.ts > Date.now() - 30 * 864e5) return kommuner.list;
  try {
    const j = await kvGet('/kommuneinfo/v1/kommuner');
    const list = j.map(k => ({ nr: k.kommunenummer, navn: k.kommunenavnNorsk || k.kommunenavn })).sort((a, b) => a.navn.localeCompare(b.navn, 'no'));
    kommuner = { ts: Date.now(), list }; store.set('kommuner', kommuner);
    return list;
  } catch { return (kommuner && kommuner.list) || []; }
}
const kommuneNavn = nr => ((kommuner && kommuner.list) || []).find(k => k.nr === nr)?.navn || nr;
function parseKommune(txt, list) {
  const t = txt.trim(), num = t.match(/\b(\d{4})\b/);
  if (num) return list.find(k => k.nr === num[1]) || { nr: num[1], navn: num[1] };
  const low = t.toLowerCase();
  const exact = list.filter(k => k.navn.toLowerCase() === low);
  if (exact.length === 1) return exact[0];
  const start = list.filter(k => k.navn.toLowerCase().startsWith(low));
  return low && start.length === 1 ? start[0] : null;
}
const posInt = v => { const n = parseInt(String(v).trim(), 10); return n > 0 ? n : 0; };

// Steg 1: kommune + gnr/bnr, eller velg på kartet
async function addPropertyDialog(pre = {}) {
  closeSheet();
  const listP = loadKommuner();
  const v = await modal({
    title: 'Legg til eiendom',
    body: `<p class="muted small">Skriv kommune og gårds- og bruksnummer, eller trykk på eiendommen i kartet.</p>
      <label>Kommune<input id="pKom" list="pKomList" autocomplete="off" placeholder="F.eks. Sauda" value="${esc(pre.kom || '')}"></label>
      <datalist id="pKomList"></datalist>
      <div class="row">
        <label class="grow">Gårdsnr.<input id="pGnr" inputmode="numeric" maxlength="5" value="${esc(pre.gnr || '')}"></label>
        <label class="grow">Bruksnr.<input id="pBnr" inputmode="numeric" maxlength="5" value="${esc(pre.bnr || '')}"></label>
      </div>
      <details class="adv"${pre.fnr || pre.snr ? ' open' : ''}><summary>Feste- og seksjonsnummer</summary>
        <div class="row"><label class="grow">Festenr.<input id="pFnr" inputmode="numeric" maxlength="4" value="${esc(pre.fnr || '')}"></label>
        <label class="grow">Seksjonsnr.<input id="pSnr" inputmode="numeric" maxlength="4" value="${esc(pre.snr || '')}"></label></div></details>
      ${pre.err ? `<p class="err">${esc(pre.err)}</p>` : ''}`,
    buttons: [{ label: 'Avbryt', value: 0, cls: 'ghost' }, { label: 'Velg på kartet', value: 2 }, { label: 'Hent', value: 1, cls: 'primary' }],
    onOpen: () => listP.then(list => { const dl = $('#pKomList'); if (dl) dl.innerHTML = list.map(k => `<option value="${esc(k.navn)} (${k.nr})"></option>`).join(''); })
  });
  if (v === 2) return startPick();
  if (v !== 1) return;
  const f = { kom: $('#pKom').value, gnr: $('#pGnr').value, bnr: $('#pBnr').value, fnr: $('#pFnr').value, snr: $('#pSnr').value };
  const list = await listP;
  const k = parseKommune(f.kom, list);
  if (!k) return addPropertyDialog({ ...f, err: list.length ? 'Fant ikke kommunen. Velg fra listen eller skriv kommunenummeret.' : 'Fikk ikke hentet kommunelisten. Skriv kommunenummeret (4 siffer).' });
  if (!posInt(f.gnr) || !posInt(f.bnr)) return addPropertyDialog({ ...f, err: 'Skriv gårdsnummer og bruksnummer.' });
  fetchProperty({ knr: k.nr, kommune: k.navn, gnr: posInt(f.gnr), bnr: posInt(f.bnr), fnr: posInt(f.fnr), snr: posInt(f.snr) }, f);
}

// Velg på kartet: slå opp eiendommen der man trykker (eller der man står)
function startPick() {
  if (measure) endMeasure();
  closeSheet(); picking = true;
  $('#drawTitle').textContent = 'Velg eiendom';
  $('#drawHelp').textContent = 'Trykk inne på eiendommen i kartet, eller bruk posisjonen din';
  $('#dUndo').hidden = true; $('#dDone').hidden = true;
  $('#drawBar').hidden = false; $('#tabbar').style.visibility = 'hidden';
  follow = false; updateFollowBtn(); renderFeatures();
}
function endPick() {
  picking = false; $('#dDone').hidden = false;
  $('#drawBar').hidden = true; $('#tabbar').style.visibility = '';
  renderFeatures();
}
async function pickAt(ll) {
  endPick();
  toast('Slår opp eiendommen …', 2000);
  let j;
  try { j = await kvGet(`/eiendom/v1/punkt?nord=${ll[0].toFixed(7)}&ost=${ll[1].toFixed(7)}&koordsys=4258&radius=1&treffPerSide=50`); }
  catch { return modal({ title: 'Fikk ikke kontakt', body: '<p>Klarte ikke å slå opp eiendommen hos Kartverket. Sjekk dekningen og prøv igjen.</p>' }); }
  const uniq = new Map();
  (j.eiendom || []).forEach(e => {
    const m = { knr: e.kommunenummer, gnr: e.gardsnummer, bnr: e.bruksnummer, fnr: e.festenummer || 0, snr: e.seksjonsnummer || 0, sameie: !!e.uregistrertjordsameie, label: e.matrikkelnummertekst };
    uniq.set([m.knr, m.gnr, m.bnr, m.fnr, m.snr].join('-'), m);
  });
  const hits = [...uniq.values()];
  if (!hits.length) return toast('Fant ingen eiendom akkurat der. Prøv et annet punkt.');
  await loadKommuner();
  let m = hits[0];
  if (hits.length > 1) {
    const i = await modal({
      title: 'Velg bruk',
      body: `<p>${hits[0].sameie ? `Punktet ligger i jordsameiet ${esc(hits[0].label)}, som eies av flere bruk sammen.` : 'Flere eiendommer ligger akkurat her.'} Velg eiendommen du vil legge til. Du får velge om sameiet skal være med etterpå.</p>`,
      buttons: [{ label: 'Avbryt', value: -1, cls: 'ghost' }, ...hits.map((h, i) => ({ label: matTxt(h), value: i }))]
    });
    if (i == null || i < 0) return;
    m = hits[i];
  }
  m.kommune = kommuneNavn(m.knr);
  fetchProperty(m, { kom: `${m.kommune} (${m.knr})`, gnr: m.gnr, bnr: m.bnr, fnr: m.fnr || '', snr: m.snr || '' });
}

// Steg 2: hent teigene, vis dem på kartet og la brukeren velge hva som skal med
const previewLayer = L.layerGroup().addTo(map);
async function fetchProperty(m, form) {
  toast(`Henter ${esc(m.kommune)} ${matTxt(m)} fra Kartverket …`, 2500);
  let fc;
  try {
    const q = new URLSearchParams({ kommunenummer: m.knr, gardsnummer: m.gnr, bruksnummer: m.bnr, omrade: 'true' });
    if (m.fnr) q.set('festenummer', m.fnr);
    if (m.snr) q.set('seksjonsnummer', m.snr);
    fc = await kvGet('/eiendom/v1/geokoding?' + q);
  } catch { return modal({ title: 'Fikk ikke kontakt', body: '<p>Klarte ikke å hente eiendommen fra Kartverket. Sjekk dekningen og prøv igjen.</p>' }); }
  const parts = Geo.partsFromKartverket(fc);
  if (!parts.length) return addPropertyDialog({ ...form, err: `Fant ingen eiendom ${matTxt(m)} i ${m.kommune}.` });

  const own = parts.filter(p => !p.sameie);
  const groups = [...new Set(parts.filter(p => p.sameie).map(p => p.label))].map(label => ({ label, parts: parts.filter(p => p.sameie && p.label === label) }));
  const sumA = ps => Geo.fmtArea(ps.reduce((s, p) => s + partArea(p), 0));
  const holes = parts.reduce((s, p) => s + p.holes.length, 0);
  previewLayer.clearLayers();
  parts.forEach(p => L.polygon([p.outer, ...p.holes], { color: '#2f8cff', weight: 3, dashArray: p.sameie ? '10 7' : null, fillOpacity: 0.12, interactive: false }).addTo(previewLayer));
  fitRings(parts.map(p => p.outer));

  const existing = data.areas.find(a => a.mat && a.mat.knr === m.knr && a.mat.gnr === m.gnr && a.mat.bnr === m.bnr && (a.mat.fnr || 0) === (m.fnr || 0) && (a.mat.snr || 0) === (m.snr || 0));
  const ok = await modal({
    title: `${m.kommune} ${matTxt(m)}`,
    body: `<label>Navn<input id="pName" maxlength="40" value="${esc(existing ? existing.name : m.kommune + ' ' + matTxt(m))}"></label>
      <p class="muted small">Velg hva som skal være med i jaktområdet:</p>
      ${own.length ? `<label class="check"><input type="checkbox" id="pOwn" checked> ${own.length} ${own.length === 1 ? 'egen teig' : 'egne teiger'} · ${sumA(own)}</label>` : ''}
      ${groups.map((g, i) => `<label class="check"><input type="checkbox" data-sameie="${i}"${own.length ? '' : ' checked'}> Jordsameie ${esc(g.label)} · ${sumA(g.parts)}</label>`).join('')}
      ${groups.length ? '<p class="muted small">Jaktretten i et jordsameie tilhører alle eierne sammen. Ta det med hvis avtalen deres gjelder det.</p>' : ''}
      ${parts.some(p => p.acc === 'Rødt') ? '<p class="muted small">Kartverket merker noen av grensene som usikre, så den virkelige grensen kan avvike.</p>' : ''}
      ${holes ? `<p class="muted small">${holes} ${holes === 1 ? 'enklave' : 'enklaver'} (annen eiendom inne i teigene) er med. Appen varsler hvis du går inn i dem.</p>` : ''}
      ${existing ? '<p class="muted small">Eiendommen er lagt inn fra før og blir erstattet.</p>' : ''}`,
    buttons: [{ label: 'Avbryt', value: false, cls: 'ghost' }, { label: existing ? 'Oppdater' : 'Legg til', value: true, cls: 'primary' }]
  });
  previewLayer.clearLayers();
  if (!ok) return;
  const chosen = [...($('#pOwn')?.checked ? own : []), ...groups.filter((g, i) => $(`[data-sameie="${i}"]`)?.checked).flatMap(g => g.parts)];
  if (!chosen.length) return toast('Ingenting valgt – eiendommen ble ikke lagt til');
  const area = { id: existing ? existing.id : uid(), name: $('#pName').value.trim() || m.kommune + ' ' + matTxt(m), src: 'kartverket',
    mat: { knr: m.knr, kommune: m.kommune, gnr: m.gnr, bnr: m.bnr, fnr: m.fnr || 0, snr: m.snr || 0 }, parts: chosen };
  if (existing) data.areas[data.areas.indexOf(existing)] = area; else data.areas.push(area);
  commit();
  fitRings(chosen.map(p => p.outer));
  toast(`<b>${esc(area.name)}</b> ${existing ? 'oppdatert' : 'lagt til'} · ${esc(areaSub(area))}`, 6000);
}
$('#aAdd').onclick = () => addPropertyDialog();
$('#drawAddProp').onclick = () => addPropertyDialog();
$('#zone').onclick = () => { if (!data.areas.length) openSheet('list'); };

/* ---------- Paneler ---------- */
let activePanel = null;
function openSheet(name) {
  if (activePanel === name && !$('#sheet').hidden) return closeSheet();
  activePanel = name;
  $$('.panel').forEach(p => p.classList.toggle('on', p.dataset.panel === name));
  $$('#tabbar button').forEach(b => b.classList.toggle('on', b.dataset.panel === name));
  $('#sheet').hidden = false; $('#layerMenu').hidden = true;
  if (name === 'team') renderTeam();
  if (name === 'msg') renderMsgLog();
  if (name === 'list') renderFeatList();
  if (name === 'settings') fillSettings();
}
function closeSheet() { $('#sheet').hidden = true; activePanel = null; $$('#tabbar button').forEach(b => b.classList.remove('on')); }
$$('#tabbar button').forEach(b => b.onclick = () => openSheet(b.dataset.panel));
$('#sheetClose').onclick = closeSheet;
$$('[data-draw]').forEach(b => b.onclick = () => startDraw(b.dataset.draw));
$$('[data-rec]').forEach(b => b.onclick = () => startRec(b.dataset.rec));

const zoneLabel = z => ({ inside: 'innenfor', near: 'nær grensen', outside: 'UTENFOR grensen', none: '' }[z] || '');
function renderTeam() {
  const rows = [];
  rows.push(`<li><span class="dot" style="background:${esc(cfg.color)}"></span><span class="grow"><b>${esc(cfg.name)} (meg)</b><small>${me ? `GPS ±${me.acc} m · ${zoneLabel(zoneState)}` : 'venter på GPS'}</small></span></li>`);
  const list = Object.values(peers).map(p => ({ p, d: me ? Geo.dist([me.lat, me.lng], [p.lat, p.lng]) : null })).sort((a, b) => (a.d ?? 0) - (b.d ?? 0));
  list.forEach(({ p, d }) => {
    const dir = me ? `${Geo.fmtDist(d)} ${Geo.compass(Geo.bearing([me.lat, me.lng], [p.lat, p.lng]))} · ` : '';
    rows.push(`<li><span class="dot" style="background:${esc(p.color)}"></span><span class="grow"><b>${esc(p.name)}</b><small>${esc(dir)}${esc(peerAge(p.ts))}${p.zone && p.zone !== 'none' ? ' · ' + esc(zoneLabel(p.zone)) : ''}</small></span><button class="iconbtn" data-peer="${esc(p.id)}">Vis</button></li>`);
  });
  if (!list.length) rows.push('<li class="empty">Ingen andre ennå. Kompisen må åpne appen med samme gruppekode – send invitasjonslenken under «Mer».</li>');
  $('#teamList').innerHTML = rows.join('');
  $$('#teamList [data-peer]').forEach(b => b.onclick = () => { const p = peers[b.dataset.peer]; if (p) { map.setView([p.lat, p.lng], 17); follow = false; updateFollowBtn(); closeSheet(); } });
}
function areaSub(a) {
  const own = a.parts.filter(p => !p.sameie), sam = a.parts.filter(p => p.sameie);
  const bits = [];
  if (own.length) bits.push(`${own.length} ${own.length === 1 ? 'teig' : 'teiger'} · ${Geo.fmtArea(own.reduce((s, p) => s + partArea(p), 0))}`);
  if (sam.length) bits.push(`jordsameie ${Geo.fmtArea(sam.reduce((s, p) => s + partArea(p), 0))}`);
  const holes = a.parts.reduce((s, p) => s + (p.holes || []).length, 0);
  if (holes) bits.push(`${holes} ${holes === 1 ? 'enklave' : 'enklaver'}`);
  const mt = a.mat ? `${a.mat.kommune || a.mat.knr} ${matTxt(a.mat)}` : '';
  if (mt && mt !== a.name) bits.push(mt);
  else if (!mt) bits.push({ import: 'importert', tegnet: 'tegnet' }[a.src] || 'Kartverket');
  return bits.join(' · ');
}
function renderFeatList() {
  $('#areaList').innerHTML = data.areas.length ? data.areas.map(a => featRow('#e5372b', a.name, areaSub(a), 'a', a.id)).join('')
    : '<li class="empty">Ingen eiendom lagt inn ennå. Legg til med gårds- og bruksnummer, eller velg på kartet.</li>';
  const rows = [];
  data.trails.forEach(t => rows.push(featRow(t.type === 'hjort' ? '#8a4b20' : '#ff7a1a', t.name, TYPE_NAME[t.type] + ' · ' + Geo.fmtDist(Geo.lineLength(t.pts)), 't', t.id)));
  data.posts.forEach(p => rows.push(featRow('#f2c230', p.name, 'Post' + (me ? ' · ' + Geo.fmtDist(Geo.dist([me.lat, me.lng], [p.lat, p.lng])) : ''), 'p', p.id)));
  $('#featList').innerHTML = rows.length ? rows.join('') : '<li class="empty">Ingen stier eller poster ennå. Gå til «Tegn» for å legge dem inn.</li>';
  $$('#areaList [data-act], #featList [data-act]').forEach(b => b.onclick = () => featAction(b.dataset.act, b.dataset.k, b.dataset.id));
}
function featRow(color, name, sub, k, id) {
  return `<li><span class="dot" style="background:${color}"></span><span class="grow"><b>${esc(name)}</b><small>${esc(sub)}</small></span><button class="iconbtn" data-act="zoom" data-k="${k}" data-id="${esc(id)}">Vis</button><button class="iconbtn" data-act="del" data-k="${k}" data-id="${esc(id)}" aria-label="Slett">✕</button></li>`;
}

/* ---------- Innstillinger ---------- */
function swatches(el, current, onPick) {
  el.innerHTML = COLORS.map(c => `<button type="button" style="background:${c}" data-c="${c}" aria-pressed="${c === current}" aria-label="Farge"></button>`).join('');
  el.onclick = e => { const b = e.target.closest('button'); if (!b) return; $$('#' + el.id + ' button').forEach(x => x.setAttribute('aria-pressed', x === b)); onPick(b.dataset.c); };
}
let pickColor = cfg.color;
function fillSettings() {
  $('#cName').value = cfg.name; $('#cWarn').value = cfg.warn; $('#cSound').checked = cfg.sound; $('#cVibrate').checked = cfg.vibrate; $('#cWake').checked = cfg.wake;
  $('#cTrack').checked = cfg.track;
  $('#cBroker').value = cfg.broker; $('#cCodeShow').textContent = cfg.code;
  pickColor = cfg.color; swatches($('#cColors'), cfg.color, c => pickColor = c);
}
$('#setForm').onsubmit = e => {
  e.preventDefault();
  cfg.name = $('#cName').value.trim() || cfg.name; cfg.color = pickColor;
  cfg.warn = Math.max(0, Math.min(500, +$('#cWarn').value || 0));
  cfg.sound = $('#cSound').checked; cfg.vibrate = $('#cVibrate').checked; cfg.wake = $('#cWake').checked;
  const trackChanged = cfg.track !== $('#cTrack').checked; cfg.track = $('#cTrack').checked;
  saveCfg(); wake(cfg.wake);
  if (NATIVE && trackChanged) { if (cfg.track) startNativeGPS(); else stopNativeGPS(); }
  if (meMarker) { meMarker.setIcon(hunterIcon(cfg.color, cfg.name)); meAcc.setStyle({ color: cfg.color }); }
  updateZone(); publishPos(); toast('Lagret'); closeSheet();
};
$('#cInvite').onclick = () => copyText((NATIVE ? WEB_URL : location.origin + location.pathname) + '#join=' + encodeURIComponent(cfg.code), 'Invitasjonslenke');
$('#cLeave').onclick = async () => {
  const ok = await modal({ title: 'Bytt gruppe?', body: '<p>Posisjonen din fjernes fra gruppa. Grense og stier blir liggende lagret i gruppa.</p>', buttons: [{ label: 'Avbryt', value: false, cls: 'ghost' }, { label: 'Bytt gruppe', value: true, cls: 'danger' }] });
  if (!ok) return;
  if (client && client.connected) client.publish(topicBase + '/pos/' + cfg.id, '', { retain: true });
  setTimeout(() => { cfg.code = ''; saveCfg(); store.set('data', emptyData()); location.reload(); }, 600);
};
$('#cBrokerSave').onclick = () => { cfg.broker = $('#cBroker').value.trim(); saveCfg(); connect(); toast('Kobler til ' + esc(cfg.broker || DEFAULT_BROKER)); };

/* ---------- Oppstart ---------- */
function genCode() {
  const words = ['elg', 'hjort', 'rype', 'gran', 'myr', 'bekk', 'kolle', 'stup', 'furu', 'lyng', 'mose', 'tiur', 'rev', 'skar', 'li', 'tjern'];
  const w = () => words[crypto.getRandomValues(new Uint32Array(1))[0] % words.length];
  return `${w()}-${w()}-${w()}-${100 + crypto.getRandomValues(new Uint32Array(1))[0] % 900}`;
}
async function start() {
  $('#setup').hidden = true;
  await initCrypto(cfg.code);
  renderFeatures();
  if (data.areas.length || data.trails.length) fitProperty();
  follow = true; updateFollowBtn();
  startGPS(); connect();
  if (cfg.wake) wake(true);
}
let setupColor = cfg.color;
const joinMatch = location.hash.match(/^#join=(.+)$/);
if (joinMatch) {
  const code = decodeURIComponent(joinMatch[1]);
  history.replaceState(null, '', location.pathname);
  if (code !== cfg.code) { cfg.code = ''; $('#sCode').value = code; data = emptyData(); store.set('data', data); }
}
if (!cfg.code || !cfg.name) {
  $('#setup').hidden = false;
  $('#sName').value = cfg.name;
  if (!$('#sCode').value) $('#sCode').value = cfg.code;
  swatches($('#sColors'), cfg.color, c => setupColor = c);
  $('#sGen').onclick = () => { $('#sCode').value = genCode(); };
  $('#setupForm').onsubmit = e => {
    e.preventDefault();
    cfg.name = $('#sName').value.trim(); cfg.code = $('#sCode').value.trim(); cfg.color = setupColor;
    if (cfg.code.length < 6) return toast('Gruppekoden må ha minst 6 tegn');
    saveCfg(); start();
  };
} else start();

if (NATIVE) document.documentElement.classList.add('native');
if (!NATIVE && 'serviceWorker' in navigator && location.protocol === 'https:') navigator.serviceWorker.register('sw.js').catch(() => { });
}

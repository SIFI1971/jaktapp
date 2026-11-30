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
const TYPE_NAME = { boundary: 'Eiendomsgrense', hjort: 'Hjortesti', jakt: 'Jaktsti', post: 'Post / tårn' };

/* ---------- Lagring ---------- */
const store = {
  get(k, d) { try { const v = localStorage.getItem('jakt.' + k); return v == null ? d : JSON.parse(v); } catch { return d; } },
  set(k, v) { try { localStorage.setItem('jakt.' + k, JSON.stringify(v)); } catch { } }
};
const cfg = Object.assign({ id: uid(), name: '', color: COLORS[0], code: '', warn: 50, sound: true, vibrate: true, wake: false, broker: '', layer: 'topo', track: true }, store.get('cfg', {}));
store.set('cfg', cfg);
const saveCfg = () => store.set('cfg', cfg);
let data = Object.assign({ boundaries: [], trails: [], posts: [], updated: 0 }, store.get('data', {}));
const peers = {};          // id -> {name,color,lat,lng,acc,ts,zone,marker}
const msgLog = store.get('msglog', []);
let me = null;             // {lat,lng,acc,ts}
let zoneState = 'unknown', zoneInfo = null;
let follow = true;

/* ---------- Små UI-hjelpere ---------- */
function toast(html, ms = 4500) {
  const el = document.createElement('div');
  el.className = 'toast'; el.innerHTML = html;
  $('#toasts').appendChild(el);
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
  const interactive = !editor;
  data.boundaries.forEach((r, i) => {
    L.polygon(r, { color: '#e5372b', weight: 4, fill: true, fillOpacity: 0.05, interactive })
      .bindPopup(() => popupHtml('Eiendomsgrense', Geo.fmtArea(Geo.ringArea(r)), 'b', i)).addTo(featLayer);
  });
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
function popupHtml(title, sub, kind, id) {
  return `<b>${esc(title)}</b><br><small>${esc(sub)}</small><div class="row wrap">` +
    (kind !== 'b' ? `<button class="btn ghost" data-act="rename" data-k="${kind}" data-id="${esc(id)}">Endre navn</button>` : '') +
    `<button class="btn danger" data-act="del" data-k="${kind}" data-id="${esc(id)}">Slett</button></div>`;
}
map.on('popupopen', e => {
  e.popup.getElement().querySelectorAll('[data-act]').forEach(b => b.onclick = () => { map.closePopup(); featAction(b.dataset.act, b.dataset.k, b.dataset.id); });
});
async function featAction(act, k, id) {
  if (act === 'zoom') {
    if (k === 'b') map.fitBounds(L.polygon(data.boundaries[id]).getBounds(), { padding: [40, 40] });
    if (k === 't') { const t = data.trails.find(x => x.id === id); if (t) map.fitBounds(L.polyline(t.pts).getBounds(), { padding: [40, 40] }); }
    if (k === 'p') { const p = data.posts.find(x => x.id === id); if (p) map.setView([p.lat, p.lng], 17); }
    follow = false; updateFollowBtn(); closeSheet(); return;
  }
  if (act === 'rename') {
    const arr = k === 't' ? data.trails : data.posts, o = arr.find(x => x.id === id);
    if (!o) return;
    const r = await askName('Nytt navn', o.name); if (!r) return;
    o.name = r.name; commit();
  }
  if (act === 'del') {
    const what = k === 'b' ? 'denne grensen' : k === 't' ? 'denne stien' : 'denne posten';
    const ok = await modal({ title: 'Slette?', body: `<p>Vil du slette ${what}? Det slettes også hos de andre i gruppa.</p>`, buttons: [{ label: 'Avbryt', value: false, cls: 'ghost' }, { label: 'Slett', value: true, cls: 'danger' }] });
    if (!ok) return;
    if (k === 'b') data.boundaries.splice(+id, 1);
    if (k === 't') data.trails = data.trails.filter(x => x.id !== id);
    if (k === 'p') data.posts = data.posts.filter(x => x.id !== id);
    commit();
  }
}
function commit() {
  data.updated = Date.now();
  store.set('data', data);
  renderFeatures();
  publishData();
}
function fitProperty() {
  const g = [];
  data.boundaries.forEach(r => g.push(L.polygon(r)));
  if (!g.length) data.trails.forEach(t => g.push(L.polyline(t.pts)));
  if (!g.length) { toast('Ingen grense eller stier ennå – bruk «Tegn».'); return; }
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
    meMarker = L.marker(ll, { icon: hunterIcon(cfg.color, cfg.name), zIndexOffset: 1000 }).bindTooltip('Meg', { permanent: true, direction: 'top', offset: [0, -12], className: 'hunter-label' }).addTo(map);
    map.setView(ll, Math.max(map.getZoom(), 16));
  } else {
    meMarker.setLatLng(ll); meAcc.setLatLng(ll).setRadius(me.acc);
  }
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
  const z = Geo.zone(p, data.boundaries, +cfg.warn || 0);
  zoneInfo = z;
  const accTxt = me.acc > 30 ? ` (±${me.acc} m)` : '';
  if (z.state === 'none') setZoneUI('unknown', 'Ingen grense satt' + accTxt);
  else if (z.state === 'inside') setZoneUI('inside', `Innenfor · ${Geo.fmtDist(z.edge)} til grensen${accTxt}`);
  else if (z.state === 'near') setZoneUI('near', `Nær grensen · ${Geo.fmtDist(z.edge)}${accTxt}`);
  else setZoneUI('outside', `UTENFOR · ${Geo.fmtDist(z.edge)}${accTxt}`);

  const prev = zoneState; zoneState = z.state;
  const back = () => { const q = Geo.nearestEdgePoint(p, data.boundaries); return q ? Geo.compass(Geo.bearing(p, q)) : ''; };
  if (z.state === 'outside' && (prev !== 'outside' || (Date.now() - lastAlarmAt > 30000 && Date.now() > alarmSnoozeUntil))) {
    showAlarm('Du er utenfor grensen!', `${Geo.fmtDist(z.edge)} utenfor. Gå mot ${back()} for å komme inn igjen.`, false);
    beep(880, 4); buzz([400, 150, 400, 150, 600]); lastAlarmAt = Date.now();
    notify('Du er utenfor grensen!', `${Geo.fmtDist(z.edge)} utenfor. Gå mot ${back()}.`);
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
      .on('click', ev => { map.setView(ev.target.getLatLng(), Math.max(map.getZoom(), 16)); follow = false; updateFollowBtn(); })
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
        data = Object.assign({ boundaries: [], trails: [], posts: [] }, m);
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
let editor = null;
function startDraw(mode) {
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
map.on('click', e => { if (editor) addEditorPoint([e.latlng.lat, e.latlng.lng]); });
$('#dUndo').onclick = () => { if (editor) { editor.pts.pop(); redrawEditor(); } };
$('#dHere').onclick = () => { if (!me) return toast('Venter på GPS …'); addEditorPoint([me.lat, me.lng]); };
$('#dCancel').onclick = () => endDraw();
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
  if (data.boundaries.length) {
    const v = await modal({ title: 'Ny grense', body: '<p>Det finnes allerede en grense. Skal den nye erstatte den, eller legges til (f.eks. et ekstra teig)?</p>', buttons: [{ label: 'Avbryt', value: 0, cls: 'ghost' }, { label: 'Legg til', value: 2 }, { label: 'Erstatt', value: 1, cls: 'primary' }] });
    if (!v) return;
    if (v === 1) data.boundaries = [];
  }
  data.boundaries.push(pts); commit();
}
function endDraw() {
  if (editor) { if (editor.shape) map.removeLayer(editor.shape); map.removeLayer(editor.verts); }
  editor = null; $('#drawBar').hidden = true; $('#tabbar').style.visibility = '';
  renderFeatures();
}

/* ---------- Opptak mens man går ---------- */
let rec = null;
function startRec(type) {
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
  const nb = res.boundaries.filter(r => r.length >= 3), nl = res.lines.filter(l => l.pts.length >= 2), np = res.points;
  if (!nb.length && !nl.length && !np.length) return toast('Fant ingen grenser, stier eller punkter i filen');
  let lineType = 'jakt', polyAs = 'boundary';
  const segs = [];
  const body = `<p>Fant ${nb.length} flate(r), ${nl.length} linje(r) og ${np.length} punkt(er).</p>` +
    (nb.length ? `<p><b>Flater</b> brukes som eiendomsgrense.</p><label class="check"><input type="checkbox" id="impReplace" checked> Erstatt eksisterende grense</label>` : '') +
    (nl.length ? `<p><b>Linjer importeres som:</b></p><div class="seg" id="impType"><button class="btn" data-v="jakt" aria-pressed="true">Jaktsti</button><button class="btn" data-v="hjort" aria-pressed="false">Hjortesti</button><button class="btn" data-v="boundary" aria-pressed="false">Grense</button></div>` : '') +
    (np.length ? `<p>Punkter blir poster.</p>` : '');
  const ok = await modal({
    title: 'Importer ' + f.name, body, buttons: [{ label: 'Avbryt', value: false, cls: 'ghost' }, { label: 'Importer', value: true, cls: 'primary' }],
    onOpen: () => $$('#impType button').forEach(b => b.onclick = () => { lineType = b.dataset.v; $$('#impType button').forEach(x => x.setAttribute('aria-pressed', x === b)); })
  });
  if (!ok) return;
  const replace = $('#impReplace')?.checked;
  if (nb.length && replace) data.boundaries = [];
  nb.forEach(r => data.boundaries.push(r));
  nl.forEach((l, i) => {
    if (lineType === 'boundary') data.boundaries.push(l.pts);
    else data.trails.push({ id: uid(), type: lineType, name: l.name || TYPE_NAME[lineType] + ' ' + (i + 1), pts: l.pts, by: cfg.name });
  });
  np.forEach((p, i) => data.posts.push({ id: uid(), name: p.name || 'Post ' + (i + 1), lat: p.lat, lng: p.lng }));
  commit(); closeSheet(); fitProperty(); toast('Importert');
};
$('#cExport').onclick = () => copyText(JSON.stringify(Geo.toGeoJSON(data)), 'GeoJSON');

/* ---------- Lagre kart offline ---------- */
$('#cOffline').onclick = async () => {
  if (!('caches' in window)) return toast('Nettleseren støtter ikke lagring av kart');
  let b;
  if (data.boundaries.length) b = L.featureGroup(data.boundaries.map(r => L.polygon(r))).getBounds().pad(0.15);
  else b = map.getBounds();
  const tiles = Geo.tilesFor([[b.getSouth(), b.getWest()], [b.getNorth(), b.getEast()]], 10, 17);
  if (tiles.length > 6000) return toast(`Området er for stort (${tiles.length} kartbiter). Zoom inn eller tegn grensen først.`);
  const ok = await modal({ title: 'Last ned kart', body: `<p>${data.boundaries.length ? 'Eiendommen' : 'Området på skjermen'} med litt margin, zoomnivå 10–17: ${tiles.length} kartbiter (ca. ${Math.round(tiles.length * 0.025)} MB) i «${$('#layerMenu .on')?.textContent || 'Topografisk'}».</p><p class="muted small">Bruk wifi om mulig.</p>`, buttons: [{ label: 'Avbryt', value: false, cls: 'ghost' }, { label: 'Last ned', value: true, cls: 'primary' }] });
  if (!ok) return;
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
function renderFeatList() {
  const rows = [];
  data.boundaries.forEach((r, i) => rows.push(featRow('#e5372b', 'Eiendomsgrense' + (data.boundaries.length > 1 ? ' ' + (i + 1) : ''), Geo.fmtArea(Geo.ringArea(r)) + ' · ' + r.length + ' punkter', 'b', i)));
  data.trails.forEach(t => rows.push(featRow(t.type === 'hjort' ? '#8a4b20' : '#ff7a1a', t.name, TYPE_NAME[t.type] + ' · ' + Geo.fmtDist(Geo.lineLength(t.pts)), 't', t.id)));
  data.posts.forEach(p => rows.push(featRow('#f2c230', p.name, 'Post' + (me ? ' · ' + Geo.fmtDist(Geo.dist([me.lat, me.lng], [p.lat, p.lng])) : ''), 'p', p.id)));
  $('#featList').innerHTML = rows.length ? rows.join('') : '<li class="empty">Ingenting tegnet ennå. Gå til «Tegn» for å sette grense og stier.</li>';
  $$('#featList [data-act]').forEach(b => b.onclick = () => featAction(b.dataset.act, b.dataset.k, b.dataset.id));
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
  setTimeout(() => { cfg.code = ''; saveCfg(); store.set('data', { boundaries: [], trails: [], posts: [], updated: 0 }); location.reload(); }, 600);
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
  if (data.boundaries.length || data.trails.length) fitProperty();
  follow = true; updateFollowBtn();
  startGPS(); connect();
  if (cfg.wake) wake(true);
}
let setupColor = cfg.color;
const joinMatch = location.hash.match(/^#join=(.+)$/);
if (joinMatch) {
  const code = decodeURIComponent(joinMatch[1]);
  history.replaceState(null, '', location.pathname);
  if (code !== cfg.code) { cfg.code = ''; $('#sCode').value = code; data = { boundaries: [], trails: [], posts: [], updated: 0 }; store.set('data', data); }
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

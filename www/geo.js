/* Geometri og filimport – rene funksjoner uten DOM-avhengigheter (unntatt DOMParser ved import) */
(function (root) {
  const R = 6371000;
  const rad = d => d * Math.PI / 180;

  // Avstand i meter mellom [lat,lng]
  function dist(a, b) {
    const dLat = rad(b[0] - a[0]), dLng = rad(b[1] - a[1]);
    const h = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a[0])) * Math.cos(rad(b[0])) * Math.sin(dLng / 2) ** 2;
    return 2 * R * Math.asin(Math.min(1, Math.sqrt(h)));
  }

  // Kurs i grader (0 = nord) fra a til b
  function bearing(a, b) {
    const y = Math.sin(rad(b[1] - a[1])) * Math.cos(rad(b[0]));
    const x = Math.cos(rad(a[0])) * Math.sin(rad(b[0])) - Math.sin(rad(a[0])) * Math.cos(rad(b[0])) * Math.cos(rad(b[1] - a[1]));
    return (Math.atan2(y, x) * 180 / Math.PI + 360) % 360;
  }

  function compass(deg) {
    return ['N', 'NØ', 'Ø', 'SØ', 'S', 'SV', 'V', 'NV'][Math.round(deg / 45) % 8];
  }

  function fmtDist(m) {
    if (m < 1000) return Math.round(m) + ' m';
    return (m / 1000).toFixed(m < 10000 ? 2 : 1).replace('.', ',') + ' km';
  }

  // Ray casting. ring = [[lat,lng],...]
  function inRing(p, ring) {
    let inside = false;
    for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
      const yi = ring[i][0], xi = ring[i][1], yj = ring[j][0], xj = ring[j][1];
      if (((yi > p[0]) !== (yj > p[0])) && (p[1] < (xj - xi) * (p[0] - yi) / (yj - yi) + xi)) inside = !inside;
    }
    return inside;
  }

  // Avstand (m) fra punkt til linjestykke, lokal flat projeksjon
  function distToSeg(p, a, b) {
    const k = Math.cos(rad(p[0])) * R * Math.PI / 180, m = R * Math.PI / 180;
    const ax = (a[1] - p[1]) * k, ay = (a[0] - p[0]) * m, bx = (b[1] - p[1]) * k, by = (b[0] - p[0]) * m;
    const dx = bx - ax, dy = by - ay, L = dx * dx + dy * dy;
    let t = L ? -(ax * dx + ay * dy) / L : 0;
    t = Math.max(0, Math.min(1, t));
    return Math.hypot(ax + t * dx, ay + t * dy);
  }

  // Nærmeste punkt på grensen(e) – brukes for å vise retning tilbake
  function nearestEdgePoint(p, boundaries) {
    let best = null, bd = Infinity;
    const k = Math.cos(rad(p[0])), m = 1;
    boundaries.forEach(ring => {
      for (let i = 0; i < ring.length; i++) {
        const a = ring[i], b = ring[(i + 1) % ring.length];
        const ax = (a[1] - p[1]) * k, ay = (a[0] - p[0]) * m, bx = (b[1] - p[1]) * k, by = (b[0] - p[0]) * m;
        const dx = bx - ax, dy = by - ay, L = dx * dx + dy * dy;
        let t = L ? -(ax * dx + ay * dy) / L : 0;
        t = Math.max(0, Math.min(1, t));
        const q = [a[0] + t * (b[0] - a[0]), a[1] + t * (b[1] - a[1])];
        const d = dist(p, q);
        if (d < bd) { bd = d; best = q; }
      }
    });
    return best;
  }

  function distToRingEdge(p, ring) {
    let best = Infinity;
    for (let i = 0; i < ring.length; i++) best = Math.min(best, distToSeg(p, ring[i], ring[(i + 1) % ring.length]));
    return best;
  }

  /* Status mot grense(r). boundaries = [ring,...]. Innenfor = inne i minst én ring.
     Returnerer {state:'none'|'inside'|'near'|'outside', edge: meter til nærmeste grense} */
  function zone(p, boundaries, warnM) {
    if (!boundaries || !boundaries.length) return { state: 'none', edge: null };
    const inside = boundaries.some(r => inRing(p, r));
    const edge = Math.min(...boundaries.map(r => distToRingEdge(p, r)));
    if (!inside) return { state: 'outside', edge };
    return { state: edge <= warnM ? 'near' : 'inside', edge };
  }

  function lineLength(pts) {
    let s = 0;
    for (let i = 1; i < pts.length; i++) s += dist(pts[i - 1], pts[i]);
    return s;
  }

  function ringArea(ring) { // m², omtrentlig
    const k = Math.cos(rad(ring[0][0])) * R * Math.PI / 180, m = R * Math.PI / 180;
    let s = 0;
    for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
      s += (ring[j][1] * k) * (ring[i][0] * m) - (ring[i][1] * k) * (ring[j][0] * m);
    }
    return Math.abs(s / 2);
  }

  function fmtArea(m2) {
    return m2 >= 1e6 ? (m2 / 1e6).toFixed(2).replace('.', ',') + ' km²' : Math.round(m2 / 1000).toLocaleString('no') + ' daa';
  }

  /* ---------- Import ---------- */
  // Resultat: {boundaries:[ring], lines:[{name,pts}], points:[{name,lat,lng}]}
  function closeless(ring) {
    const r = ring.slice();
    if (r.length > 2) {
      const a = r[0], b = r[r.length - 1];
      if (a[0] === b[0] && a[1] === b[1]) r.pop();
    }
    return r;
  }

  function fromGeoJSON(obj) {
    const out = { boundaries: [], lines: [], points: [] };
    const ll = c => [c[1], c[0]];
    function geom(g, name) {
      if (!g) return;
      switch (g.type) {
        case 'Polygon': out.boundaries.push(closeless(g.coordinates[0].map(ll))); break;
        case 'MultiPolygon': g.coordinates.forEach(p => out.boundaries.push(closeless(p[0].map(ll)))); break;
        case 'LineString': out.lines.push({ name, pts: g.coordinates.map(ll) }); break;
        case 'MultiLineString': g.coordinates.forEach(l => out.lines.push({ name, pts: l.map(ll) })); break;
        case 'Point': out.points.push({ name, lat: g.coordinates[1], lng: g.coordinates[0] }); break;
        case 'GeometryCollection': g.geometries.forEach(x => geom(x, name)); break;
      }
    }
    const feats = obj.type === 'FeatureCollection' ? obj.features : obj.type === 'Feature' ? [obj] : [{ geometry: obj, properties: {} }];
    feats.forEach(f => geom(f.geometry, (f.properties && (f.properties.name || f.properties.navn || f.properties.title)) || ''));
    return out;
  }

  function parseCoordsKML(txt) {
    return txt.trim().split(/\s+/).map(s => s.split(',').map(Number)).filter(c => c.length >= 2 && !isNaN(c[0])).map(c => [c[1], c[0]]);
  }

  function fromXML(text) {
    const doc = new DOMParser().parseFromString(text, 'application/xml');
    const out = { boundaries: [], lines: [], points: [] };
    const nm = el => { const n = el.querySelector(':scope > name'); return n ? n.textContent.trim() : ''; };
    // KML
    doc.querySelectorAll('Placemark').forEach(pm => {
      const name = nm(pm);
      pm.querySelectorAll('Polygon outerBoundaryIs coordinates').forEach(c => out.boundaries.push(closeless(parseCoordsKML(c.textContent))));
      pm.querySelectorAll('LineString coordinates').forEach(c => out.lines.push({ name, pts: parseCoordsKML(c.textContent) }));
      pm.querySelectorAll('Point coordinates').forEach(c => { const p = parseCoordsKML(c.textContent)[0]; if (p) out.points.push({ name, lat: p[0], lng: p[1] }); });
    });
    // GPX
    const pt = el => [parseFloat(el.getAttribute('lat')), parseFloat(el.getAttribute('lon'))];
    doc.querySelectorAll('trk').forEach(t => {
      const name = nm(t);
      t.querySelectorAll('trkseg').forEach(seg => out.lines.push({ name, pts: [...seg.querySelectorAll('trkpt')].map(pt) }));
    });
    doc.querySelectorAll('rte').forEach(r => out.lines.push({ name: nm(r), pts: [...r.querySelectorAll('rtept')].map(pt) }));
    doc.querySelectorAll('gpx > wpt').forEach(w => { const p = pt(w); out.points.push({ name: nm(w), lat: p[0], lng: p[1] }); });
    return out;
  }

  function parseFile(name, text) {
    const t = text.trim();
    if (t.startsWith('{') || t.startsWith('[')) return fromGeoJSON(JSON.parse(t));
    return fromXML(t);
  }

  /* ---------- Eksport ---------- */
  function toGeoJSON(data) {
    const lnglat = p => [p[1], p[0]];
    const f = [];
    (data.boundaries || []).forEach((r, i) => f.push({ type: 'Feature', properties: { kind: 'grense', name: 'Grense ' + (i + 1) }, geometry: { type: 'Polygon', coordinates: [[...r, r[0]].map(lnglat)] } }));
    (data.trails || []).forEach(t => f.push({ type: 'Feature', properties: { kind: t.type === 'hjort' ? 'hjortesti' : 'jaktsti', name: t.name }, geometry: { type: 'LineString', coordinates: t.pts.map(lnglat) } }));
    (data.posts || []).forEach(p => f.push({ type: 'Feature', properties: { kind: 'post', name: p.name }, geometry: { type: 'Point', coordinates: [p.lng, p.lat] } }));
    return { type: 'FeatureCollection', features: f };
  }

  /* ---------- Kartfliser for nedlasting ---------- */
  function tilesFor(bounds, zMin, zMax) { // bounds = [[s,w],[n,e]]
    const out = [];
    for (let z = zMin; z <= zMax; z++) {
      const n = 2 ** z;
      const x = lng => Math.floor((lng + 180) / 360 * n);
      const y = lat => Math.floor((1 - Math.log(Math.tan(rad(lat)) + 1 / Math.cos(rad(lat))) / Math.PI) / 2 * n);
      const x0 = x(bounds[0][1]), x1 = x(bounds[1][1]), y0 = y(bounds[1][0]), y1 = y(bounds[0][0]);
      for (let xi = x0; xi <= x1; xi++) for (let yi = y0; yi <= y1; yi++) out.push([z, xi, yi]);
    }
    return out;
  }

  root.Geo = { dist, bearing, compass, fmtDist, inRing, distToSeg, zone, nearestEdgePoint, lineLength, ringArea, fmtArea, parseFile, fromGeoJSON, toGeoJSON, tilesFor };
  if (typeof module !== 'undefined') module.exports = root.Geo;
})(typeof window !== 'undefined' ? window : globalThis);

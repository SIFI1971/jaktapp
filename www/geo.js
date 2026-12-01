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

  /* Teiger med enklaver: part = {outer: ring, holes: [ring,...]}. En ren ring (gammelt format) godtas også. */
  const asPart = p => Array.isArray(p) ? { outer: p, holes: [] } : p;
  function allRings(parts) {
    const out = [];
    (parts || []).forEach(p => { p = asPart(p); out.push(p.outer); (p.holes || []).forEach(h => out.push(h)); });
    return out;
  }
  const inPart = (p, part) => inRing(p, part.outer) && !(part.holes || []).some(h => inRing(p, h));

  /* Status mot grense(r). parts = [part,...]. Innenfor = inne i minst én teig og ikke i en enklave.
     Returnerer {state:'none'|'inside'|'near'|'outside', edge: meter til nærmeste grense, enclave: true hvis i en enklave} */
  function zone(p, parts, warnM) {
    if (!parts || !parts.length) return { state: 'none', edge: null };
    parts = parts.map(asPart);
    const inside = parts.some(pt => inPart(p, pt));
    const edge = Math.min(...allRings(parts).map(r => distToRingEdge(p, r)));
    if (!inside) return { state: 'outside', edge, enclave: parts.some(pt => inRing(p, pt.outer)) };
    return { state: edge <= warnM ? 'near' : 'inside', edge };
  }

  /* Douglas–Peucker for lukket ring [[lat,lng],...] (uten gjentatt sluttpunkt). tol i meter. */
  function simplifyRing(ring, tol) {
    if (ring.length <= 4 || !(tol > 0)) return ring.slice();
    const k = Math.cos(rad(ring[0][0])) * R * Math.PI / 180, m = R * Math.PI / 180;
    const P = ring.map(c => [c[1] * k, c[0] * m]), n = P.length, keep = new Uint8Array(n);
    const segD = (q, a, b) => {
      const dx = b[0] - a[0], dy = b[1] - a[1], L = dx * dx + dy * dy;
      let t = L ? ((q[0] - a[0]) * dx + (q[1] - a[1]) * dy) / L : 0; t = Math.max(0, Math.min(1, t));
      return Math.hypot(a[0] + t * dx - q[0], a[1] + t * dy - q[1]);
    };
    // Del ringen ved punktet lengst fra startpunktet, og forenkle hver halvdel
    let far = 1, fd = -1;
    for (let i = 1; i < n; i++) { const d = Math.hypot(P[i][0] - P[0][0], P[i][1] - P[0][1]); if (d > fd) { fd = d; far = i; } }
    keep[0] = keep[far] = 1;
    const at = i => P[i % n], stack = [[0, far], [far, n]];
    while (stack.length) {
      const [a, b] = stack.pop(); let md = 0, mi = -1;
      for (let i = a + 1; i < b; i++) { const d = segD(at(i), at(a), at(b)); if (d > md) { md = d; mi = i; } }
      if (md > tol) { keep[mi % n] = 1; stack.push([a, mi], [mi, b]); }
    }
    const out = ring.filter((_, i) => keep[i]);
    return out.length >= 3 ? out : ring.slice();
  }
  const r6 = v => Math.round(v * 1e6) / 1e6;

  /* Svar fra Kartverkets Eiendom-API (geokoding med omrade=true) → teiger.
     Forenkles etter hvor nøyaktig Kartverket sier grensen er, så dataene blir små nok til å deles. */
  const TOL = { 'Grønt': 0.5, 'Gult': 1, 'Rødt': 3 };
  function partsFromKartverket(fc) {
    const out = [];
    const ring = (c, tol) => simplifyRing(closeless(c.map(x => [x[1], x[0]])), tol).map(x => [r6(x[0]), r6(x[1])]);
    ((fc && fc.features) || []).forEach(f => {
      const g = f.geometry || {}, pr = f.properties || {};
      const acc = pr['nøyaktighetsklasseteig'] || '', tol = TOL[acc] || 1;
      const polys = g.type === 'Polygon' ? [g.coordinates] : g.type === 'MultiPolygon' ? g.coordinates : [];
      polys.forEach(pc => {
        const outer = ring(pc[0], tol);
        if (outer.length < 3) return;
        out.push({ outer, holes: pc.slice(1).map(h => ring(h, tol)).filter(h => h.length >= 3),
          sameie: !!pr.uregistrertjordsameie, label: pr.matrikkelnummertekst || '', acc });
      });
    });
    return out;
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

  // polys = [{outer, holes, sameie, label}] tar vare på enklaver; boundaries = bare yttergrensene (som før)
  function fromGeoJSON(obj) {
    const out = { boundaries: [], polys: [], lines: [], points: [] };
    const ll = c => [c[1], c[0]];
    const poly = (pc, pr) => {
      const outer = closeless(pc[0].map(ll));
      out.boundaries.push(outer);
      out.polys.push({ outer, holes: pc.slice(1).map(h => closeless(h.map(ll))), sameie: /sameie/i.test(pr.eierform || '') || pr.sameie === true, label: pr.matrikkel || pr.matrikkelnummertekst || '' });
    };
    function geom(g, name, pr) {
      if (!g) return;
      switch (g.type) {
        case 'Polygon': poly(g.coordinates, pr); break;
        case 'MultiPolygon': g.coordinates.forEach(p => poly(p, pr)); break;
        case 'LineString': out.lines.push({ name, pts: g.coordinates.map(ll) }); break;
        case 'MultiLineString': g.coordinates.forEach(l => out.lines.push({ name, pts: l.map(ll) })); break;
        case 'Point': out.points.push({ name, lat: g.coordinates[1], lng: g.coordinates[0] }); break;
        case 'GeometryCollection': g.geometries.forEach(x => geom(x, name, pr)); break;
      }
    }
    const feats = obj.type === 'FeatureCollection' ? obj.features : obj.type === 'Feature' ? [obj] : [{ geometry: obj, properties: {} }];
    feats.forEach(f => { const pr = f.properties || {}; geom(f.geometry, pr.name || pr.navn || pr.title || '', pr); });
    return out;
  }

  function parseCoordsKML(txt) {
    return txt.trim().split(/\s+/).map(s => s.split(',').map(Number)).filter(c => c.length >= 2 && !isNaN(c[0])).map(c => [c[1], c[0]]);
  }

  function fromXML(text) {
    const doc = new DOMParser().parseFromString(text, 'application/xml');
    const out = { boundaries: [], polys: [], lines: [], points: [] };
    const nm = el => { const n = el.querySelector(':scope > name'); return n ? n.textContent.trim() : ''; };
    // KML
    doc.querySelectorAll('Placemark').forEach(pm => {
      const name = nm(pm);
      pm.querySelectorAll('Polygon').forEach(pg => {
        const oc = pg.querySelector('outerBoundaryIs coordinates'); if (!oc) return;
        const outer = closeless(parseCoordsKML(oc.textContent));
        out.boundaries.push(outer);
        out.polys.push({ outer, holes: [...pg.querySelectorAll('innerBoundaryIs coordinates')].map(c => closeless(parseCoordsKML(c.textContent))), sameie: false, label: '' });
      });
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
    const closed = r => [...r, r[0]].map(lnglat);
    if (Array.isArray(data.areas)) {
      data.areas.forEach(a => a.parts.forEach(p => f.push({ type: 'Feature',
        properties: { kind: 'grense', name: a.name + (p.label ? ' ' + p.label : ''), eiendom: a.name, matrikkel: p.label || '', eierform: p.sameie ? 'uregistrert jordsameie' : 'egen teig' },
        geometry: { type: 'Polygon', coordinates: [p.outer, ...(p.holes || [])].map(closed) } })));
    } else {
      (data.boundaries || []).forEach((r, i) => f.push({ type: 'Feature', properties: { kind: 'grense', name: 'Grense ' + (i + 1) }, geometry: { type: 'Polygon', coordinates: [closed(r)] } }));
    }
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

  // Kartbiter bare rundt hver teig (med margin i meter), uten dubletter
  function tilesAround(rings, marginM, zMin, zMax) {
    const seen = new Set(), out = [];
    rings.forEach(r => {
      let s = 90, w = 180, n = -90, e = -180;
      r.forEach(c => { s = Math.min(s, c[0]); n = Math.max(n, c[0]); w = Math.min(w, c[1]); e = Math.max(e, c[1]); });
      const dLa = marginM / 111320, dLo = marginM / (111320 * Math.cos(rad((s + n) / 2)));
      tilesFor([[s - dLa, w - dLo], [n + dLa, e + dLo]], zMin, zMax).forEach(t => { const k = t.join('/'); if (!seen.has(k)) { seen.add(k); out.push(t); } });
    });
    return out;
  }

  root.Geo = { dist, bearing, compass, fmtDist, inRing, distToSeg, zone, allRings, nearestEdgePoint, lineLength, ringArea, fmtArea, simplifyRing, partsFromKartverket, parseFile, fromGeoJSON, toGeoJSON, tilesFor, tilesAround };
  if (typeof module !== 'undefined') module.exports = root.Geo;
})(typeof window !== 'undefined' ? window : globalThis);

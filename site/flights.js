/* AviationWeather — live aircraft over the weather layers (the Flights tab).
 *
 * Positions come from a crowd-sourced ADS-B network (adsb.lol by default, ODbL) through the small proxy in
 * worker/flights.js, because the feeds send no CORS headers. The map asks the proxy for 5° × 5° cells in view,
 * every 10 seconds, and moves each aircraft along its track between updates.
 * Routes (origin and destination) come from adsb.lol's route database, which allows browser requests.
 * Photos come from planespotters.net. Weather at each aircraft comes from the layers app.js already loaded.
 */
(() => {
  "use strict";
  const A = window.SWAvi;
  if (!A) return;
  const { map, state, esc } = A;

  // Set to the deployed proxy, e.g. https://flights.standardweather.net. On localhost, ?flightsapi=… overrides it.
  const DEFAULT_API = "";
  const dev = /^(localhost|127\.0\.0\.1)$/.test(location.hostname);
  const qs = new URLSearchParams(location.search);
  if (dev && qs.get("flightsapi")) localStorage.setItem("swFlightsApi", qs.get("flightsapi"));
  const API = ((dev && localStorage.getItem("swFlightsApi")) || DEFAULT_API).replace(/\/$/, "");
  const ROUTES = "https://vrs-standing-data.adsb.lol/routes";
  const PHOTOS = "https://api.planespotters.net/pub/photos/hex";

  const TILE = 5;                 // degrees; must match the proxy
  const MIN_ZOOM = 6;             // below this the view needs too many cells
  const MAX_TILES = 30;
  const REFRESH = 10000;
  const STALE = 75000;            // drop an aircraft not heard for this long
  const NM = 1.852;

  const KINDS = {
    airliner: ["Airliners", "#ffd23f"], biz: ["Business & commuter", "#ff6b6b"], ga: ["Light aircraft", "#4f8dff"],
    heli: ["Helicopters", "#36c9c6"], other: ["Gliders, balloons & drones", "#8be04e"], mil: ["Military & government", "#c46bff"],
  };
  // Altitude colors, low to high (ground is gray).
  const ALT_STOPS = [[0, [255, 90, 54]], [5000, [255, 154, 46]], [10000, [255, 210, 63]], [20000, [139, 224, 78]], [30000, [54, 201, 198]], [40000, [79, 141, 255]], [50000, [196, 107, 255]]];
  const GROUND = "#9aa0b4";
  const BIZ_TYPES = /^(C25|C5[0-9]|C6[0-9]|C7[0-9]|E5[05]P|E545|E550|LJ|GLF|GL[5-7X]|CL[36]|F2TH|F900|FA[5-8X]|H25|PC12|PC24|BE40|PRM1|HDJT|SF50|EA50|C680|C700|G150|G280|ASTR|GALX|B350|BE20|BE9L|P180)/;

  const S = {
    on: false, ac: new Map(), hist: new Map(), routes: new Map(), photos: new Map(),
    sel: null, follow: false, pinned: JSON.parse(localStorage.getItem("swFlightsPinned") || "[]"),
    colorBy: "alt", kinds: Object.fromEntries(Object.keys(KINDS).map((k) => [k, true])), altLo: 0, altHi: 50000, ground: true,
    labels: "zoomed", trails: false, updated: 0, error: null, tooFar: false, loading: false, alerts: [], timer: null, offset: 0,
  };

  // —— Classification ————————————————————————————————————————————————————————
  function kindOf(a) {
    if (a.dbFlags & 1) return "mil";
    const c = a.category || "", f = a.flight || "", t = a.t || "";
    if (c === "A7" || /^(R22|R44|R66|EC|AS3|AS5|B06|B407|B412|B429|S76|S92|A109|A119|A139|H125|H135|H145|MD[56]|BK17|EH10)/.test(t)) return "heli";
    if (/^B/.test(c)) return "other";
    const airline = /^[A-Z]{3}\d/.test(f);
    if (BIZ_TYPES.test(t)) return "biz";
    if (/^A[3456]$/.test(c)) return airline || !c ? "airliner" : c === "A3" ? "biz" : "airliner";
    if (c === "A2") return airline ? "biz" : "ga";
    if (c === "A1") return "ga";
    return airline ? "airliner" : "ga";
  }
  const altNum = (a) => (a.alt_baro === "ground" ? 0 : typeof a.alt_baro === "number" ? a.alt_baro : null);
  function altColor(alt) {
    if (alt == null) return "#cfd5e6";
    if (alt <= 0) return GROUND;
    for (let i = 1; i < ALT_STOPS.length; i++) {
      const [h1, c1] = ALT_STOPS[i];
      if (alt <= h1) {
        const [h0, c0] = ALT_STOPS[i - 1];
        const f = (alt - h0) / (h1 - h0);
        return `rgb(${c0.map((v, j) => Math.round(v + (c1[j] - v) * f)).join(",")})`;
      }
    }
    return "rgb(196,107,255)";
  }
  const colorOf = (a) => (S.colorBy === "kind" ? KINDS[kindOf(a)][1] : a.alt_baro === "ground" ? GROUND : altColor(altNum(a)));
  function visible(a) {
    if (a.hex === S.sel) return true;
    if (!S.kinds[kindOf(a)]) return false;
    if (a.alt_baro === "ground") return S.ground;
    const h = altNum(a);
    return h == null || (h >= S.altLo && (S.altHi >= 50000 || h <= S.altHi));
  }
  const altText = (a) => (a.alt_baro === "ground" ? "GND" : typeof a.alt_baro !== "number" ? "—" : a.alt_baro >= 18000 ? `FL${Math.round(a.alt_baro / 100)}` : `${a.alt_baro.toLocaleString()} ft`);
  const vr = (a) => a.baro_rate ?? a.geom_rate;
  const arrow = (a) => { const v = vr(a); return v == null || Math.abs(v) < 300 ? "" : v > 0 ? "↑" : "↓"; };
  const name = (a) => a.flight || a.r || a.hex.toUpperCase();

  // Where the aircraft is now, moved along its track since its last position (dead reckoning, at most a minute).
  function posNow(a, now = Date.now()) {
    const dt = Math.min(60, Math.max(0, (now - S.offset - a.ts) / 1000));
    if (!a.gs || a.track == null || a.alt_baro === "ground" || !dt) return [a.lat, a.lon];
    const d = (a.gs * dt) / 3600 / 60;   // degrees of latitude
    const r = (a.track * Math.PI) / 180;
    return [a.lat + d * Math.cos(r), a.lon + (d * Math.sin(r)) / Math.cos((a.lat * Math.PI) / 180)];
  }

  // —— Fetching ——————————————————————————————————————————————————————————————
  const getJson = async (url, opts) => { const r = await fetch(url, opts); if (!r.ok) throw new Error(`${r.status}`); return r.json(); };
  function cellsInView() {
    const b = map.getBounds().pad(0.05);
    const s = Math.max(-90, Math.floor(b.getSouth() / TILE) * TILE), n = Math.min(85, Math.floor(b.getNorth() / TILE) * TILE);
    const w = Math.max(-180, Math.floor(b.getWest() / TILE) * TILE), e = Math.min(175, Math.floor(b.getEast() / TILE) * TILE);
    const cells = [];
    for (let la = s; la <= n; la += TILE) for (let lo = w; lo <= e; lo += TILE) cells.push([la, lo]);
    return cells;
  }
  function ingest(x, serverNow) {
    const hex = x.hex;
    const prev = S.ac.get(hex);
    const a = { ...(prev && prev.hex === hex ? prev : {}), ...x, ts: serverNow - (x.seen_pos || 0) * 1000, seen: Date.now() };
    if (a.track == null && a.true_heading != null) a.track = a.true_heading;
    S.ac.set(hex, a);
    // Keep a trail for every aircraft we've seen, while the page is open.
    let h = S.hist.get(hex);
    if (!h) S.hist.set(hex, (h = []));
    const last = h[h.length - 1];
    if (!last || a.ts - last[0] > 4000) { h.push([a.ts, a.lat, a.lon, altNum(a), a.gs]); if (h.length > 1500) h.splice(0, h.length - 1500); }
    return a;
  }
  async function refresh() {
    clearTimeout(S.timer);
    S.timer = setTimeout(refresh, REFRESH);
    if (!S.on || !API || document.hidden) return;
    const cells = cellsInView();
    S.tooFar = map.getZoom() < MIN_ZOOM || cells.length > MAX_TILES;
    const jobs = S.tooFar ? [] : cells.map(([la, lo]) => getJson(`${API}/tile/${la}/${lo}`));
    const selA = S.sel && S.ac.get(S.sel);
    if (S.sel && (S.tooFar || !selA || !map.getBounds().contains([selA.lat, selA.lon]))) jobs.push(getJson(`${API}/ac/${encodeURIComponent(S.sel)}`));
    S.loading = true;
    const res = await Promise.allSettled(jobs);
    S.loading = false;
    let ok = 0;
    for (const r of res) {
      if (r.status !== "fulfilled") continue;
      ok++;
      S.offset = Date.now() - r.value.now;
      for (const x of r.value.ac || []) if (x.lat != null) ingest(x, r.value.now);
    }
    S.error = jobs.length && !ok ? "The flight data service didn't answer. Retrying…" : null;
    const now = Date.now();
    for (const [hex, a] of S.ac) if (now - a.seen > STALE && hex !== S.sel) { S.ac.delete(hex); if (!S.pinned.includes(hex)) S.hist.delete(hex); }
    if (ok) S.updated = now;
    if (S.sel) {
      const a = S.ac.get(S.sel);
      if (a && S.follow) map.panTo(posNow(a), { animate: true });
      if (a && S.flyOnFind) { S.flyOnFind = false; map.setView(posNow(a), Math.max(map.getZoom(), 8)); A.render(); }
      if (a && !S.routes.has(routeKey(a))) loadRoute(a);
    }
    draw();
    live();
  }
  async function loadAlerts() {
    if (!API) return;
    try { S.alerts = (await getJson(`${API}/alerts`)).ac || []; } catch { /* keep the last list */ }
    if (state.view === "flights") A.render();
  }

  // Origin and destination from adsb.lol's route database (crowd-sourced; may be wrong for charters and private flights).
  const routeKey = (a) => (a.flight || "").toUpperCase();
  async function loadRoute(a) {
    const cs = routeKey(a);
    if (!/^[A-Z]{3}\d/.test(cs) || S.routes.has(cs)) return;
    S.routes.set(cs, null);
    try {
      const r = await getJson(`${ROUTES}/${cs.slice(0, 2)}/${cs}.json`);
      S.routes.set(cs, r);
    } catch { S.routes.set(cs, false); }
    if (state.view === "flights") A.render();
    draw();
  }
  // A multi-leg route (KATL-KDEN-KATL): pick the leg the aircraft is flying, by heading and distance.
  function legOf(a) {
    const r = S.routes.get(routeKey(a));
    const aps = r?._airports;
    if (!aps || aps.length < 2) return null;
    const [la, lo] = posNow(a);
    let best = null;
    for (let i = 0; i < aps.length - 1; i++) {
      const o = aps[i], d = aps[i + 1];
      const total = km(o.lat, o.lon, d.lat, d.lon), flown = km(o.lat, o.lon, la, lo), togo = km(la, lo, d.lat, d.lon);
      const off = flown + togo - total;                           // 0 when exactly on the great circle
      const toward = a.track == null ? 0 : Math.abs(((bearing(la, lo, d.lat, d.lon) - a.track + 540) % 360) - 180);
      const score = off + toward * 2;
      if (!best || score < best.score) best = { o, d, total, flown, togo, score, multi: aps.length > 2 };
    }
    return best;
  }
  async function loadPhoto(hex) {
    if (S.photos.has(hex) || hex.startsWith("~")) return;
    S.photos.set(hex, null);
    try {
      const p = (await getJson(`${PHOTOS}/${hex}`)).photos?.[0];
      S.photos.set(hex, p ? { src: p.thumbnail_large?.src || p.thumbnail?.src, link: p.link, by: p.photographer } : false);
    } catch { S.photos.set(hex, false); }
    if (state.view === "flights" && S.sel === hex) A.render();
  }

  // —— Geometry ——————————————————————————————————————————————————————————————
  const rad = (d) => (d * Math.PI) / 180;
  function km(la1, lo1, la2, lo2) {
    const a = Math.sin(rad(la2 - la1) / 2) ** 2 + Math.cos(rad(la1)) * Math.cos(rad(la2)) * Math.sin(rad(lo2 - lo1) / 2) ** 2;
    return 12742 * Math.asin(Math.sqrt(a));
  }
  function bearing(la1, lo1, la2, lo2) {
    const y = Math.sin(rad(lo2 - lo1)) * Math.cos(rad(la2));
    const x = Math.cos(rad(la1)) * Math.sin(rad(la2)) - Math.sin(rad(la1)) * Math.cos(rad(la2)) * Math.cos(rad(lo2 - lo1));
    return ((Math.atan2(y, x) * 180) / Math.PI + 360) % 360;
  }
  function gc(la1, lo1, la2, lo2, n = 48) {   // great-circle points
    const p1 = [rad(la1), rad(lo1)], p2 = [rad(la2), rad(lo2)];
    const d = 2 * Math.asin(Math.sqrt(Math.sin((p2[0] - p1[0]) / 2) ** 2 + Math.cos(p1[0]) * Math.cos(p2[0]) * Math.sin((p2[1] - p1[1]) / 2) ** 2));
    if (!d) return [[la1, lo1]];
    return Array.from({ length: n + 1 }, (_, i) => {
      const f = i / n, A1 = Math.sin((1 - f) * d) / Math.sin(d), B = Math.sin(f * d) / Math.sin(d);
      const x = A1 * Math.cos(p1[0]) * Math.cos(p1[1]) + B * Math.cos(p2[0]) * Math.cos(p2[1]);
      const y = A1 * Math.cos(p1[0]) * Math.sin(p1[1]) + B * Math.cos(p2[0]) * Math.sin(p2[1]);
      const z = A1 * Math.sin(p1[0]) + B * Math.sin(p2[0]);
      return [(Math.atan2(z, Math.hypot(x, y)) * 180) / Math.PI, (Math.atan2(y, x) * 180) / Math.PI];
    });
  }

  // —— Drawing (one canvas for every aircraft) —————————————————————————————————
  // Glyphs point north in a unit box; they're rotated to the track and scaled by size.
  const P = (d) => new Path2D(d);
  const GLYPH = {
    jet: P("M0,-1 L.1,-.78 L.1,-.22 L.95,.26 L.95,.4 L.1,.16 L.08,.64 L.36,.84 L.36,.96 L0,.88 L-.36,.96 L-.36,.84 L-.08,.64 L-.1,.16 L-.95,.4 L-.95,.26 L-.1,-.22 L-.1,-.78 Z"),
    prop: P("M0,-1 L.11,-.86 L.11,-.42 L1,-.36 L1,-.16 L.11,-.12 L.07,.58 L.42,.66 L.42,.84 L0,.8 L-.42,.84 L-.42,.66 L-.07,.58 L-.11,-.12 L-1,-.16 L-1,-.36 L-.11,-.42 L-.11,-.86 Z"),
    heli: P("M0,-.55 C.28,-.55 .3,-.1 .3,.05 C.3,.3 .14,.4 0,.4 C-.14,.4 -.3,.3 -.3,.05 C-.3,-.1 -.28,-.55 0,-.55 Z M-.04,.38 L.04,.38 L.04,1 L-.04,1 Z M-.25,.92 L.25,.92 L.25,1 L-.25,1 Z"),
    rotor: P("M-.95,-.95 L.95,.95 M.95,-.95 L-.95,.95"),
    small: P("M0,-1 L.12,-.5 L1,-.1 L1,.1 L.12,.05 L.08,.6 L.4,.85 L.4,1 L0,.9 L-.4,1 L-.4,.85 L-.08,.6 L-.12,.05 L-1,.1 L-1,-.1 L-.12,-.5 Z"),
  };
  const glyphOf = (a) => { const k = kindOf(a); return k === "heli" ? "heli" : k === "other" ? "small" : k === "ga" ? "prop" : "jet"; };
  function sizeOf(a) {
    const z = map.getZoom();
    const base = a.category === "A5" || /^(B74|B77|B78|A33|A34|A35|A38|MD11|C5|C17|IL76|AN12)/.test(a.t || "") ? 13 : /^A[34]$/.test(a.category || "") ? 11.5 : kindOf(a) === "airliner" ? 11 : 9;
    return base * (z <= 6 ? 0.72 : z <= 8 ? 0.86 : 1);
  }

  map.createPane("flights").style.zIndex = 625;
  map.getPane("flights").style.pointerEvents = "none";
  const cv = L.DomUtil.create("canvas", "flights-canvas", map.getPane("flights"));
  const ctx = cv.getContext("2d");
  let drawn = [];   // [x, y, hex] for hit-testing

  function placeCanvas() {
    const size = map.getSize(), dpr = window.devicePixelRatio || 1;
    if (cv.width !== size.x * dpr || cv.height !== size.y * dpr) { cv.width = size.x * dpr; cv.height = size.y * dpr; cv.style.width = `${size.x}px`; cv.style.height = `${size.y}px`; }
    L.DomUtil.setPosition(cv, map.containerPointToLayerPoint([0, 0]));
  }
  function draw() {
    placeCanvas();
    const dpr = window.devicePixelRatio || 1;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, cv.width, cv.height);
    drawn = [];
    if (!S.on) return;
    const now = Date.now();
    const size = map.getSize();
    const px = (ll) => map.latLngToContainerPoint(ll);

    // Selected aircraft: its route (dashed) and trail (colored by altitude).
    const sel = S.sel && S.ac.get(S.sel);
    if (sel) {
      const leg = legOf(sel);
      const [la, lo] = posNow(sel, now);
      if (leg) {
        ctx.save(); ctx.setLineDash([5, 6]); ctx.lineWidth = 1.5; ctx.strokeStyle = "rgba(255,255,255,0.55)";
        ctx.beginPath(); gc(la, lo, leg.d.lat, leg.d.lon).forEach((p, i) => { const q = px(p); i ? ctx.lineTo(q.x, q.y) : ctx.moveTo(q.x, q.y); }); ctx.stroke();
        ctx.strokeStyle = "rgba(255,255,255,0.25)";
        ctx.beginPath(); gc(leg.o.lat, leg.o.lon, la, lo).forEach((p, i) => { const q = px(p); i ? ctx.lineTo(q.x, q.y) : ctx.moveTo(q.x, q.y); }); ctx.stroke();
        ctx.restore();
      }
      trail(S.hist.get(sel.hex) || [], [la, lo], 3, 1);
    }
    if (S.trails) for (const a of S.ac.values()) if (a.hex !== S.sel && visible(a)) trail((S.hist.get(a.hex) || []).filter((p) => now - S.offset - p[0] < 180000), posNow(a, now), 1.4, 0.6);

    const labels = S.labels === "always" || (S.labels === "zoomed" && map.getZoom() >= 9);
    const list = [...S.ac.values()].filter(visible).sort((x, y) => (altNum(x) ?? 0) - (altNum(y) ?? 0));
    if (sel) list.push(sel);
    ctx.lineJoin = "round";
    for (const a of list) {
      const p = px(posNow(a, now));
      if (p.x < -20 || p.y < -20 || p.x > size.x + 20 || p.y > size.y + 20) continue;
      const s = sizeOf(a) * (a.hex === S.sel ? 1.25 : 1);
      const g = glyphOf(a);
      ctx.save();
      ctx.translate(p.x, p.y);
      if (a.hex === S.sel || S.pinned.includes(a.hex)) {
        ctx.beginPath(); ctx.arc(0, 0, s + 5, 0, Math.PI * 2);
        ctx.strokeStyle = a.hex === S.sel ? "#fff" : "rgba(255,255,255,0.6)"; ctx.lineWidth = a.hex === S.sel ? 2 : 1.2; ctx.stroke();
      }
      if (a.squawk && /^7[567]00$/.test(a.squawk)) { ctx.beginPath(); ctx.arc(0, 0, s + 8, 0, Math.PI * 2); ctx.strokeStyle = "#ff453a"; ctx.lineWidth = 2.5; ctx.stroke(); }
      ctx.rotate(((a.track ?? 0) * Math.PI) / 180);
      ctx.scale(s, s);
      ctx.fillStyle = colorOf(a);
      ctx.strokeStyle = "rgba(6,8,24,0.85)";
      ctx.lineWidth = 1.6 / s;
      ctx.stroke(GLYPH[g]); ctx.fill(GLYPH[g]);
      if (g === "heli") { ctx.strokeStyle = colorOf(a); ctx.lineWidth = 1.4 / s; ctx.stroke(GLYPH.rotor); }
      ctx.restore();
      drawn.push([p.x, p.y, a.hex, s]);
    }

    // Labels after every aircraft, selected first, skipping any that would overlap one already placed.
    if (labels || sel) {
      ctx.font = "600 10px 'IBM Plex Mono', monospace";
      ctx.lineWidth = 3; ctx.strokeStyle = "rgba(6,8,24,0.9)";
      const boxes = [];
      const order = [...drawn].reverse().sort((x, y) => (y[2] === S.sel) - (x[2] === S.sel));
      for (const [x, y, hex, s] of order) {
        if (!labels && hex !== S.sel) continue;
        const a = S.ac.get(hex);
        const l1 = name(a), l2 = `${a.t || ""} ${altText(a)}${arrow(a)}`.trim();
        const box = [x + s + 3, y - 11, x + s + 6 + 6.2 * Math.max(l1.length, l2.length), y + 13];
        if (hex !== S.sel && boxes.some((b) => box[0] < b[2] && box[2] > b[0] && box[1] < b[3] && box[3] > b[1])) continue;
        boxes.push(box);
        ctx.fillStyle = "#fff";
        ctx.strokeText(l1, x + s + 4, y - 1); ctx.fillText(l1, x + s + 4, y - 1);
        ctx.fillStyle = "rgba(255,255,255,0.72)";
        ctx.strokeText(l2, x + s + 4, y + 10); ctx.fillText(l2, x + s + 4, y + 10);
      }
    }

    function trail(h, head, width, alpha) {
      const pts = [...h.map((p) => [p[1], p[2], p[3]]), [head[0], head[1], null]];
      ctx.lineWidth = width; ctx.lineCap = "round"; ctx.globalAlpha = alpha;
      for (let i = 1; i < pts.length; i++) {
        const q0 = px(pts[i - 1]), q1 = px(pts[i]);
        ctx.strokeStyle = pts[i - 1][2] === 0 ? GROUND : altColor(pts[i - 1][2]);
        ctx.beginPath(); ctx.moveTo(q0.x, q0.y); ctx.lineTo(q1.x, q1.y); ctx.stroke();
      }
      ctx.globalAlpha = 1;
    }
  }
  map.on("move resize zoomend viewreset", draw);
  map.on("zoomstart", () => { cv.style.visibility = "hidden"; });
  map.on("zoomend", () => { cv.style.visibility = ""; });
  map.on("moveend", () => { if (S.on) { clearTimeout(S.moveT); S.moveT = setTimeout(refresh, 400); } });
  setInterval(() => { if (S.on && !document.hidden && !map._animatingZoom) draw(); }, 1000);
  document.addEventListener("visibilitychange", () => { if (!document.hidden && S.on) refresh(); });

  function hitTest(pt) {
    let best = null, bd = Infinity;
    for (const [x, y, hex, s] of drawn) {
      const d = Math.hypot(x - pt.x, y - pt.y);
      if (d < Math.max(12, s + 4) && d < bd) { bd = d; best = hex; }
    }
    return best;
  }
  const tip = L.DomUtil.create("div", "flight-tip", map.getContainer());
  tip.hidden = true;
  map.on("mousemove", (e) => {
    if (!S.on) return;
    const hex = hitTest(e.containerPoint);
    map.getContainer().style.cursor = hex ? "pointer" : "";
    const a = hex && S.ac.get(hex);
    tip.hidden = !a;
    if (!a) return;
    tip.innerHTML = `<b>${esc(name(a))}</b> ${esc(a.t || "")}<br>${esc(altText(a))}${arrow(a)} · ${a.gs != null ? `${Math.round(a.gs)} kt` : "—"}`;
    tip.style.transform = `translate(${e.containerPoint.x + 14}px, ${e.containerPoint.y + 10}px)`;
  });
  map.on("mouseout", () => { tip.hidden = true; });

  // —— Selection ——————————————————————————————————————————————————————————————
  function select(hex, fly) {
    S.sel = hex;
    S.follow = false;
    const q = new URLSearchParams(location.search);
    q.set("view", "flights");
    hex ? q.set("flight", hex) : q.delete("flight");
    ["ids", "t", "h", "route", "w", "near"].forEach((k) => q.delete(k));
    history.replaceState(null, "", `?${q}`);
    if (hex) {
      const a = S.ac.get(hex);
      if (a) { loadRoute(a); if (fly) map.flyTo(posNow(a), Math.max(map.getZoom(), 8), { duration: 0.6 }); }
      loadPhoto(hex);
      if (!a) refresh();
    }
    if (state.view !== "flights") { state.view = "flights"; A.setTabs(); }
    A.render();
    draw();
  }
  function togglePin(hex) {
    S.pinned = S.pinned.includes(hex) ? S.pinned.filter((h) => h !== hex) : [...S.pinned, hex].slice(-12);
    localStorage.setItem("swFlightsPinned", JSON.stringify(S.pinned));
    A.render(); draw();
  }

  // —— Weather at the aircraft ———————————————————————————————————————————————————
  const ftOf = (v) => (v == null || v === "" ? null : /SFC/i.test(String(v)) ? 0 : /FZL/i.test(String(v)) ? null : Number.isFinite(+v) ? +v : null);
  function weatherAt(a) {
    const [la, lo] = posNow(a);
    const h = altNum(a);
    const pt = [lo, la];
    const out = [];
    for (const it of A.advisoryItems()) {
      if (!A.contains(it.f.geometry, pt)) continue;
      const p = it.f.properties;
      const lo_ = ftOf(p.min_ft_msl), hi = ftOf(p.max_ft_msl);
      if (h != null && ((lo_ != null && h < lo_ - 1000) || (hi != null && hi > 0 && h > hi + 1000))) continue;
      out.push({ color: it.color, title: `${it.kind} · ${it.hazard}`, sub: lo_ != null || hi != null ? `${lo_ ? lo_.toLocaleString() : "SFC"}–${hi ? hi.toLocaleString() : "?"} ft` : "", key: it.key });
    }
    // G-AIRMETs: the snapshot nearest now.
    const g = (state.gairmets?.features || []).filter((f) => A.contains(f.geometry, pt));
    const fh = Math.min(...g.map((f) => +f.properties.forecast || 0));
    for (const f of g.filter((f) => (+f.properties.forecast || 0) === fh)) {
      const p = f.properties;
      const base = ftOf(p.base), top = ftOf(p.top);
      const b = base != null && base < 1000 ? base * 100 : base, t = top != null && top < 1000 ? top * 100 : top;   // AWC gives hundreds of feet
      if (h != null && ((b != null && h < b - 1000) || (t != null && t > 0 && h > t + 1000))) continue;
      if (h != null && /FZLVL/.test(p.hazard)) continue;   // a freezing-level contour isn't a hazard area
      const [c, nm] = A.GAIRMET[p.hazard] || ["#9aa3c0", p.hazard];
      out.push({ color: c, title: `G-AIRMET · ${nm}`, sub: b != null || t != null ? `${b != null ? (b ? b.toLocaleString() : "SFC") : "?"}–${t ? t.toLocaleString() : "?"} ft` : "" });
    }
    const pireps = (state.pireps || []).filter((p) => km(la, lo, p.lat, p.lon) <= 50 * NM && (h == null || !p.altitude_ft_msl || Math.abs(+p.altitude_ft_msl - h) <= 4000)
      && Date.now() - p.observation_time < 90 * 60000).slice(0, 6);
    let near = null;
    for (const m of state.metars || []) { const d = km(la, lo, m.lat, m.lon); if (!near || d < near.d) near = { m, d }; }
    return { adv: out, pireps, near: near && near.d < 120 * NM ? near : null };
  }

  // —— Sidebar ———————————————————————————————————————————————————————————————
  const fmt = (n, d = 0) => (n == null || !Number.isFinite(+n) ? "—" : (+n).toLocaleString(undefined, { maximumFractionDigits: d }));
  const cat = (m) => (m ? `<span class="fc" style="color:${A.fcColor(m.flight_category)};border-color:${A.fcColor(m.flight_category)}">${esc(m.flight_category || "—")}</span>` : "");
  function apLine(ap) {
    const m = state.metarIndex[ap.icao];
    const wind = m ? (m.wind_speed_kt ? `${m.winddir === "VRB" || !m.winddir ? "VRB" : String(m.winddir).padStart(3, "0")}°/${m.wind_speed_kt}${m.wind_gust_kt ? `G${m.wind_gust_kt}` : ""} kt` : "calm") : "";
    return `<button class="fl-ap" data-flapt="${esc(ap.icao)}" title="Open ${esc(ap.icao)} in Airports"><b>${esc(ap.icao)}</b> ${esc(ap.iata || "")}<small>${esc(ap.location || ap.name || "")}</small>
      <small>${cat(m)} ${m ? `${fmt(m.temp_c)}°C · ${esc(wind)}` : "no METAR"}</small></button>`;
  }
  function liveBlock(a) {
    const v = vr(a);
    const cells = [
      ["Altitude", `${esc(altText(a))}`, a.nav_altitude_mcp ? `selected ${fmt(Math.round(a.nav_altitude_mcp / 100) * 100)} ft` : a.alt_geom ? `GPS ${fmt(a.alt_geom)} ft` : ""],
      ["Vertical", v == null ? "—" : `${v > 0 ? "+" : ""}${fmt(Math.round(v / 50) * 50)}`, "ft/min"],
      ["Ground speed", fmt(a.gs), a.mach ? `Mach ${a.mach.toFixed(2)}` : a.tas ? `TAS ${fmt(a.tas)} kt` : "kt"],
      ["Track", a.track == null ? "—" : `${String(Math.round(a.track) % 360).padStart(3, "0")}°`, a.nav_heading != null ? `autopilot ${String(Math.round(a.nav_heading)).padStart(3, "0")}°` : "true"],
      ["Squawk", esc(a.squawk || "—"), a.emergency && a.emergency !== "none" ? `<span style="color:#ff6b6b">${esc(a.emergency)}</span>` : a.nav_qnh ? `QNH ${fmt(a.nav_qnh, 1)}` : ""],
      ["Seen", a.seen_pos != null ? `${Math.max(0, Math.round((Date.now() - S.offset - a.ts) / 1000))} s` : "—", ({ adsb_icao: "ADS-B", adsr_icao: "ADS-R", mlat: "MLAT", tisb_icao: "TIS-B", tisb_other: "TIS-B", adsb_icao_nt: "ADS-B", mode_s: "Mode S" })[a.type] || esc(a.type || "")],
    ];
    if (a.oat != null || a.ws != null) cells.push(["Outside air", a.oat != null ? `${fmt(a.oat)}°C` : "—", a.ws != null ? `wind ${String(Math.round(a.wd)).padStart(3, "0")}°/${fmt(a.ws)} kt` : ""]);
    return `<div class="counts fl-counts">${cells.map(([k, v1, s]) => `<div>${v1}<small>${k}${s ? ` · ${s}` : ""}</small></div>`).join("")}</div>`;
  }
  function profile(a) {
    const h = (S.hist.get(a.hex) || []).filter((p) => p[3] != null);
    if (h.length < 3) return `<p class="note">The altitude profile builds up while the page is open.</p>`;
    const t0 = h[0][0], t1 = h[h.length - 1][0], top = Math.max(5000, ...h.map((p) => p[3])) * 1.1;
    const W = 320, H = 90, x = (t) => 30 + ((t - t0) / Math.max(1, t1 - t0)) * (W - 36), y = (v) => H - 14 - (v / top) * (H - 22);
    const segs = h.slice(1).map((p, i) => `<line x1="${x(h[i][0]).toFixed(1)}" y1="${y(h[i][3]).toFixed(1)}" x2="${x(p[0]).toFixed(1)}" y2="${y(p[3]).toFixed(1)}" stroke="${altColor(h[i][3])}" stroke-width="2" stroke-linecap="round"/>`).join("");
    const mins = Math.round((t1 - t0) / 60000);
    return `<svg class="fl-prof" viewBox="0 0 ${W} ${H}" role="img" aria-label="Altitude over the last ${mins} minutes">
      <line x1="30" x2="${W - 6}" y1="${y(0)}" y2="${y(0)}" stroke="rgba(255,255,255,.2)"/>
      <text x="26" y="${y(top / 1.1) + 4}" text-anchor="end">${top / 1.1 >= 18000 ? `FL${Math.round(top / 1.1 / 100)}` : fmt(Math.round(top / 1.1 / 100) * 100)}</text><text x="26" y="${y(0) + 4}" text-anchor="end">0</text>
      ${segs}<text x="30" y="${H - 1}">${mins} min ago</text><text x="${W - 6}" y="${H - 1}" text-anchor="end">now</text></svg>`;
  }
  function detail(a) {
    const route = S.routes.get(routeKey(a));
    const leg = legOf(a);
    const photo = S.photos.get(a.hex);
    const wx = weatherAt(a);
    const pinned = S.pinned.includes(a.hex);
    let html = `<div class="fl-head">
        <div><h3>${esc(name(a))}</h3><p>${esc([a.r, a.t, KINDS[kindOf(a)][0]].filter(Boolean).join(" · "))}<br><span class="dim">ICAO ${esc(a.hex.toUpperCase())}${route?.airline_code ? ` · operator ${esc(route.airline_code)}` : ""}</span></p></div>
        ${photo ? `<a class="fl-photo" href="${esc(photo.link)}" target="_blank" rel="noopener"><img src="${esc(photo.src)}" alt="Photo of ${esc(a.r || a.hex)}" loading="lazy"/><small>© ${esc(photo.by)} · planespotters.net</small></a>` : ""}
      </div>
      <div class="satpick fl-actions"><button data-flfollow aria-pressed="${S.follow}">Follow</button><button data-flpin aria-pressed="${pinned}">${pinned ? "Pinned" : "Pin"}</button><button data-flshare>Copy link</button><button data-flclose>Close</button></div>
      <div id="flLive">${liveBlock(a)}</div>`;
    if (leg) {
      const eta = a.gs > 60 ? Date.now() + ((leg.togo / NM) / a.gs) * 3600000 : null;
      const pct = Math.max(0, Math.min(100, (leg.flown / (leg.flown + leg.togo)) * 100));
      html += `<h5 class="sub">Route${leg.multi ? ` <span class="dim">(this leg of ${esc(route.airport_codes)})</span>` : ""}</h5>
        <div class="fl-route">${apLine(leg.o)}<span class="fl-arrow">→</span>${apLine(leg.d)}</div>
        <div class="fl-bar"><i style="width:${pct.toFixed(1)}%"></i></div>
        <p class="note">${fmt(leg.flown / NM)} nm flown · ${fmt(leg.togo / NM)} nm to go${eta ? ` · about ${A.hhmmZ(eta)} at this ground speed` : ""}. Route from adsb.lol's crowd-sourced route list; it can be wrong for charters and repositioning flights.</p>`;
    } else if (route === null) html += `<p class="note">Looking up the route…</p>`;
    else if (/^[A-Z]{3}\d/.test(routeKey(a))) html += `<p class="note">No route on file for ${esc(routeKey(a))}.</p>`;
    html += `<h5 class="sub">Weather at the aircraft</h5>`;
    if (wx.near) html += `<p class="fl-near">Nearest METAR <button class="linkish" data-flapt="${esc(wx.near.m.station_id)}">${esc(wx.near.m.station_id)}</button> ${cat(wx.near.m)} ${fmt(wx.near.d / NM)} nm away</p>`;
    html += wx.adv.length
      ? `<ul class="fl-wx">${wx.adv.map((w) => `<li><span class="dot" style="background:${w.color}"></span>${esc(w.title)}${w.sub ? ` <span class="dim">${esc(w.sub)}</span>` : ""}</li>`).join("")}</ul>`
      : `<p class="note">No SIGMET, AIRMET, CWA or G-AIRMET covers its position${altNum(a) != null ? " at this altitude" : ""}.</p>`;
    if (wx.pireps.length) {
      html += `<p class="note">PIREPs within 50 nm and 4,000 ft, last 90 min:</p><ul class="fl-wx">${wx.pireps.map((p) => `<li><span class="dot" style="background:${p.kind === "llws" ? "#ffd84a" : A.intensityColor(p.kind === "ice" ? p.icing_intensity : p.turbulence_intensity)}"></span>${esc(p.kind === "ice" ? "Icing" : p.kind === "llws" ? "Wind shear" : "Turbulence")} ${esc((p.kind === "ice" ? p.icing_intensity : p.turbulence_intensity) || "")} <span class="dim">${p.altitude_ft_msl ? `${fmt(p.altitude_ft_msl)} ft · ` : ""}${esc(A.hhmmZ(p.observation_time))} · ${esc(p.aircraft_ref || "")}</span></li>`).join("")}</ul>`;
    }
    html += `<h5 class="sub">Altitude profile</h5>${profile(a)}`;
    return html;
  }
  function statusLine() {
    if (!API) return "";
    if (S.error) return `<p class="note" style="color:var(--err)">${esc(S.error)}</p>`;
    if (S.tooFar) return `<p class="note">Zoom in to see aircraft. The live feed is fetched for regions up to roughly 1,500 nm across.</p>`;
    const inView = [...S.ac.values()].filter((a) => visible(a) && map.getBounds().contains([a.lat, a.lon])).length;
    return `<p class="note">${S.updated ? `${fmt(inView)} aircraft in view · updated ${Math.max(0, Math.round((Date.now() - S.updated) / 1000))} s ago` : "Loading aircraft…"}</p>`;
  }
  function counts() {
    const c = Object.fromEntries(Object.keys(KINDS).map((k) => [k, 0]));
    const b = map.getBounds();
    for (const a of S.ac.values()) if (b.contains([a.lat, a.lon])) c[kindOf(a)]++;
    return c;
  }
  function row(a, extra = "") {
    return `<tr data-flsel="${esc(a.hex)}" tabindex="0"><td><b>${esc(name(a))}</b><small>${esc([a.r, a.t].filter(Boolean).join(" · "))}</small></td><td>${esc(altText(a))}${arrow(a)}<small>${a.gs != null ? `${Math.round(a.gs)} kt` : ""}${extra}</small></td></tr>`;
  }
  function view() {
    let html = `<form class="search" id="flSearch"><input id="flQ" placeholder="Flight, registration or hex" aria-label="Find a flight" autocomplete="off" /><button class="btn btn--secondary">Find</button></form>`;
    if (!API) {
      return html + `<p class="empty">Live aircraft need the flight data proxy, which isn't connected yet. Once it's deployed, aircraft appear here over the weather layers.</p>`;
    }
    html += `<div id="flStatus" style="padding:0 1.25rem">${statusLine()}</div><div class="pad">`;
    const a = S.sel && S.ac.get(S.sel);
    if (S.sel && !a) html += `<p class="note">Looking for ${esc(S.sel.toUpperCase())}… It may have landed or flown out of receiver coverage. <button class="linkish" data-flclose>Clear</button></p>`;
    if (a) html += detail(a) + `<hr class="fl-hr">`;
    const c = counts();
    html += `<h5 class="sub">Show</h5><div class="checks fl-kinds">${Object.entries(KINDS).map(([k, [lbl, col]]) =>
      `<label><input type="checkbox" data-flkind="${k}" ${S.kinds[k] ? "checked" : ""}/> <span class="dot" style="background:${col}"></span>${esc(lbl)} <b class="n">${fmt(c[k])}</b></label>`).join("")}
      <label><input type="checkbox" data-flground ${S.ground ? "checked" : ""}/> On the ground</label></div>
      <h5 class="sub">Altitude <span class="dim" id="flAltTxt">${altRangeText()}</span></h5>
      <div class="fl-range"><input type="range" min="0" max="50000" step="1000" value="${S.altLo}" data-flalt="lo" aria-label="Lowest altitude"/><input type="range" min="0" max="50000" step="1000" value="${S.altHi}" data-flalt="hi" aria-label="Highest altitude"/></div>
      <div class="ramp fl-ramp"></div><div class="ticks"><span>SFC</span><span>10,000</span><span>FL200</span><span>FL300</span><span>FL400</span><span>FL500</span></div>
      <div class="satpick" style="margin-top:.7rem"><span>Color by</span><button data-flcolor="alt" aria-pressed="${S.colorBy === "alt"}">Altitude</button><button data-flcolor="kind" aria-pressed="${S.colorBy === "kind"}">Type</button></div>
      <div class="satpick" style="margin-top:.4rem"><span>Labels</span>${[["off", "Off"], ["zoomed", "Zoomed in"], ["always", "Always"]].map(([k, l]) => `<button data-fllabels="${k}" aria-pressed="${S.labels === k}">${l}</button>`).join("")}</div>
      <div class="checks" style="margin-top:.4rem"><label><input type="checkbox" data-fltrails ${S.trails ? "checked" : ""}/> Trails for every aircraft (last 3 min)</label></div>`;
    if (S.alerts.length) html += `<h5 class="sub">Emergency squawks</h5><table class="t fl-list"><tbody>${S.alerts.map((x) => row({ ...x, ...(S.ac.get(x.hex) || {}) }, ` · <span style="color:#ff6b6b">${esc(x.squawk)} ${esc({ 7500: "hijack", 7600: "radio failure", 7700: "emergency" }[x.squawk] || "")}</span>`)).join("")}</tbody></table>`;
    const pins = S.pinned.map((h) => S.ac.get(h) || { hex: h });
    if (pins.length) html += `<h5 class="sub">Pinned</h5><table class="t fl-list"><tbody>${pins.map((p) => row(p)).join("")}</tbody></table>`;
    html += `<details class="sources" style="margin-top:1rem"><summary>About these data</summary><p>Positions from the <a href="https://adsb.lol" target="_blank" rel="noopener">adsb.lol</a> volunteer ADS-B network (Open Database License), refreshed every 10 seconds and moved along each track in between. Coverage depends on volunteer receivers, and some aircraft hide their identity. Routes from adsb.lol's crowd-sourced route list. Photos from planespotters.net. Trails and the altitude profile start when you open the page.</p></details></div>`;
    return html;
  }
  const altRangeText = () => `${S.altLo ? (S.altLo >= 18000 ? `FL${S.altLo / 100}` : `${fmt(S.altLo)} ft`) : "SFC"} to ${S.altHi >= 50000 ? "any" : S.altHi >= 18000 ? `FL${S.altHi / 100}` : `${fmt(S.altHi)} ft`}`;
  // Refresh just the live parts of the panel, so sliders and inputs aren't rebuilt while in use.
  function live() {
    if (state.view !== "flights") return;
    const st = document.getElementById("flStatus");
    if (st) st.innerHTML = statusLine();
    const a = S.sel && S.ac.get(S.sel);
    const lv = document.getElementById("flLive");
    if (a && lv) lv.innerHTML = liveBlock(a);
    else if (a && !lv && !document.activeElement?.closest?.("#panel")) A.render();
    const c = counts();
    document.querySelectorAll("[data-flkind]").forEach((el) => { const n = el.parentElement.querySelector(".n"); if (n) n.textContent = fmt(c[el.dataset.flkind]); });
  }

  // —— Events ———————————————————————————————————————————————————————————————
  const panel = document.getElementById("panel");
  panel.addEventListener("submit", async (e) => {
    if (e.target.id !== "flSearch") return;
    e.preventDefault();
    const q = document.getElementById("flQ").value.trim().toUpperCase().replace(/\s+/g, "");
    if (!q || !API) return;
    const hit = [...S.ac.values()].find((a) => [a.flight, a.r, a.hex.toUpperCase()].includes(q));
    if (hit) { select(hit.hex, true); return; }
    try {
      const d = await getJson(`${API}/find/${encodeURIComponent(q)}`);
      const x = d.ac?.[0];
      if (!x) { A.setStatus(`No aircraft ${q} is being tracked right now`); setTimeout(() => A.setStatus(""), 4000); return; }
      ingest(x, d.now);
      select(x.hex, true);
    } catch { A.setStatus("Flight search is unavailable right now"); setTimeout(() => A.setStatus(""), 4000); }
  });
  panel.addEventListener("click", (e) => {
    const t = e.target.closest("button, tr");
    if (!t) return;
    const d = t.dataset;
    if (d.flsel) { select(d.flsel, true); return; }
    if (d.flapt) { e.preventDefault(); A.selectStation(d.flapt, true); return; }
    if ("flclose" in d) { select(null); return; }
    if ("flfollow" in d) { S.follow = !S.follow; t.setAttribute("aria-pressed", S.follow); const a = S.ac.get(S.sel); if (S.follow && a) map.panTo(posNow(a)); return; }
    if ("flpin" in d) { togglePin(S.sel); return; }
    if ("flshare" in d) {
      const url = `${location.origin}${location.pathname}?view=flights&flight=${encodeURIComponent(S.sel)}`;
      navigator.clipboard?.writeText(url).then(() => { t.textContent = "Copied"; setTimeout(() => { t.textContent = "Copy link"; }, 1500); }, () => prompt("Link to this flight", url));
      return;
    }
    if (d.flcolor) { S.colorBy = d.flcolor; A.render(); draw(); return; }
    if (d.fllabels) { S.labels = d.fllabels; A.render(); draw(); }
  });
  panel.addEventListener("keydown", (e) => { if (e.key === "Enter" && e.target.dataset?.flsel) select(e.target.dataset.flsel, true); });
  panel.addEventListener("change", (e) => {
    const d = e.target.dataset || {};
    if (d.flkind) S.kinds[d.flkind] = e.target.checked;
    else if ("flground" in d) S.ground = e.target.checked;
    else if ("fltrails" in d) S.trails = e.target.checked;
    else return;
    draw(); live();
  });
  panel.addEventListener("input", (e) => {
    const k = e.target.dataset?.flalt;
    if (!k) return;
    const v = +e.target.value;
    if (k === "lo") S.altLo = Math.min(v, S.altHi - 1000); else S.altHi = Math.max(v, S.altLo + 1000);
    e.target.value = k === "lo" ? S.altLo : S.altHi;
    const t = document.getElementById("flAltTxt");
    if (t) t.textContent = altRangeText();
    draw();
  });

  // The Aircraft checkbox in the Layers box.
  const box = document.querySelector('[data-fllayer]');
  function setOn(on) {
    S.on = on;
    if (box) box.checked = on;
    if (on) { refresh(); loadAlerts(); } else { clearTimeout(S.timer); tip.hidden = true; draw(); }
  }
  box?.addEventListener("change", () => setOn(box.checked));
  setInterval(() => { if (S.on && !document.hidden) loadAlerts(); }, 60000);

  window.SWFlights = {
    view,
    show() { if (!S.on) setOn(true); },
    // Called by app.js for every map click; true means an aircraft took the click.
    click(e) {
      if (!S.on) return false;
      const hex = hitTest(e.containerPoint);
      if (!hex) return false;
      select(hex === S.sel ? null : hex);
      return true;
    },
  };

  if (qs.get("view") === "flights") {
    setOn(true);
    if (qs.get("flight")) { S.sel = qs.get("flight").toLowerCase(); S.flyOnFind = true; loadPhoto(S.sel); }
  }
})();

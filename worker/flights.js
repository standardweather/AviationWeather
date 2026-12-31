/* AviationWeather flight data proxy — a Cloudflare Worker.
 *
 * The live ADS-B feeds the flight tracker reads (adsb.lol by default) send no CORS headers, so a web page
 * can't call them directly. This Worker calls the feed, keeps only the fields the page uses, caches each
 * answer for a few seconds so every visitor looking at the same area shares one upstream request, and
 * adds CORS headers for standardweather.net.
 *
 *   GET /tile/{lat}/{lon}   aircraft in the 5° × 5° cell whose south-west corner is lat, lon (multiples of 5)
 *   GET /ac/{hex}           one aircraft, with every field the feed has (speeds, selected altitude, wind, OAT…)
 *   GET /find/{text}        aircraft by callsign, registration or ICAO hex
 *   GET /alerts             aircraft squawking 7500, 7600 or 7700
 *
 * Settings (wrangler.toml [vars] or the dashboard):
 *   FEED        base URL of a readsb-style "v2" API: https://api.adsb.lol (default). ADS-B Exchange's and
 *               airplanes.live's APIs answer the same paths, so a paid feed is a settings change.
 *   FEED_KEY    optional API key, sent in the header named by FEED_KEY_HEADER (default "api-auth")
 */

const ALLOWED = [/^https:\/\/(www\.)?standardweather\.net$/, /^https:\/\/standardweather\.github\.io$/, /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/];
const TILE = 5;
const TILE_KEYS = ["hex", "flight", "r", "t", "category", "lat", "lon", "alt_baro", "gs", "track", "true_heading", "baro_rate", "geom_rate", "squawk", "emergency", "dbFlags", "seen_pos", "type"];
const FULL_KEYS = [...TILE_KEYS, "alt_geom", "nav_altitude_mcp", "nav_altitude_fms", "nav_qnh", "nav_heading", "mag_heading", "ias", "tas", "mach", "oat", "tat", "wd", "ws", "roll", "nav_modes"];

const pick = (a, keys) => {
  const o = {};
  for (const k of keys) if (a[k] !== undefined && a[k] !== null && a[k] !== "") o[k] = typeof a[k] === "string" ? a[k].trim() : a[k];
  return o;
};

export default {
  async fetch(req, env = {}, ctx = { waitUntil() {} }) {
    const origin = req.headers.get("Origin") || "";
    const cors = { "Access-Control-Allow-Origin": ALLOWED.some((r) => r.test(origin)) ? origin : "https://standardweather.net", Vary: "Origin" };
    if (req.method === "OPTIONS") return new Response(null, { headers: { ...cors, "Access-Control-Allow-Methods": "GET", "Access-Control-Max-Age": "86400" } });
    if (req.method !== "GET") return out({ error: "GET only" }, 405, cors);

    const feed = (env.FEED || "https://api.adsb.lol").replace(/\/$/, "");
    const headers = { "User-Agent": "StandardWeather-AviationWeather/1.0 (+https://standardweather.net/about.html)" };
    if (env.FEED_KEY) headers[env.FEED_KEY_HEADER || "api-auth"] = env.FEED_KEY;
    const upstream = async (path) => {
      const r = await fetch(`${feed}${path}`, { headers });
      if (!r.ok) throw new Error(`feed ${r.status}`);
      return r.json();
    };

    const url = new URL(req.url);
    const [route, a, b] = url.pathname.split("/").filter(Boolean).map(decodeURIComponent);
    try {
      if (route === "tile" && a != null && b != null) {
        const lat = +a, lon = +b;
        if (!Number.isInteger(lat) || !Number.isInteger(lon) || lat % TILE || lon % TILE || lat < -90 || lat > 85 || lon < -180 || lon > 175) return out({ error: "bad tile" }, 400, cors);
        return cached(url, 8, cors, ctx, async () => {
          // A circle around the cell's centre that covers its corners (the feed takes at most 250 nm).
          const widest = Math.cos((Math.min(Math.abs(lat), Math.abs(lat + TILE)) * Math.PI) / 180);
          const r = Math.min(250, Math.ceil(Math.hypot(TILE * 30, TILE * 30 * widest)) + 2);
          const d = await upstream(`/v2/point/${lat + TILE / 2}/${lon + TILE / 2}/${r}`);
          const ac = (d.ac || []).filter((x) => x.lat >= lat && x.lat < lat + TILE && x.lon >= lon && x.lon < lon + TILE).map((x) => pick(x, TILE_KEYS));
          return { now: d.now || Date.now(), ac };
        });
      }
      if (route === "ac" && /^~?[0-9a-f]{6}$/i.test(a || "")) {
        return cached(url, 3, cors, ctx, async () => {
          const d = await upstream(`/v2/hex/${a.toLowerCase()}`);
          return { now: d.now || Date.now(), ac: (d.ac || []).map((x) => pick(x, FULL_KEYS)) };
        });
      }
      if (route === "find" && /^[A-Z0-9~-]{2,10}$/i.test(a || "")) {
        const q = a.toUpperCase();
        return cached(url, 10, cors, ctx, async () => {
          const tries = [`/v2/callsign/${q}`, `/v2/reg/${q}`];
          if (/^~?[0-9A-F]{6}$/.test(q)) tries.unshift(`/v2/hex/${q.toLowerCase()}`);
          for (const path of tries) {
            const d = await upstream(path).catch(() => null);
            if (d?.ac?.length) return { now: d.now || Date.now(), ac: d.ac.map((x) => pick(x, TILE_KEYS)) };
          }
          return { now: Date.now(), ac: [] };
        });
      }
      if (route === "alerts") {
        return cached(url, 30, cors, ctx, async () => {
          const sets = await Promise.all(["7500", "7600", "7700"].map((s) => upstream(`/v2/sqk/${s}`).catch(() => ({ ac: [] }))));
          return { now: Date.now(), ac: sets.flatMap((d) => d.ac || []).map((x) => pick(x, TILE_KEYS)) };
        });
      }
      return out({ error: "not found" }, 404, cors);
    } catch (e) {
      return out({ error: String(e.message || e) }, 502, cors);
    }
  },
};

function out(body, status, cors, extra = {}) {
  return new Response(typeof body === "string" ? body : JSON.stringify(body), { status, headers: { "Content-Type": "application/json", ...cors, ...extra } });
}

// Share one upstream answer among every visitor for `ttl` seconds (Cloudflare's per-location cache).
async function cached(url, ttl, cors, ctx, make) {
  const cache = typeof caches !== "undefined" ? caches.default : null;
  const key = new Request(`https://cache.flights${url.pathname}`);
  const hit = cache && (await cache.match(key));
  if (hit) return out(await hit.text(), 200, cors, { "Cache-Control": `public, max-age=${ttl}` });
  const text = JSON.stringify(await make());
  if (cache) ctx.waitUntil(cache.put(key, new Response(text, { headers: { "Cache-Control": `public, max-age=${ttl}` } })));
  return out(text, 200, cors, { "Cache-Control": `public, max-age=${ttl}` });
}

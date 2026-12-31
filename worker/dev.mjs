// Run the Worker locally with Node 18+ for testing: node worker/dev.mjs [port]
import http from "node:http";
import worker from "./flights.js";

const port = +(process.argv[2] || 8787);
const memo = new Map();
globalThis.caches = { default: {
  async match(req) { const m = memo.get(req.url); return m && m.until > Date.now() ? new Response(m.text) : undefined; },
  async put(req, res) { const ttl = +(/max-age=(\d+)/.exec(res.headers.get("Cache-Control") || "")?.[1] || 0); memo.set(req.url, { text: await res.text(), until: Date.now() + ttl * 1000 }); },
} };
http.createServer(async (req, res) => {
  const r = await worker.fetch(new Request(`http://localhost:${port}${req.url}`, { method: req.method, headers: req.headers }), { FEED: process.env.FEED, FEED_KEY: process.env.FEED_KEY }, { waitUntil() {} });
  res.writeHead(r.status, Object.fromEntries(r.headers));
  res.end(Buffer.from(await r.arrayBuffer()));
}).listen(port, () => console.log(`flights proxy on http://localhost:${port}`));

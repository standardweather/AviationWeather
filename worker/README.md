# Flight data proxy

The Flights tab in AviationWeather shows live aircraft from a volunteer ADS-B network
([adsb.lol](https://adsb.lol), Open Database License). The network's API sends no CORS headers,
so a browser can't call it directly. `flights.js` is a small Cloudflare Worker that calls it,
keeps only the fields the page uses, caches each answer for a few seconds (so every visitor
looking at the same area shares one request), and allows requests from standardweather.net.

## Deploy (one time, free plan)

1. Create a free account at <https://dash.cloudflare.com/sign-up>.
2. From this folder: `npx wrangler login`, then `npx wrangler deploy`.
   Wrangler prints the Worker's address, like `https://standardweather-flights.<you>.workers.dev`.
3. Put that address in `DEFAULT_API` at the top of `site/flights.js` and push.

Optional: in the Cloudflare dashboard, add a custom domain such as `flights.standardweather.net`
to the Worker (Workers & Pages → the Worker → Settings → Domains & Routes).

## Switching to a paid feed

ADS-B Exchange and airplanes.live answer the same `v2` paths. Set `FEED` in `wrangler.toml` to the
provider's base URL, `FEED_KEY_HEADER` to the header it wants, store the key with
`npx wrangler secret put FEED_KEY`, and deploy again. The page doesn't change.

## Test locally

`node dev.mjs 8787` runs the Worker with Node 18+. Open the page on localhost with
`?view=flights&flightsapi=http://localhost:8787` (the override only works on localhost).

## Endpoints

| Path | Returns |
| --- | --- |
| `/tile/{lat}/{lon}` | aircraft in the 5° × 5° cell with that south-west corner (cached 8 s) |
| `/ac/{hex}` | one aircraft with every field the feed has (cached 3 s) |
| `/find/{text}` | aircraft by callsign, registration or ICAO hex (cached 10 s) |
| `/alerts` | aircraft squawking 7500, 7600 or 7700 (cached 30 s) |

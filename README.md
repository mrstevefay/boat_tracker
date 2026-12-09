# Boat tracker

A single static page that shows a PredictWind-tracked boat (default: Honu Iti)
on a map. Built to sit in a Microsoft Teams **Website** tab: no app install,
no login, no third-party scripts.

## Where the data comes from

The official page, `https://www.predictwind.com/tracking/<name>`, embeds a map
frame that reads these public endpoints:

| Endpoint | Content | CORS |
| --- | --- | --- |
| `https://cdn.predictwind.com/tracking/data/<name>.json` | Full track and latest fix | `*` (browser-readable) |
| `https://cdn.predictwind.com/tracking/boat-params/<name>.json` | Boat name and type | none |
| `https://cdn.predictwind.com/tracking/blog/<name>` | Logbook posts | none |

Track JSON shape:

```json
{
  "route": [
    { "t": 1794313236, "p": { "lat": 28.46713, "lon": -16.24398 },
      "bsp": 0.1, "bearing": 180, "tws": 2.3, "twd": 189.8, "gust": 2.8, "twa": 9.8 }
  ],
  "live": { "tws": 2.3, "twd": 189.8, "gust": 2.8 },
  "updated": 1794313236,
  "images": []
}
```

`t` is Unix seconds (UTC), `bsp` is boat speed in knots, `bearing`/`twd` are
degrees true. Wind values are assumed to be knots. The CDN caches for 60 s.

## How the page works

1. The browser fetches the live track from `cdn.predictwind.com`.
2. If that host is blocked, it falls back to `data/<name>.json`, a copy the
   deploy workflow refreshes hourly. The footer says which source is in use.
3. Logbook posts always come from the mirrored copy (no CORS on the original).
4. Map tiles come from OpenStreetMap. A bundled Natural Earth coastline sits
   underneath, so the map still reads if tiles are blocked.

Leaflet is vendored in `vendor/`; nothing loads from a script CDN.

## Deploy

1. Repo **Settings → Pages → Source: GitHub Actions**.
2. Run the **Deploy tracker** workflow (or push). It must live on the default
   branch for the hourly schedule to fire.
3. In Teams: channel **+ → Website**, paste the Pages URL.

Another boat: change `BOAT` in `.github/workflows/pages.yml` and the default in
`index.html`, or append `?boat=<name>` for a live-only view.

## Local preview

```bash
python3 -m http.server 8000
```

# Boat tracker

Two ways to follow a PredictWind-tracked boat (default: Honu Iti):

- `worker.js`: a Cloudflare Worker that returns a JSON feed (position, last
  24 h progress, current weather) for a Power Automate flow to post to Teams.
- `index.html`: a static map page for any static host.

## JSON feed (`worker.js`)

Computed fresh on every request, so it is always current. No cron, no storage.

```json
{
  "boat": "Honu Iti",
  "generated_at": "2026-12-11T13:05:18Z",
  "position": { "lat": 28.46713, "lon": -16.24398, "text": "28° 28.028′ N 16° 14.639′ W",
                "time": "2026-11-10T12:20:36Z", "age_hours": 744.7, "status": "no recent fix",
                "speed_kn": 0.1, "course_deg": null, "course_compass": null,
                "map_url": "…", "tracker_url": "…" },
  "progress_24h": { "distance_nm": 0, "made_good_nm": 0, "average_speed_kn": 0, "fixes": 0,
                    "from": { "lat": 28.46713, "lon": -16.24398, "time": "…" } },
  "trip_distance_nm": 2080,
  "weather": { "source": "open-meteo", "time": "2026-12-11T13:00:00Z", "conditions": "Partly cloudy",
               "wind_kn": 6.6, "wind_dir_deg": 124, "wind_compass": "SE", "gust_kn": 13.4,
               "temperature_c": 22.6, "pressure_hpa": 1023, "cloud_cover_pct": 48,
               "wave_height_m": 1.2, "wave_dir_deg": 69, "wave_period_s": 6.5,
               "sea_temperature_c": 22.4 },
  "summary": "plain text, one fact per line",
  "summary_html": "same text with <br> line breaks, ready for a Teams message"
}
```

- `status` is `under way`, `stopped` or `no recent fix` (last fix over 24 h old).
- `distance_nm` follows the track; `made_good_nm` is the straight line from
  where the boat was 24 h ago. Both cover the 24 h up to now.
- Weather is Open-Meteo's current conditions at the last fix. If Open-Meteo is
  unavailable, wind falls back to what PredictWind recorded with that fix and
  `source` says so.
- `?boat=<name>` returns another PredictWind tracking name.

### Deploy

1. Cloudflare dashboard → **Workers & Pages → Create → Worker** ("Hello World").
2. **Edit code**, replace everything with the contents of `worker.js`, **Deploy**.
3. The feed is at `https://<worker-name>.<account>.workers.dev/`.

### Power Automate

1. Trigger: **Recurrence**, every 1 hour.
2. **HTTP** (premium): GET the Worker URL.
3. **Post message in a chat or channel**, message:
   `body('HTTP')?['summary_html']`

Add **Parse JSON** after the HTTP step to use individual fields, or a
**Condition** on `body('HTTP')?['position']?['status']` to skip posts while
there is no recent fix.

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

## Static map page (`index.html`)

Reads the live track from `cdn.predictwind.com` in the browser and falls back
to the snapshot in `data/` if that host is blocked. Leaflet is vendored in
`vendor/`, and a bundled coastline shows if OpenStreetMap tiles are blocked.
The snapshot and the logbook posts in `data/` are no longer refreshed
automatically.

Local preview:

```bash
python3 -m http.server 8000
```

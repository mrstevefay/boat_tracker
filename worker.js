// Cloudflare Worker: JSON feed for a PredictWind-tracked boat.
//
// GET /            -> feed for the default boat
// GET /?boat=name  -> feed for another PredictWind tracking name
//
// Computed fresh on each request from PredictWind's public track feed, with
// current weather at the boat's position from Open-Meteo. No storage, no cron.

const DEFAULT_BOAT = 'honuiti';
const PREDICTWIND = 'https://cdn.predictwind.com/tracking/';
const NM = 1852;
const STALE_HOURS = 24;

export default {
  async fetch(request) {
    const boat = (new URL(request.url).searchParams.get('boat') || DEFAULT_BOAT).replace(/[^\w-]/g, '');
    try {
      return json(await buildFeed(boat), 200);
    } catch (err) {
      return json({ error: String((err && err.message) || err), boat }, 502);
    }
  },
};

function json(body, status) {
  return new Response(JSON.stringify(body, null, 2), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'public, max-age=300',
      'access-control-allow-origin': '*',
    },
  });
}

async function getJson(url) {
  const res = await fetch(url, { headers: { accept: 'application/json' } });
  if (!res.ok) throw new Error(`${new URL(url).hostname} returned ${res.status}`);
  return res.json();
}

async function buildFeed(boat) {
  const [track, info] = await Promise.all([
    getJson(`${PREDICTWIND}data/${boat}.json`),
    getJson(`${PREDICTWIND}boat-params/${boat}.json`).catch(() => null),
  ]);

  const route = (track.route || []).filter(
    (pt) => pt && pt.p && Number.isFinite(pt.p.lat) && Number.isFinite(pt.p.lon) && Number.isFinite(pt.t)
  );
  if (!route.length) throw new Error(`No track points for "${boat}"`);

  const now = Date.now() / 1000;
  const last = route[route.length - 1];
  const ageHours = (now - last.t) / 3600;
  const moving = last.bsp >= 0.5;
  const status = ageHours > STALE_HOURS ? 'no recent fix' : moving ? 'under way' : 'stopped';
  const name = (info && info.name) || boat;

  const position = {
    lat: last.p.lat,
    lon: last.p.lon,
    text: `${degMin(last.p.lat, 'N', 'S')} ${degMin(last.p.lon, 'E', 'W')}`,
    time: iso(last.t),
    age_hours: round(ageHours, 1),
    status,
    speed_kn: round(last.bsp, 1),
    course_deg: moving ? round(last.bearing, 0) : null,
    course_compass: moving ? compass(last.bearing) : null,
    map_url: `https://www.google.com/maps?q=${last.p.lat},${last.p.lon}`,
    tracker_url: `https://www.predictwind.com/tracking/${boat}`,
  };

  const progress = progress24h(route, now);
  const weather = await currentWeather(last, track.live);

  const feed = {
    boat: name,
    generated_at: iso(now),
    position,
    progress_24h: progress,
    trip_distance_nm: Math.round(trackLength(route, 0) / NM),
    weather,
  };
  const lines = summaryLines(feed);
  feed.summary = lines.join('\n');
  feed.summary_html = lines.map(escapeHtml).join('<br>');
  return feed;
}

// Distance sailed in the 24 hours up to now. `distance_nm` follows the track;
// `made_good_nm` is the straight line from where the boat was 24 h ago.
function progress24h(route, now) {
  const cutoff = now - 86400;
  let first = route.length; // index of the first fix inside the window
  for (let i = route.length - 1; i >= 0 && route[i].t > cutoff; i--) first = i;

  const last = route[route.length - 1];
  const anchor = route[Math.max(0, first - 1)];
  const distance = trackLength(route, Math.max(1, first));
  const madeGood = first < route.length ? haversine(anchor.p, last.p) : 0;
  return {
    distance_nm: round(distance / NM, 1),
    made_good_nm: round(madeGood / NM, 1),
    average_speed_kn: round(distance / NM / 24, 1),
    fixes: route.length - first,
    from: { lat: anchor.p.lat, lon: anchor.p.lon, time: iso(anchor.t) },
  };
}

// Sum of segment lengths (metres) for segments ending at index >= from.
function trackLength(route, from) {
  let metres = 0;
  for (let i = Math.max(1, from); i < route.length; i++) metres += haversine(route[i - 1].p, route[i].p);
  return metres;
}

// Open-Meteo for conditions right now; if it is unavailable, fall back to the
// wind PredictWind recorded with the last fix.
async function currentWeather(last, live) {
  const at = `latitude=${last.p.lat}&longitude=${last.p.lon}&timezone=UTC`;
  const [air, sea] = await Promise.all([
    getJson(
      `https://api.open-meteo.com/v1/forecast?${at}&wind_speed_unit=kn` +
        '&current=temperature_2m,weather_code,cloud_cover,pressure_msl,wind_speed_10m,wind_direction_10m,wind_gusts_10m'
    ).catch(() => null),
    getJson(
      `https://marine-api.open-meteo.com/v1/marine?${at}` +
        '&current=wave_height,wave_direction,wave_period,sea_surface_temperature'
    ).catch(() => null),
  ]);

  const a = air && air.current;
  const s = (sea && sea.current) || {};
  if (a) {
    return {
      source: 'open-meteo',
      time: a.time ? `${a.time}:00Z` : null,
      conditions: WEATHER_CODES[a.weather_code] || null,
      wind_kn: round(a.wind_speed_10m, 1),
      wind_dir_deg: round(a.wind_direction_10m, 0),
      wind_compass: compass(a.wind_direction_10m),
      gust_kn: round(a.wind_gusts_10m, 1),
      temperature_c: round(a.temperature_2m, 1),
      pressure_hpa: round(a.pressure_msl, 0),
      cloud_cover_pct: round(a.cloud_cover, 0),
      wave_height_m: round(s.wave_height, 1),
      wave_dir_deg: round(s.wave_direction, 0),
      wave_period_s: round(s.wave_period, 1),
      sea_temperature_c: round(s.sea_surface_temperature, 1),
    };
  }

  const w = live && Number.isFinite(live.tws) ? live : last;
  return {
    source: 'predictwind (at last fix)',
    time: iso(last.t),
    conditions: null,
    wind_kn: round(w.tws, 1),
    wind_dir_deg: round(w.twd, 0),
    wind_compass: compass(w.twd),
    gust_kn: round(w.gust, 1),
    temperature_c: null,
    pressure_hpa: null,
    cloud_cover_pct: null,
    wave_height_m: round(s.wave_height, 1),
    wave_dir_deg: round(s.wave_direction, 0),
    wave_period_s: round(s.wave_period, 1),
    sea_temperature_c: round(s.sea_surface_temperature, 1),
  };
}

function summaryLines(feed) {
  const p = feed.position;
  const g = feed.progress_24h;
  const w = feed.weather;
  const lines = [];

  const when = `${fmtUtc(p.time)} UTC`;
  if (p.status === 'under way') {
    lines.push(`${feed.boat} is under way at ${p.speed_kn} kn, course ${p.course_deg}° (${p.course_compass}).`);
  } else if (p.status === 'stopped') {
    lines.push(`${feed.boat} is stopped.`);
  } else {
    lines.push(`${feed.boat}: no new fix for ${Math.round(p.age_hours / 24)} days.`);
  }
  lines.push(`Position: ${p.text} (${when})`);
  lines.push(
    g.distance_nm > 0
      ? `Last 24 h: ${g.distance_nm} nm sailed, ${g.made_good_nm} nm made good, averaging ${g.average_speed_kn} kn.`
      : 'Last 24 h: no progress.'
  );

  const bits = [];
  if (w.conditions) bits.push(w.conditions);
  if (w.wind_kn !== null) {
    bits.push(`wind ${w.wind_kn} kn ${w.wind_compass || ''}`.trim() + (w.gust_kn !== null ? `, gusting ${w.gust_kn} kn` : ''));
  }
  if (w.temperature_c !== null) bits.push(`${w.temperature_c} °C`);
  if (w.wave_height_m !== null) bits.push(`waves ${w.wave_height_m} m`);
  if (w.pressure_hpa !== null) bits.push(`${w.pressure_hpa} hPa`);
  if (bits.length) lines.push(`Weather: ${bits.join(', ')}.`);
  lines.push(`Map: ${p.map_url}`);
  return lines;
}

// ---------- helpers ----------

function haversine(a, b) {
  const R = 6371008.8;
  const rad = Math.PI / 180;
  const dLat = (b.lat - a.lat) * rad;
  const dLon = (b.lon - a.lon) * rad;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(a.lat * rad) * Math.cos(b.lat * rad) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}

function round(value, digits) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null;
  const f = 10 ** digits;
  return Math.round(value * f) / f;
}

function iso(sec) {
  return new Date(sec * 1000).toISOString().replace(/\.\d{3}Z$/, 'Z');
}

// ISO timestamp -> "DD/MM/YYYY HH:MM"
function fmtUtc(isoTime) {
  const [date, time] = isoTime.split('T');
  const [y, m, d] = date.split('-');
  return `${d}/${m}/${y} ${time.slice(0, 5)}`;
}

function degMin(value, pos, neg) {
  const abs = Math.abs(value);
  let deg = Math.floor(abs);
  let min = (abs - deg) * 60;
  if (min.toFixed(3) === '60.000') {
    deg += 1;
    min = 0;
  }
  return `${deg}° ${min.toFixed(3).padStart(6, '0')}′ ${value >= 0 ? pos : neg}`;
}

const POINTS = ['N', 'NNE', 'NE', 'ENE', 'E', 'ESE', 'SE', 'SSE', 'S', 'SSW', 'SW', 'WSW', 'W', 'WNW', 'NW', 'NNW'];
function compass(deg) {
  if (typeof deg !== 'number' || !Number.isFinite(deg)) return null;
  return POINTS[Math.round((((deg % 360) + 360) % 360) / 22.5) % 16];
}

function escapeHtml(text) {
  return text.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
}

// WMO weather interpretation codes, as used by Open-Meteo.
const WEATHER_CODES = {
  0: 'Clear sky', 1: 'Mainly clear', 2: 'Partly cloudy', 3: 'Overcast',
  45: 'Fog', 48: 'Rime fog',
  51: 'Light drizzle', 53: 'Drizzle', 55: 'Heavy drizzle',
  56: 'Freezing drizzle', 57: 'Heavy freezing drizzle',
  61: 'Light rain', 63: 'Rain', 65: 'Heavy rain',
  66: 'Freezing rain', 67: 'Heavy freezing rain',
  71: 'Light snow', 73: 'Snow', 75: 'Heavy snow', 77: 'Snow grains',
  80: 'Light showers', 81: 'Showers', 82: 'Violent showers',
  85: 'Snow showers', 86: 'Heavy snow showers',
  95: 'Thunderstorm', 96: 'Thunderstorm with hail', 99: 'Thunderstorm with heavy hail',
};

// Cloudflare Worker: feed for a PredictWind-tracked boat.
//
// GET /      -> JSON: position, last-24h progress and weather right now
// GET /rss   -> RSS: one item per hour for the last 24 hours (?hours=1..72);
//               each item's description is the same JSON, as of that hour
// ?boat=name -> another PredictWind tracking name
//
// Computed on each request from PredictWind's public track feed, with weather
// at the boat's position from Open-Meteo. No storage, no cron.

const DEFAULT_BOAT = 'honuiti';
const PREDICTWIND = 'https://cdn.predictwind.com/tracking/';
const NM = 1852;
const STALE_HOURS = 24;
const RSS_HOURS = 24;
const RSS_MAX_HOURS = 72;

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const boat = (url.searchParams.get('boat') || DEFAULT_BOAT).replace(/[^\w-]/g, '');
    try {
      if (/^\/(rss|feed)(\.xml)?\/?$/.test(url.pathname)) {
        const hours = Math.min(RSS_MAX_HOURS, Math.max(1, parseInt(url.searchParams.get('hours'), 10) || RSS_HOURS));
        return respond(await buildRss(boat, hours, env && env.TEST_AT), 200, 'application/rss+xml');
      }
      return json(await buildFeed(boat), 200);
    } catch (err) {
      return json({ error: String((err && err.message) || err), boat }, 502);
    }
  },
};

function json(body, status) {
  return respond(JSON.stringify(body, null, 2), status, 'application/json');
}

function respond(body, status, type) {
  return new Response(body, {
    status,
    headers: {
      'content-type': `${type}; charset=utf-8`,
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

// Track fixes in time order, with `cum[i]` = metres sailed up to fix i.
async function loadTrack(boat) {
  const [track, info] = await Promise.all([
    getJson(`${PREDICTWIND}data/${boat}.json`),
    getJson(`${PREDICTWIND}boat-params/${boat}.json`).catch(() => null),
  ]);
  const route = (track.route || []).filter(
    (pt) => pt && pt.p && Number.isFinite(pt.p.lat) && Number.isFinite(pt.p.lon) && Number.isFinite(pt.t)
  );
  if (!route.length) throw new Error(`No track points for "${boat}"`);
  const cum = [0];
  for (let i = 1; i < route.length; i++) cum.push(cum[i - 1] + haversine(route[i - 1].p, route[i].p));
  return { boat, name: (info && info.name) || boat, route, cum };
}

// Index of the last fix at or before `sec`, or -1 if the track starts later.
function indexAt(route, sec) {
  let lo = 0;
  let hi = route.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (route[mid].t <= sec) lo = mid + 1;
    else hi = mid;
  }
  return lo - 1;
}

async function buildFeed(boat) {
  const track = await loadTrack(boat);
  const now = Date.now() / 1000;
  const last = track.route[track.route.length - 1];
  return snapshot(track, now, await currentWeather(last));
}

// The feed as it stood at time `at` (Unix seconds); null before the first fix.
function snapshot(track, at, weather) {
  const { boat, name, route, cum } = track;
  const end = indexAt(route, at);
  if (end < 0) return null;
  const last = route[end];
  const ageHours = (at - last.t) / 3600;
  const moving = last.bsp >= 0.5;
  const status = ageHours > STALE_HOURS ? 'no recent fix' : moving ? 'under way' : 'stopped';

  // `distance_nm` follows the track over the 24 h up to `at`; `made_good_nm`
  // is the straight line from the last fix before that window.
  const anchorIdx = Math.max(0, indexAt(route, at - 86400));
  const anchor = route[anchorIdx];
  const distance = cum[end] - cum[anchorIdx];

  const feed = {
    boat: name,
    generated_at: iso(at),
    position: {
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
    },
    progress_24h: {
      distance_nm: round(distance / NM, 1),
      made_good_nm: round(haversine(anchor.p, last.p) / NM, 1),
      average_speed_kn: round(distance / NM / 24, 1),
      fixes: end - anchorIdx,
      from: { lat: anchor.p.lat, lon: anchor.p.lon, time: iso(anchor.t) },
    },
    trip_distance_nm: Math.round(cum[end] / NM),
    weather: weather || fixWeather(last),
  };
  const lines = summaryLines(feed);
  feed.summary = lines.join('\n');
  feed.summary_html = lines.map(escapeHtml).join('<br>');
  return feed;
}

// ---------- RSS ----------

// One item per whole hour, newest first. Each is a snapshot as of that hour,
// so an item never changes once published.
//
// To test a flow's trigger without waiting for the hour, deploy with a TEST_AT
// variable set to the current Unix time: one extra item stamped at that moment
// is published, and drops out again after TEST_ITEM_HOURS.
const TEST_ITEM_HOURS = 6;

async function buildRss(boat, hours, testAt) {
  const track = await loadTrack(boat);
  const thisHour = Math.floor(Date.now() / 3600000) * 3600;
  const times = [];
  for (let k = 0; k < hours; k++) {
    if (indexAt(track.route, thisHour - k * 3600) >= 0) times.push(thisHour - k * 3600);
  }
  const test = Number(testAt);
  const nowSec = Date.now() / 1000;
  const hasTest = test > nowSec - TEST_ITEM_HOURS * 3600 && test <= nowSec && indexAt(track.route, test) >= 0;
  if (hasTest) times.unshift(test);
  const fixes = times.map((t) => track.route[indexAt(track.route, t)]);
  const weather = await hourlyWeather(fixes, times, hours);

  const items = times.map((t, i) => {
    const feed = snapshot(track, t, weather[i]);
    const isTest = hasTest && i === 0;
    return (
      '<item>' +
      `<title>${escapeHtml(`${isTest ? '[TEST] ' : ''}${feed.summary.split('\n')[0]} ${feed.position.text}`)}</title>` +
      `<link>${escapeHtml(feed.position.map_url)}</link>` +
      `<guid isPermaLink="false">${escapeHtml(`${boat}-${isTest ? 'test-' : ''}${iso(t)}`)}</guid>` +
      `<pubDate>${new Date(t * 1000).toUTCString()}</pubDate>` +
      `<description>${cdata(JSON.stringify(feed))}</description>` +
      '</item>'
    );
  });

  return (
    '<?xml version="1.0" encoding="UTF-8"?>\n<rss version="2.0"><channel>' +
    `<title>${escapeHtml(track.name)} tracker</title>` +
    `<link>https://www.predictwind.com/tracking/${boat}</link>` +
    `<description>Hourly position, 24 h progress and weather for ${escapeHtml(track.name)}</description>` +
    `<lastBuildDate>${new Date().toUTCString()}</lastBuildDate>` +
    '<ttl>30</ttl>' +
    items.join('') +
    '</channel></rss>\n'
  );
}

function cdata(text) {
  return `<![CDATA[${text.replace(/]]>/g, ']]]]><![CDATA[>')}]]>`;
}

// Open-Meteo hourly values for each (fix position, hour) pair. Returns one
// weather object per pair, or null where Open-Meteo has nothing.
async function hourlyWeather(fixes, times, hours) {
  // Parked boats repeat the same position, so query each ~1 km cell once.
  const cells = new Map();
  const cellOf = (fix) => `${fix.p.lat.toFixed(2)},${fix.p.lon.toFixed(2)}`;
  for (const fix of fixes) if (!cells.has(cellOf(fix))) cells.set(cellOf(fix), cells.size);
  if (!cells.size) return [];

  const keys = [...cells.keys()].map((k) => k.split(','));
  const at =
    `latitude=${keys.map((k) => k[0]).join(',')}&longitude=${keys.map((k) => k[1]).join(',')}` +
    `&timezone=UTC&past_days=${Math.ceil(hours / 24) + 1}&forecast_days=1`;
  const [air, sea] = await Promise.all([
    getJson(
      `https://api.open-meteo.com/v1/forecast?${at}&wind_speed_unit=kn` +
        '&hourly=temperature_2m,weather_code,cloud_cover,pressure_msl,wind_speed_10m,wind_direction_10m,wind_gusts_10m'
    ).catch(() => null),
    getJson(
      `https://marine-api.open-meteo.com/v1/marine?${at}` +
        '&hourly=wave_height,wave_direction,wave_period,sea_surface_temperature'
    ).catch(() => null),
  ]);

  // Open-Meteo returns an object for one location and an array for several.
  const pick = (res, cell, hour) => {
    const loc = Array.isArray(res) ? res[cell] : res;
    const h = loc && loc.hourly;
    const i = h && h.time ? h.time.indexOf(hour) : -1;
    if (i < 0) return null;
    const row = { time: hour };
    for (const key of Object.keys(h)) if (key !== 'time') row[key] = h[key][i];
    return row;
  };

  return fixes.map((fix, i) => {
    const hour = iso(times[i]).slice(0, 13) + ':00';
    const cell = cells.get(cellOf(fix));
    const a = pick(air, cell, hour);
    return a ? openMeteoWeather(a, pick(sea, cell, hour)) : null;
  });
}

// ---------- weather ----------

// Open-Meteo conditions right now at a fix; null if it is unavailable.
async function currentWeather(fix) {
  const at = `latitude=${fix.p.lat}&longitude=${fix.p.lon}&timezone=UTC`;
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
  return air && air.current ? openMeteoWeather(air.current, sea && sea.current) : null;
}

function openMeteoWeather(a, sea) {
  const s = sea || {};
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

// Fallback when Open-Meteo is unavailable: the wind PredictWind recorded with
// the fix itself.
function fixWeather(fix) {
  return {
    source: 'predictwind (at last fix)',
    time: iso(fix.t),
    conditions: null,
    wind_kn: round(fix.tws, 1),
    wind_dir_deg: round(fix.twd, 0),
    wind_compass: compass(fix.twd),
    gust_kn: round(fix.gust, 1),
    temperature_c: null,
    pressure_hpa: null,
    cloud_cover_pct: null,
    wave_height_m: null,
    wave_dir_deg: null,
    wave_period_s: null,
    sea_temperature_c: null,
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

// Live location: while someone has a device's Location tab open, the device reports its position every few
// seconds; positions are kept as a track (30 days) so the map can show where it has been.
//  - Android: the poll answer carries "track": <seconds>; the agent app sends fixes to /api/agent/location.
//  - Windows: a gps.watch task posts "lat lon acc speed heading" to /api/gps/:id?token= until told to stop.
// Devices without either still get an approximate position from their public IP (looked up with the provider).
import { all, get, run, db, getSettings } from './db.js';
import { randHex, safeEqualHex, HttpError } from './util.js';
import { queueJobs, wakeAgent } from './jobs.js';
import { buildTask } from './task-catalog.js';

db.exec(`CREATE TABLE IF NOT EXISTS locations(
  id INTEGER PRIMARY KEY, agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE, ts INTEGER NOT NULL,
  lat REAL NOT NULL, lon REAL NOT NULL, acc REAL, speed REAL, heading REAL, source TEXT);
CREATE INDEX IF NOT EXISTS locations_agent_ts ON locations(agent_id, ts);`);

const KEEP_DAYS = 30;
const VIEW_GRACE = 45_000;     // tracking stops this long after the map was last open
const sessions = new Map();    // agentId -> { until, token, started, last, status }

export const gpsInterval = () => Math.max(5, Math.min(300, Number(getSettings().gps_interval) || 30));
const num = (v, lo, hi) => { const n = Number(v); return Number.isFinite(n) && n >= lo && n <= hi ? n : null; };

export function storeFix(agentId, p, source) {
  // an old fix (e.g. the same Locate result sent with every inventory) must not move the track backwards
  const newest = get('SELECT MAX(ts) AS ts FROM locations WHERE agent_id=?', agentId)?.ts || 0;
  if (Number(p.ts) && Number(p.ts) < newest) return false;
  return store(agentId, p, source);
}

function store(agentId, p, source) {
  const lat = num(p.lat, -90, 90), lon = num(p.lon, -180, 180);
  if (lat == null || lon == null || (lat === 0 && lon === 0)) return false;
  if (p.ts != null && Number(p.ts) < Date.now() - KEEP_DAYS * 86400_000) return false;
  const ts = Math.min(Date.now(), num(p.ts, 1, Date.now() + 3600_000) || Date.now()); // device clocks run ahead sometimes
  // the same fix reported twice (no movement, cached position): only refresh the newest point
  const prev = get('SELECT id, lat, lon, ts FROM locations WHERE agent_id=? ORDER BY ts DESC LIMIT 1', agentId);
  if (prev && prev.lat === lat && prev.lon === lon && ts - prev.ts < 10 * 60_000) run('UPDATE locations SET ts=?, acc=? WHERE id=?', ts, num(p.acc, 0, 1e7), prev.id);
  else {
    run('INSERT INTO locations(agent_id, ts, lat, lon, acc, speed, heading, source) VALUES(?,?,?,?,?,?,?,?)', agentId, ts, lat, lon,
      num(p.acc, 0, 1e7), num(p.speed, 0, 400), num(p.heading, 0, 360), String(source || '').slice(0, 20));
  }
  const s = sessions.get(agentId);
  if (s) { s.last = Date.now(); s.status = ''; }
  return true;
}

/** Android agent: a fix (while tracking, or from Locate). */
export function agentLocation(agent, body) {
  if (!store(agent.id, body || {}, body?.provider || 'android')) throw new HttpError(400, 'Invalid position');
  return { ok: true, track: tracking(agent.id) ? gpsInterval() : 0 };
}

/** Windows sampler: "lat lon acc speed heading" or "none <reason>". Answers "ok" / "stop". */
export function samplerPost(agentId, token, text) {
  const s = sessions.get(agentId);
  if (!s || !s.token || !safeEqualHex(String(token || ''), s.token)) return 'stop';
  const line = String(text || '').trim().split('\n')[0];
  if (line.startsWith('none')) { s.status = line.slice(5).trim().slice(0, 200) || 'No position'; s.last = Date.now(); }
  else {
    const [lat, lon, acc, speed, heading] = line.split(/\s+/);
    store(agentId, { lat, lon, acc, speed: speed === '-' ? null : speed, heading: heading === '-' ? null : heading }, 'windows');
  }
  return s.until > Date.now() ? 'ok' : 'stop';
}

/** Is someone watching this device's map? (Android poll answers carry "track" while true.) */
export const tracking = (agentId) => (sessions.get(agentId)?.until || 0) > Date.now();

/** The map is open: keep tracking alive, starting it on the device if needed. */
function watch(agent, username) {
  let s = sessions.get(agent.id);
  const was = s && s.until > Date.now();
  if (!s) { s = { until: 0, token: null, started: 0, last: 0, status: '' }; sessions.set(agent.id, s); }
  s.until = Date.now() + VIEW_GRACE;
  if (agent.platform === 'android') {
    if (!was) wakeAgent(agent.id); // answers the phone's waiting poll now, with "track"
  } else if (agent.platform === 'windows') {
    // (re)start the sampler when it isn't running: never started, or silent for a while
    if (!was || !s.token || (Date.now() - Math.max(s.last, s.started) > 90_000)) {
      s.token = randHex(24); s.started = Date.now(); s.status = 'Starting the location service on the device…';
      queueJobs({
        agents: [agent], name: 'Live location', task: 'gps.watch', createdBy: username, timeout: 3600,
        build: (a) => buildTask('gps.watch', a.platform, { url: `/api/gps/${agent.id}?token=${s.token}`, interval: String(gpsInterval()) }, { allowInternal: true }),
      });
    }
  }
  return s;
}

/** Map data: the track since `since` (default: the last day), plus the live state. */
export function readTrack(agent, username, { since, live }) {
  const from = Math.max(Number(since) || 0, Date.now() - KEEP_DAYS * 86400_000);
  const s = live && ['android', 'windows'].includes(agent.platform) ? watch(agent, username) : sessions.get(agent.id);
  const points = all('SELECT ts, lat, lon, acc, speed, heading, source FROM locations WHERE agent_id=? AND ts>? ORDER BY ts LIMIT 5000', agent.id, from);
  let ip = null;
  if (agent.isp_loc && agent.isp_ip === agent.public_ip) {
    const [lat, lon, ...place] = String(agent.isp_loc).split(',');
    if (num(lat, -90, 90) != null && num(lon, -180, 180) != null) ip = { lat: Number(lat), lon: Number(lon), place: place.join(',').trim() };
  }
  return {
    live: !!s && s.until > Date.now(), status: s?.status || '', interval: gpsInterval(), now: Date.now(), points, ip,
    last: get('SELECT ts, lat, lon, acc, speed, heading, source FROM locations WHERE agent_id=? ORDER BY ts DESC LIMIT 1', agent.id) || null,
  };
}

/** Fleet map: the newest position of every device (GPS or approximate from IP). */
export function lastPositions(agents) {
  const out = [];
  for (const a of agents) {
    const l = get('SELECT ts, lat, lon, acc, source FROM locations WHERE agent_id=? ORDER BY ts DESC LIMIT 1', a.id);
    if (l) { out.push({ id: a.id, hostname: a.hostname, platform: a.platform, ...l, approx: false }); continue; }
    if (a.isp_loc && a.isp_ip === a.public_ip) {
      const [lat, lon] = String(a.isp_loc).split(',').map(Number);
      if (Number.isFinite(lat) && Number.isFinite(lon)) out.push({ id: a.id, hostname: a.hostname, platform: a.platform, lat, lon, acc: 5000, ts: null, source: 'ip', approx: true });
    }
  }
  return out;
}

export function pruneLocations() {
  run('DELETE FROM locations WHERE ts < ?', Date.now() - KEEP_DAYS * 86400_000);
  for (const [id, s] of sessions) if (s.until < Date.now() - 3600_000) sessions.delete(id);
}

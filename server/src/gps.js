// Device locations: Android Locate results are stored for 30 days so a device's Overview map can show where it
// has been. Devices without them get an approximate position from their public IP (looked up with the provider).
import { all, get, run, db } from './db.js';
import { HttpError } from './util.js';
db.exec(`CREATE TABLE IF NOT EXISTS locations(
  id INTEGER PRIMARY KEY, agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE, ts INTEGER NOT NULL,
  lat REAL NOT NULL, lon REAL NOT NULL, acc REAL, speed REAL, heading REAL, source TEXT);
CREATE INDEX IF NOT EXISTS locations_agent_ts ON locations(agent_id, ts);`);

const KEEP_DAYS = 30;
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
  return true;
}

/** Android agent: a position (from Locate). Older agents also send fixes here. */
export function agentLocation(agent, body) {
  if (!store(agent.id, body || {}, body?.provider || 'android')) throw new HttpError(400, 'Invalid position');
  return { ok: true, track: 0 };
}
/** Map data: the positions since `since` (default: the last day) and the public IP's place. */
export function readTrack(agent, { since }) {
  const from = Math.max(Number(since) || 0, Date.now() - KEEP_DAYS * 86400_000);
  const points = all('SELECT ts, lat, lon, acc, speed, heading, source FROM locations WHERE agent_id=? AND ts>? ORDER BY ts LIMIT 5000', agent.id, from);
  let ip = null;
  if (agent.isp_loc && agent.isp_ip === agent.public_ip) {
    const [lat, lon, ...place] = String(agent.isp_loc).split(',');
    if (num(lat, -90, 90) != null && num(lon, -180, 180) != null) ip = { lat: Number(lat), lon: Number(lon), place: place.join(',').trim() };
  }
  return {
    now: Date.now(), points, ip,
    last: get('SELECT ts, lat, lon, acc, speed, heading, source FROM locations WHERE agent_id=? ORDER BY ts DESC LIMIT 1', agent.id) || null,
  };
}

export function pruneLocations() {
  run('DELETE FROM locations WHERE ts < ?', Date.now() - KEEP_DAYS * 86400_000);
}

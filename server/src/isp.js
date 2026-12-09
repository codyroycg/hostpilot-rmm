// Internet provider of each device's public IP address (shown on the device and in the device list).
// The server looks each address up once (ipinfo.io; an access token in Settings raises the free limit) and keeps
// the answer: devices behind the same office connection share one lookup. Settings → isp_lookup = 0 turns it off,
// so no addresses are sent anywhere.
import { all, get, run, getSettings } from './db.js';
import { isPublicIp } from './util.js';

const cache = new Map();        // ip -> { isp, at }
const KEEP_MS = 7 * 86400_000;  // providers rarely change for an address; look again after a week
const FAIL_MS = 6 * 3600_000;   // after a failed lookup, wait before trying that address again
const failed = new Map();       // ip -> time of the failed lookup
let busyUntil = 0;              // rate limited: pause all lookups until then

/** "AS7922 Comcast Cable Communications, LLC" -> "Comcast Cable Communications, LLC" */
export const cleanIsp = (org) => String(org || '').replace(/^AS\d+\s+/i, '').replace(/[\x00-\x1f]/g, '').trim().slice(0, 120);

/** {isp, loc}: loc = "lat,lon,City, Region, CC" (approximate place of the address) or ''. */
async function lookup(ip) {
  const c = cache.get(ip);
  if (c && Date.now() - c.at < KEEP_MS) return c;
  // another device behind the same address already has it
  const known = get('SELECT isp, isp_loc FROM agents WHERE isp_ip=? AND isp IS NOT NULL AND isp != \'\' LIMIT 1', ip);
  if (known) { const v = { isp: known.isp, loc: known.isp_loc || '', at: Date.now() }; cache.set(ip, v); return v; }
  const token = String(getSettings().ipinfo_token || '').trim();
  const r = await fetch(`https://ipinfo.io/${encodeURIComponent(ip)}/json${token ? `?token=${encodeURIComponent(token)}` : ''}`, {
    headers: { Accept: 'application/json', 'User-Agent': 'HostPilot-RMM' }, signal: AbortSignal.timeout(10_000),
  });
  if (r.status === 429) { busyUntil = Date.now() + 3600_000; throw new Error('rate limited'); }
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  const j = await r.json();
  const isp = cleanIsp(j.org || j.asn?.name || j.company?.name);
  const place = [j.city, j.region, j.country].filter(Boolean).join(', ').replace(/[\x00-\x1f]/g, '').slice(0, 120);
  const loc = /^-?\d+(\.\d+)?,-?\d+(\.\d+)?$/.test(String(j.loc || '')) ? `${j.loc},${place}` : '';
  const v = { isp, loc, at: Date.now() };
  cache.set(ip, v);
  return v;
}

/** Fills in the provider for devices whose public address is new or changed (a few per run). */
export async function updateIsps() {
  if (Number(getSettings().isp_lookup) === 0 || Date.now() < busyUntil) return;
  const due = all(`SELECT id, public_ip FROM agents WHERE public_ip IS NOT NULL AND public_ip != '' AND (isp_ip IS NULL OR isp_ip != public_ip)
                   ORDER BY last_seen DESC LIMIT 25`);
  for (const a of due) {
    const ip = a.public_ip.trim();
    if (!isPublicIp(ip)) { run('UPDATE agents SET isp=NULL, isp_loc=NULL, isp_ip=? WHERE id=?', ip, a.id); continue; } // a LAN / CGNAT address has no provider
    if (Date.now() - (failed.get(ip) || 0) < FAIL_MS) continue;
    try {
      const { isp, loc } = await lookup(ip);
      run('UPDATE agents SET isp=?, isp_loc=?, isp_ip=? WHERE id=?', isp || null, loc || null, ip, a.id);
    } catch (e) {
      failed.set(ip, Date.now());
      if (Date.now() < busyUntil) { console.log('[isp] lookups rate limited, pausing for an hour'); return; }
      console.log(`[isp] lookup for ${ip} failed: ${e.message}`);
    }
  }
}

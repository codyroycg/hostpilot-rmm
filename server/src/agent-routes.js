import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { route, sendText, clientIp, publicUrl } from './router.js';
import { all, get, run, tx, getSettings } from './db.js';
import { HttpError, uuid, randHex, sha256, safeEqualHex, truncate, clampInt, PLATFORMS, isPublicIp } from './util.js';
import { addWaiter, claimJobs, queueJobs, maskSecrets } from './jobs.js';
import { evaluateThresholds, resolveAlert, openAlert } from './alerts.js';
import { policyServicesFor } from './policies.js';
import { onJobFinished } from './job-results.js';
import { checkToken, receiveInto, sendFile } from './transfers.js';
import { hostInput, hostOutput, hostClose } from './terminal.js';
import { liveSample } from './live.js';
import { chatTokenFor, devicePoll, deviceSend, devicePrivacy, setPrivacy } from './chat.js';
import { buildPkg } from './pkg.js';
import { recordCheckinChanges, recordSoftwareChanges, deviceEvent } from './history.js';
import { agentRoles, roleServices } from './roles.js';
import { receiveShot } from './screenshots.js';
import { monitorServicesFor } from './monitors.js';
import { stampApk } from './apk-config.js';
import { failRemoteSession } from './remote.js';
import { agentLocation, samplerPost, tracking, gpsInterval, storeFix } from './gps.js';

const AGENT_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'agents');

function loadFile(name, normalizeLf) {
  let buf = fs.readFileSync(path.join(AGENT_DIR, name));
  if (normalizeLf) buf = Buffer.from(buf.toString('utf8').replace(/\r\n/g, '\n'), 'utf8');
  return { buf, version: crypto.createHash('sha256').update(buf).digest('hex').slice(0, 12) };
}

export const AGENT_FILES = {
  'windows.ps1': loadFile('windows-agent.ps1', false),
  'runner.ps1': loadFile('windows-runner.ps1', false),
  'remote.ps1': loadFile('windows-remote.ps1', false),
  'linux.sh': loadFile('linux-agent.sh', true),
  'macos.sh': loadFile('macos-agent.sh', true),
  'posix.sh': loadFile('posix-agent.sh', true),   // pfSense / OPNsense and BusyBox
  'tray.exe': loadFile('HostPilotTray.exe', false),
  'tray-linux.py': loadFile('linux-tray.py', true),
};
// Android: the agent APK (built by android/build-apks.ps1) and the technician app. Optional, so a server
// without them still starts.
const optionalFile = (name) => (fs.existsSync(path.join(AGENT_DIR, name)) ? loadFile(name, false) : null);
for (const [k, n] of [['android.apk', 'HostPilotAgent.apk'], ['hostpilot-app.apk', 'HostPilot.apk']]) {
  const f = optionalFile(n);
  if (f) AGENT_FILES[k] = f;
}
let androidMeta = { versionCode: 0, versionName: '' };
try { androidMeta = JSON.parse(fs.readFileSync(path.join(AGENT_DIR, 'HostPilotAgent.json'), 'utf8')); } catch { /* no Android build */ }
export const ANDROID_AGENT = { available: !!AGENT_FILES['android.apk'], app: !!AGENT_FILES['hostpilot-app.apk'], ...androidMeta };
const INSTALLERS = {
  windows: fs.readFileSync(path.join(AGENT_DIR, 'windows-install.ps1'), 'utf8'),
  linux: fs.readFileSync(path.join(AGENT_DIR, 'linux-install.sh'), 'utf8').replace(/\r\n/g, '\n'),
  macos: fs.readFileSync(path.join(AGENT_DIR, 'macos-install.sh'), 'utf8').replace(/\r\n/g, '\n'),
};
{
  const posix = fs.readFileSync(path.join(AGENT_DIR, 'posix-install.sh'), 'utf8').replace(/\r\n/g, '\n');
  INSTALLERS.pfsense = posix.replaceAll('__PLATFORM__', 'pfsense');
  INSTALLERS.busybox = posix.replaceAll('__PLATFORM__', 'busybox');
}
export const AGENT_VERSIONS = {
  windows: AGENT_FILES['windows.ps1'].version,
  linux: AGENT_FILES['linux.sh'].version,
  macos: AGENT_FILES['macos.sh'].version,
  android: androidMeta.versionName || '',
  pfsense: AGENT_FILES['posix.sh'].version,
  busybox: AGENT_FILES['posix.sh'].version,
};

function validToken(token) {
  if (typeof token !== 'string' || !/^[a-f0-9]{16,64}$/.test(token)) return null;
  const t = get('SELECT * FROM enroll_tokens WHERE token=?', token);
  if (!t || (t.expires_at && t.expires_at < Date.now())) return null;
  return t;
}

/** "https://rmm.example.com:8443/" → "https://rmm.example.com:8443"; default ports dropped; '' if it isn't an http(s) address. */
export function normOrigin(v) {
  try {
    const u = new URL(String(v || '').trim());
    if (!/^https?:$/.test(u.protocol)) return '';
    return `${u.protocol}//${u.host}`.toLowerCase(); // URL.host leaves out :443 / :80
  } catch { return ''; }
}

/** The address a request came in on (as the agent sees the server). */
function requestOrigin(req) {
  const proto = String(req.headers['x-forwarded-proto'] || (req.socket.encrypted ? 'https' : 'http')).split(',')[0].trim();
  return normOrigin(`${proto}://${req.headers['x-forwarded-host'] || req.headers.host}`);
}

/** The address an agent should switch to (Settings → Server address, with "move agents" on), or ''. */
function moveTarget(a) {
  const s = getSettings();
  const to = normOrigin(s.server_url);
  return s.move_agents && to && a.agent_origin && a.agent_origin !== to ? to : '';
}

function authAgent(ctx) {
  const id = ctx.req.headers['x-agent-id'];
  const secret = ctx.req.headers['x-agent-secret'];
  if (!id || !secret) throw new HttpError(401, 'Missing agent credentials');
  const a = get('SELECT * FROM agents WHERE id=?', String(id));
  if (!a || !safeEqualHex(a.secret_hash, sha256(String(secret)))) throw new HttpError(401, 'Unknown agent');
  // agents report the address they're configured with (X-Agent-Server). Older agents and job scripts don't: for
  // those, the address the request came in on is only a first guess (a proxy may hide https), never an update.
  const origin = normOrigin(ctx.req.headers['x-agent-server']) || (a.agent_origin ? '' : requestOrigin(ctx.req));
  if (origin && origin !== a.agent_origin) {
    // a device that has switched to a new address: forget the last failed attempt
    run('UPDATE agents SET agent_origin=?, move_error=NULL WHERE id=?', origin, a.id);
    if (a.agent_origin) console.log(`[move] ${a.hostname} (${a.id}) now uses ${origin} (was ${a.agent_origin})`);
    a.agent_origin = origin;
  }
  const t = Date.now();
  // a router/firewall that reported a public WAN address keeps it: the server may sit behind it and see a LAN address
  run("UPDATE agents SET last_seen=?, public_ip=COALESCE(NULLIF(wan_ip, ''), ?) WHERE id=?", t, clientIp(ctx.req), a.id);
  if (!a.last_seen || t - a.last_seen > getSettings().offline_minutes * 60000) {
    resolveAlert(a, 'offline', 'agent is back online');
  }
  a.last_seen = t;
  return a;
}

const b64 = (s) => (typeof s === 'string' ? Buffer.from(s, 'base64').toString('utf8') : '');
const str = (v, max = 500) => (v == null ? null : String(v).slice(0, max));
const num = (v) => (v == null || v === '' || !Number.isFinite(Number(v)) ? null : Number(v));

// ---------- agent downloads & installers ----------

route('GET', '/agent/:file', (ctx) => {
  const f = AGENT_FILES[ctx.params.file];
  if (!f) throw new HttpError(404, 'Not found');
  if (ctx.params.file.endsWith('.apk')) {
    ctx.res.writeHead(200, { 'Content-Type': 'application/vnd.android.package-archive', 'Content-Length': f.buf.length, 'Cache-Control': 'no-store',
      'Content-Disposition': `attachment; filename="${ctx.params.file === 'android.apk' ? 'HostPilot-Agent.apk' : 'HostPilot.apk'}"` });
    return ctx.res.end(f.buf);
  }
  sendText(ctx.res, 200, f.buf, 'application/octet-stream');
});

route('GET', '/install/:platform', (ctx) => {
  const tpl = INSTALLERS[ctx.params.platform];
  if (!tpl) throw new HttpError(404, 'Unknown platform');
  const token = String(ctx.query.get('token') || '');
  if (!validToken(token)) {
    const msg = 'Invalid or expired enrollment token';
    return sendText(ctx.res, 403, ctx.params.platform === 'windows' ? `throw '${msg}'` : `echo '${msg}' >&2; exit 1`);
  }
  const script = tpl.replaceAll('__SERVER_URL__', publicUrl(ctx.req)).replaceAll('__TOKEN__', token);
  sendText(ctx.res, 200, script);
});

// ---------- agent API ----------

route('POST', '/api/agent/enroll', (ctx) => {
  const { token, hostname, platform } = ctx.body;
  const t = validToken(token);
  if (!t) throw new HttpError(403, 'Invalid or expired enrollment token');
  if (!PLATFORMS.includes(platform)) throw new HttpError(400, `platform must be one of ${PLATFORMS.join(', ')}`);
  const id = uuid();
  const secret = randHex(32);
  tx(() => {
    run(`INSERT INTO agents(id, client_id, secret_hash, hostname, platform, enrolled_at, last_seen, public_ip, want_inventory, site, added_by)
         VALUES(?,?,?,?,?,?,?,?,1,?,?)`, id, t.client_id, sha256(secret), str(hostname, 255) || 'unknown', platform,
    Date.now(), Date.now(), clientIp(ctx.req), t.site || null, t.created_by ?? null);
    run('UPDATE enroll_tokens SET uses=uses+1 WHERE token=?', t.token);
  });
  console.log(`[enroll] ${platform} agent ${hostname} (${id})`);
  if (ctx.query.get('format') === 'text') return sendText(ctx.res, 200, `AGENT_ID='${id}'\nSECRET='${secret}'\n`);
  return { agent_id: id, secret, checkin_seconds: getSettings().checkin_seconds };
});

const IFACE_KINDS = new Set(['ethernet', 'wifi', 'vpn', 'virtual', 'bluetooth', 'cellular', 'other']);
function cleanIface(i) {
  i = i && typeof i === 'object' ? i : {};
  return {
    name: str(i.name, 200) || '', make: str(i.make, 200) || '', model: str(i.model, 300) || '',
    kind: IFACE_KINDS.has(i.kind) ? i.kind : 'other', connected: i.connected === true || i.connected === 1 || i.connected === '1',
    mac: str(i.mac, 64) || '', speed: Math.max(0, num(i.speed) || 0),
    ips: Array.isArray(i.ips) ? i.ips.slice(0, 16).map((x) => str(x, 64)).filter(Boolean) : [],
  };
}

route('POST', '/api/agent/checkin', (ctx) => {
  const a = authAgent(ctx);
  const b = ctx.body;
  const disks = Array.isArray(b.disks)
    ? b.disks.slice(0, 64).map((d) => ({ mount: str(d.mount, 200), total: num(d.total) || 0, free: num(d.free) || 0 }))
    : null;
  const ips = Array.isArray(b.ip_addrs) ? b.ip_addrs.slice(0, 32).map((x) => str(x, 64)) : null;
  const cpu = num(b.cpu);
  const mem = num(b.mem);
  const fields = {
    hostname: str(b.hostname, 255), os_name: str(b.os_name), os_version: str(b.os_version), arch: str(b.arch, 50),
    cpu_model: str(b.cpu_model), cpu_cores: num(b.cpu_cores), ram_total: num(b.ram_total),
    logged_user: str(b.logged_user), boot_time: num(b.boot_time), agent_version: str(b.agent_version, 50),
    manufacturer: str(b.manufacturer), model: str(b.model), serial: str(b.serial, 200),
    cpu_pct: cpu, mem_pct: mem,
    ip_addrs: ips ? JSON.stringify(ips) : null, disks: disks ? JSON.stringify(disks) : null,
  };
  // network: interface list + byte counters -> bytes/second since the previous check-in
  const now = Date.now();
  let rxRate = null, txRate = null;
  if (Array.isArray(b.net_ifaces)) fields.net_ifaces = JSON.stringify(b.net_ifaces.slice(0, 64).map(cleanIface));
  const rxTot = num(b.net_rx), txTot = num(b.net_tx);
  if (rxTot != null && txTot != null && rxTot >= 0 && txTot >= 0) {
    const dt = (now - (a.net_ts || 0)) / 1000;
    if (a.net_ts && dt >= 5 && dt <= 1800 && rxTot >= a.net_rx_total && txTot >= a.net_tx_total) { // counters reset on reboot
      rxRate = (rxTot - a.net_rx_total) / dt;
      txRate = (txTot - a.net_tx_total) / dt;
    }
    Object.assign(fields, { net_rx_total: rxTot, net_tx_total: txTot, net_ts: now });
  }
  // per-core CPU, machine class, watched services
  if (Array.isArray(b.core_load)) fields.core_load = JSON.stringify(b.core_load.slice(0, 512).map((v) => Math.max(0, Math.min(100, Math.round(num(v) || 0)))));
  if (b.chassis !== undefined || b.is_virtual !== undefined) {
    fields.device_class = deviceClass({ chassis: Array.isArray(b.chassis) ? b.chassis.map(Number) : [], virtual: b.is_virtual === true || b.is_virtual === 'true',
      pcType: num(b.pc_type), platform: a.platform, os: fields.os_name || a.os_name || '', macModel: str(b.mac_model, 100) || '', form: str(b.form, 20) || '' });
  }
  // load averages (Linux, macOS, BSD): "1.20 0.80 0.50"
  if (b.load_avg != null) {
    const l = String(b.load_avg).trim().split(/[\s,]+/).slice(0, 3).map(Number);
    if (l.length === 3 && l.every((x) => Number.isFinite(x) && x >= 0 && x < 100000)) fields.load_avg = l.map((x) => x.toFixed(2)).join(' ');
  }
  // restarted, and not because HostPilot asked for it? (patches, Reboot button, agent update don't count)
  if (fields.boot_time && a.boot_time && fields.boot_time > a.boot_time + 120000) {
    fields.boot_prev = a.boot_time;
    const ours = get(`SELECT 1 FROM jobs WHERE agent_id=? AND created_at > ? AND created_at < ? AND (task IN ('power.reboot','updates.install','updates.uninstall') OR shell='_update') LIMIT 1`,
      a.id, fields.boot_time - 6 * 3600000, fields.boot_time + 60000);
    if (!ours) {
      fields.unexpected_boot = fields.boot_time;
      try { deviceEvent(a.id, 'power', `Restarted outside HostPilot at ${new Date(fields.boot_time).toISOString().slice(0, 16).replace('T', ' ')} UTC (power loss, crash, update or someone restarted it)`); } catch { /* history is best effort */ }
    }
  }
  // firewalls and routers know their own WAN address; use it as the public IP when it is one
  if (b.wan_ip !== undefined) {
    const wan = String(b.wan_ip || '').trim().slice(0, 64);
    fields.wan_ip = isPublicIp(wan) ? wan : '';
    if (fields.wan_ip) fields.public_ip = fields.wan_ip;
  }
  if (b.autostart && typeof b.autostart === 'object') {
    const st = { method: str(b.autostart.method, 30) || '', ok: b.autostart.ok === true || b.autostart.ok === 'true', where: str(b.autostart.where, 200) || '' };
    fields.autostart = JSON.stringify(st);
    const named = { ...a, hostname: str(b.hostname, 255) || a.hostname };
    if (st.ok) resolveAlert(named, 'autostart', 'the agent starts at boot again');
    else openAlert(named, 'autostart', 'warning', `The HostPilot agent won't start again after this device restarts (${st.method === 'none' ? 'no start-up method found' : `start-up entry missing: ${st.where || st.method}`}). Run the install command again.`);
  }
  // phones and tablets: battery, security posture, carrier, last located position…
  if (a.platform === 'android' && b.mobile && typeof b.mobile === 'object') {
    const m = JSON.stringify(b.mobile);
    if (m.length <= 16384) fields.mobile = m;
    // a Locate result: keep it on the device's location track too (the same fix again is just refreshed)
    const l = b.mobile.location;
    if (l && typeof l === 'object' && l.lat != null) { try { storeFix(a.id, l, l.provider || 'android'); } catch { /* bad fix: ignore */ } }
  }
  let services = null;
  if (Array.isArray(b.services)) {
    services = b.services.slice(0, 100).map((s) => ({ name: str(s?.name, 100) || '', display: str(s?.display, 200) || '', status: str(s?.status, 20) || 'unknown', start: str(s?.start, 30) || '' }));
    fields.services = JSON.stringify(services);
  }
  const keys = Object.keys(fields).filter((k) => fields[k] !== null);
  try { recordCheckinChanges(a, fields); } catch (e) { console.error('[history]', e); }
  if (keys.length) {
    run(`UPDATE agents SET ${keys.map((k) => `${k}=?`).join(', ')} WHERE id=?`, ...keys.map((k) => fields[k]), a.id);
  }
  const diskMax = disks && disks.length
    ? Math.max(...disks.filter((d) => d.total > 0).map((d) => ((d.total - d.free) / d.total) * 100), 0) : null;
  run('INSERT INTO metrics(agent_id, ts, cpu, mem, disk, net_rx, net_tx) VALUES(?,?,?,?,?,?,?)', a.id, now, cpu, mem, diskMax, rxRate, txRate);
  const named = { ...a, hostname: fields.hostname || a.hostname };
  evaluateThresholds(named, disks);
  const merged = { ...a, ...fields };
  const watch = watchedServices(merged);
  // "service not running" monitors evaluate their own services (with their own severity and fix)
  if (services) evaluateServices(named, services, baseWatchedServices(merged));
  return { ok: true, checkin_seconds: getSettings().checkin_seconds, watch: a.platform === 'android' ? watchInfo(merged) : undefined, watch_services: [...new Set([...watch, ...monitorServicesFor(merged)])].slice(0, 80) };
});

const LAPTOP = new Set([8, 9, 10, 11, 12, 14, 18, 21, 30, 31, 32]);
const SERVER_CHASSIS = new Set([17, 23, 25, 28, 29]);
function deviceClass({ chassis, virtual, pcType, platform, os, macModel, form }) {
  if (platform === 'android') return form === 'tablet' ? 'tablet' : 'phone';
  if (platform === 'pfsense') return 'firewall';      // also when virtualised: what matters is that it's the firewall
  if (platform === 'busybox') return virtual ? 'vm' : 'appliance';
  if (virtual) return 'vm';
  if (platform === 'macos') return /^MacBook/i.test(macModel) ? 'laptop' : /^Xserve/i.test(macModel) ? 'server' : 'desktop';
  if (/server/i.test(os) || chassis.some((c) => SERVER_CHASSIS.has(c)) || pcType === 4 || pcType === 5) return 'server';
  if (chassis.some((c) => LAPTOP.has(c)) || pcType === 2) return 'laptop';
  return platform === 'linux' ? 'server' : 'desktop';
}

const SERVICE_NAME = /^[\w.@:+$-]{1,100}$/; // $: SQL Server instances (MSSQL$NAME)
/** Services this device should report: global list for its platform + its own extra list + policy rules + role packs. */
export function watchedServices(a) { return baseWatchedServices(a); }
function baseWatchedServices(a) {
  const s = getSettings();
  const list = [s[`watch_services_${a.platform}`], a.watch_services].join(',')
    .split(/[,\s]+/).map((x) => x.trim()).filter((x) => SERVICE_NAME.test(x));
  const roles = [...new Set(agentRoles(a).flatMap((r) => r.services))].filter((x) => roleServices(a).has(x.toLowerCase()));
  return [...new Set([...list, ...policyServicesFor(a), ...roles])].slice(0, 60);
}

function evaluateServices(agent, services, watch) {
  const watched = new Set(watch.map((x) => x.toLowerCase()));
  const roleLevel = roleServices(agent); // role-pack services: 'low' → warning, 'high' → critical
  for (const svc of services) {
    const k = svc.name.toLowerCase();
    if (!watched.has(k)) continue;
    const type = `service:${k}`;
    const label = svc.display ? `${svc.display} (${svc.name})` : svc.name;
    if (svc.status === 'running') resolveAlert(agent, type, `${label} is running again`);
    else if (svc.status === 'missing') openAlert(agent, type, 'warning', `Monitored service ${label} is not installed`);
    else openAlert(agent, type, roleLevel.get(k) === 'low' ? 'warning' : 'critical', `Service ${label} is ${svc.status}`);
  }
}

route('POST', '/api/agent/inventory', (ctx) => {
  const a = authAgent(ctx);
  let sw = [];
  if (Array.isArray(ctx.body.software)) {
    sw = ctx.body.software;   // [{name, version, publisher, size?, installed?, location?}]
  } else if (ctx.body.software_b64) {
    sw = parseSoftwareLines(b64(ctx.body.software_b64));
  }
  return saveSoftware(a, sw);
});

/** "name<TAB>version<TAB>publisher[<TAB>size bytes<TAB>installed<TAB>location]" per line (older agents send only the first three) */
export const parseSoftwareLines = (text) => String(text).split('\n').filter(Boolean).map((l) => {
  const [name, version, publisher, size, installed, location] = l.replace(/\r$/, '').split('\t');
  return { name, version, publisher, size, installed, location };
});

/** install dates arrive as epoch seconds / ms, YYYYMMDD (Windows registry) or ISO text */
export function installedAt(v) {
  if (v == null || v === '') return null;
  const s = String(v).trim();
  let t = null;
  if (/^\d{8}$/.test(s)) t = Date.UTC(+s.slice(0, 4), +s.slice(4, 6) - 1, +s.slice(6, 8));
  else if (/^\d{9,10}$/.test(s)) t = Number(s) * 1000;
  else if (/^\d{12,13}$/.test(s)) t = Number(s);
  else { const p = Date.parse(s); t = Number.isFinite(p) ? p : null; }
  // plausible range only (1990 … a day from now)
  return t && t > 631152000000 && t < Date.now() + 86400000 ? t : null;
}
const sizeOf = (v) => { const n = Math.round(Number(v)); return Number.isFinite(n) && n > 0 && n < 2 ** 50 ? n : null; };

function saveSoftware(a, sw) {
  try { recordSoftwareChanges(a.id, sw.slice(0, 20000)); } catch (e) { console.error('[history]', e); }
  tx(() => {
    run('DELETE FROM software WHERE agent_id=?', a.id);
    for (const s of sw.slice(0, 20000)) {
      if (!s || !s.name) continue;
      run('INSERT INTO software(agent_id, name, version, publisher, size, installed_at, location) VALUES(?,?,?,?,?,?,?)', a.id, str(s.name), str(s.version, 200), str(s.publisher),
        sizeOf(s.size), installedAt(s.installed), str(String(s.location || '').trim().replace(/^"|"$/g, ''), 500) || null);
    }
    run('UPDATE agents SET want_inventory=0, inventory_at=? WHERE id=?', Date.now(), a.id);
  });
  return { ok: true, count: sw.length };
}

route('GET', '/api/agent/poll', async (ctx) => {
  const a = authAgent(ctx);
  // phones hold the poll open for up to ~55 s while asleep (proxies such as Caddy / Cloudflare allow 90-100 s)
  const wait = clampInt(ctx.query.get('wait'), 0, 60, 0);
  let jobs = claimJobs(a.id);
  if (!jobs.length && wait > 0) {
    await new Promise((resolve) => {
      let remove = () => {};
      const done = () => { clearTimeout(timer); remove(); resolve(); };
      const timer = setTimeout(done, wait * 1000);
      remove = addWaiter(a.id, done);
      ctx.res.on('close', done);
    });
    if (ctx.res.destroyed) return undefined;
    jobs = claimJobs(a.id);
    run('UPDATE agents SET last_seen=? WHERE id=?', Date.now(), a.id);
  }
  const s = getSettings();
  const fresh = get('SELECT want_inventory, inventory_at FROM agents WHERE id=?', a.id);
  const wantInv = !!fresh.want_inventory || !fresh.inventory_at || Date.now() - fresh.inventory_at > s.inventory_hours * 3600000;
  const version = AGENT_VERSIONS[a.platform];

  if (ctx.query.get('format') === 'text') {
    const lines = [`VERSION\t${version}`, `INTERVAL\t${s.checkin_seconds}`];
    const move = moveTarget(a);
    if (move) lines.push(`MOVE\t${move}`);
    if (a.platform === 'linux') {
      // desktop tray icon (installed only on machines with a graphical desktop) and its chat token
      lines.push(`TRAY\t${s.tray_icon ? AGENT_FILES['tray-linux.py'].version : ''}`, `CHAT\t${chatTokenFor(a.id)}`);
    }
    if (wantInv) lines.push('INV\t1');
    // nobody=1: the POSIX sh agent (no base64 on many BusyBox builds) fetches each script from /api/agent/job/<id>/body
    const nobody = ctx.query.get('nobody') === '1';
    for (const j of jobs) {
      lines.push(['JOB', j.id, j.shell, j.timeout, nobody ? '' : Buffer.from(j.body || '', 'utf8').toString('base64')].join('\t'));
    }
    return sendText(ctx.res, 200, lines.join('\n') + '\n');
  }
  // tray_version '' tells Windows agents to remove the taskbar icon
  const trayVersion = s.tray_icon ? AGENT_FILES['tray.exe'].version : '';
  if (a.platform === 'android') {
    // the app compares versionCode (a number) to its own to offer an update
    return { jobs, want_inventory: wantInv, version: String(androidMeta.versionCode || ''), version_name: androidMeta.versionName || '', checkin_seconds: s.checkin_seconds,
      move_to: moveTarget(a) || undefined, privacy: !!a.privacy_mode, track: tracking(a.id) ? gpsInterval() : undefined };
  }
  return { jobs, want_inventory: wantInv, version, tray_version: trayVersion, checkin_seconds: s.checkin_seconds,
    chat_token: a.platform === 'windows' ? chatTokenFor(a.id) : undefined, move_to: moveTarget(a) || undefined };
});

// ---------- moving agents to a new server address ----------
// Before switching, an agent calls this on the new address with its own credentials. Only the same HostPilot
// server (same database) can answer with the agent's ID, so a typo, a wrong certificate or a proxy that doesn't
// reach this server leaves the agent where it is.
route('GET', '/api/agent/hello', (ctx) => {
  const id = String(ctx.req.headers['x-agent-id'] || '');
  const secret = String(ctx.req.headers['x-agent-secret'] || '');
  const a = id && get('SELECT id, secret_hash FROM agents WHERE id=?', id);
  if (!a || !secret || !safeEqualHex(a.secret_hash, sha256(secret))) throw new HttpError(401, 'Unknown agent');
  if (ctx.query.get('format') === 'text') return sendText(ctx.res, 200, `OK ${a.id}\n`);
  return { ok: true, agent_id: a.id };
});

// the agent couldn't reach the new address (reported on the old one); shown in Settings → Server address
route('POST', '/api/agent/move-result', (ctx) => {
  const a = authAgent(ctx);
  const err = str(ctx.body?.error, 300) || 'unknown error';
  run('UPDATE agents SET move_error=?, move_at=? WHERE id=?', `${str(ctx.body?.url, 200) || ''}: ${err}`.replace(/^: /, ''), Date.now(), a.id);
  console.log(`[move] ${a.hostname} (${a.id}) couldn't switch: ${err}`);
  return { ok: true };
});

function finishJob(a, jobId, { code, stdout, stderr, timedOut }) {
  const job = get('SELECT * FROM jobs WHERE id=?', String(jobId || ''));
  if (!job || job.agent_id !== a.id) throw new HttpError(404, 'Unknown job');
  if (job.status === 'cancelled') return { ok: true };
  // secrets the job was given (script parameters, vault entries) never reach the stored output
  const secrets = (() => { try { return JSON.parse(job.secrets || '[]'); } catch { return []; } })();
  stdout = truncate(maskSecrets(stdout, secrets)); stderr = truncate(maskSecrets(stderr, secrets));
  const status = timedOut ? 'timeout' : code === 0 ? 'success' : 'failed';
  run('UPDATE jobs SET status=?, exit_code=?, stdout=?, stderr=?, finished_at=?, secrets=NULL WHERE id=?',
    status, code, stdout, stderr, Date.now(), job.id);
  // retry a failed run (the copy carries one retry less)
  if ((status === 'failed' || status === 'timeout') && job.retries > 0 && !job.shell.startsWith('_')) {
    queueJobs({ agents: [a], name: job.name.replace(/ \(retry \d+\)$/, '') + ` (retry ${(job.retry_of ? (get('SELECT COUNT(*) AS n FROM jobs WHERE retry_of=?', job.retry_of).n) : 0) + 1})`,
      shell: job.shell, body: job.body, displayBody: job.display_body, timeout: job.timeout, scriptId: job.script_id, createdBy: job.created_by, task: job.task,
      retries: job.retries - 1, retryOf: job.retry_of || job.id, secrets });
  }
  onJobFinished(job.id);
  // a phone that can't start remote control says so right away instead of the viewer waiting for a timeout
  if (job.shell === '_remote' && status !== 'success') {
    try { failRemoteSession(JSON.parse(job.body).session, stderr || stdout); } catch { /* not a session body */ }
  }
  return { ok: true };
}

route('POST', '/api/agent/result', (ctx) => {
  const a = authAgent(ctx);
  const b = ctx.body;
  return finishJob(a, b.job_id, {
    code: num(b.exit_code), timedOut: !!b.timed_out,
    stdout: b.stdout_b64 != null ? b64(b.stdout_b64) : b.stdout, stderr: b.stderr_b64 != null ? b64(b.stderr_b64) : b.stderr,
  });
});

// ---------- POSIX sh agent (pfSense, BusyBox): plain-text job scripts and raw results, no base64 needed ----------

async function readRaw(req, max) {
  const chunks = []; let size = 0;
  for await (const c of req) { size += c.length; if (size > max) throw new HttpError(413, 'Body too large'); chunks.push(c); }
  return Buffer.concat(chunks);
}

// the script of a job this device has been handed (claimed by its poll)
route('GET', '/api/agent/job/:id/body', (ctx) => {
  const a = authAgent(ctx);
  const job = get('SELECT agent_id, status, body FROM jobs WHERE id=?', ctx.params.id);
  if (!job || job.agent_id !== a.id || job.status !== 'running') throw new HttpError(404, 'Unknown job');
  sendText(ctx.res, 200, job.body || '');
});

// body = stderr bytes followed by stdout bytes; ?err_bytes says where stderr ends
route('POST', '/api/agent/result-raw', async (ctx) => {
  const a = authAgent(ctx);
  const buf = await readRaw(ctx.req, 4 * 1024 * 1024);
  const q = ctx.query;
  const eb = Math.min(buf.length, clampInt(q.get('err_bytes'), 0, buf.length, 0));
  const r = finishJob(a, q.get('job_id'), {
    code: num(q.get('exit_code')), timedOut: q.get('timed_out') === '1' || q.get('timed_out') === 'true',
    stderr: buf.subarray(0, eb).toString('utf8'), stdout: buf.subarray(eb).toString('utf8'),
  });
  sendText(ctx.res, 200, JSON.stringify(r), 'application/json');
}, { raw: true });

// software list as text: one "name<TAB>version<TAB>publisher" per line
route('POST', '/api/agent/inventory-raw', async (ctx) => {
  const a = authAgent(ctx);
  const text = (await readRaw(ctx.req, 16 * 1024 * 1024)).toString('utf8');
  const sw = parseSoftwareLines(text);
  sendText(ctx.res, 200, JSON.stringify(saveSoftware(a, sw)), 'application/json');
}, { raw: true });

// ---------- file transfers (device side; authorised by the per-transfer token) ----------

route('PUT', '/api/transfer/:id', async (ctx) => {
  const t = checkToken(ctx.params.id, ctx.query.get('token'));
  if (t.direction !== 'to-server' || t.ready) throw new HttpError(409, 'Transfer already completed');
  await receiveInto(t, ctx.req);
  return { ok: true, size: t.size };
}, { raw: true });

route('GET', '/api/transfer/:id', (ctx) => {
  const t = checkToken(ctx.params.id, ctx.query.get('token'));
  if (t.direction !== 'to-device') throw new HttpError(409, 'Wrong direction');
  return sendFile(t, ctx.res, { attachment: false });
});

// ---------- terminal streams (device side) ----------

route('GET', '/api/term/:id/in', (ctx) => hostInput(ctx));
route('POST', '/api/term/:id/out', (ctx) => hostOutput(ctx), { raw: true });
route('POST', '/api/term/:id/close', (ctx) => hostClose(ctx), { raw: true });

// Chat from the tray icon (token = this device's chat token; only grants access to its own conversation)
route('GET', '/api/chat/device/poll', async (ctx) => devicePoll(String(ctx.query.get('token') || ''), clampInt(ctx.query.get('after'), 0, 1e12, 0), clampInt(ctx.query.get('wait'), 0, 30, 0), ctx.res));
route('POST', '/api/chat/device/send', (ctx) => deviceSend(String(ctx.query.get('token') || ''), ctx.body.author, ctx.body.body));
// privacy mode from the tray icon (Windows, Linux): GET reads it, POST {on, author} sets it
route('GET', '/api/chat/device/privacy', (ctx) => devicePrivacy(String(ctx.query.get('token') || '')));
route('POST', '/api/chat/device/privacy', (ctx) => devicePrivacy(String(ctx.query.get('token') || ''), !!ctx.body?.on, ctx.body?.author));
// privacy mode from the Android agent app (agent credentials)
route('POST', '/api/agent/privacy', (ctx) => { const a = authAgent(ctx); return setPrivacy(a.id, !!ctx.body?.on, ctx.body?.author || 'phone user'); });

// Screenshot upload from the device (single-use token created with the request)
route('PUT', '/api/screenshot-upload/:id', (ctx) => receiveShot(ctx.params.id, ctx.query.get('token'), ctx.req), { raw: true });

// Live performance samples (token in the URL identifies the session)
route('POST', '/api/live/:id', async (ctx) => sendText(ctx.res, 200, await liveSample(ctx)), { raw: true });

// ---------- live location ----------
// Windows sampler (gps.watch): "lat lon acc speed heading" or "none <reason>"; answers "ok" or "stop"
route('POST', '/api/gps/:id', async (ctx) => {
  let body = '';
  for await (const c of ctx.req) { body += c; if (body.length > 2000) break; }
  return sendText(ctx.res, 200, samplerPost(String(ctx.params.id), ctx.query.get('token'), body));
}, { raw: true });
// ---------- smart watch (Android) ----------
/** What the phone shows on its paired watch: client, open alerts (newest first), update, maintenance. */
function watchInfo(a) {
  const alerts = all("SELECT message FROM alerts WHERE agent_id=? AND status IN ('open','ack') ORDER BY (severity='critical') DESC, updated_at DESC LIMIT 3", a.id);
  const n = get("SELECT COUNT(*) AS n FROM alerts WHERE agent_id=? AND status IN ('open','ack')", a.id).n;
  const client = a.client_id ? get('SELECT name FROM clients WHERE id=?', a.client_id)?.name : '';
  return {
    auto: !!a.watch_auto, client: client || '', alerts: n, alert_top: alerts.map((x) => String(x.message || '').slice(0, 80)),
    update: !!(a.agent_version && AGENT_VERSIONS.android && a.agent_version !== AGENT_VERSIONS.android), maintenance: !!a.maintenance,
  };
}
// the app's "Automatic updates" switch: {auto}
route('POST', '/api/agent/watch', (ctx) => {
  const a = authAgent(ctx);
  const on = ctx.body?.auto === true;
  run('UPDATE agents SET watch_auto=? WHERE id=?', on ? 1 : 0, a.id);
  return { ok: true, auto: on };
});

// Android agent: {lat, lon, acc, ts, speed, heading, provider}
route('POST', '/api/agent/location', (ctx) => agentLocation(authAgent(ctx), ctx.body));

// ---------- downloadable installers ----------
// /download/<enrollment token>/<file>: the token is the secret (same as the one-line install commands),
// so these links can be emailed to a client.

const SETUP_STUB = path.join(AGENT_DIR, 'HostPilotSetup.exe');
const CONFIG_MARKER = '##HOSTPILOT-CONFIG##';

route('GET', '/download/:token/:file', (ctx) => {
  const token = ctx.params.token;
  if (!validToken(token)) throw new HttpError(403, 'This download link has expired or was revoked.');
  const server = publicUrl(ctx.req);
  let buf, type = 'application/octet-stream';
  switch (ctx.params.file) {
    case 'HostPilot-Setup.exe': {
      if (!fs.existsSync(SETUP_STUB)) throw new HttpError(404, 'Setup stub missing from server/agents');
      buf = Buffer.concat([fs.readFileSync(SETUP_STUB), Buffer.from(`\n${CONFIG_MARKER}${server}\n${token}\n`, 'utf8')]);
      break;
    }
    case 'hostpilot-install.sh':
      buf = Buffer.from(INSTALLERS.linux.replaceAll('__SERVER_URL__', server).replaceAll('__TOKEN__', token));
      type = 'text/x-shellscript';
      break;
    case 'hostpilot-install.ps1':
      buf = Buffer.from(INSTALLERS.windows.replaceAll('__SERVER_URL__', server).replaceAll('__TOKEN__', token));
      break;
    case 'HostPilot-Installer.pkg': {
      // macOS installer package: its postinstall step is the same script as the one-line installer
      const script = INSTALLERS.macos.replaceAll('__SERVER_URL__', server).replaceAll('__TOKEN__', token)
        .replace('set -eu', 'set -eu\nexec >>/var/log/hostpilot-install.log 2>&1\necho "--- $(date) HostPilot package install"');
      buf = buildPkg({ identifier: 'com.hostpilot.agent.installer', version: '1.0', script });
      type = 'application/octet-stream';
      break;
    }
    case 'HostPilot-Agent.apk': {
      // Android: the agent app with this server and token stamped in, so it enrolls itself when first opened
      if (!AGENT_FILES['android.apk']) throw new HttpError(404, "The Android agent isn't on this server (build it with android/build-apks.ps1)");
      buf = stampApk(AGENT_FILES['android.apk'].buf, server, token);
      type = 'application/vnd.android.package-archive';
      break;
    }
    case 'hostpilot-install-pfsense.sh':
    case 'hostpilot-install-busybox.sh':
      buf = Buffer.from(INSTALLERS[ctx.params.file.includes('pfsense') ? 'pfsense' : 'busybox'].replaceAll('__SERVER_URL__', server).replaceAll('__TOKEN__', token));
      type = 'text/x-shellscript';
      break;
    case 'hostpilot-install-macos.sh':
      buf = Buffer.from(INSTALLERS.macos.replaceAll('__SERVER_URL__', server).replaceAll('__TOKEN__', token));
      type = 'text/x-shellscript';
      break;
    default:
      throw new HttpError(404, 'Not found');
  }
  ctx.res.writeHead(200, {
    'Content-Type': type, 'Content-Length': buf.length, 'Cache-Control': 'no-store',
    'Content-Disposition': `attachment; filename="${ctx.params.file}"`,
  });
  ctx.res.end(buf);
});

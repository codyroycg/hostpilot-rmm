// Network connection monitor. A sampler job on the device lists its TCP connections and listening ports every
// 2 seconds and posts only what changed (new / gone). Every connection is written to net_conns, so the log
// documents what the device talked to, when, and which program did it.
//
// It runs while someone has the device's Connections tab open, or around the clock when "Log connections" is on
// for the device (the scheduler restarts the hour-long sampler job whenever it ends).
import dns from 'node:dns';
import { route, sendText } from './router.js';
import { all, get, run, tx, getSettings, audit } from './db.js';
import { randHex, safeEqualHex, HttpError, clampInt, onlineWindow } from './util.js';
import { queueJobs, isPolling } from './jobs.js';
import { buildTask } from './task-catalog.js';
import { AGENT_VERSIONS } from './agent-routes.js';
import { need, loadAgent } from './api-routes.js';

export const NETMON_PLATFORMS = ['windows', 'linux', 'macos'];
const sessions = new Map();    // agentId -> { token, started, lastPost, viewerUntil }
const VIEW_GRACE = 45_000;     // a viewer-only sampler stops this long after the tab stops asking
const START_GRACE = 120_000;   // a sampler that hasn't posted by then is considered dead
const POST_GRACE = 20_000;     // …or one that stopped posting

function alive(s) {
  const t = Date.now();
  return s.lastPost ? t - s.lastPost < POST_GRACE : t - s.started < START_GRACE;
}
const logging = (id) => !!get('SELECT netmon FROM agents WHERE id=?', id)?.netmon;

function startSampler(agent, createdBy) {
  const s = { token: randHex(24), started: Date.now(), lastPost: 0, viewerUntil: 0 };
  // a sampler that never started (device went away) shouldn't run later on top of the new one
  run("UPDATE jobs SET status='cancelled', finished_at=? WHERE agent_id=? AND task='netconn.watch' AND status='queued'", Date.now(), agent.id);
  const r = queueJobs({
    agents: [agent], name: 'Network connection monitor', task: 'netconn.watch', createdBy, timeout: 3600,
    build: (a) => buildTask('netconn.watch', a.platform, { url: `/api/netmon/${agent.id}?token=${s.token}` }, { allowInternal: true }),
  });
  if (!r.created) throw new HttpError(400, 'Connection monitoring is not available for this device');
  sessions.set(agent.id, s);
  return s;
}

/** The Connections tab calls this every few seconds while it is open. */
function watch(agent, user) {
  let s = sessions.get(agent.id);
  if (!s || !alive(s)) s = startSampler(agent, user.username);
  s.viewerUntil = Date.now() + VIEW_GRACE;
  return status(agent);
}

function status(agent) {
  const s = sessions.get(agent.id);
  const on = !!(s && alive(s));
  return { supported: NETMON_PLATFORMS.includes(agent.platform), logging: !!agent.netmon, active: on, receiving: on && !!s.lastPost,
    since: on ? s.started : null, last_post: on ? s.lastPost || null : null };
}

// ---------- reverse DNS for public addresses (best effort, cached) ----------
const resolver = new dns.promises.Resolver({ timeout: 2500, tries: 1 });
const rdnsCache = new Map();   // ip -> { name, ts }
const rdnsQueue = [];
let rdnsBusy = 0;
function isPublicIp(ip) {
  if (!ip || ip === '*') return false;
  if (ip.includes(':')) return !/^(::|::1|fe[89ab]|f[cd]|ff)/i.test(ip);
  const [a, b] = ip.split('.').map(Number);
  return !(a === 10 || a === 127 || a === 0 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168)
    || (a === 100 && b >= 64 && b <= 127) || a >= 224);
}
function lookup(agentId, ip) {
  if (!isPublicIp(ip)) return;
  const c = rdnsCache.get(ip);
  if (c && Date.now() - c.ts < 6 * 3600_000) {
    if (c.name) run('UPDATE net_conns SET rhost=? WHERE agent_id=? AND raddr=? AND rhost IS NULL', c.name, agentId, ip);
    return;
  }
  if (rdnsQueue.length < 500 && !rdnsQueue.some((q) => q.ip === ip && q.agentId === agentId)) rdnsQueue.push({ agentId, ip });
  pumpRdns();
}
function pumpRdns() {
  while (rdnsBusy < 4 && rdnsQueue.length) {
    const { agentId, ip } = rdnsQueue.shift();
    rdnsBusy++;
    resolver.reverse(ip).then((names) => names[0] || '', () => '').then((name) => {
      rdnsCache.set(ip, { name, ts: Date.now() });
      if (rdnsCache.size > 20000) rdnsCache.delete(rdnsCache.keys().next().value);
      if (name) run('UPDATE net_conns SET rhost=? WHERE agent_id=? AND raddr=? AND rhost IS NULL', name.slice(0, 253), agentId, ip);
    }).catch(() => {}).finally(() => { rdnsBusy--; pumpRdns(); });
  }
}

// ---------- ingest: what the sampler posts ----------
// Lines (tab separated):  F                       first post of a sampler: the full current list
//   +  proto dir laddr lport raddr rport state pid process path     a connection / listening port appeared
//   -  proto dir laddr lport raddr rport                             it went away
const DIRS = new Set(['in', 'out', 'listen']);
const str = (v, n) => String(v ?? '').replace(/[\0\r\n\t]/g, '').slice(0, n);
const port = (v) => clampInt(v, 0, 65535, 0);
function parseKey(f) {
  const proto = f[1] === 'udp' ? 'udp' : 'tcp';
  const dir = DIRS.has(f[2]) ? f[2] : 'out';
  const laddr = str(f[3], 64).replace(/^::ffff:(?=\d+\.)/i, ''), lport = port(f[4]);
  const raddr = dir === 'listen' ? '' : str(f[5], 64).replace(/^::ffff:(?=\d+\.)/i, ''), rport = dir === 'listen' ? 0 : port(f[6]);
  return { proto, dir, laddr, lport, raddr, rport, key: `${proto} ${dir} ${laddr} ${lport} ${raddr} ${rport}` };
}

export function ingest(agentId, text) {
  const lines = text.split('\n').map((l) => l.replace(/\r$/, '')).filter(Boolean).slice(0, 20000);
  const t = Date.now();
  const full = lines[0] === 'F';
  const lookups = new Set();
  let added = 0;
  tx(() => {
    const seen = full ? new Set() : null;
    for (const line of lines) {
      const f = line.split('\t');
      if (f[0] !== '+' && f[0] !== '-') continue;
      const k = parseKey(f);
      if (f[0] === '-') {
        run('UPDATE net_conns SET ended_at=? WHERE agent_id=? AND key=? AND ended_at IS NULL', t, agentId, k.key);
        continue;
      }
      seen?.add(k.key);
      const pid = clampInt(f[8], 0, 2 ** 31, 0), proc = str(f[9], 200), path = str(f[10], 600), state = str(f[7], 24);
      const open = get('SELECT id, process FROM net_conns WHERE agent_id=? AND key=? AND ended_at IS NULL', agentId, k.key);
      if (open) {
        // first seen half-closed (no owner yet), now known: fill in the program
        if (!open.process && proc) run('UPDATE net_conns SET pid=?, process=?, path=? WHERE id=?', pid, proc, path, open.id);
        continue;
      }
      run(`INSERT INTO net_conns(agent_id, key, proto, dir, laddr, lport, raddr, rport, state, pid, process, path, first_seen)
           VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`, agentId, k.key, k.proto, k.dir, k.laddr, k.lport, k.raddr, k.rport, state, pid, proc, path, t);
      added++;
      if (k.raddr) lookups.add(k.raddr);
    }
    // a new sampler's first post is the complete list: anything still marked open that isn't in it has ended
    if (full) {
      for (const r of all('SELECT id, key FROM net_conns WHERE agent_id=? AND ended_at IS NULL', agentId)) {
        if (!seen.has(r.key)) run('UPDATE net_conns SET ended_at=? WHERE id=?', t, r.id);
      }
    }
  });
  for (const ip of lookups) lookup(agentId, ip);
  return added;
}

// POST /api/netmon/:id?token=   (from the sampler job) — answers "ok" or "stop"
route('POST', '/api/netmon/:id', async (ctx) => {
  const s = sessions.get(ctx.params.id);
  let body = '';
  for await (const c of ctx.req) { body += c; if (body.length > 4_000_000) break; }
  if (!s || !safeEqualHex(String(ctx.query.get('token') || ''), s.token)) return sendText(ctx.res, 200, 'stop');
  if (Date.now() > s.viewerUntil && !logging(ctx.params.id)) { sessions.delete(ctx.params.id); return sendText(ctx.res, 200, 'stop'); }
  s.lastPost = Date.now();
  ingest(ctx.params.id, body);
  return sendText(ctx.res, 200, 'ok');
}, { raw: true });

// ---------- console API ----------
const ROW = 'id, proto, dir, laddr, lport, raddr, rport, state, pid, process, path, rhost, first_seen, ended_at';

route('POST', '/api/agents/:id/connections/watch', (ctx) => {
  const u = need(ctx);
  const a = loadAgent(ctx.params.id);
  if (!NETMON_PLATFORMS.includes(a.platform)) throw new HttpError(400, 'Connection monitoring is available for Windows, Linux and macOS devices');
  if (!isOnline(a)) return status(a);
  return watch(a, u);
});

route('PUT', '/api/agents/:id/connections/logging', (ctx) => {
  const u = need(ctx, 'tech');
  const a = loadAgent(ctx.params.id);
  if (!NETMON_PLATFORMS.includes(a.platform)) throw new HttpError(400, 'Connection logging is available for Windows, Linux and macOS devices');
  const on = !!ctx.body.enabled;
  run('UPDATE agents SET netmon=? WHERE id=?', on ? 1 : 0, a.id);
  audit(u.username, on ? 'netmon.on' : 'netmon.off', a.hostname);
  if (on) ensureSamplers([a.id]);
  return status({ ...a, netmon: on ? 1 : 0 });
});

/**
 * GET /api/agents/:id/connections?view=open|log&dir=&q=&from=&to=&before=<id>&limit=&summary=1
 * open = connections open right now; log = every connection seen, newest first.
 */
route('GET', '/api/agents/:id/connections', (ctx) => {
  need(ctx);
  const a = loadAgent(ctx.params.id);
  const qp = ctx.query;
  const where = ['agent_id=?'], p = [a.id];
  const dir = String(qp.get('dir') || '');
  if (DIRS.has(dir)) { where.push('dir=?'); p.push(dir); } else if (dir === 'conn') where.push("dir!='listen'");
  const q = String(qp.get('q') || '').trim().slice(0, 100);
  if (q) {
    where.push("(process LIKE ? ESCAPE '\\' OR raddr LIKE ? ESCAPE '\\' OR rhost LIKE ? ESCAPE '\\' OR path LIKE ? ESCAPE '\\' OR laddr LIKE ? ESCAPE '\\' OR CAST(rport AS TEXT)=? OR CAST(lport AS TEXT)=?)");
    const like = `%${q.replace(/[\\%_]/g, (m) => '\\' + m)}%`;
    p.push(like, like, like, like, like, q, q);
  }
  const view = qp.get('view') === 'log' ? 'log' : 'open';
  if (view === 'open') where.push('ended_at IS NULL');
  else {
    const from = clampInt(qp.get('from'), 0, Number.MAX_SAFE_INTEGER, 0), to = clampInt(qp.get('to'), 0, Number.MAX_SAFE_INTEGER, 0);
    if (from) { where.push('first_seen>=?'); p.push(from); }
    if (to) { where.push('first_seen<?'); p.push(to); }
    const before = clampInt(qp.get('before'), 0, Number.MAX_SAFE_INTEGER, 0);
    if (before) { where.push('id<?'); p.push(before); }
  }
  const limit = clampInt(qp.get('limit'), 1, 5000, view === 'open' ? 3000 : 300);
  const rows = all(`SELECT ${ROW} FROM net_conns WHERE ${where.join(' AND ')} ORDER BY id DESC LIMIT ?`, ...p, limit + 1);
  const out = { now: Date.now(), monitor: status(a), view, rows: rows.slice(0, limit), more: rows.length > limit };
  if (qp.get('summary') === '1') {
    const day = Date.now() - 86400_000;
    out.summary = {
      hour: get("SELECT COUNT(*) n FROM net_conns WHERE agent_id=? AND first_seen>? AND dir!='listen'", a.id, Date.now() - 3600_000).n,
      day: get("SELECT COUNT(*) n FROM net_conns WHERE agent_id=? AND first_seen>? AND dir!='listen'", a.id, day).n,
      total: get('SELECT COUNT(*) n FROM net_conns WHERE agent_id=?', a.id).n,
      oldest: get('SELECT MIN(first_seen) t FROM net_conns WHERE agent_id=?', a.id).t,
      top_remote: all(`SELECT COALESCE(NULLIF(rhost,''), raddr) AS remote, rport, COUNT(*) n, GROUP_CONCAT(DISTINCT process) AS procs FROM net_conns
                       WHERE agent_id=? AND first_seen>? AND dir='out' GROUP BY remote, rport ORDER BY n DESC LIMIT 12`, a.id, day),
      top_process: all(`SELECT COALESCE(NULLIF(process,''), '(closed before seen)') AS process, COUNT(*) n, COUNT(DISTINCT raddr) remotes FROM net_conns
                        WHERE agent_id=? AND first_seen>? AND dir!='listen' GROUP BY 1 ORDER BY n DESC LIMIT 12`, a.id, day),
      retention_days: getSettings().conn_retention_days,
    };
  }
  return out;
});

// ---------- scheduler: keep samplers running on devices with logging on ----------
const isOnline = (a) => isPolling(a.id) || (a.last_seen && Date.now() - a.last_seen < onlineWindow(a));

export function ensureSamplers(onlyIds = null) {
  const list = all(`SELECT id, hostname, platform, last_seen, agent_version, netmon, agent_origin, move_at FROM agents WHERE netmon=1 AND platform IN ('windows','linux','macos')`)
    .filter((a) => !onlyIds || onlyIds.includes(a.id));
  const st = getSettings();
  let moveTo = '';
  try { if (st.move_agents && st.server_url) { const u = new URL(st.server_url); moveTo = `${u.protocol}//${u.host}`.toLowerCase(); } } catch { /* no address */ }
  for (const a of list) {
    const s = sessions.get(a.id);
    if (s && alive(s)) continue;
    if (!isOnline(a)) continue;
    // an agent only updates itself while no job runs: let a pending update through before starting another sampler
    if (a.agent_version && AGENT_VERSIONS[a.platform] && a.agent_version !== AGENT_VERSIONS[a.platform]) continue;
    // the same for a move to a new server address, unless it was just tried and failed (logging resumes until the next try)
    if (moveTo && a.agent_origin && a.agent_origin !== moveTo && !(a.move_at && Date.now() - a.move_at < 15 * 60000)) continue;
    try { startSampler(a, 'scheduler'); } catch (e) { console.error('[netmon]', a.hostname, e.message); }
  }
}

function pruneConns() {
  const days = getSettings().conn_retention_days || 30;
  run('DELETE FROM net_conns WHERE first_seen < ? AND (ended_at IS NOT NULL OR first_seen < ?)', Date.now() - days * 86400_000, Date.now() - (days + 30) * 86400_000);
}

export function startNetmon() {
  const safe = (n, fn) => () => { try { fn(); } catch (e) { console.error(`[task:${n}]`, e); } };
  setInterval(safe('netmon', () => ensureSamplers()), 30_000);
  setTimeout(safe('netmon', () => ensureSamplers()), 20_000);
  setInterval(safe('netmon-prune', pruneConns), 3600_000);
  setTimeout(safe('netmon-prune', pruneConns), 60_000);
}

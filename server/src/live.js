// Live performance monitor: while someone watches a live chart (overview or Network tab), the device posts a
// CPU/memory/disk/network sample every 2 s, plus the raw counters of each network interface.
// Samples are kept in memory only (last 30 minutes, and only while someone is watching).
import { randHex, safeEqualHex, HttpError } from './util.js';
import { queueJobs } from './jobs.js';
import { buildTask } from './task-catalog.js';

const sessions = new Map(); // agentId -> session
const KEEP_MS = 30 * 60_000; // samples kept (the Network tab shows up to 30 minutes)
const MAX_IFACES = 48;
const VIEW_GRACE = 30_000;   // sampler stops this long after the last viewer request
const START_GRACE = 45_000;  // a sampler that hasn't sent anything by then is considered dead

function alive(s) {
  const now = Date.now();
  return s.until > now && (s.lastSample ? now - s.lastSample < 15_000 : now - s.started < START_GRACE);
}

/** Starts (or keeps alive) the live sampler for a device. */
export function startLive(agent, user) {
  let s = sessions.get(agent.id);
  if (s && alive(s)) { s.until = Date.now() + VIEW_GRACE; return { started: false }; }
  s = { token: randHex(24), started: Date.now(), until: Date.now() + VIEW_GRACE, lastSample: 0, samples: s?.samples || [] };
  const r = queueJobs({
    agents: [agent], name: 'Live performance monitor', task: 'metrics.live', createdBy: user.username, timeout: 3600,
    build: (a) => buildTask('metrics.live', a.platform, { url: `/api/live/${agent.id}?token=${s.token}` }, { allowInternal: true }),
  });
  if (!r.created) throw new HttpError(400, 'Live monitoring is not available for this device');
  sessions.set(agent.id, s);
  return { started: true };
}

/** Samples from the last minute; also counts as a viewer heartbeat. */
export function readLive(agentId) {
  const s = sessions.get(agentId);
  if (!s) return { active: false, samples: [] };
  if (s.until > Date.now()) s.until = Math.max(s.until, Date.now() + VIEW_GRACE);
  const since = Date.now() - 65_000;
  // the per-interface data is only for the Network tab; the overview polls this every 2 s
  return { active: alive(s), waiting: !s.lastSample, samples: s.samples.filter((x) => x.ts > since).map(({ ifs, ...x }) => x) };
}

/** Network tab: samples newer than `since` (ms) with per-interface rates, and the interfaces' latest state. */
export function readLiveNet(agentId, since) {
  const s = sessions.get(agentId);
  if (!s) return { active: false, samples: [], ifaces: {} };
  if (s.until > Date.now()) s.until = Math.max(s.until, Date.now() + VIEW_GRACE);
  const from = Math.max(Number(since) || 0, Date.now() - KEEP_MS);
  return {
    active: alive(s), waiting: !s.lastSample, now: Date.now(),
    samples: s.samples.filter((x) => x.ts > from).map((x) => ({ ts: x.ts, rx: x.net_rx, tx: x.net_tx, ifs: x.ifs || null })),
    ifaces: s.ifMeta || {},
  };
}

const COUNTERS = ['rx', 'tx', 'rp', 'tp', 're', 'te', 'rd', 'td']; // bytes, packets, errors, drops (in / out)

/** Interface lines: "if<TAB>name<TAB>up<TAB>speed bit/s<TAB>rxB txB rxPkt txPkt rxErr txErr rxDrop txDrop (tab-separated)<TAB>description". */
function parseIfaces(s, lines, now) {
  const prev = s.ifPrev || {};
  const next = {}, meta = {}, rates = [];
  for (const line of lines) {
    const f = line.replace(/\r$/, '').split('\t');
    if (f[0] !== 'if' || !f[1] || Object.keys(next).length >= MAX_IFACES) continue;
    const name = f[1].slice(0, 64);
    const c = f.slice(4, 12).map((v) => { const n = Number(v); return v !== '' && v !== '-' && Number.isFinite(n) && n >= 0 ? n : null; });
    const up = f[2] === '1';
    const speed = Number(f[3]) > 0 && Number(f[3]) < 1e13 ? Number(f[3]) : 0;
    next[name] = { ts: now, c };
    meta[name] = { up, speed, desc: String(f[12] || '').slice(0, 120), rx_total: c[0], tx_total: c[1] };
    const p = prev[name];
    const secs = p ? (now - p.ts) / 1000 : 0;
    const r = { n: name, up: up ? 1 : 0 };
    // a counter that went backwards (reset, driver reload, 32-bit wrap) gives no rate for that sample
    COUNTERS.forEach((k, i) => { r[k] = p && secs > 0.5 && c[i] != null && p.c[i] != null && c[i] >= p.c[i] ? Math.round(((c[i] - p.c[i]) / secs) * 100) / 100 : null; });
    rates.push(r);
  }
  s.ifPrev = next;
  if (rates.length) s.ifMeta = meta;
  return rates.length ? rates : null;
}

const num = (v) => { const n = Number(v); return Number.isFinite(n) ? Math.max(0, Math.min(100, n)) : null; };

/** POST /api/live/:id?token=  body: "cpu mem disk …" then one line per network interface — answers "ok" or "stop". */
export async function liveSample(ctx) {
  const s = sessions.get(ctx.params.id);
  if (!s || !safeEqualHex(String(ctx.query.get('token') || ''), s.token)) return 'stop';
  let body = '';
  for await (const c of ctx.req) { body += c; if (body.length > 64_000) break; }
  if (Date.now() > s.until) { sessions.delete(ctx.params.id); return 'stop'; }
  const lines = body.split('\n');
  // "cpu mem disk rx tx [core0,core1,…] [MHz] [MHz0,MHz1,…]" — any field may be "-" when unknown
  const [cpu, mem, disk, rx, tx, coreList, freq, freqList] = lines[0].trim().split(/\s+/);
  const cores = coreList && coreList !== '-' ? coreList.split(',').slice(0, 512).map(num).filter((v) => v != null) : null;
  const mhz = (v) => { const n = Math.round(Number(v)); return Number.isFinite(n) && n > 0 && n < 20000 ? n : 0; };
  const coreFreq = freqList && freqList !== '-' ? freqList.split(',').slice(0, 512).map(mhz) : null;
  const avgFreq = mhz(freq) || (coreFreq?.some((v) => v) ? Math.round(coreFreq.filter((v) => v).reduce((x, y) => x + y, 0) / coreFreq.filter((v) => v).length) : 0);
  const now = Date.now();
  s.lastSample = now;
  const rate = (v) => { const n = Number(v); return v != null && v !== '' && Number.isFinite(n) && n >= 0 ? n : null; };
  const ifs = parseIfaces(s, lines.slice(1), now);
  s.samples.push({ ts: now, cpu: num(cpu), mem: num(mem), disk: num(disk), net_rx: rate(rx), net_tx: rate(tx), ...(cores?.length ? { cores } : {}),
    ...(avgFreq ? { freq: avgFreq } : {}), ...(coreFreq?.some((v) => v) ? { core_freq: coreFreq } : {}), ...(ifs ? { ifs } : {}) });
  while (s.samples.length && s.samples[0].ts < now - KEEP_MS) s.samples.shift();
  return 'ok';
}

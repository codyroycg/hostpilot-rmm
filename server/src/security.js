// Who is asking, what they may see (customer and device scope) and do (per-action permissions), and two-factor sign-in (TOTP).
import crypto from 'node:crypto';
import { AsyncLocalStorage } from 'node:async_hooks';
import { getSettings } from './db.js';
import { HttpError } from './util.js';

// ---------- the current request's user (set in index.js for every API request) ----------
const als = new AsyncLocalStorage();
export const runAs = (user, fn) => als.run({ user }, fn);
export const currentUser = () => als.getStore()?.user || null;

const parse = (v, d) => { try { return v ? JSON.parse(v) : d; } catch { return d; } };

// A user can be limited to whole customers (scope: client ids) and/or to single devices (devices: agent ids).
// They see the devices of their customers plus the devices picked one by one; with neither set they see everything.
// Admins always see everything.
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const listOf = (v) => { const x = Array.isArray(v) ? v : parse(v, null); return Array.isArray(x) ? x : []; };

/** { clients: [ids], devices: [ids] } the user is limited to, or null when they see everything. */
export function userAccess(u = currentUser()) {
  if (!u || u.role === 'admin') return null;
  const clients = listOf(u.scope).map(Number).filter(Number.isInteger);
  const devices = listOf(u.devices).map((d) => String(d).toLowerCase()).filter((d) => UUID.test(d));
  return clients.length || devices.length ? { clients, devices } : null;
}
/** Client ids of whole customers the user is limited to, or null for all. */
export function userScope(u = currentUser()) {
  const s = userAccess(u);
  return s ? s.clients : null;
}

/**
 * Whole-customer access: may the user see everything of this client (its tickets, contacts, enrollment tokens…)?
 * A user who was only given some of a client's devices does not have it. (Devices without a client: unlimited users only.)
 */
export function inScope(clientId, u = currentUser()) {
  const s = userAccess(u);
  return !s || (clientId != null && s.clients.includes(Number(clientId)));
}
/** SQL condition: a client-id column within the user's whole-customer access (ids are integers, safe to inline). */
export function scopeSql(col, u = currentUser()) {
  const s = userAccess(u);
  return s ? (s.clients.length ? `${col} IN (${s.clients.join(',')})` : '0=1') : '1=1';
}

/** May the user see this device? Pass the agent row (id, client_id) or an id and its client id. */
export function deviceInScope(agent, clientId, u = currentUser()) {
  const s = userAccess(u);
  if (!s) return true;
  const id = typeof agent === 'object' && agent ? agent.id : agent;
  const cid = typeof agent === 'object' && agent ? agent.client_id : clientId;
  return (cid != null && s.clients.includes(Number(cid))) || (id != null && s.devices.includes(String(id).toLowerCase()));
}
/** SQL condition on an agents table alias (default "a"): the devices the user may see. Ids are validated, safe to inline. */
export function agentScopeSql(alias = 'a', u = currentUser()) {
  const s = userAccess(u);
  if (!s) return '1=1';
  const parts = [];
  if (s.clients.length) parts.push(`${alias}.client_id IN (${s.clients.join(',')})`);
  if (s.devices.length) parts.push(`lower(${alias}.id) IN (${s.devices.map((d) => `'${d}'`).join(',')})`);
  return `(${parts.join(' OR ')})`;
}
/** SQL condition on a column holding an agent id (jobs.agent_id, tickets.agent_id…), for the device-picked part only. */
export function deviceIdSql(col, u = currentUser()) {
  const s = userAccess(u);
  if (!s) return '1=1';
  return s.devices.length ? `lower(${col}) IN (${s.devices.map((d) => `'${d}'`).join(',')})` : '0=1';
}
/**
 * SQL condition: clients the user can see at all, i.e. their whole customers plus the clients of devices picked one by
 * one (those show in lists and searches, with only the picked devices).
 */
export function clientSeenSql(col, u = currentUser()) {
  const s = userAccess(u);
  if (!s) return '1=1';
  return `(${scopeSql(col, u)} OR ${col} IN (SELECT a.client_id FROM agents a WHERE a.client_id IS NOT NULL AND ${deviceIdSql('a.id', u)}))`;
}

/**
 * Fleet-wide features that work across every customer (schedules, policies, patch approvals, networks, monitors,
 * the credential vault…). They can't be narrowed to some customers or devices, so users limited to those don't get
 * them at all; their console hides the matching pages. Matched on the route pattern, so new routes under these paths
 * are covered too.
 */
const LIMITED_BLOCKED = [
  /^\/api\/schedules/, /^\/api\/patching/, /^\/api\/patch\//, /^\/api\/policies/, /^\/api\/networks/, /^\/api\/net-devices/,
  /^\/api\/monitors/, /^\/api\/roles/, /^\/api\/warranty/, /^\/api\/reports\//,
  /^\/api\/tokens\//,
];
export const limitedBlocked = (method, pattern) => LIMITED_BLOCKED.some((re) => re.test(pattern));

// ---------- per-action permissions ----------
// Role gives the baseline (viewer sees, tech acts, admin configures); a user's perms can take single actions away,
// and the fleet-wide switches in Settings turn remote control / terminal / file transfer off for everybody.
export const PERMS = {
  remote: 'Remote control (see and control the screen)',
  terminal: 'Terminal and remote shell sessions',
  files: 'File transfer and the file browser',
  scripts: 'Run scripts and commands',
  policies: 'Change policies, monitors, patch and automation settings',
};
const GLOBAL = { remote: 'allow_remote', terminal: 'allow_terminal', files: 'allow_files' };
export function hasPerm(u, perm) {
  if (!u) return false;
  if (GLOBAL[perm] && Number(getSettings()[GLOBAL[perm]]) === 0) return false;
  if (u.role === 'admin') return true;
  if (u.role === 'viewer') return false;
  const p = typeof u.perms === 'object' && u.perms ? u.perms : parse(u.perms, {});
  return p[perm] !== false;
}
export function requirePerm(u, perm) {
  if (GLOBAL[perm] && Number(getSettings()[GLOBAL[perm]]) === 0) throw new HttpError(403, `${PERMS[perm].split(' (')[0]} is turned off for everyone (Settings → Security)`);
  if (!hasPerm(u, perm)) throw new HttpError(403, `You don't have permission for: ${PERMS[perm].split(' (')[0].toLowerCase()}`);
}
export const permsFor = (u) => Object.fromEntries(Object.keys(PERMS).map((k) => [k, hasPerm(u, k)]));

// ---------- TOTP (RFC 6238: SHA-1, 30 s, 6 digits) ----------
const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
export function base32(buf) {
  let bits = 0, val = 0, out = '';
  for (const b of buf) { val = (val << 8) | b; bits += 8; while (bits >= 5) { out += B32[(val >>> (bits - 5)) & 31]; bits -= 5; } }
  if (bits > 0) out += B32[(val << (5 - bits)) & 31];
  return out;
}
export function unbase32(s) {
  const clean = String(s).toUpperCase().replace(/[^A-Z2-7]/g, '');
  let bits = 0, val = 0; const out = [];
  for (const c of clean) { val = (val << 5) | B32.indexOf(c); bits += 5; if (bits >= 8) { out.push((val >>> (bits - 8)) & 255); bits -= 8; } }
  return Buffer.from(out);
}
export function totp(secret, counter) {
  const msg = Buffer.alloc(8); msg.writeBigUInt64BE(BigInt(counter));
  const h = crypto.createHmac('sha1', unbase32(secret)).update(msg).digest();
  const o = h[h.length - 1] & 15;
  return String(((h.readUInt32BE(o) & 0x7fffffff) % 1e6)).padStart(6, '0');
}
export const newTotpSecret = () => base32(crypto.randomBytes(20));
const lastUsed = new Map(); // userId -> last accepted counter (a code works once)
/** Accepts the current code and the ones 30 s either side (clock drift). */
export function verifyTotp(userId, secret, code, now = Date.now()) {
  code = String(code || '').replace(/\s/g, '');
  if (!/^\d{6}$/.test(code) || !secret) return false;
  const c = Math.floor(now / 30000);
  for (const d of [0, -1, 1]) {
    if (crypto.timingSafeEqual(Buffer.from(totp(secret, c + d)), Buffer.from(code))) {
      if ((lastUsed.get(userId) ?? -1) >= c + d) return false; // replay
      lastUsed.set(userId, c + d);
      return true;
    }
  }
  return false;
}
export const totpUri = (secret, account) => `otpauth://totp/${encodeURIComponent(`HostPilot:${account}`)}?secret=${secret}&issuer=HostPilot&algorithm=SHA1&digits=6&period=30`;

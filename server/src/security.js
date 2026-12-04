// Who is asking, what they may see (customer scope) and do (per-action permissions), and two-factor sign-in (TOTP).
import crypto from 'node:crypto';
import { AsyncLocalStorage } from 'node:async_hooks';
import { getSettings } from './db.js';
import { HttpError } from './util.js';

// ---------- the current request's user (set in index.js for every API request) ----------
const als = new AsyncLocalStorage();
export const runAs = (user, fn) => als.run({ user }, fn);
export const currentUser = () => als.getStore()?.user || null;

const parse = (v, d) => { try { return v ? JSON.parse(v) : d; } catch { return d; } };

/** Client ids the user is limited to, or null for all. Admins always see everything. */
export function userScope(u = currentUser()) {
  if (!u || u.role === 'admin') return null;
  const s = Array.isArray(u.scope) ? u.scope : parse(u.scope, null);
  return Array.isArray(s) && s.length ? s.map(Number).filter(Number.isInteger) : null;
}
/** May the current user see a device / alert / ticket of this client? (devices without a client: only unscoped users) */
export function inScope(clientId, u = currentUser()) {
  const s = userScope(u);
  return !s || (clientId != null && s.includes(Number(clientId)));
}
/** SQL condition limiting a client-id column to the current user's scope (ids are integers, so safe to inline). */
export function scopeSql(col, u = currentUser()) {
  const s = userScope(u);
  return s ? (s.length ? `${col} IN (${s.join(',')})` : '0=1') : '1=1';
}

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

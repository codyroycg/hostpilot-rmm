import { HttpError } from './util.js';
import { getSettings } from './db.js';

const routes = [];

/** opts.raw: don't parse the body (handler streams ctx.req itself) */
export function route(method, pattern, handler, opts = {}) {
  const keys = [];
  const re = new RegExp('^' + pattern.replace(/:(\w+)/g, (_, k) => { keys.push(k); return '([^/]+)'; }) + '/?$');
  routes.push({ method, pattern, re, keys, handler, opts });
}
/** every registered route (for the API reference page) */
export const listRoutes = () => routes.map((r) => ({ method: r.method, path: r.pattern }));

export function match(method, pathname) {
  let methodMismatch = false;
  for (const r of routes) {
    const m = r.re.exec(pathname);
    if (!m) continue;
    if (r.method !== method) { methodMismatch = true; continue; }
    const params = {};
    r.keys.forEach((k, i) => { params[k] = decodeURIComponent(m[i + 1]); });
    return { handler: r.handler, params, opts: r.opts, method: r.method, pattern: r.pattern };
  }
  if (methodMismatch) throw new HttpError(405, 'Method not allowed');
  return null;
}

const MAX_BODY = 25 * 1024 * 1024;

export function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > MAX_BODY) { reject(new HttpError(413, 'Body too large')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8').replace(/^﻿/, '');
      if (!raw) return resolve({});
      try { resolve(JSON.parse(raw)); }
      catch { reject(new HttpError(400, 'Invalid JSON body')); }
    });
    req.on('error', reject);
  });
}

export function sendJson(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Length': Buffer.byteLength(body),
  });
  res.end(body);
}

export function sendText(res, status, text, type = 'text/plain; charset=utf-8') {
  const buf = Buffer.isBuffer(text) ? text : Buffer.from(String(text), 'utf8');
  res.writeHead(status, { 'Content-Type': type, 'Cache-Control': 'no-store', 'Content-Length': buf.length });
  res.end(buf);
}

const IP_RE = /^(\d{1,3}(\.\d{1,3}){3}|[0-9a-f:]+(%\w+)?)$/i;
// The visitor's address. Anyone can send their own X-Forwarded-For, and proxies append to it, so only the
// last entry (added by the proxy in front of us) is trusted, never the first. Cloudflare (including
// Cloudflare Tunnel) puts the real visitor address in CF-Connecting-IP, which it always overwrites.
export function clientIp(req) {
  if (process.env.TRUST_PROXY !== 'false') {
    const cf = String(req.headers['cf-connecting-ip'] || '').trim();
    if (IP_RE.test(cf)) return cf;
    const xff = String(req.headers['x-forwarded-for'] || '').split(',').map((s) => s.trim()).filter(Boolean);
    const last = xff[xff.length - 1];
    if (last && IP_RE.test(last)) return last.replace(/^::ffff:/, '');
  }
  return (req.socket.remoteAddress || '').replace(/^::ffff:/, '');
}

// Failed sign-in limits: per address (8 in 15 minutes) and per account (20 in 15 minutes, so guessing one
// account's password from many addresses is limited too).
export function signinLimiter({ perIp = 8, perAccount = 20, minutes = 15, message = 'Too many failed sign-ins. Try again in 15 minutes.' } = {}) {
  const ips = new Map(), accounts = new Map();
  const ms = minutes * 60000;
  const over = (m, k, n) => { const f = m.get(k); return !!f && f.until > Date.now() && f.count >= n; };
  const bump = (m, k) => {
    const f = m.get(k), now = Date.now();
    m.set(k, { count: (f && f.until > now ? f.count : 0) + 1, until: now + ms });
    if (m.size > 5000) for (const [key, v] of m) if (v.until < now) m.delete(key);
  };
  const acct = (a) => String(a || '').trim().toLowerCase();
  return {
    check(ip, account) { if (over(ips, ip, perIp) || (acct(account) && over(accounts, acct(account), perAccount))) throw new HttpError(429, message); },
    fail(ip, account) { bump(ips, ip); if (acct(account)) bump(accounts, acct(account)); },
    ok(ip, account) { ips.delete(ip); accounts.delete(acct(account)); },
  };
}

// The address agents are installed with and download links point to. In order: Settings → Server address,
// the PUBLIC_URL environment variable, then the address the request came in on.
export function publicUrl(req) {
  const set = String(getSettings().server_url || '').trim();
  if (set) return set.replace(/\/+$/, '');
  if (process.env.PUBLIC_URL) return process.env.PUBLIC_URL.replace(/\/+$/, '');
  const proto = (req.headers['x-forwarded-proto'] || (req.socket.encrypted ? 'https' : 'http')).toString().split(',')[0];
  const host = req.headers['x-forwarded-host'] || req.headers.host;
  return `${proto}://${host}`;
}

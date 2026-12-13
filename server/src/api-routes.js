import fs from 'node:fs';
import { route, clientIp, publicUrl, signinLimiter } from './router.js';
import { all, get, run, tx, getSettings, saveSettings, audit, SETTING_DEFAULTS } from './db.js';
import { HttpError, randHex, sha256, hashPassword, verifyPassword, SHELLS, clampInt, onlineWindow } from './util.js';
import { queueJobs, isPolling, waitForJob } from './jobs.js';
import { AGENT_VERSIONS, ANDROID_AGENT } from './agent-routes.js';
import { createRemoteSession } from './remote.js';
import { readTrack, tracking as gpsTracking } from './gps.js';
import { createTerminalSession } from './terminal.js';
import { startLive, readLive, readLiveNet } from './live.js';
import { normalizeCidr, presentNetDevice, NET_TYPES } from './netmap.js';
import { ruleCatalog, cleanPolicy, policyTargets } from './policies.js';
import { runPolicy, queueRoleDetect, checkWarranty } from './tasks.js';
import { deviceHistory } from './history.js';
import { createShot, listShots, shotFile, deleteShot } from './screenshots.js';
import { PACKS, roleDashboard, savePackLevels, setManualRoles, rolesFor } from './roles.js';
import {
  CATEGORIES, categorize, ukey, listPolicies, presentPolicy as presentPatchPolicy, cleanPatchPolicy, effectivePolicy, approvalFor, manualApprovals,
  setApprovals, approvalQueue, patchDevices, patchDashboard, describeWindow, patchTimeZone,
} from './patching.js';
import { techSend, techRead, conversations, unreadSummary, privacyNotice } from './chat.js';
import { getTask, buildTask, baseName, supportsTask } from './task-catalog.js';
import { normMac, isPrivateV4, wakeOnLan, agentWakeTarget } from './wol.js';
import { createTransfer, getTransfer, receiveInto, sendFile, removeTransfer } from './transfers.js';
import { inScope, scopeSql, userScope, userAccess, fleetBlocked, adminLike, visibleIds, visibleRows, agentIdSql, hideTarget, keepTarget, deviceInScope, agentScopeSql, clientSeenSql, recordSql, requirePerm, permsFor, PERMS, newTotpSecret, verifyTotp, totpUri } from './security.js';
import { sendMail, parseAddresses, mailQuietly } from './mailer.js';
import { open as vaultOpen } from './vault.js';
import { wakeAgent } from './jobs.js';

const SESSION_COOKIE = 'hp_session';
const SESSION_TTL = 12 * 3600 * 1000;
const ROLE_RANK = { viewer: 1, tech: 2, admin: 3 };

// ---------- auth helpers ----------

function parseCookies(req) {
  const out = {};
  for (const part of String(req.headers.cookie || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}

/** API keys ("Authorization: Bearer hpk_…"): act as their owner, capped at the role chosen for the key. */
const userFields = (u) => ({ scope: JSON.parse(u.scope || 'null'), devices: JSON.parse(u.devices || 'null'), perms: JSON.parse(u.perms || '{}') });

function apiKeyUser(tok) {
  const k = get(`SELECT k.id, k.role AS key_role, k.expires_at, k.last_used, u.id AS uid, u.username, u.role, u.scope, u.devices, u.perms, u.disabled FROM api_keys k
                 JOIN users u ON u.id=k.user_id WHERE k.token_hash=?`, sha256(tok));
  if (!k || k.disabled || (k.expires_at && k.expires_at < Date.now())) return null;
  if (!k.last_used || Date.now() - k.last_used > 60000) run('UPDATE api_keys SET last_used=? WHERE id=?', Date.now(), k.id);
  const role = ROLE_RANK[k.key_role] && ROLE_RANK[k.key_role] < ROLE_RANK[k.role] ? k.key_role : k.role;
  return { id: k.uid, username: k.username, role, api_key: k.id, ...userFields(k) };
}

export function sessionUser(req) {
  const auth = String(req.headers.authorization || '');
  if (/^Bearer hpk_[a-f0-9]{40}$/.test(auth)) return apiKeyUser(auth.slice(7));
  const tok = parseCookies(req)[SESSION_COOKIE];
  if (!tok) return null;
  const s = get(`SELECT u.id, u.username, u.role, u.scope, u.devices, u.perms, u.disabled, u.totp_on, u.sso_subject, s.expires_at FROM sessions s JOIN users u ON u.id=s.user_id
                 WHERE s.token_hash=?`, sha256(tok));
  if (!s || s.disabled || s.expires_at < Date.now()) return null;
  // sliding expiry
  if (s.expires_at - Date.now() < SESSION_TTL / 2) run('UPDATE sessions SET expires_at=? WHERE token_hash=?', Date.now() + SESSION_TTL, sha256(tok));
  // single-sign-on users get their second factor from the identity provider
  return { id: s.id, username: s.username, role: s.role, ...userFields(s), needs_2fa_setup: !!getSettings().require_2fa && !s.totp_on && !s.sso_subject };
}

/**
 * Signed in with at least this role. Techs pass 'admin' checks too: they get every feature except managing HostPilot
 * users, which uses needOwner (admins only).
 */
export function need(ctx, role = 'viewer') {
  const u = ctx.user;
  if (!u) throw new HttpError(401, 'Not signed in');
  const rank = role === 'admin' && u.role === 'tech' ? ROLE_RANK.admin : ROLE_RANK[u.role];
  if (rank < ROLE_RANK[role]) throw new HttpError(403, `Requires ${role} role`);
  return u;
}
/** Admins only: managing HostPilot users (and what can create them, like single sign-on), the audit log. */
export function needOwner(ctx) {
  const u = need(ctx);
  if (u.role !== 'admin') throw new HttpError(403, 'Only admins can manage HostPilot users');
  return u;
}

function startSession(ctx, u, how) {
  const tok = randHex(32);
  run('INSERT INTO sessions(token_hash, user_id, expires_at) VALUES(?,?,?)', sha256(tok), u.id, Date.now() + SESSION_TTL);
  run('UPDATE users SET last_login=? WHERE id=?', Date.now(), u.id);
  audit(u.username, 'login', `${clientIp(ctx.req)}${how ? ` (${how})` : ''}`);
  ctx.res.setHeader('Set-Cookie', `${SESSION_COOKIE}=${tok}; Path=/; HttpOnly; SameSite=Strict${isSecure(ctx.req) ? '; Secure' : ''}; Max-Age=${SESSION_TTL / 1000}`);
  return { id: u.id, username: u.username, role: u.role };
}
export { startSession };

const loginLimit = signinLimiter({ message: 'Too many failed logins. Try again in 15 minutes.' });

function isSecure(req) {
  return req.socket.encrypted || String(req.headers['x-forwarded-proto'] || '').startsWith('https');
}

route('POST', '/api/login', (ctx) => {
  const ip = clientIp(ctx.req);
  const { username, password } = ctx.body;
  loginLimit.check(ip, username);
  const u = get('SELECT * FROM users WHERE username=?', String(username || ''));
  if (!u || !verifyPassword(password || '', u.password_hash)) {
    loginLimit.fail(ip, username);
    audit(String(username || '?'), 'login.failed', ip);
    throw new HttpError(401, 'Invalid username or password');
  }
  if (u.disabled) { audit(u.username, 'login.disabled', ip); throw new HttpError(403, 'This account is disabled'); }
  loginLimit.ok(ip, username);
  // two-factor: the password only earns a 5-minute ticket for the code step
  if (u.totp_on) {
    const ticket = randHex(32);
    run('DELETE FROM login_tickets WHERE expires_at < ?', Date.now());
    run('INSERT INTO login_tickets(token_hash, user_id, expires_at) VALUES(?,?,?)', sha256(ticket), u.id, Date.now() + 5 * 60000);
    return { totp_required: true, ticket };
  }
  return startSession(ctx, u);
});

route('POST', '/api/login/totp', (ctx) => {
  const ip = clientIp(ctx.req);
  const t = get('SELECT * FROM login_tickets WHERE token_hash=?', sha256(String(ctx.body.ticket || '')));
  if (!t || t.expires_at < Date.now() || t.tries >= 5) throw new HttpError(401, 'The sign-in expired. Enter your password again.');
  const u = get('SELECT * FROM users WHERE id=?', t.user_id);
  if (!u || u.disabled) throw new HttpError(403, 'This account is disabled');
  if (!verifyTotp(u.id, u.totp_secret, ctx.body.code)) {
    run('UPDATE login_tickets SET tries=tries+1 WHERE token_hash=?', t.token_hash);
    audit(u.username, 'login.2fa-failed', ip);
    throw new HttpError(401, 'Wrong code. Use the current 6-digit code from your authenticator app.');
  }
  run('DELETE FROM login_tickets WHERE token_hash=?', t.token_hash);
  return startSession(ctx, u, '2FA');
});

// ---------- two-factor setup (own account) ----------
route('POST', '/api/me/2fa/setup', (ctx) => {
  const u = need(ctx);
  if (u.api_key) throw new HttpError(400, 'Not with an API key');
  const secret = newTotpSecret();
  run('UPDATE users SET totp_secret=?, totp_on=0 WHERE id=? AND totp_on=0', secret, u.id);
  const row = get('SELECT totp_on FROM users WHERE id=?', u.id);
  if (row.totp_on) throw new HttpError(409, 'Two-factor sign-in is already on. Turn it off first to set up a new device.');
  return { secret, uri: totpUri(secret, u.username) };
});
route('POST', '/api/me/2fa/enable', (ctx) => {
  const u = need(ctx);
  const row = get('SELECT totp_secret, totp_on FROM users WHERE id=?', u.id);
  if (!row.totp_secret) throw new HttpError(400, 'Start the setup first');
  if (!verifyTotp(u.id, row.totp_secret, ctx.body.code)) throw new HttpError(400, 'Wrong code: check the time on your phone and enter the current code');
  run('UPDATE users SET totp_on=1 WHERE id=?', u.id);
  audit(u.username, '2fa.enable');
  return { ok: true };
});
route('POST', '/api/me/2fa/disable', (ctx) => {
  const u = need(ctx);
  if (getSettings().require_2fa) throw new HttpError(400, 'Two-factor sign-in is required for everyone on this server');
  const row = get('SELECT * FROM users WHERE id=?', u.id);
  if (!verifyPassword(String(ctx.body.password || ''), row.password_hash)) throw new HttpError(400, 'Wrong password');
  run('UPDATE users SET totp_on=0, totp_secret=NULL WHERE id=?', u.id);
  audit(u.username, '2fa.disable');
  return { ok: true };
});

route('POST', '/api/logout', (ctx) => {
  const tok = parseCookies(ctx.req)[SESSION_COOKIE];
  if (tok) run('DELETE FROM sessions WHERE token_hash=?', sha256(tok));
  ctx.res.setHeader('Set-Cookie', `${SESSION_COOKIE}=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0`);
  return { ok: true };
});

route('GET', '/api/me', (ctx) => {
  const u = need(ctx);
  const row = get('SELECT email, totp_on FROM users WHERE id=?', u.id) || {};
  const s = getSettings();
  return { ...u, email: row.email || '', totp_on: !!row.totp_on, can: permsFor(u), limited: fleetBlocked(u), own_devices: u.role === 'tech', require_2fa: !!s.require_2fa, approval_devices: s.approval_devices || 0 };
});
route('PUT', '/api/me', (ctx) => {
  const u = need(ctx);
  const email = String(ctx.body.email || '').trim();
  if (email && !parseAddresses(email).length) throw new HttpError(400, 'That email address looks wrong');
  run('UPDATE users SET email=? WHERE id=?', email || null, u.id);
  return { ok: true };
});

// per-user dashboard layout: [{ id, span }] in display order; null means "use the default layout"
route('GET', '/api/me/dashboard', (ctx) => {
  const u = need(ctx);
  const row = get('SELECT dashboard FROM users WHERE id=?', u.id);
  let layout = null;
  try { layout = row?.dashboard ? JSON.parse(row.dashboard) : null; } catch { layout = null; }
  return { layout };
});
route('PUT', '/api/me/dashboard', (ctx) => {
  const u = need(ctx);
  const raw = ctx.body.layout;
  if (raw === null) { run('UPDATE users SET dashboard=NULL WHERE id=?', u.id); return { layout: null }; }
  if (!Array.isArray(raw) || raw.length > 80) throw new HttpError(400, 'Invalid layout');
  const seen = new Set();
  const layout = raw.map((w) => ({ id: String(w?.id || ''), span: Math.min(4, Math.max(1, Math.round(Number(w?.span) || 1))) }))
    .filter((w) => /^[a-z0-9-]{1,40}$/.test(w.id) && !seen.has(w.id) && seen.add(w.id));
  run('UPDATE users SET dashboard=? WHERE id=?', JSON.stringify(layout), u.id);
  return { layout };
});

route('POST', '/api/me/password', (ctx) => {
  const u = need(ctx);
  const { current, password } = ctx.body;
  const row = get('SELECT password_hash FROM users WHERE id=?', u.id);
  if (!verifyPassword(current || '', row.password_hash)) throw new HttpError(400, 'Current password is wrong');
  if (!password || password.length < 10) throw new HttpError(400, 'New password must be at least 10 characters');
  run('UPDATE users SET password_hash=? WHERE id=?', hashPassword(password), u.id);
  audit(u.username, 'password.change');
  return { ok: true };
});

// ---------- agent presentation ----------

function presentAgent(a) {
  const disks = a.disks ? JSON.parse(a.disks) : [];
  const diskMax = disks.reduce((m, d) => (d.total > 0 ? Math.max(m, ((d.total - d.free) / d.total) * 100) : m), 0);
  const { secret_hash, net_rx_total, net_tx_total, net_ts, chat_token, mobile, ...rest } = a;
  const json = (v, d) => { try { return v ? JSON.parse(v) : d; } catch { return d; } };
  return {
    ...rest,
    core_load: json(a.core_load, null),
    services: json(a.services, []),
    mobile: json(mobile, null),
    autostart: json(a.autostart, null),
    tags: json(a.tags, []),
    custom: json(a.custom, {}),
    device_class: a.device_class || (a.platform === 'android' ? 'phone' : a.platform === 'pfsense' ? 'firewall' : a.platform === 'busybox' ? 'appliance'
      : a.platform === 'linux' || /server/i.test(a.os_name || '') ? 'server' : 'desktop'),
    net_ifaces: a.net_ifaces ? JSON.parse(a.net_ifaces) : null,
    ip_addrs: a.ip_addrs ? JSON.parse(a.ip_addrs) : [],
    disks,
    disk_pct: disks.length ? Math.round(diskMax * 10) / 10 : null,
    online: isPolling(a.id) || (a.last_seen && Date.now() - a.last_seen < onlineWindow(a)),
    maintenance: !!a.maintenance,
    update_pending: a.agent_version && AGENT_VERSIONS[a.platform] && a.agent_version !== AGENT_VERSIONS[a.platform],
    roles: json(a.roles, []).map((r) => ({ ...r, label: PACKS[r.id]?.label || r.id })),
    roles_manual: a.roles_manual != null,
    role_choices: rolesFor(a.platform).map((id) => ({ id, label: PACKS[id].label })),
    privacy_mode: !!a.privacy_mode,
    watch_auto: !!a.watch_auto,
    privacy_by: a.privacy_mode ? a.privacy_by || null : null,
    privacy_at: a.privacy_mode ? a.privacy_at || null : null,
    wsus: !!a.wsus,
  };
}

const AGENT_SELECT = `SELECT a.*, c.name AS client_name, ct.name AS contact_name, ct.email AS contact_email, ct.phone AS contact_phone,
  (SELECT p.hostname FROM agents p WHERE p.id=a.parent_id) AS parent_name,
  (SELECT username FROM users WHERE id=a.added_by) AS added_by_name,
  (SELECT COUNT(*) FROM alerts al WHERE al.agent_id=a.id AND al.status IN ('open','ack')) AS open_alerts
  FROM agents a LEFT JOIN clients c ON c.id=a.client_id LEFT JOIN contacts ct ON ct.id=a.contact_id`;

/**
 * Privacy mode: the device's user blocked remote access from the tray icon. Technicians are refused; admins may
 * still connect (logged, and the user is told in the chat window).
 */
export function privacyGuard(u, a, what) {
  if (!a.privacy_mode) return;
  if (u.role !== 'admin') {
    throw new HttpError(423, `The user of ${a.hostname} turned on privacy mode${a.privacy_by ? ` (${a.privacy_by})` : ''}, which blocks ${what}. An admin can override it.`);
  }
  audit(u.username, 'privacy.override', `${a.hostname}: ${what}`);
  try { privacyNotice(a.id, `An administrator (${u.username}) started ${what} on this computer while privacy mode is on.`); } catch { /* best effort */ }
}

export function loadAgent(id) {
  const a = get(`${AGENT_SELECT} WHERE a.id=?`, id);
  // a device of a customer the user isn't allowed to see doesn't exist for them
  if (!a || !deviceInScope(a)) throw new HttpError(404, 'Device not found');
  return a;
}

// ---------- dashboard ----------

route('GET', '/api/dashboard', (ctx) => {
  const u = need(ctx);
  const now = Date.now();
  const since = now - 86400000;
  const s = getSettings();
  const limited = fleetBlocked(u);
  const seen = visibleIds(u); // null = every device
  const agents = all(`${AGENT_SELECT} WHERE ${agentScopeSql('a')}`).map(presentAgent);
  const online = agents.filter((a) => a.online);
  // the small device summary the dashboard lists use
  const brief = (a, extra = {}) => ({ id: a.id, hostname: a.hostname, platform: a.platform, online: a.online, maintenance: a.maintenance,
    client_name: a.client_name, last_seen: a.last_seen, ...extra });
  const top = (list, key, n = 5) => list.filter((a) => a[key] != null).sort((x, y) => y[key] - x[key]).slice(0, n);
  const count = (list, fn) => list.filter(fn).length;
  const avg = (list, key) => { const v = list.map((a) => a[key]).filter((x) => x != null); return v.length ? v.reduce((p, c) => p + c, 0) / v.length : null; };

  const jobStats = all(`SELECT j.status, COUNT(*) AS n FROM jobs j JOIN agents a ON a.id=j.agent_id WHERE j.created_at>? AND ${agentScopeSql('a')} GROUP BY j.status`, since);
  const alertRows = all(`SELECT al.*, a.hostname FROM alerts al JOIN agents a ON a.id=al.agent_id
                         WHERE al.status IN ('open','ack') AND ${agentScopeSql('a')} ORDER BY (al.severity='critical') DESC, al.updated_at DESC`);

  // latest network rate per device (from the last check-in within 10 minutes)
  const net = all(`SELECT m.agent_id, m.net_rx, m.net_tx FROM metrics m
                   JOIN (SELECT agent_id, MAX(ts) AS ts FROM metrics WHERE ts>? AND net_rx IS NOT NULL GROUP BY agent_id) x
                     ON x.agent_id=m.agent_id AND x.ts=m.ts`, now - 600000);
  const netById = new Map(net.map((r) => [r.agent_id, r]));
  const withNet = agents.filter((a) => netById.has(a.id)).map((a) => ({ ...a, net_total: netById.get(a.id).net_rx + netById.get(a.id).net_tx,
    net_rx: netById.get(a.id).net_rx, net_tx: netById.get(a.id).net_tx }));

  // fleet trend: per hour over 24 h, devices reporting + average CPU / memory
  const trend = all(`SELECT (m.ts/3600000)*3600000 AS ts, COUNT(DISTINCT m.agent_id) AS devices, AVG(m.cpu) AS cpu, AVG(m.mem) AS mem,
                     AVG(m.net_rx+m.net_tx) * COUNT(DISTINCT CASE WHEN m.net_rx IS NOT NULL THEN m.agent_id END) AS net
                     FROM metrics m JOIN agents a ON a.id=m.agent_id WHERE m.ts>? AND ${agentScopeSql('a')} GROUP BY m.ts/3600000 ORDER BY 1`, since);

  // patching
  const scanned = agents.filter((a) => a.updates_checked_at);
  const staleScan = now - Math.max(1, s.update_scan_hours || 24) * 3 * 3600000;

  // clients
  const clients = all(`SELECT id, name FROM clients WHERE ${clientSeenSql('id')} ORDER BY name COLLATE NOCASE`).map((c) => {
    const list = agents.filter((a) => a.client_id === c.id);
    return { id: c.id, name: c.name, devices: list.length, online: count(list, (a) => a.online), alerts: list.reduce((p, a) => p + (a.open_alerts || 0), 0),
      patches: list.reduce((p, a) => p + (a.pending_updates || 0), 0) };
  });
  const unassigned = agents.filter((a) => !a.client_id).length;

  // operating systems
  const osCounts = new Map();
  for (const a of agents) { const k = a.os_name || ({ windows: 'Windows', linux: 'Linux', macos: 'macOS', android: 'Android' }[a.platform] || a.platform); osCounts.set(k, (osCounts.get(k) || 0) + 1); }

  // servers vs workstations (Windows Server editions and Linux hosts count as servers)
  const worst = new Map(all(`SELECT agent_id, MAX(CASE WHEN severity='critical' THEN 2 ELSE 1 END) AS lvl FROM alerts
                              WHERE status IN ('open','ack') GROUP BY agent_id`).map((x) => [x.agent_id, x.lvl]));
  const isServer = (a) => ['linux', 'pfsense', 'busybox'].includes(a.platform) || /server/i.test(a.os_name || '');
  const group = (list) => {
    const failing = count(list, (a) => worst.get(a.id) === 2);
    const warning = count(list, (a) => worst.get(a.id) === 1);
    const days = (a) => (a.boot_time ? (now - a.boot_time) / 86400000 : 0);
    return {
      total: list.length,
      problems: { failing, warning, healthy: list.length - failing - warning },
      status: {
        offline: count(list, (a) => !a.online), reboot: count(list, (a) => a.reboot_required),
        patches: count(list, (a) => a.pending_updates > 0), online: count(list, (a) => a.online),
      },
      uptime: { d30: count(list, (a) => a.online && days(a) > 30), d60: count(list, (a) => a.online && days(a) > 60), d90: count(list, (a) => a.online && days(a) > 90) },
    };
  };
  const servers = group(agents.filter(isServer));
  const workstations = group(agents.filter((a) => !isServer(a)));

  const outdated = agents.filter((a) => a.update_pending);
  const longUp = online.filter((a) => a.boot_time && now - a.boot_time > 30 * 86400000);
  const longOff = agents.filter((a) => !a.online && a.last_seen && now - a.last_seen > 7 * 86400000);

  return {
    generated_at: now,
    totals: {
      devices: agents.length, online: online.length, offline: agents.length - online.length,
      maintenance: count(agents, (a) => a.maintenance), with_alerts: count(agents, (a) => a.open_alerts > 0),
      windows: count(agents, (a) => a.platform === 'windows'), linux: count(agents, (a) => a.platform === 'linux'), macos: count(agents, (a) => a.platform === 'macos'), android: count(agents, (a) => a.platform === 'android'),
      pfsense: count(agents, (a) => a.platform === 'pfsense'), busybox: count(agents, (a) => a.platform === 'busybox'),
      clients: clients.length, unassigned,
      open_alerts: alertRows.length, critical_alerts: count(alertRows, (a) => a.severity === 'critical'),
      users: get('SELECT COUNT(*) AS n FROM users').n, scripts: get('SELECT COUNT(*) AS n FROM scripts').n,
      software_titles: get(`SELECT COUNT(DISTINCT sw.name) AS n FROM software sw JOIN agents a ON a.id=sw.agent_id WHERE ${agentScopeSql('a')}`).n,
    },
    resources: {
      avg_cpu: avg(online, 'cpu_pct'), avg_mem: avg(online, 'mem_pct'), avg_disk: avg(agents, 'disk_pct'),
      high_cpu: count(online, (a) => a.cpu_pct >= s.cpu_threshold), high_mem: count(online, (a) => a.mem_pct >= s.mem_threshold),
      low_disk: count(agents, (a) => a.disk_pct >= s.disk_threshold),
      thresholds: { cpu: s.cpu_threshold, mem: s.mem_threshold, disk: s.disk_threshold },
      top_cpu: top(online, 'cpu_pct').map((a) => brief(a, { value: a.cpu_pct })),
      top_mem: top(online, 'mem_pct').map((a) => brief(a, { value: a.mem_pct })),
      top_disk: top(agents, 'disk_pct').map((a) => brief(a, { value: a.disk_pct })),
    },
    network: {
      total_rx: withNet.reduce((p, a) => p + a.net_rx, 0), total_tx: withNet.reduce((p, a) => p + a.net_tx, 0), reporting: withNet.length,
      top: top(withNet, 'net_total').map((a) => brief(a, { rx: a.net_rx, tx: a.net_tx })),
    },
    patching: {
      scanned: scanned.length, never_scanned: agents.length - scanned.length,
      stale: count(scanned, (a) => a.updates_checked_at < staleScan),
      pending: agents.reduce((p, a) => p + (a.pending_updates || 0), 0),
      security: agents.reduce((p, a) => p + (a.security_updates || 0), 0),
      devices_pending: count(agents, (a) => a.pending_updates > 0), devices_security: count(agents, (a) => a.security_updates > 0),
      up_to_date: count(scanned, (a) => !a.pending_updates), reboot_required: count(agents, (a) => a.reboot_required),
      top: top(agents, 'pending_updates').filter((a) => a.pending_updates > 0)
        .map((a) => brief(a, { pending: a.pending_updates, security: a.security_updates || 0, reboot: !!a.reboot_required })),
    },
    agents: { current: agents.length - outdated.length, outdated: outdated.length, offline: count(agents, (a) => !a.online) },
    servers, workstations,
    // fleet-wide parts (network scans, policies, schedules) aren't shown to users limited to some clients / devices
    net_devices: limited ? [] : all('SELECT type, COUNT(*) AS n, SUM(online) AS online FROM net_devices GROUP BY type'),
    device_classes: ['desktop', 'laptop', 'server', 'vm', 'phone', 'tablet', 'firewall', 'appliance'].map((c) => ({ class: c, n: count(agents, (a) => a.device_class === c), online: count(agents, (a) => a.device_class === c && a.online) }))
      .filter((c) => c.n || !['phone', 'tablet', 'firewall', 'appliance'].includes(c.class)), // these only once there are some
    compliance: limited ? null : (() => {
      const pols = all('SELECT * FROM policies WHERE enabled=1');
      const s = { policies: pols.length, compliant: 0, non_compliant: 0, not_checked: 0 };
      for (const p of pols) { const c = policyCompliance(p); s.compliant += c.compliant; s.non_compliant += c.non_compliant; s.not_checked += c.not_checked; }
      return s;
    })(),
    networks: limited ? 0 : get('SELECT COUNT(*) AS n FROM networks').n,
    problem_devices: count(agents, (a) => worst.has(a.id) || !a.online),
    health: {
      long_uptime: longUp.sort((x, y) => x.boot_time - y.boot_time).slice(0, 6).map((a) => brief(a, { boot_time: a.boot_time })),
      long_uptime_count: longUp.length,
      long_offline: longOff.sort((x, y) => x.last_seen - y.last_seen).slice(0, 6).map((a) => brief(a)),
      long_offline_count: longOff.length,
      recently_offline: agents.filter((a) => !a.online && !a.maintenance).sort((x, y) => y.last_seen - x.last_seen).slice(0, 6).map((a) => brief(a)),
    },
    os: [...osCounts].map(([name, n]) => ({ name, n })).sort((x, y) => y.n - x.n),
    clients: clients.sort((x, y) => (y.alerts - x.alerts) || (y.devices - x.devices)),
    trend,
    jobs_24h: Object.fromEntries(jobStats.map((r) => [r.status, r.n])),
    recent_alerts: alertRows.slice(0, 8),
    recent_jobs: all(`SELECT j.id, j.batch_id, j.name, j.status, j.created_at, j.created_by, a.hostname, j.agent_id
                      FROM jobs j JOIN agents a ON a.id=j.agent_id WHERE ${agentScopeSql('a')} ORDER BY j.created_at DESC LIMIT 8`),
    failed_jobs: all(`SELECT j.id, j.name, j.status, j.created_at, a.hostname FROM jobs j JOIN agents a ON a.id=j.agent_id
                      WHERE j.created_at>? AND j.status IN ('failed','timeout','lost') AND ${agentScopeSql('a')} ORDER BY j.created_at DESC LIMIT 5`, since),
    schedules: limited ? [] : all(`SELECT s.id, s.name, s.interval_minutes, s.last_run, s.enabled, sc.name AS script FROM schedules s
                    JOIN scripts sc ON sc.id=s.script_id WHERE s.enabled=1`)
      .map((x) => ({ ...x, next_run: (x.last_run || 0) + x.interval_minutes * 60000 }))
      .sort((x, y) => x.next_run - y.next_run).slice(0, 6),
    activity: u.role === 'admin' ? all('SELECT ts, username, action, detail FROM audit ORDER BY id DESC LIMIT 8') : null,
  };
});

// ---------- clients & enrollment ----------

route('GET', '/api/clients', (ctx) => {
  need(ctx);
  // users limited to single devices see those devices' clients, counting only the devices they may see
  const rows = all(`SELECT c.*, (SELECT COUNT(*) FROM agents a WHERE a.client_id=c.id AND ${agentScopeSql('a')}) AS device_count
                    FROM clients c WHERE ${clientSeenSql('c.id')} ORDER BY c.name COLLATE NOCASE`);
  const online = all(`SELECT client_id, last_seen, id, platform FROM agents a WHERE ${agentScopeSql('a')}`);
  for (const c of rows) {
    c.online_count = online.filter((a) => a.client_id === c.id && (isPolling(a.id) || Date.now() - a.last_seen < onlineWindow(a))).length;
  }
  return rows;
});

route('POST', '/api/clients', (ctx) => {
  const u = need(ctx, 'tech');
  const name = String(ctx.body.name || '').trim();
  if (!name) throw new HttpError(400, 'Name is required');
  if (get('SELECT id FROM clients WHERE name=?', name)) throw new HttpError(409, 'A client with that name exists');
  const r = run('INSERT INTO clients(name, notes, created_at) VALUES(?,?,?)', name, String(ctx.body.notes || ''), Date.now());
  audit(u.username, 'client.create', name);
  return get('SELECT * FROM clients WHERE id=?', r.lastInsertRowid);
});

route('GET', '/api/clients/:id', (ctx) => {
  need(ctx);
  const c = get('SELECT * FROM clients WHERE id=?', Number(ctx.params.id));
  // whole customer, or only some of its devices (then: just those devices, no enrollment tokens)
  const whole = !!c && inScope(c.id);
  if (!c || (!whole &&!get(`SELECT 1 FROM agents a WHERE a.client_id=? AND ${agentScopeSql('a')}`, c.id))) throw new HttpError(404, 'Client not found');
  c.devices = all(`${AGENT_SELECT} WHERE a.client_id=? AND ${agentScopeSql('a')} ORDER BY a.hostname COLLATE NOCASE`, c.id).map(presentAgent);
  c.limited = !whole;
  // install tokens: techs see their own (devices installed with them count as theirs), all of them when given the whole client
  const acc = userAccess(ctx.user);
  c.tokens = whole && ROLE_RANK[ctx.user.role] >= ROLE_RANK.tech
    ? all('SELECT * FROM enroll_tokens WHERE client_id=? ORDER BY created_at DESC', c.id).filter((t) => !acc || acc.clients.includes(c.id) || t.created_by === ctx.user.id) : [];
  c.server_url = publicUrl(ctx.req);
  c.android_agent = ANDROID_AGENT.available;
  c.contacts = all('SELECT * FROM contacts WHERE client_id=? ORDER BY name COLLATE NOCASE', c.id).map(pubContact);
  return c;
});

route('PUT', '/api/clients/:id', (ctx) => {
  const u = need(ctx, 'tech');
  const c = get('SELECT * FROM clients WHERE id=?', Number(ctx.params.id));
  if (!c || !inScope(c.id)) throw new HttpError(404, 'Client not found');
  const name = String(ctx.body.name ?? c.name).trim();
  if (!name) throw new HttpError(400, 'Name is required');
  run('UPDATE clients SET name=?, notes=? WHERE id=?', name, String(ctx.body.notes ?? c.notes), c.id);
  audit(u.username, 'client.update', name);
  return { ok: true };
});

route('DELETE', '/api/clients/:id', (ctx) => {
  const u = need(ctx, 'admin');
  const c = get('SELECT * FROM clients WHERE id=?', Number(ctx.params.id));
  if (!c || !inScope(c.id)) throw new HttpError(404, 'Client not found');
  // a tech can't pull the client out from under devices they can't see
  if (userAccess(u) && get(`SELECT 1 FROM agents a WHERE a.client_id=? AND NOT ${agentScopeSql('a')}`, c.id)) throw new HttpError(403, 'This client has devices other people added, so only an admin can delete it');
  run('DELETE FROM clients WHERE id=?', c.id);
  audit(u.username, 'client.delete', c.name);
  return { ok: true };
});

route('POST', '/api/clients/:id/tokens', (ctx) => {
  const u = need(ctx, 'tech');
  const c = get('SELECT * FROM clients WHERE id=?', Number(ctx.params.id));
  if (!c || !inScope(c.id)) throw new HttpError(404, 'Client not found');
  const days = clampInt(ctx.body.expires_days, 0, 3650, 30);
  const token = randHex(20);
  run('INSERT INTO enroll_tokens(token, client_id, label, created_at, expires_at, site, created_by) VALUES(?,?,?,?,?,?,?)',
    token, c.id, String(ctx.body.label || '').slice(0, 100), Date.now(), days ? Date.now() + days * 86400000 : null, String(ctx.body.site || '').trim().slice(0, 100) || null, u.id);
  audit(u.username, 'token.create', `${c.name} (${days ? days + 'd' : 'no expiry'})`);
  return get('SELECT * FROM enroll_tokens WHERE token=?', token);
});

route('DELETE', '/api/tokens/:token', (ctx) => {
  const u = need(ctx, 'tech');
  const t = get('SELECT * FROM enroll_tokens WHERE token=?', String(ctx.params.token));
  const acc = userAccess(u);
  if (!t || (acc && !acc.clients.includes(t.client_id) && t.created_by !== u.id)) throw new HttpError(404, 'Token not found');
  run('DELETE FROM enroll_tokens WHERE token=?', t.token);
  audit(u.username, 'token.revoke', ctx.params.token.slice(0, 8) + '…');
  return { ok: true };
});

// ---------- devices ----------

route('GET', '/api/agents', (ctx) => {
  need(ctx);
  return all(`${AGENT_SELECT} WHERE ${agentScopeSql('a')} ORDER BY a.hostname COLLATE NOCASE`).map(presentAgent);
});

route('GET', '/api/agents/:id', (ctx) => {
  need(ctx);
  return { ...presentAgent(loadAgent(ctx.params.id)), latest_version: null };
});

export const cleanTags = (v) => [...new Set((Array.isArray(v) ? v : String(v || '').split(','))
  .map((t) => String(t).trim().slice(0, 40)).filter((t) => t && /^[\w .:+#&/-]+$/.test(t)))].slice(0, 30);
export function customFieldDefs() {
  try { const d = JSON.parse(getSettings().custom_fields || '[]'); return Array.isArray(d) ? d.filter((f) => f && /^[a-z][a-z0-9_]{0,30}$/.test(f.key)) : []; } catch { return []; }
}
function cleanCustom(v) {
  const out = {};
  for (const f of customFieldDefs()) { const x = v?.[f.key]; if (x != null && String(x).trim()) out[f.key] = String(x).trim().slice(0, 300); }
  return out;
}

route('PUT', '/api/agents/:id', (ctx) => {
  const u = need(ctx, 'tech');
  const a = loadAgent(ctx.params.id);
  const b = ctx.body;
  const clientId = b.client_id === undefined ? a.client_id : (b.client_id ? Number(b.client_id) : null);
  if (clientId && !get('SELECT id FROM clients WHERE id=?', clientId)) throw new HttpError(400, 'Unknown client');
  // users limited to some clients / devices: moving a device needs both customers in full; contacts and the device
  // it depends on must be ones they can see
  if (userAccess() && clientId !== a.client_id && (!inScope(a.client_id) || !inScope(clientId))) throw new HttpError(403, 'Moving this device to another client needs access to both clients');
  if (userAccess() && b.contact_id) {
    const ct = get('SELECT client_id FROM contacts WHERE id=?', Number(b.contact_id));
    if (ct && !inScope(ct.client_id) && ct.client_id !== clientId) throw new HttpError(400, 'Unknown contact');
  }
  if (userAccess() && b.parent_id) {
    const p = get('SELECT id, client_id FROM agents WHERE id=?', String(b.parent_id));
    if (p && !deviceInScope(p)) throw new HttpError(400, 'Pick another device it depends on');
  }
  run('UPDATE agents SET client_id=?, notes=?, maintenance=? WHERE id=?', clientId,
    b.notes === undefined ? a.notes : String(b.notes), b.maintenance === undefined ? a.maintenance : (b.maintenance ? 1 : 0), a.id);
  if (b.maintenance) run("UPDATE alerts SET status='resolved', resolved_at=? WHERE agent_id=? AND status IN ('open','ack')", Date.now(), a.id);
  if (b.contact_id !== undefined) {
    const cid = b.contact_id ? Number(b.contact_id) : null;
    if (cid && !get('SELECT id FROM contacts WHERE id=?', cid)) throw new HttpError(400, 'Unknown contact');
    run('UPDATE agents SET contact_id=? WHERE id=?', cid, a.id);
  }
  for (const k of ['warranty_end', 'purchase_date']) {
    if (b[k] === undefined) continue;
    const v = b[k] ? String(b[k]).slice(0, 10) : null;
    if (v && (!/^\d{4}-\d{2}-\d{2}$/.test(v) || !Number.isFinite(Date.parse(v)))) throw new HttpError(400, 'Dates must look like 2027-03-31');
    run(`UPDATE agents SET ${k}=? WHERE id=?`, v, a.id);
  }
  if (b.warranty_note !== undefined) run('UPDATE agents SET warranty_note=? WHERE id=?', String(b.warranty_note || '').slice(0, 300), a.id);
  // maintenance that ends by itself: maintenance_minutes (0/empty = until turned off)
  if (b.maintenance !== undefined) {
    const mins = Number(b.maintenance_minutes) || 0;
    run('UPDATE agents SET maintenance_until=? WHERE id=?', b.maintenance && mins > 0 ? Date.now() + Math.min(mins, 60 * 24 * 90) * 60000 : null, a.id);
  }
  if (b.parent_id !== undefined) {
    const p = b.parent_id ? String(b.parent_id) : null;
    if (p && (p === a.id || !get('SELECT id FROM agents WHERE id=?', p))) throw new HttpError(400, 'Pick another device it depends on');
    run('UPDATE agents SET parent_id=? WHERE id=?', p, a.id);
  }
  if (b.tags !== undefined) run('UPDATE agents SET tags=? WHERE id=?', JSON.stringify(cleanTags(b.tags)), a.id);
  if (b.site !== undefined) run('UPDATE agents SET site=? WHERE id=?', String(b.site || '').trim().slice(0, 100) || null, a.id);
  if (b.custom !== undefined) run('UPDATE agents SET custom=? WHERE id=?', JSON.stringify(cleanCustom(b.custom)), a.id);
  if (b.warranty_end !== undefined) checkWarranty(a.id);
  if (b.patch_override !== undefined) {
    const o = b.patch_override === 'none' ? 'none' : b.patch_override ? String(Number(b.patch_override)) : null;
    if (o && o !== 'none' && !get('SELECT id FROM patch_policies WHERE id=?', Number(o))) throw new HttpError(400, 'Unknown patch policy');
    run('UPDATE agents SET patch_override=? WHERE id=?', o, a.id);
  }
  if (b.watch_services !== undefined) {
    const list = String(b.watch_services || '').split(/[,\s]+/).map((x) => x.trim()).filter(Boolean);
    if (list.some((x) => !/^[\w.@:+$-]{1,100}$/.test(x))) throw new HttpError(400, 'Service names may only contain letters, digits and . _ - @ : + $');
    run('UPDATE agents SET watch_services=? WHERE id=?', list.join(','), a.id);
    // stop alerting for services that are no longer watched
    for (const al of all("SELECT id, type FROM alerts WHERE agent_id=? AND type LIKE 'service:%' AND status IN ('open','ack')", a.id)) {
      const name = al.type.slice(8);
      const s = getSettings();
      const global = String(s[`watch_services_${a.platform}`] || '').toLowerCase().split(/[,\s]+/);
      if (!list.map((x) => x.toLowerCase()).includes(name) && !global.includes(name)) run("UPDATE alerts SET status='resolved', resolved_at=? WHERE id=?", Date.now(), al.id);
    }
  }
  audit(u.username, 'device.update', a.hostname);
  return { ok: true };
});

route('DELETE', '/api/agents/:id', (ctx) => {
  const u = need(ctx, 'admin');
  const a = loadAgent(ctx.params.id);
  if (ctx.query.get('uninstall') === '1') {
    queueJobs({ agents: [a], name: 'Uninstall agent', shell: '_uninstall', body: '', timeout: 60, createdBy: u.username });
    audit(u.username, 'device.uninstall', a.hostname);
    return { ok: true, queued: true };
  }
  run('DELETE FROM agents WHERE id=?', a.id);
  audit(u.username, 'device.delete', a.hostname);
  return { ok: true };
});

route('POST', '/api/agents/:id/remote', (ctx) => {
  const u = need(ctx, 'tech');
  requirePerm(u, 'remote');
  const a = loadAgent(ctx.params.id);
  if (!['windows', 'android'].includes(a.platform)) throw new HttpError(400, 'Remote control is available for Windows and Android devices');
  privacyGuard(u, a, 'a remote control session');
  return createRemoteSession({ id: a.id, hostname: a.hostname, platform: a.platform }, u);
});

route('POST', '/api/agents/:id/inventory', (ctx) => {
  need(ctx, 'tech');
  const a = loadAgent(ctx.params.id);
  run('UPDATE agents SET want_inventory=1 WHERE id=?', a.id);
  return { ok: true };
});

route('GET', '/api/agents/:id/metrics', (ctx) => {
  need(ctx);
  const hours = clampInt(ctx.query.get('hours'), 1, 24 * 30, 24);
  const since = Date.now() - hours * 3600000;
  const rows = all('SELECT ts, cpu, mem, disk, net_rx, net_tx FROM metrics WHERE agent_id=? AND ts>? ORDER BY ts', ctx.params.id, since);
  // downsample to <= 300 points
  const step = Math.ceil(rows.length / 300) || 1;
  if (step === 1) return rows;
  const out = [];
  for (let i = 0; i < rows.length; i += step) {
    const chunk = rows.slice(i, i + step);
    const avg = (k) => { const v = chunk.map((r) => r[k]).filter((x) => x != null); return v.length ? v.reduce((s, x) => s + x, 0) / v.length : null; };
    out.push({ ts: chunk[chunk.length - 1].ts, cpu: avg('cpu'), mem: avg('mem'), disk: avg('disk'), net_rx: avg('net_rx'), net_tx: avg('net_tx') });
  }
  return out;
});

route('GET', '/api/agents/:id/software', (ctx) => {
  need(ctx);
  return all('SELECT name, version, publisher, size, installed_at, location FROM software WHERE agent_id=? ORDER BY name COLLATE NOCASE', loadAgent(ctx.params.id).id);
});

route('GET', '/api/agents/:id/jobs', (ctx) => {
  need(ctx);
  return all(`SELECT id, batch_id, name, shell, status, exit_code, created_by, created_at, sent_at, finished_at
              FROM jobs WHERE agent_id=? ORDER BY created_at DESC LIMIT 100`, loadAgent(ctx.params.id).id);
});

route('GET', '/api/agents/:id/alerts', (ctx) => {
  need(ctx);
  return all('SELECT * FROM alerts WHERE agent_id=? ORDER BY created_at DESC LIMIT 100', loadAgent(ctx.params.id).id);
});

route('GET', '/api/software', (ctx) => {
  need(ctx);
  const q = `%${String(ctx.query.get('q') || '').trim()}%`;
  return all(`SELECT s.name, s.version, s.publisher, a.id AS agent_id, a.hostname, c.name AS client_name
              FROM software s JOIN agents a ON a.id=s.agent_id LEFT JOIN clients c ON c.id=a.client_id
              WHERE s.name LIKE ? AND ${agentScopeSql('a')} ORDER BY s.name COLLATE NOCASE, a.hostname LIMIT 1000`, q);
});

// ---------- jobs ----------

route('POST', '/api/jobs', (ctx) => {
  const u = need(ctx, 'tech');
  requirePerm(u, 'scripts');
  const b = ctx.body;
  const ids = Array.isArray(b.agent_ids) ? b.agent_ids.map(String) : [];
  if (!ids.length) throw new HttpError(400, 'Select at least one device');
  const agents = ids.map((id) => get('SELECT id, hostname, platform, client_id FROM agents WHERE id=?', id)).filter((a) => a && deviceInScope(a));
  if (!agents.length) throw new HttpError(404, 'Device not found');
  let name, shell, body, timeout, scriptId = null, script = null;
  if (b.script_id) {
    script = get('SELECT * FROM scripts WHERE id=?', Number(b.script_id));
    if (!script) throw new HttpError(404, 'Script not found');
    if (script.min_role === 'admin' && !adminLike(u)) throw new HttpError(403, 'Only admins may run this script');
    ({ name, shell, body, timeout } = script);
    scriptId = script.id;
    if (b.timeout) timeout = clampInt(b.timeout, 5, 86400, timeout);
  } else {
    shell = String(b.shell || '');
    body = String(b.body || '');
    if (!SHELLS[shell]) throw new HttpError(400, 'Unknown shell');
    if (!body.trim()) throw new HttpError(400, 'Command is empty');
    name = String(b.name || body.split('\n')[0]).slice(0, 120);
    timeout = clampInt(b.timeout, 5, 86400, 300);
  }
  const job = prepareJob({ shell, body, params: script ? JSON.parse(script.params || '[]') : [], values: b.params || {} });
  // high-impact jobs wait for an admin: scripts marked "needs approval", or more devices than the approval limit
  const limit = getSettings().approval_devices;
  const needsApproval = u.role !== 'admin' && (!!script?.needs_approval || (limit > 0 && agents.length > limit));
  const r = queueJobs({
    agents, name, timeout, scriptId, createdBy: u.username, retries: clampInt(b.retries, 0, 5, 0), status: needsApproval ? 'pending_approval' : 'queued',
    build: (a) => { const x = job.forAgent(a); return { shell, body: x.body, displayBody: x.display, secrets: x.secrets }; },
  });
  audit(u.username, needsApproval ? 'job.request' : 'job.run', `${name} on ${r.created} device(s)${needsApproval ? ' (waiting for approval)' : ''}`);
  if (needsApproval) notifyApprovers(u.username, name, r.created);
  return r;
});

// ---------- job approval (high-impact jobs) ----------
route('GET', '/api/approvals', (ctx) => {
  need(ctx, 'tech');
  return all(`SELECT j.batch_id, j.name, j.created_by, MIN(j.created_at) AS created_at, COUNT(*) AS devices, GROUP_CONCAT(a.hostname, ', ') AS hosts,
              MAX(j.display_body) AS display_body, MAX(j.body) AS body, MAX(j.shell) AS shell
              FROM jobs j JOIN agents a ON a.id=j.agent_id WHERE j.status='pending_approval' AND ${agentScopeSql('a')} GROUP BY j.batch_id ORDER BY created_at`)
    .map((x) => ({ ...x, body: x.display_body ?? x.body, display_body: undefined, hosts: String(x.hosts || '').split(', ').slice(0, 20) }));
});
route('POST', '/api/approvals/:batch/:action', (ctx) => {
  const u = need(ctx, 'admin');
  const { batch, action } = ctx.params;
  const jobs = all("SELECT id, agent_id, name, created_by FROM jobs WHERE batch_id=? AND status='pending_approval'", batch);
  if (!jobs.length) throw new HttpError(404, 'Nothing waiting for approval in this batch');
  // techs approve others' requests, and only for devices they can all see
  if (u.role !== 'admin') {
    const seen = visibleIds(u);
    if (seen && jobs.some((j) => !seen.has(j.agent_id))) throw new HttpError(404, 'Nothing waiting for approval in this batch');
    if (action === 'approve' && jobs[0].created_by === u.username) throw new HttpError(403, 'Someone else has to approve your own request');
  }
  if (action === 'approve') {
    run("UPDATE jobs SET status='queued', approved_by=?, created_at=? WHERE batch_id=? AND status='pending_approval'", u.username, Date.now(), batch);
    for (const j of jobs) wakeAgent(j.agent_id);
  } else if (action === 'reject') {
    run("UPDATE jobs SET status='cancelled', finished_at=?, stderr=?, approved_by=? WHERE batch_id=? AND status='pending_approval'", Date.now(), `Rejected by ${u.username}`, u.username, batch);
  } else throw new HttpError(400, 'Unknown action');
  audit(u.username, `job.${action}`, `${jobs[0].name} on ${jobs.length} device(s), requested by ${jobs[0].created_by}`);
  return { ok: true, jobs: jobs.length };
});
function notifyApprovers(by, name, n) {
  const to = all("SELECT email FROM users WHERE role='admin' AND email IS NOT NULL AND (disabled=0 OR disabled IS NULL)").map((x) => x.email);
  if (to.length) mailQuietly({ to, subject: `Approval needed: "${name}" on ${n} device(s)`, text: `${by} wants to run "${name}" on ${n} device(s). Approve or reject it in HostPilot under Job history → Waiting for approval.\n\n— HostPilot` });
}

/**
 * Script parameters and vault secrets.
 *  params:  [{name, label, default, secret}] — values become variables at the top of the script ($Name in PowerShell, $Name in sh/bash)
 *  {{vault:Entry name}} / {{vault:Entry name.username}} in the script body: the password (or username) of a password-vault entry of
 *  the device's client (or a general one), filled in on the server; the stored script and job history keep the placeholder.
 * Secret values are masked out of the job's output.
 */
function prepareJob({ shell, body, params = [], values = {} }) {
  const list = (Array.isArray(params) ? params : []).filter((p) => /^[A-Za-z_]\w{0,40}$/.test(p.name));
  const vals = list.map((p) => ({ ...p, value: String(values[p.name] ?? p.default ?? '').slice(0, 4000) }));
  for (const p of vals) if (p.required && !p.value) throw new HttpError(400, `Parameter "${p.label || p.name}" is required`);
  const quote = (v) => {
    if (shell === 'powershell') return `'${v.replace(/'/g, "''")}'`;
    if (shell === 'python') return JSON.stringify(v);
    if (shell === 'cmd') return v.replace(/[\r\n]/g, ' ').replace(/([%^&|<>"])/g, '^$1');
    return `'${v.replace(/'/g, "'\\''")}'`;
  };
  const line = (p, v) => (shell === 'powershell' ? `$${p.name} = ${quote(v)}` : shell === 'cmd' ? `set "${p.name}=${quote(v)}"` : `${p.name}=${quote(v)}`);
  const head = (masked) => (vals.length ? `${vals.map((p) => line(p, masked && p.secret && p.value ? '********' : p.value)).join('\n')}\n` : '');
  const vaultRe = /\{\{vault:([^}.]{1,100})(?:\.(username|password|url))?\}\}/g;
  const usesVault = vaultRe.test(body);
  return {
    forAgent(a) {
      const secrets = vals.filter((p) => p.secret && p.value).map((p) => p.value);
      let real = body;
      if (usesVault) {
        real = body.replace(vaultRe, (_, nm, field = 'password') => {
          const c = get(`SELECT * FROM credentials WHERE name=? AND (client_id=? OR client_id IS NULL) ORDER BY client_id IS NULL LIMIT 1`, nm.trim(), a.client_id ?? -1);
          if (!c) throw new HttpError(400, `Password vault: no entry called "${nm.trim()}" for ${a.hostname}`);
          const v = field === 'password' ? vaultOpen(c.secret) : field === 'username' ? c.username || '' : c.url || '';
          if (field === 'password' && v) secrets.push(v);
          return v;
        });
      }
      return { body: head(false) + real, display: vals.length || usesVault ? head(true) + body : null, secrets };
    },
  };
}

route('GET', '/api/jobs', (ctx) => {
  need(ctx);
  const batch = ctx.query.get('batch');
  const limit = clampInt(ctx.query.get('limit'), 1, 1000, 200);
  const where = `WHERE ${agentScopeSql('a')}${batch ? ' AND j.batch_id=?' : ''}`;
  const params = batch ? [batch, limit] : [limit];
  return all(`SELECT j.id, j.batch_id, j.agent_id, j.name, j.shell, j.status, j.exit_code, j.created_by, j.created_at,
              j.sent_at, j.finished_at, a.hostname FROM jobs j JOIN agents a ON a.id=j.agent_id ${where}
              ORDER BY j.created_at DESC LIMIT ?`, ...params);
});

route('GET', '/api/jobs/:id', (ctx) => {
  need(ctx);
  const j = get('SELECT j.*, a.hostname, a.client_id AS a_client FROM jobs j JOIN agents a ON a.id=j.agent_id WHERE j.id=?', ctx.params.id);
  if (!j || !deviceInScope(j.agent_id, j.a_client)) throw new HttpError(404, 'Job not found');
  delete j.secrets;
  if (j.display_body != null) j.body = j.display_body; // never show injected secrets
  delete j.display_body;
  return j;
});

route('POST', '/api/jobs/:id/cancel', (ctx) => {
  const u = need(ctx, 'tech');
  const j = get('SELECT j.agent_id, a.client_id FROM jobs j JOIN agents a ON a.id=j.agent_id WHERE j.id=?', ctx.params.id);
  if (!j || !deviceInScope(j.agent_id, j.client_id)) throw new HttpError(404, 'Job not found');
  const r = run("UPDATE jobs SET status='cancelled', finished_at=? WHERE id=? AND status='queued'", Date.now(), ctx.params.id);
  if (!r.changes) throw new HttpError(409, 'Only queued jobs can be cancelled');
  audit(u.username, 'job.cancel', ctx.params.id);
  return { ok: true };
});

// ---------- scripts ----------

function validateScript(b) {
  const name = String(b.name || '').trim();
  if (!name) throw new HttpError(400, 'Name is required');
  if (!SHELLS[b.shell]) throw new HttpError(400, 'Unknown shell');
  if (!String(b.body || '').trim()) throw new HttpError(400, 'Script body is empty');
  const params = (Array.isArray(b.params) ? b.params : []).slice(0, 20).map((p) => ({
    name: String(p.name || '').trim(), label: String(p.label || p.name || '').trim().slice(0, 80), default: String(p.default ?? '').slice(0, 1000),
    secret: !!p.secret, required: !!p.required,
  })).filter((p) => p.name);
  for (const p of params) if (!/^[A-Za-z_]\w{0,40}$/.test(p.name)) throw new HttpError(400, `Parameter "${p.name}": letters, digits and _ only, starting with a letter`);
  return {
    name, shell: b.shell, body: String(b.body), description: String(b.description || ''),
    category: String(b.category || 'General').trim() || 'General', timeout: clampInt(b.timeout, 5, 86400, 300),
    params: JSON.stringify(params), min_role: b.min_role === 'admin' ? 'admin' : 'tech', needs_approval: b.needs_approval ? 1 : 0,
  };
}
const presentScript = (s) => s && ({ ...s, params: JSON.parse(s.params || '[]'), needs_approval: !!s.needs_approval, min_role: s.min_role || 'tech' });

route('GET', '/api/scripts', (ctx) => {
  need(ctx);
  return all('SELECT * FROM scripts ORDER BY category COLLATE NOCASE, name COLLATE NOCASE').map(presentScript);
});

route('GET', '/api/scripts/:id', (ctx) => {
  need(ctx);
  const s = get('SELECT * FROM scripts WHERE id=?', Number(ctx.params.id));
  if (!s) throw new HttpError(404, 'Script not found');
  return presentScript(s);
});

route('POST', '/api/scripts', (ctx) => {
  const u = need(ctx, 'tech');
  const s = validateScript(ctx.body);
  if (!adminLike(u)) { s.min_role = 'tech'; s.needs_approval = 0; }   // only admins set run restrictions
  const r = run('INSERT INTO scripts(name, description, category, shell, body, timeout, created_by, updated_at, params, min_role, needs_approval) VALUES(?,?,?,?,?,?,?,?,?,?,?)',
    s.name, s.description, s.category, s.shell, s.body, s.timeout, u.username, Date.now(), s.params, s.min_role, s.needs_approval);
  audit(u.username, 'script.create', s.name);
  return presentScript(get('SELECT * FROM scripts WHERE id=?', r.lastInsertRowid));
});

route('PUT', '/api/scripts/:id', (ctx) => {
  const u = need(ctx, 'tech');
  const old = get('SELECT * FROM scripts WHERE id=?', Number(ctx.params.id));
  if (!old) throw new HttpError(404, 'Script not found');
  // admin-only scripts (and their run rules) can only be changed by admins
  if (!adminLike(u) && (old.min_role === 'admin' || old.needs_approval)) throw new HttpError(403, 'Only admins can change this script');
  const s = validateScript(ctx.body);
  if (!adminLike(u)) { s.min_role = old.min_role || 'tech'; s.needs_approval = old.needs_approval || 0; }
  // keep the previous version
  if (old.body !== s.body || old.shell !== s.shell || old.name !== s.name || (old.params || '[]') !== s.params) {
    run('INSERT INTO script_versions(script_id, name, shell, body, params, saved_by, saved_at) VALUES(?,?,?,?,?,?,?)',
      old.id, old.name, old.shell, old.body, old.params || '[]', old.created_by || '', old.updated_at || Date.now());
    run('DELETE FROM script_versions WHERE script_id=? AND id NOT IN (SELECT id FROM script_versions WHERE script_id=? ORDER BY id DESC LIMIT 50)', old.id, old.id);
  }
  run('UPDATE scripts SET name=?, description=?, category=?, shell=?, body=?, timeout=?, updated_at=?, params=?, min_role=?, needs_approval=?, created_by=? WHERE id=?',
    s.name, s.description, s.category, s.shell, s.body, s.timeout, Date.now(), s.params, s.min_role, s.needs_approval, u.username, old.id);
  audit(u.username, 'script.update', s.name);
  return presentScript(get('SELECT * FROM scripts WHERE id=?', old.id));
});

route('GET', '/api/scripts/:id/versions', (ctx) => {
  need(ctx);
  return all('SELECT * FROM script_versions WHERE script_id=? ORDER BY id DESC', Number(ctx.params.id)).map((v) => ({ ...v, params: JSON.parse(v.params || '[]') }));
});

route('DELETE', '/api/scripts/:id', (ctx) => {
  const u = need(ctx, 'tech');
  const s = get('SELECT name, min_role, needs_approval FROM scripts WHERE id=?', Number(ctx.params.id));
  if (!s) throw new HttpError(404, 'Script not found');
  if (!adminLike(u) && (s.min_role === 'admin' || s.needs_approval)) throw new HttpError(403, 'Only admins can delete this script');
  run('DELETE FROM scripts WHERE id=?', Number(ctx.params.id));
  audit(u.username, 'script.delete', s.name);
  return { ok: true };
});

// ---------- schedules (automation) ----------

function validateSchedule(b) {
  const script = get('SELECT id FROM scripts WHERE id=?', Number(b.script_id));
  if (!script) throw new HttpError(400, 'Pick a script');
  if (!['all', 'client', 'agent', 'platform', 'group'].includes(b.target_type)) throw new HttpError(400, 'Bad target');
  if (b.target_type !== 'all' && !b.target_id) throw new HttpError(400, 'Pick a target');
  if (b.target_type === 'agent' && !deviceInScope(String(b.target_id), get('SELECT client_id FROM agents WHERE id=?', String(b.target_id))?.client_id ?? null)) throw new HttpError(400, 'Pick a target');
  return {
    name: String(b.name || '').trim() || 'Scheduled task', script_id: script.id, target_type: b.target_type,
    target_id: b.target_type === 'all' ? null : String(b.target_id),
    interval_minutes: clampInt(b.interval_minutes, 5, 525600, 1440), enabled: b.enabled === false ? 0 : 1,
  };
}

route('GET', '/api/schedules', (ctx) => {
  need(ctx);
  return all(`SELECT s.*, sc.name AS script_name, sc.shell FROM schedules s JOIN scripts sc ON sc.id=s.script_id ORDER BY s.name`);
});

route('POST', '/api/schedules', (ctx) => {
  const u = need(ctx, 'tech');
  requirePerm(u, 'policies');
  const s = validateSchedule(ctx.body);
  run(`INSERT INTO schedules(name, script_id, target_type, target_id, interval_minutes, enabled, created_by)
       VALUES(?,?,?,?,?,?,?)`, s.name, s.script_id, s.target_type, s.target_id, s.interval_minutes, s.enabled, u.username);
  audit(u.username, 'schedule.create', s.name);
  return { ok: true };
});

route('PUT', '/api/schedules/:id', (ctx) => {
  const u = need(ctx, 'tech');
  requirePerm(u, 'policies');
  const s = validateSchedule(ctx.body);
  run('UPDATE schedules SET name=?, script_id=?, target_type=?, target_id=?, interval_minutes=?, enabled=? WHERE id=?',
    s.name, s.script_id, s.target_type, s.target_id, s.interval_minutes, s.enabled, Number(ctx.params.id));
  audit(u.username, 'schedule.update', s.name);
  return { ok: true };
});

route('POST', '/api/schedules/:id/run', (ctx) => {
  requirePerm(need(ctx, 'tech'), 'policies');
  run('UPDATE schedules SET last_run=NULL WHERE id=?', Number(ctx.params.id));
  return { ok: true };
});

route('DELETE', '/api/schedules/:id', (ctx) => {
  const u = need(ctx, 'tech');
  requirePerm(u, 'policies');
  run('DELETE FROM schedules WHERE id=?', Number(ctx.params.id));
  audit(u.username, 'schedule.delete', ctx.params.id);
  return { ok: true };
});

// ---------- alerts ----------

// status: active (open + acknowledged, not snoozed) | snoozed | mine | resolved | all
route('GET', '/api/alerts', (ctx) => {
  const u = need(ctx);
  const status = ctx.query.get('status') || 'active';
  const t = Date.now();
  const cond = {
    active: ["al.status IN ('open','ack') AND (al.snooze_until IS NULL OR al.snooze_until <= ?)", [t]],
    snoozed: ["al.status IN ('open','ack') AND al.snooze_until > ?", [t]],
    mine: ["al.status IN ('open','ack') AND al.assigned_to=?", [u.username]],
    all: ['1=1', []],
  }[status] || ['al.status=?', [status]];
  const days = clampInt(ctx.query.get('days'), 0, 3650, 0);
  const where = [cond[0], agentScopeSql('a')];
  const p = [...cond[1]];
  if (days) { where.push('al.created_at > ?'); p.push(t - days * 86400000); }
  return all(`SELECT al.*, a.hostname, a.site, c.name AS client_name FROM alerts al JOIN agents a ON a.id=al.agent_id
              LEFT JOIN clients c ON c.id=a.client_id WHERE ${where.join(' AND ')} ORDER BY al.updated_at DESC LIMIT ${status === 'all' || status === 'resolved' ? 5000 : 500}`, ...p);
});

route('POST', '/api/alerts/:id/:action', (ctx) => {
  const u = need(ctx, 'tech');
  const { id, action } = ctx.params;
  const al = get('SELECT al.*, a.client_id AS a_client FROM alerts al JOIN agents a ON a.id=al.agent_id WHERE al.id=?', Number(id));
  if (!al || !deviceInScope(al.agent_id, al.a_client)) throw new HttpError(404, 'Alert not found');
  const t = Date.now();
  if (action === 'ack') run("UPDATE alerts SET status='ack', ack_by=?, ack_at=?, updated_at=? WHERE id=? AND status='open'", u.username, t, t, al.id);
  else if (action === 'resolve') run("UPDATE alerts SET status='resolved', resolved_at=?, updated_at=?, resolved_by=? WHERE id=?", t, t, u.username, al.id);
  else if (action === 'assign') {
    const to = String(ctx.body.username || '').trim();
    if (to && !get('SELECT id FROM users WHERE username=?', to)) throw new HttpError(400, 'Unknown user');
    run('UPDATE alerts SET assigned_to=?, updated_at=? WHERE id=?', to || null, t, al.id);
  } else if (action === 'snooze') {
    const mins = clampInt(ctx.body.minutes, 0, 60 * 24 * 30, 60);
    run('UPDATE alerts SET snooze_until=?, updated_at=? WHERE id=?', mins ? t + mins * 60000 : null, t, al.id);
  } else throw new HttpError(400, 'Unknown action');
  audit(u.username, `alert.${action}`, `${id}${ctx.body?.username ? ` → ${ctx.body.username}` : ''}${ctx.body?.minutes ? ` (${ctx.body.minutes} min)` : ''}`);
  return { ok: true };
});

// ---------- alert routing rules (who hears about which alerts) ----------

const cleanRule = (b) => {
  const name = String(b.name || '').trim().slice(0, 100);
  if (!name) throw new HttpError(400, 'Name is required');
  const m = b.match || {};
  const SEV = ['info', 'warning', 'critical'];
  const match = {
    clients: (Array.isArray(m.clients) ? m.clients : []).map(Number).filter(Number.isInteger),
    sites: (Array.isArray(m.sites) ? m.sites : String(m.sites || '').split(',')).map((s) => String(s).trim()).filter(Boolean).slice(0, 50),
    tags: cleanTags(m.tags),
    severities: (Array.isArray(m.severities) ? m.severities : []).filter((s) => SEV.includes(s)),
    types: String(m.types || '').replace(/[^\w:*,\s.-]/g, '').slice(0, 300),
  };
  const webhook = String(b.webhook || '').trim();
  if (webhook && !/^https?:\/\/\S+$/i.test(webhook)) throw new HttpError(400, 'Webhook must be an http(s) URL');
  const assign = String(b.assign_to || '').trim();
  if (assign && !get('SELECT id FROM users WHERE username=?', assign)) throw new HttpError(400, 'Assign to: unknown user');
  return {
    name, enabled: b.enabled === false ? 0 : 1, match: JSON.stringify(match), email: String(b.email || '').slice(0, 500), webhook: webhook.slice(0, 500),
    assign_to: assign || null, ticket: b.ticket ? 1 : 0, escalate_minutes: clampInt(b.escalate_minutes, 0, 10080, 0),
    escalate_email: String(b.escalate_email || '').slice(0, 500), stop: b.stop ? 1 : 0,
  };
};
route('GET', '/api/notify-rules', (ctx) => { need(ctx, 'admin'); return all('SELECT * FROM notify_rules ORDER BY position, id').map((r) => ({ ...r, match: JSON.parse(r.match || '{}') })); });
route('POST', '/api/notify-rules', (ctx) => {
  const u = need(ctx, 'admin');
  const r = cleanRule(ctx.body);
  const pos = (get('SELECT MAX(position) AS p FROM notify_rules').p || 0) + 1;
  const res = run(`INSERT INTO notify_rules(name, enabled, position, match, email, webhook, assign_to, ticket, escalate_minutes, escalate_email, stop, created_at)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`, r.name, r.enabled, pos, r.match, r.email, r.webhook, r.assign_to, r.ticket, r.escalate_minutes, r.escalate_email, r.stop, Date.now());
  audit(u.username, 'notify-rule.create', r.name);
  return { id: Number(res.lastInsertRowid) };
});
route('PUT', '/api/notify-rules/:id', (ctx) => {
  const u = need(ctx, 'admin');
  const r = cleanRule(ctx.body);
  run('UPDATE notify_rules SET name=?, enabled=?, match=?, email=?, webhook=?, assign_to=?, ticket=?, escalate_minutes=?, escalate_email=?, stop=? WHERE id=?',
    r.name, r.enabled, r.match, r.email, r.webhook, r.assign_to, r.ticket, r.escalate_minutes, r.escalate_email, r.stop, Number(ctx.params.id));
  audit(u.username, 'notify-rule.update', r.name);
  return { ok: true };
});
route('DELETE', '/api/notify-rules/:id', (ctx) => {
  const u = need(ctx, 'admin');
  run('DELETE FROM notify_rules WHERE id=?', Number(ctx.params.id));
  audit(u.username, 'notify-rule.delete', ctx.params.id);
  return { ok: true };
});
route('POST', '/api/settings/test-email', async (ctx) => {
  const u = need(ctx, 'admin');
  const to = String(ctx.body.to || '').trim() || get('SELECT email FROM users WHERE id=?', u.id)?.email;
  if (!to) throw new HttpError(400, 'Enter an address to send the test to');
  try { await sendMail({ to, subject: 'HostPilot test email', text: 'This is a test email from HostPilot RMM. Email is set up correctly.\n\n— HostPilot' }); }
  catch (e) { throw new HttpError(502, e.message); }
  return { ok: true };
});

// ---------- settings, users, audit ----------

// passwords and client secrets never leave the server: the console sees "********" and sending that back keeps them
const SECRET_SETTINGS = ['smtp_pass', 'oidc_client_secret', 'ipinfo_token'];
const maskSettings = (s) => Object.fromEntries(Object.entries(s).map(([k, v]) => [k, SECRET_SETTINGS.includes(k) && v ? '********' : v]));
route('GET', '/api/settings', (ctx) => {
  need(ctx, 'admin');
  return { settings: maskSettings(getSettings()), defaults: maskSettings(SETTING_DEFAULTS), agent_versions: AGENT_VERSIONS };
});

route('PUT', '/api/settings', (ctx) => {
  const u = need(ctx, 'admin');
  const b = { ...(ctx.body || {}) };
  for (const k of SECRET_SETTINGS) if (b[k] === '********') delete b[k];
  // single sign-on can create accounts (with a role), so it's part of managing users: admins only
  if (u.role !== 'admin') for (const k of Object.keys(b)) if (k.startsWith('oidc_')) delete b[k];
  if (b.server_url !== undefined) {
    const v = String(b.server_url || '').trim().replace(/\/+$/, '');
    let ok = !v;
    if (v) { try { const u2 = new URL(v); ok = /^https?:$/.test(u2.protocol) && u2.pathname === '/' && !u2.search && !u2.hash && !u2.username; } catch { ok = false; } }
    if (!ok) throw new HttpError(400, 'Server address: enter just the address, e.g. https://rmm.example.com');
    b.server_url = v;
  }
  if (Number(b.move_agents) === 1 && !(b.server_url ?? getSettings().server_url)) {
    throw new HttpError(400, 'Enter the server address first: agents are moved to that address');
  }
  if (b.custom_fields !== undefined) {
    let defs = [];
    try { defs = typeof b.custom_fields === 'string' ? JSON.parse(b.custom_fields || '[]') : b.custom_fields; } catch { throw new HttpError(400, 'Custom fields: invalid list'); }
    const keyOf = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^[^a-z]+|_+$/g, '').slice(0, 31);
    b.custom_fields = JSON.stringify((Array.isArray(defs) ? defs : []).map((f) => ({ key: keyOf(f.key) || keyOf(f.label), label: String(f.label || f.key || '').slice(0, 60) }))
      .filter((f, i, arr) => f.key && f.label && arr.findIndex((x) => x.key === f.key) === i).slice(0, 30));
  }
  // requiring 2FA for everyone: the admin doing it must have it, or they'd lock themselves out of the settings
  if (Number(b.require_2fa) === 1 && !u.api_key && !get('SELECT totp_on FROM users WHERE id=?', u.id)?.totp_on && !get('SELECT sso_subject FROM users WHERE id=?', u.id)?.sso_subject) {
    throw new HttpError(400, 'Set up two-factor sign-in for your own account first (Settings → My account), then require it for everyone');
  }
  saveSettings(b);
  audit(u.username, 'settings.update', Object.keys(b).join(', '));
  return maskSettings(getSettings());
});

// Settings → Server address: which address each device's agent uses, and whether moving them worked
route('GET', '/api/settings/agent-addresses', (ctx) => {
  need(ctx, 'admin');
  const s = getSettings();
  let target = '';
  try { const u = new URL(s.server_url); target = `${u.protocol}//${u.host}`.toLowerCase(); } catch { /* not set */ }
  const groups = new Map();
  for (const a of all(`SELECT id, hostname, platform, last_seen, agent_origin, move_error, move_at, maintenance FROM agents ORDER BY hostname COLLATE NOCASE`)) {
    const key = a.agent_origin || '';
    if (!groups.has(key)) groups.set(key, { origin: key, current: !!target && key === target, devices: [] });
    groups.get(key).devices.push({ id: a.id, hostname: a.hostname, platform: a.platform, online: isOnline(a), last_seen: a.last_seen,
      move_error: a.move_error || null, move_at: a.move_at || null });
  }
  return { target, move_agents: !!s.move_agents, groups: [...groups.values()].sort((x, y) => y.current - x.current || y.devices.length - x.devices.length) };
});

route('POST', '/api/settings/test-webhook', async (ctx) => {
  need(ctx, 'admin');
  const { webhook_url } = getSettings();
  if (!webhook_url) throw new HttpError(400, 'No webhook URL configured');
  const text = 'HostPilot RMM test notification';
  const r = await fetch(webhook_url, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ text, content: text }), signal: AbortSignal.timeout(10000),
  }).catch((e) => ({ ok: false, status: e.message }));
  if (!r.ok) throw new HttpError(502, `Webhook failed: ${r.status}`);
  return { ok: true };
});

route('GET', '/api/users', (ctx) => {
  const u = need(ctx);
  // technicians need the list for "assign to"; only admins see the account details
  if (u.role !== 'admin') return all('SELECT id, username, role FROM users WHERE disabled=0 OR disabled IS NULL ORDER BY username');
  return all('SELECT id, username, role, email, disabled, totp_on, scope, devices, perms, sso_subject, created_at, last_login FROM users ORDER BY username')
    .map((x) => ({ ...x, disabled: !!x.disabled, totp_on: !!x.totp_on, sso: !!x.sso_subject, sso_subject: undefined, scope: JSON.parse(x.scope || '[]'),
      devices: JSON.parse(x.devices || '[]'), perms: JSON.parse(x.perms || '{}') }));
});
route('GET', '/api/permissions', (ctx) => { need(ctx); return PERMS; });

/**
 * scope: [client ids] whole customers; devices: [agent ids] single devices on top (both empty = everything);
 * perms: {remote:false, …} only the ones taken away
 */
function applyAccess(target, b) {
  if (b.scope !== undefined) {
    const ids = (Array.isArray(b.scope) ? b.scope : []).map(Number).filter((n) => Number.isInteger(n) && get('SELECT id FROM clients WHERE id=?', n));
    run('UPDATE users SET scope=? WHERE id=?', ids.length ? JSON.stringify(ids) : null, target.id);
  }
  if (b.devices !== undefined) {
    const ids = [...new Set((Array.isArray(b.devices) ? b.devices : []).map((d) => String(d).toLowerCase()))]
      .filter((d) => /^[0-9a-f-]{36}$/.test(d) && get('SELECT id FROM agents WHERE id=?', d));
    run('UPDATE users SET devices=? WHERE id=?', ids.length ? JSON.stringify(ids) : null, target.id);
  }
  if (b.perms !== undefined) {
    const p = Object.fromEntries(Object.keys(PERMS).filter((k) => b.perms?.[k] === false).map((k) => [k, false]));
    run('UPDATE users SET perms=? WHERE id=?', Object.keys(p).length ? JSON.stringify(p) : null, target.id);
  }
  if (b.email !== undefined) {
    const e = String(b.email || '').trim();
    if (e && !parseAddresses(e).length) throw new HttpError(400, 'That email address looks wrong');
    run('UPDATE users SET email=? WHERE id=?', e || null, target.id);
  }
}
const revokeAccess = (id) => { run('DELETE FROM sessions WHERE user_id=?', id); run('DELETE FROM mobile_devices WHERE user_id=?', id); run('DELETE FROM login_tickets WHERE user_id=?', id); };

route('POST', '/api/users', (ctx) => {
  const u = needOwner(ctx);
  const { username, password, role } = ctx.body;
  if (!/^[\w.@-]{3,64}$/.test(username || '')) throw new HttpError(400, 'Username: 3-64 chars, letters/numbers/._@-');
  if (!password || password.length < 10) throw new HttpError(400, 'Password must be at least 10 characters');
  if (!ROLE_RANK[role]) throw new HttpError(400, 'Bad role');
  if (get('SELECT id FROM users WHERE username=?', username)) throw new HttpError(409, 'Username taken');
  const r = run('INSERT INTO users(username, password_hash, role, created_at) VALUES(?,?,?,?)', username, hashPassword(password), role, Date.now());
  applyAccess({ id: Number(r.lastInsertRowid) }, ctx.body);
  audit(u.username, 'user.create', `${username} (${role})`);
  return { ok: true };
});

route('PUT', '/api/users/:id', (ctx) => {
  const u = needOwner(ctx);
  const target = get('SELECT * FROM users WHERE id=?', Number(ctx.params.id));
  if (!target) throw new HttpError(404, 'User not found');
  const { role, password } = ctx.body;
  if (role) {
    if (!ROLE_RANK[role]) throw new HttpError(400, 'Bad role');
    if (target.role === 'admin' && role !== 'admin' && get("SELECT COUNT(*) AS n FROM users WHERE role='admin'").n <= 1) {
      throw new HttpError(400, 'Cannot demote the last admin');
    }
    run('UPDATE users SET role=? WHERE id=?', role, target.id);
  }
  if (password) {
    if (password.length < 10) throw new HttpError(400, 'Password must be at least 10 characters');
    run('UPDATE users SET password_hash=? WHERE id=?', hashPassword(password), target.id);
    revokeAccess(target.id);
  }
  applyAccess(target, ctx.body);
  const changes = [];
  if (ctx.body.disabled !== undefined) {
    if (target.id === u.id && ctx.body.disabled) throw new HttpError(400, "You can't disable yourself");
    if (ctx.body.disabled && target.role === 'admin' && get("SELECT COUNT(*) AS n FROM users WHERE role='admin' AND (disabled=0 OR disabled IS NULL)").n <= 1) throw new HttpError(400, 'Cannot disable the last admin');
    run('UPDATE users SET disabled=? WHERE id=?', ctx.body.disabled ? 1 : 0, target.id);
    if (ctx.body.disabled) revokeAccess(target.id);   // signed out everywhere now; API keys stop working too
    changes.push(ctx.body.disabled ? 'disabled' : 'enabled');
  }
  if (ctx.body.sign_out) { revokeAccess(target.id); changes.push('signed out everywhere'); }
  if (ctx.body.reset_2fa) { run('UPDATE users SET totp_on=0, totp_secret=NULL WHERE id=?', target.id); changes.push('2FA reset'); }
  if (ctx.body.scope !== undefined || ctx.body.devices !== undefined || ctx.body.perms !== undefined) changes.push('access changed');
  audit(u.username, 'user.update', `${target.username}${changes.length ? ` (${changes.join(', ')})` : ''}`);
  return { ok: true };
});

route('DELETE', '/api/users/:id', (ctx) => {
  const u = needOwner(ctx);
  const target = get('SELECT * FROM users WHERE id=?', Number(ctx.params.id));
  if (!target) throw new HttpError(404, 'User not found');
  if (target.id === u.id) throw new HttpError(400, "You can't delete yourself");
  run('DELETE FROM mobile_devices WHERE user_id=?', target.id);
  run('DELETE FROM users WHERE id=?', target.id);
  audit(u.username, 'user.delete', target.username);
  return { ok: true };
});

// ?q= user/action/detail text, ?action= prefix, ?days=, ?format=csv (everything matching, for export)
route('GET', '/api/audit', (ctx) => {
  needOwner(ctx);
  const where = ['1=1'], p = [];
  const q = String(ctx.query.get('q') || '').trim().slice(0, 100);
  if (q) { where.push('(username LIKE ? OR action LIKE ? OR detail LIKE ?)'); p.push(`%${q}%`, `%${q}%`, `%${q}%`); }
  const action = String(ctx.query.get('action') || '').trim();
  if (action) { where.push('action LIKE ?'); p.push(`${action.replace(/[%_]/g, '')}%`); }
  const days = clampInt(ctx.query.get('days'), 0, 3650, 0);
  if (days) { where.push('ts > ?'); p.push(Date.now() - days * 86400000); }
  const csv = ctx.query.get('format') === 'csv';
  const rows = all(`SELECT * FROM audit WHERE ${where.join(' AND ')} ORDER BY id DESC LIMIT ${csv ? 200000 : 500}`, ...p);
  if (!csv) return rows;
  sendCsv(ctx.res, `hostpilot-audit-${new Date().toISOString().slice(0, 10)}.csv`, ['time', 'user', 'action', 'detail'],
    rows.map((r) => [new Date(r.ts).toISOString(), r.username, r.action, r.detail]));
});

/** CSV download (Excel-friendly: BOM, CRLF, quoted fields, no formula injection). */
export function sendCsv(res, filename, header, rows) {
  const cell = (v) => {
    let s = v == null ? '' : String(v);
    if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
    return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  const body = '﻿' + [header, ...rows].map((r) => r.map(cell).join(',')).join('\r\n') + '\r\n';
  res.writeHead(200, { 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': `attachment; filename="${filename.replace(/[^\w.-]/g, '_')}"`, 'Cache-Control': 'no-store' });
  res.end(body);
}

// ---------- device tasks (files, updates, software, users) ----------

function jobView(id) {
  const j = get(`SELECT id, batch_id, agent_id, name, task, shell, status, exit_code, stdout, stderr, created_at, sent_at, finished_at
                 FROM jobs WHERE id=?`, id);
  return j;
}

const isOnline = (a) => isPolling(a.id) || (a.last_seen && Date.now() - a.last_seen < onlineWindow(a));

async function runTask(u, a, task, args, { wait = true, allowInternal = false } = {}) {
  const def = getTask(task, { allowInternal });
  if (def.wait && wait && !isOnline(a)) throw new HttpError(409, `${a.hostname} is offline`);
  let title = task;
  const r = queueJobs({
    agents: [a], name: task, task, timeout: def.timeout, createdBy: u.username,
    build: (ag) => { const b = buildTask(task, ag.platform, args, { allowInternal }); if (b) title = b.name; return b; },
  });
  if (!r.created) throw new HttpError(400, `This action isn't available on ${{ windows: 'Windows', linux: 'Linux', macos: 'macOS', android: 'Android' }[a.platform] || a.platform}`);
  const jobId = r.jobs[0].id;
  if (!/^(files\.list|users\.list|software\.search)$/.test(task)) audit(u.username, `task.${task}`, `${a.hostname}: ${title}`);
  if (wait && def.wait) await waitForJob(jobId, def.wait * 1000);
  return jobView(jobId);
}

route('POST', '/api/agents/:id/task', async (ctx) => {
  const u = need(ctx, 'tech');
  requirePerm(u, String(ctx.body.task || '').startsWith('files.') ? 'files' : 'scripts');
  const a = loadAgent(ctx.params.id);
  return runTask(u, a, String(ctx.body.task || ''), ctx.body.args || {}, { wait: ctx.body.wait !== false });
});

// Same task on many devices (no waiting) -> batch page
route('POST', '/api/tasks', (ctx) => {
  const u = need(ctx, 'tech');
  requirePerm(u, String(ctx.body.task || '').startsWith('files.') ? 'files' : 'scripts');
  const { task, args = {} } = ctx.body;
  const def = getTask(String(task || ''));
  const ids = Array.isArray(ctx.body.agent_ids) ? ctx.body.agent_ids.map(String) : [];
  const agents = ids.map((id) => get('SELECT id, hostname, platform, client_id FROM agents WHERE id=?', id)).filter((a) => a && deviceInScope(a));
  if (!agents.length) throw new HttpError(400, 'Select at least one device');
  // validate once per platform up front so errors surface instead of silently skipping
  for (const p of new Set(agents.map((a) => a.platform))) buildTask(task, p, args);
  let name = task;
  const r = queueJobs({
    agents, name, task, timeout: def.timeout, createdBy: u.username,
    build: (a) => { const b = buildTask(task, a.platform, args); if (b) name = b.name; return b; },
  });
  audit(u.username, `task.${task}`, `${name} on ${r.created} device(s)`);
  return r;
});

// ---------- files ----------

route('POST', '/api/agents/:id/files/download', async (ctx) => {
  const u = need(ctx, 'tech');
  requirePerm(u, 'files');
  const a = loadAgent(ctx.params.id);
  const p = String(ctx.body.path || '');
  if (!p) throw new HttpError(400, 'Path is required');
  let name = baseName(p).replace(/:$/, '');
  if (ctx.body.is_dir) name += a.platform === 'windows' ? '.zip' : '.tar.gz';
  const t = createTransfer({ agentId: a.id, userId: u.id, direction: 'to-server', name });
  const job = await runTask(u, a, 'files.get', { path: p, url: `/api/transfer/${t.id}?token=${t.token}` }, { wait: false, allowInternal: true });
  return { transfer_id: t.id, job };
});

route('GET', '/api/transfers/:id', (ctx) => {
  const u = need(ctx, 'tech');
  const t = getTransfer(ctx.params.id);
  if (!t || t.userId !== u.id || t.direction !== 'to-server') throw new HttpError(404, 'Transfer not found');
  if (!t.ready) return { ready: false };
  if (ctx.query.get('check') === '1') return { ready: true, size: t.size, name: t.name };
  return sendFile(t, ctx.res, { attachment: true }).then((done) => { if (done) removeTransfer(t); });
});

route('POST', '/api/agents/:id/files/upload', async (ctx) => {
  const u = need(ctx, 'tech');
  requirePerm(u, 'files');
  const a = loadAgent(ctx.params.id);
  const dest = String(ctx.query.get('path') || '');
  if (!dest) throw new HttpError(400, 'Destination path is required');
  const t = createTransfer({ agentId: a.id, userId: u.id, direction: 'to-device', name: baseName(dest) });
  await receiveInto(t, ctx.req);
  const job = await runTask(u, a, 'files.put', { path: dest, url: `/api/transfer/${t.id}?token=${t.token}` }, { wait: false, allowInternal: true });
  setTimeout(() => removeTransfer(t), 3 * 3600 * 1000).unref();
  return { job, size: t.size };
}, { raw: true });

// ---------- send a file to a device (the remote control page's "Send file…"; Windows, Linux, macOS, Android) ----------
// 1) the browser uploads the file (staged for 24 h);
// 2) the device gets a job that downloads it into the destination folder (Android: its Download folder).
const SEND_TTL = 24 * 3600 * 1000;
route('POST', '/api/files/stage', async (ctx) => {
  const u = need(ctx, 'tech');
  requirePerm(u, 'files');
  const name = String(ctx.query.get('name') || '').replace(/[\\/]/g, '_').replace(/[\x00-\x1f]/g, '').trim().slice(0, 200);
  if (!name || name === '.' || name === '..') throw new HttpError(400, 'File name is required');
  const t = createTransfer({ agentId: null, userId: u.id, direction: 'to-device', name, ttl: SEND_TTL });
  await receiveInto(t, ctx.req);
  return { stage_id: t.id, name: t.name, size: t.size };
}, { raw: true });

const folderOk = (s) => !!s && !/[\x00-\x1f]/.test(s) && s.length <= 400;
route('POST', '/api/files/send', (ctx) => {
  const u = need(ctx, 'tech');
  requirePerm(u, 'files');
  const b = ctx.body;
  const t = getTransfer(String(b.stage_id || ''));
  if (!t || t.userId !== u.id || t.direction !== 'to-device' || !t.ready || t.agentId) throw new HttpError(404, 'The uploaded file has expired. Upload it again.');
  const ids = (Array.isArray(b.agent_ids) ? b.agent_ids : []).map(String).slice(0, 5000);
  const agents = ids.map((id) => get('SELECT id, hostname, platform, client_id FROM agents WHERE id=?', id)).filter((a) => a && deviceInScope(a));
  if (!agents.length) throw new HttpError(400, 'Select at least one device');
  const win = String(b.windows_folder || 'C:\\Users\\Public\\Downloads').trim().replace(/[\\/]+$/, '');
  const nix = String(b.posix_folder || '/tmp').trim().replace(/\/+$/, '') || '/';
  if (!folderOk(win) || !/^([a-zA-Z]:|\\\\)/.test(win)) throw new HttpError(400, 'Windows folder: enter a full path like C:\\Users\\Public\\Downloads');
  if (!folderOk(nix) || !nix.startsWith('/')) throw new HttpError(400, 'Linux / macOS folder: enter a full path like /tmp');
  const url = `/api/transfer/${t.id}?token=${t.token}`;
  const r = queueJobs({
    agents, name: `Send file ${t.name}`, task: 'files.put', timeout: 7200, createdBy: u.username,
    build: (a) => {
      if (a.platform === 'android') return { ...buildTask('android.save', 'android', { url, name: t.name }, { allowInternal: true }), task: 'android.save' };
      const dest = a.platform === 'windows' ? `${win}\\${t.name}` : `${nix === '/' ? '' : nix}/${t.name}`;
      const job = buildTask('files.put', a.platform, { path: dest, url, mkdir: b.create_folder !== false }, { allowInternal: true });
      return job && { ...job, name: `Send file ${t.name} to ${a.platform === 'windows' ? win : nix}` };
    },
  });
  t.expiresAt = Math.max(t.expiresAt, Date.now() + SEND_TTL);
  audit(u.username, 'files.send', `${t.name} (${t.size} bytes) to ${r.created} device(s)`);
  return { ...r, name: t.name, size: t.size };
});

// ---------- OS updates / patching ----------

route('GET', '/api/agents/:id/updates', (ctx) => {
  need(ctx);
  const a = loadAgent(ctx.params.id);
  const running = get(`SELECT id, task, status FROM jobs WHERE agent_id=? AND task IN ('updates.scan','updates.install')
                       AND status IN ('queued','running') ORDER BY created_at DESC LIMIT 1`, a.id);
  return {
    checked_at: a.updates_checked_at, reboot_required: !!a.reboot_required, running: running || null,
    updates: all('SELECT uid, kb, title, severity, category, size FROM updates WHERE agent_id=? ORDER BY severity DESC, title', a.id),
  };
});

route('GET', '/api/patching', (ctx) => {
  need(ctx);
  const busy = new Map(all(`SELECT agent_id, task FROM jobs WHERE task IN ('updates.scan','updates.install')
                            AND status IN ('queued','running')`).map((r) => [r.agent_id, r.task]));
  return all(`${AGENT_SELECT} ORDER BY a.hostname COLLATE NOCASE`).map((a) => {
    const p = presentAgent(a);
    return {
      id: p.id, hostname: p.hostname, client_name: p.client_name, platform: p.platform, os_name: p.os_name, online: p.online,
      maintenance: p.maintenance, updates_checked_at: p.updates_checked_at, pending_updates: p.pending_updates,
      security_updates: p.security_updates, reboot_required: !!p.reboot_required, busy: busy.get(p.id) || null,
    };
  });
});

// ---------- forced agent update ----------

function queueAgentUpdate(u, agents) {
  const r = queueJobs({ agents, name: 'Update agent', shell: '_update', body: '', timeout: 300, createdBy: u.username });
  audit(u.username, 'agent.update', agents.length === 1 ? agents[0].hostname : `${r.created} devices`);
  return r;
}

route('POST', '/api/agents/:id/update-agent', (ctx) => {
  const u = need(ctx, 'tech');
  const a = loadAgent(ctx.params.id);
  return queueAgentUpdate(u, [a]);
});

route('POST', '/api/agents/update-agent', (ctx) => {
  const u = need(ctx, 'tech');
  const ids = Array.isArray(ctx.body.agent_ids) ? ctx.body.agent_ids.slice(0, 5000).map(String) : [];
  const agents = ids.map((id) => get('SELECT id, hostname, platform, client_id FROM agents WHERE id=?', id)).filter((a) => a && deviceInScope(a));
  if (!agents.length) throw new HttpError(400, 'No devices selected');
  return queueAgentUpdate(u, agents);
});

// ---------- chat with the signed-in user (Windows tray icon) ----------

route('GET', '/api/agents/:id/chat', async (ctx) => {
  need(ctx, 'tech');
  const a = loadAgent(ctx.params.id);
  const msgs = await techRead(a.id, clampInt(ctx.query.get('after'), 0, 1e12, 0), clampInt(ctx.query.get('wait'), 0, 25, 0), ctx.res);
  return { messages: msgs, supported: ['windows', 'linux'].includes(a.platform), tray: !!getSettings().tray_icon, logged_user: a.logged_user };
});
route('POST', '/api/agents/:id/chat', (ctx) => {
  const u = need(ctx, 'tech');
  const a = loadAgent(ctx.params.id);
  if (!['windows', 'linux'].includes(a.platform)) throw new HttpError(400, 'Chat needs the HostPilot tray icon (Windows or a Linux desktop)');
  const m = techSend(a, u, ctx.body.body);
  audit(u.username, 'chat.send', a.hostname);
  return m;
});
route('GET', '/api/chat/conversations', (ctx) => { need(ctx, 'tech'); return conversations(); });
route('GET', '/api/chat/unread', (ctx) => { need(ctx); return unreadSummary(); });

// ---------- policies (configuration baselines) ----------

function policyCompliance(p) {
  const seen = visibleIds(); // techs: their devices only
  const targets = policyTargets(p).filter((a) => !seen || seen.has(a.id));
  const ids = new Set(targets.map((a) => a.id));
  const rows = all('SELECT agent_id, status, checked_at FROM policy_results WHERE policy_id=?', p.id).filter((r) => ids.has(r.agent_id));
  const per = new Map();
  for (const r of rows) {
    const s = per.get(r.agent_id) || { bad: false, fixed: false, at: 0 };
    if (r.status === 'fail' || r.status === 'error') s.bad = true;
    if (r.status === 'fixed') s.fixed = true;
    s.at = Math.max(s.at, r.checked_at);
    per.set(r.agent_id, s);
  }
  const compliant = [...per.values()].filter((s) => !s.bad).length;
  return { targets: targets.length, checked: per.size, compliant, non_compliant: per.size - compliant, not_checked: targets.length - per.size,
    fixed: [...per.values()].filter((s) => s.fixed).length };
}
const presentPolicy = (p) => ({ ...p, enabled: !!p.enabled, enforce: !!p.enforce, target: hideTarget(JSON.parse(p.target)), rules: JSON.parse(p.rules) });
const loadPolicy = (id) => { const p = get('SELECT * FROM policies WHERE id=?', Number(id)); if (!p) throw new HttpError(404, 'Policy not found'); return p; };

route('GET', '/api/policy-rules', (ctx) => { need(ctx); return ruleCatalog(); });

route('GET', '/api/policies', (ctx) => {
  need(ctx);
  return all('SELECT * FROM policies ORDER BY name COLLATE NOCASE').map((p) => ({ ...presentPolicy(p), compliance: policyCompliance(p) }));
});

route('GET', '/api/policies/:id', (ctx) => {
  need(ctx);
  const p = loadPolicy(ctx.params.id);
  const seen = visibleIds();
  const targets = policyTargets(p).filter((a) => !seen || seen.has(a.id));
  const names = new Map(all('SELECT id, hostname, platform, last_seen, device_class FROM agents').map((a) => [a.id, a]));
  const results = all('SELECT agent_id, rule_key, status, detail, checked_at FROM policy_results WHERE policy_id=?', p.id);
  return {
    ...presentPolicy(p), compliance: policyCompliance(p),
    devices: targets.map((a) => ({ ...names.get(a.id), id: a.id, results: results.filter((r) => r.agent_id === a.id) })),
  };
});

route('POST', '/api/policies', (ctx) => {
  const u = need(ctx, 'admin');
  const v = cleanPolicy(ctx.body);
  const t = Date.now();
  const r = run(`INSERT INTO policies(name, description, enabled, enforce, interval_hours, target, rules, created_by, created_at, updated_at)
                 VALUES(?,?,?,?,?,?,?,?,?,?)`, v.name, v.description, v.enabled, v.enforce, v.interval_hours, JSON.stringify(v.target), JSON.stringify(v.rules), u.username, t, t);
  const p = loadPolicy(r.lastInsertRowid);
  audit(u.username, 'policy.create', `${p.name}${v.enforce ? ' (enforced)' : ''}`);
  if (v.enabled && ctx.body.run_now !== false) runPolicy(p, u.username);
  return presentPolicy(p);
});

route('PUT', '/api/policies/:id', (ctx) => {
  const u = need(ctx, 'admin');
  const old = loadPolicy(ctx.params.id);
  const v = cleanPolicy(ctx.body);
  v.target = keepTarget(v.target, JSON.parse(old.target));
  run(`UPDATE policies SET name=?, description=?, enabled=?, enforce=?, interval_hours=?, target=?, rules=?, updated_at=? WHERE id=?`,
    v.name, v.description, v.enabled, v.enforce, v.interval_hours, JSON.stringify(v.target), JSON.stringify(v.rules), Date.now(), old.id);
  // results for rules that no longer exist would be misleading
  const keys = new Set(v.rules.map((r) => r.key));
  for (const r of all('SELECT DISTINCT rule_key FROM policy_results WHERE policy_id=?', old.id)) if (!keys.has(r.rule_key)) run('DELETE FROM policy_results WHERE policy_id=? AND rule_key=?', old.id, r.rule_key);
  audit(u.username, 'policy.update', `${v.name}${v.enforce ? ' (enforced)' : ''}`);
  const p = loadPolicy(old.id);
  if (v.enabled && ctx.body.run_now) runPolicy(p, u.username);
  return presentPolicy(p);
});

route('DELETE', '/api/policies/:id', (ctx) => {
  const u = need(ctx, 'admin');
  const p = loadPolicy(ctx.params.id);
  run('DELETE FROM policies WHERE id=?', p.id);
  audit(u.username, 'policy.delete', p.name);
  return { ok: true };
});

route('POST', '/api/policies/:id/run', (ctx) => {
  const u = need(ctx, 'tech');
  requirePerm(u, 'scripts');
  const p = loadPolicy(ctx.params.id);
  // a tech's "run now" only reaches the devices they can see
  const seen = visibleIds(u);
  let only = ctx.body.agent_id ? [String(ctx.body.agent_id)] : null;
  if (seen) only = (only || [...seen]).filter((id) => seen.has(id));
  const r = runPolicy(p, u.username, only);
  audit(u.username, 'policy.run', `${p.name} on ${r.created} device(s)`);
  return r;
});

route('GET', '/api/agents/:id/compliance', (ctx) => {
  need(ctx);
  const a = loadAgent(ctx.params.id);
  return all('SELECT * FROM policies ORDER BY name COLLATE NOCASE').filter((p) => policyTargets(p).some((x) => x.id === a.id)).map((p) => ({
    ...presentPolicy(p), results: all('SELECT rule_key, status, detail, checked_at FROM policy_results WHERE policy_id=? AND agent_id=?', p.id, a.id),
  }));
});

// ---------- network discovery & topology ----------

export function queueNetworkScan(n, createdBy) {
  const a = get('SELECT id, hostname, platform FROM agents WHERE id=?', n.probe_agent_id);
  if (!a) throw new HttpError(400, 'The probe device for this network no longer exists. Edit the network and pick another one.');
  const r = queueJobs({
    agents: [a], name: `Network discovery ${n.subnet}`, task: 'net.scan', timeout: 900, createdBy,
    build: (ag) => buildTask('net.scan', ag.platform, { subnet: n.subnet, community: n.community || '' }, { allowInternal: true }),
  });
  if (!r.created) throw new HttpError(400, 'This device cannot run network discovery');
  run('UPDATE networks SET last_job_id=?, scan_error=NULL WHERE id=?', r.jobs[0].id, n.id);
  return r.jobs[0];
}

function networkSummary(n) {
  const counts = all('SELECT type, COUNT(*) AS c, SUM(online) AS up FROM net_devices WHERE network_id=? GROUP BY type', n.id);
  const job = n.last_job_id ? get('SELECT id, status, created_at, finished_at FROM jobs WHERE id=?', n.last_job_id) : null;
  const probe = n.probe_agent_id ? get('SELECT id, hostname, platform, last_seen FROM agents WHERE id=?', n.probe_agent_id) : null;
  return {
    ...n, community_set: !!n.community, community: undefined, hops: n.hops ? JSON.parse(n.hops) : [],
    probe, job, scanning: !!job && ['queued', 'running'].includes(job.status),
    client_name: n.client_id ? get('SELECT name FROM clients WHERE id=?', n.client_id)?.name : null,
    total: counts.reduce((s, c) => s + c.c, 0), online: counts.reduce((s, c) => s + (c.up || 0), 0),
    by_type: Object.fromEntries(counts.map((c) => [c.type, c.c])),
  };
}

function networkArgs(b, partial) {
  const out = {};
  if (!partial || b.name !== undefined) { out.name = String(b.name || '').trim().slice(0, 100); if (!out.name) throw new HttpError(400, 'Name is required'); }
  if (!partial || b.subnet !== undefined) out.subnet = normalizeCidr(b.subnet);
  if (!partial || b.probe_agent_id !== undefined) {
    const a = get('SELECT id, client_id FROM agents WHERE id=?', String(b.probe_agent_id || ''));
    if (!a || !deviceInScope(a)) throw new HttpError(400, 'Pick a probe device');
    out.probe_agent_id = a.id;
  }
  if (b.client_id !== undefined) out.client_id = b.client_id ? Number(b.client_id) : null;
  if (b.community !== undefined) {
    out.community = String(b.community || '').trim();
    if (out.community && !/^[\w.@#$%^&*!+=-]{1,32}$/.test(out.community)) throw new HttpError(400, 'Invalid SNMP community');
  }
  if (b.scan_hours !== undefined) out.scan_hours = clampInt(b.scan_hours, 0, 24 * 30, 24);
  return out;
}

route('GET', '/api/networks', (ctx) => { need(ctx); return all('SELECT * FROM networks ORDER BY name COLLATE NOCASE').map(networkSummary); });

route('POST', '/api/networks', (ctx) => {
  const u = need(ctx, 'tech');
  const v = networkArgs(ctx.body, false);
  const r = run(`INSERT INTO networks(name, client_id, probe_agent_id, subnet, community, scan_hours, created_at) VALUES(?,?,?,?,?,?,?)`,
    v.name, v.client_id ?? null, v.probe_agent_id, v.subnet, v.community ?? 'public', v.scan_hours ?? 24, Date.now());
  const n = get('SELECT * FROM networks WHERE id=?', r.lastInsertRowid);
  audit(u.username, 'network.create', `${n.name} ${n.subnet}`);
  if (ctx.body.scan_now !== false) queueNetworkScan(n, u.username);
  return networkSummary(get('SELECT * FROM networks WHERE id=?', n.id));
});

const loadNetwork = (id) => { const n = get('SELECT * FROM networks WHERE id=?', Number(id)); if (!n) throw new HttpError(404, 'Network not found'); return n; };

route('GET', '/api/networks/:id', (ctx) => {
  need(ctx);
  const n = loadNetwork(ctx.params.id);
  return { ...networkSummary(n), devices: all('SELECT * FROM net_devices WHERE network_id=? ORDER BY online DESC, ip', n.id).map(presentNetDevice) };
});

route('PUT', '/api/networks/:id', (ctx) => {
  const u = need(ctx, 'tech');
  const n = loadNetwork(ctx.params.id);
  const v = networkArgs(ctx.body, true);
  const keys = Object.keys(v);
  if (keys.length) run(`UPDATE networks SET ${keys.map((k) => `${k}=?`).join(', ')} WHERE id=?`, ...keys.map((k) => v[k]), n.id);
  if (v.subnet && v.subnet !== n.subnet) run('DELETE FROM net_devices WHERE network_id=?', n.id);
  audit(u.username, 'network.update', n.name);
  return networkSummary(loadNetwork(n.id));
});

route('DELETE', '/api/networks/:id', (ctx) => {
  const u = need(ctx, 'tech');
  const n = loadNetwork(ctx.params.id);
  run('DELETE FROM networks WHERE id=?', n.id);
  audit(u.username, 'network.delete', n.name);
  return { ok: true };
});

route('POST', '/api/networks/:id/scan', (ctx) => {
  const u = need(ctx, 'tech');
  const n = loadNetwork(ctx.params.id);
  const s = networkSummary(n);
  if (s.scanning) throw new HttpError(409, 'A scan is already running');
  const job = queueNetworkScan(n, u.username);
  audit(u.username, 'network.scan', `${n.name} ${n.subnet}`);
  return { job };
});

route('PUT', '/api/net-devices/:id', (ctx) => {
  need(ctx, 'tech');
  const d = get('SELECT * FROM net_devices WHERE id=?', Number(ctx.params.id));
  if (!d) throw new HttpError(404, 'Device not found');
  if (ctx.body.name !== undefined) run('UPDATE net_devices SET name=? WHERE id=?', String(ctx.body.name || '').trim().slice(0, 100) || null, d.id);
  if (ctx.body.type !== undefined) {
    if (ctx.body.type === 'auto') run('UPDATE net_devices SET type_manual=0 WHERE id=?', d.id);
    else if (NET_TYPES.includes(ctx.body.type)) run("UPDATE net_devices SET type=?, type_manual=1, reason='Set manually' WHERE id=?", ctx.body.type, d.id);
    else throw new HttpError(400, 'Unknown device type');
  }
  // watch: alert when it stops answering the network scans
  if (ctx.body.watch !== undefined) run('UPDATE net_devices SET watch=? WHERE id=?', ctx.body.watch ? 1 : 0, d.id);
  return presentNetDevice(get('SELECT * FROM net_devices WHERE id=?', d.id));
});

route('DELETE', '/api/net-devices/:id', (ctx) => {
  need(ctx, 'tech');
  run('DELETE FROM net_devices WHERE id=?', Number(ctx.params.id));
  return { ok: true };
});

// ---------- Wake-on-LAN ----------


route('POST', '/api/agents/:id/wake', async (ctx) => {
  const u = need(ctx, 'tech');
  const a = loadAgent(ctx.params.id);
  const t = agentWakeTarget(a);
  if (!t.macs.length) throw new HttpError(400, `HostPilot doesn't know ${a.hostname}'s network adapter MAC address yet. It's recorded the next time the agent checks in.`);
  return wakeOnLan({ ...t, clientId: a.client_id, exclude: a.id, label: a.hostname, user: u });
});

route('POST', '/api/net-devices/:id/wake', async (ctx) => {
  const u = need(ctx, 'tech');
  const d = get('SELECT * FROM net_devices WHERE id=?', Number(ctx.params.id));
  if (!d) throw new HttpError(404, 'Device not found');
  const mac = normMac(d.mac);
  if (!mac) throw new HttpError(400, 'This device has no known MAC address');
  const n = loadNetwork(d.network_id);
  return wakeOnLan({
    macs: [mac], ips: isPrivateV4(d.ip) ? [d.ip] : [], subnets: [n.subnet], prefer: n.probe_agent_id, clientId: n.client_id,
    exclude: d.agent_id, label: d.name || d.hostname || d.ip || mac, user: u,
  });
});

// subnets a device is on (from its IPs), to prefill "Add network"
route('GET', '/api/agents/:id/subnets', (ctx) => {
  need(ctx);
  const a = loadAgent(ctx.params.id);
  return (a.ip_addrs ? JSON.parse(a.ip_addrs) : []).filter((ip) => /^(10\.|172\.(1[6-9]|2\d|3[01])\.|192\.168\.|100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.)/.test(ip))
    .map((ip) => `${ip.split('.').slice(0, 3).join('.')}.0/24`).filter((v, i, arr) => arr.indexOf(v) === i);
});

// ---------- live performance (1-minute chart) ----------

route('POST', '/api/agents/:id/live', (ctx) => {
  const u = need(ctx);
  const a = loadAgent(ctx.params.id);
  if (!isOnline(a)) throw new HttpError(409, `${a.hostname} is offline`);
  return startLive({ id: a.id, hostname: a.hostname, platform: a.platform }, u);
});

route('GET', '/api/agents/:id/live', (ctx) => { need(ctx); return readLive(ctx.params.id); });
// Network tab: per-interface live rates; ?since=<ms> returns only newer samples
route('GET', '/api/agents/:id/live/net', (ctx) => { need(ctx); return readLiveNet(ctx.params.id, ctx.query.get('since')); });

// ---------- smart watch (Android) ----------
// PUT /api/agents/:id/watch {auto}: send the phone's status to its paired watch whenever it changes (it's picked up
// with the next check-in)
route('PUT', '/api/agents/:id/watch', (ctx) => {
  const u = need(ctx, 'tech');
  const a = loadAgent(ctx.params.id);
  if (a.platform !== 'android') throw new HttpError(400, 'Only Android phones send their status to a watch');
  const on = ctx.body?.auto === true;
  run('UPDATE agents SET watch_auto=? WHERE id=?', on ? 1 : 0, a.id);
  audit(u.username, 'watch.auto', `${a.hostname}: ${on ? 'on' : 'off'}`);
  return { ok: true, auto: on };
});

// ---------- live location (map) ----------
// GET /api/agents/:id/gps?since=<ms>&live=1 — the track since `since`; live=1 (the map is open) keeps the device
// reporting its position every gps_interval seconds (Android app, Windows location service)
route('GET', '/api/agents/:id/gps', (ctx) => {
  const u = need(ctx, 'tech');
  const a = loadAgent(ctx.params.id);
  const live = ctx.query.get('live') === '1';
  if (live && a.privacy_mode && !gpsTracking(a.id)) privacyGuard(u, a, 'live location tracking');
  return readTrack(a, u.username, { since: ctx.query.get('since'), live });
});
// ---------- terminal (Linux) ----------

route('POST', '/api/agents/:id/terminal', (ctx) => {
  const u = need(ctx, 'tech');
  requirePerm(u, 'terminal');
  const a = loadAgent(ctx.params.id);
  const shell = a.platform === 'windows' ? (ctx.body.shell === 'cmd' ? 'cmd' : 'powershell') : 'bash';
  privacyGuard(u, a, 'a terminal session');
  return createTerminalSession({ id: a.id, hostname: a.hostname, platform: a.platform }, u, shell);
});

// ---------- user preferences: favorites, device list columns, theme ----------

const THEMES = ['auto', 'light', 'dark'];
function readPrefs(userId) {
  let p = {};
  try { p = JSON.parse(get('SELECT prefs FROM users WHERE id=?', userId)?.prefs || '{}') || {}; } catch { p = {}; }
  return { favorites: Array.isArray(p.favorites) ? p.favorites : [], columns: Array.isArray(p.columns) ? p.columns : null,
    theme: THEMES.includes(p.theme) ? p.theme : 'auto', show_ids: !!p.show_ids };
}
route('GET', '/api/me/prefs', (ctx) => readPrefs(need(ctx).id));
route('PUT', '/api/me/prefs', (ctx) => {
  const u = need(ctx);
  const b = ctx.body, cur = readPrefs(u.id);
  if (b.favorites !== undefined) {
    if (!Array.isArray(b.favorites)) throw new HttpError(400, 'Bad favorites');
    cur.favorites = b.favorites.slice(0, 40).map((f) => ({ href: String(f?.href || ''), label: String(f?.label || '').slice(0, 80) }))
      .filter((f) => /^#\/[\w/.-]{0,200}$/.test(f.href) && f.label);
  }
  if (b.columns !== undefined) cur.columns = b.columns === null ? null : (Array.isArray(b.columns) ? b.columns : []).map(String).filter((c) => /^[a-z_]{1,30}$/.test(c)).slice(0, 40);
  if (b.theme !== undefined) cur.theme = THEMES.includes(b.theme) ? b.theme : 'auto';
  if (b.show_ids !== undefined) cur.show_ids = !!b.show_ids;
  run('UPDATE users SET prefs=? WHERE id=?', JSON.stringify(cur), u.id);
  return cur;
});

// ---------- notification bell: jobs you started that finished ----------

route('GET', '/api/me/notifications', (ctx) => {
  const u = need(ctx);
  const since = clampInt(ctx.query.get('since'), 0, Number.MAX_SAFE_INTEGER, Date.now() - 86400000);
  const items = all(`SELECT j.id, j.name, j.status, j.finished_at, j.agent_id, a.hostname FROM jobs j JOIN agents a ON a.id=j.agent_id
                     WHERE j.created_by=? AND j.finished_at > ? AND j.status NOT IN ('queued','running')
                       AND COALESCE(j.task,'') NOT IN ('metrics.live','netconn.watch','gps.watch','terminal.open','files.list','users.list','software.search','proc.list','svc.list','reg.list','fw.list')
                       AND j.shell!='_remote' ORDER BY j.finished_at DESC LIMIT 30`, u.username, since);
  return { now: Date.now(), items };
});

// ---------- global search (devices by name / ID / IP / serial / user, clients, scripts, contacts) ----------

route('GET', '/api/search', (ctx) => {
  need(ctx);
  const q = String(ctx.query.get('q') || '').trim().toLowerCase().slice(0, 100);
  if (!q) return { devices: [], clients: [], scripts: [], contacts: [] };
  const like = `%${q.replace(/[%_]/g, '')}%`;
  const devices = all(`${AGENT_SELECT} WHERE ${agentScopeSql('a')} AND (lower(a.hostname) LIKE ? OR lower(a.id) LIKE ? OR a.ip_addrs LIKE ? OR lower(COALESCE(a.serial,'')) LIKE ?
                         OR lower(COALESCE(a.logged_user,'')) LIKE ? OR lower(COALESCE(a.public_ip,'')) LIKE ? OR lower(COALESCE(a.model,'')) LIKE ?)
                       ORDER BY (lower(a.hostname)=?) DESC, a.hostname COLLATE NOCASE LIMIT 12`, like, like, like, like, like, like, like, q)
    .map((a) => { const p = presentAgent(a); return { id: p.id, hostname: p.hostname, client_name: p.client_name, platform: p.platform, online: p.online, ip: p.ip_addrs[0] || '', logged_user: p.logged_user }; });
  return {
    devices,
    clients: all(`SELECT id, name FROM clients WHERE lower(name) LIKE ? AND ${clientSeenSql('id')} ORDER BY name LIMIT 6`, like),
    scripts: all('SELECT id, name, category, shell FROM scripts WHERE lower(name) LIKE ? OR lower(description) LIKE ? ORDER BY name LIMIT 8', like, like),
    contacts: all(`SELECT ct.id, ct.name, ct.email, ct.client_id, c.name AS client_name FROM contacts ct LEFT JOIN clients c ON c.id=ct.client_id
                   WHERE (lower(ct.name) LIKE ? OR lower(COALESCE(ct.email,'')) LIKE ?) AND ${clientSeenSql('ct.client_id')} ORDER BY ct.name LIMIT 6`, like, like),
  };
});

// ---------- contacts (people at a client; a device can be assigned to one) ----------

/** contacts as the console sees them: never the portal password hash */
export const pubContact = ({ portal_hash, ...c }) => ({ ...c, portal: !!portal_hash, portal_all: !!c.portal_all });
function cleanContact(b) {
  const name = String(b.name || '').trim().slice(0, 100);
  if (!name) throw new HttpError(400, 'Name is required');
  const email = String(b.email || '').trim().slice(0, 200);
  if (email && !/^[^\s@]+@[^\s@]+$/.test(email)) throw new HttpError(400, 'That email address looks wrong');
  return { name, email, phone: String(b.phone || '').trim().slice(0, 50), title: String(b.title || '').trim().slice(0, 100), notes: String(b.notes || '').slice(0, 2000) };
}
route('GET', '/api/contacts', (ctx) => {
  need(ctx);
  const cid = ctx.query.get('client_id');
  return all(`SELECT ct.*, c.name AS client_name, (SELECT COUNT(*) FROM agents a WHERE a.contact_id=ct.id AND ${agentScopeSql('a')}) AS devices FROM contacts ct
              LEFT JOIN clients c ON c.id=ct.client_id WHERE ${clientSeenSql('ct.client_id')} ${cid ? 'AND ct.client_id=?' : ''} ORDER BY ct.name COLLATE NOCASE`, ...(cid ? [Number(cid)] : [])).map(pubContact);
});
route('POST', '/api/contacts', (ctx) => {
  const u = need(ctx, 'tech');
  const v = cleanContact(ctx.body);
  const clientId = Number(ctx.body.client_id);
  if (!get('SELECT id FROM clients WHERE id=?', clientId) || !inScope(clientId)) throw new HttpError(400, 'Pick a client');
  const r = run('INSERT INTO contacts(client_id, name, email, phone, title, notes, created_at) VALUES(?,?,?,?,?,?,?)', clientId, v.name, v.email, v.phone, v.title, v.notes, Date.now());
  audit(u.username, 'contact.create', v.name);
  return pubContact(get('SELECT * FROM contacts WHERE id=?', r.lastInsertRowid));
});
route('PUT', '/api/contacts/:id', (ctx) => {
  const u = need(ctx, 'tech');
  const c = get('SELECT * FROM contacts WHERE id=?', Number(ctx.params.id));
  if (!c || !inScope(c.client_id)) throw new HttpError(404, 'Contact not found');   // changing contacts: whole customers only
  const v = cleanContact({ ...c, ...ctx.body });
  run('UPDATE contacts SET name=?, email=?, phone=?, title=?, notes=? WHERE id=?', v.name, v.email, v.phone, v.title, v.notes, c.id);
  audit(u.username, 'contact.update', v.name);
  return pubContact(get('SELECT * FROM contacts WHERE id=?', c.id));
});
route('DELETE', '/api/contacts/:id', (ctx) => {
  const u = need(ctx, 'tech');
  const c = get('SELECT * FROM contacts WHERE id=?', Number(ctx.params.id));
  if (!c || !inScope(c.client_id)) throw new HttpError(404, 'Contact not found');
  run('UPDATE agents SET contact_id=NULL WHERE contact_id=?', c.id);
  run('DELETE FROM contacts WHERE id=?', c.id);
  audit(u.username, 'contact.delete', c.name);
  return { ok: true };
});

// ---------- device history ----------

route('GET', '/api/agents/:id/history', (ctx) => {
  need(ctx);
  const a = loadAgent(ctx.params.id);
  const kinds = ctx.query.get('kinds') ? String(ctx.query.get('kinds')).split(',') : null;
  return deviceHistory(a, { before: clampInt(ctx.query.get('before'), 0, Number.MAX_SAFE_INTEGER, Date.now() + 1), limit: 300, kinds });
});

// ---------- screenshots ----------

route('POST', '/api/agents/:id/screenshot', async (ctx) => {
  const u = need(ctx, 'tech');
  requirePerm(u, 'remote');
  const a = loadAgent(ctx.params.id);
  if (a.platform !== 'windows') throw new HttpError(400, 'Screenshots are available on Windows devices');
  if (!isOnline(a)) throw new HttpError(409, `${a.hostname} is offline`);
  privacyGuard(u, a, 'a screenshot');
  const s = createShot(a.id, u.username);
  const job = await runTask(u, a, 'screenshot.take', { url: `/api/screenshot-upload/${s.id}?token=${s.token}` }, { wait: false, allowInternal: true });
  return { id: s.id, job };
});
const shotSeen = (s) => deviceInScope(s.agent_id, get('SELECT client_id FROM agents WHERE id=?', s.agent_id)?.client_id ?? null);
route('GET', '/api/agents/:id/screenshots', (ctx) => { need(ctx, 'tech'); return listShots(loadAgent(ctx.params.id).id); });
route('GET', '/api/screenshots/:id/image', (ctx) => {
  need(ctx, 'tech');
  const s = get("SELECT * FROM screenshots WHERE id=? AND status='ready'", String(ctx.params.id));
  if (!s || !shotSeen(s) || !fs.existsSync(shotFile(s))) throw new HttpError(404, 'Screenshot not found');
  ctx.res.writeHead(200, { 'Content-Type': 'image/jpeg', 'Cache-Control': 'private, max-age=86400',
    ...(ctx.query.get('download') ? { 'Content-Disposition': `attachment; filename="screenshot-${new Date(s.created_at).toISOString().slice(0, 19).replace(/[T:]/g, '-')}.jpg"` } : {}) });
  ctx.res.end(fs.readFileSync(shotFile(s)));
});
route('DELETE', '/api/screenshots/:id', (ctx) => {
  const u = need(ctx, 'tech');
  const s = get('SELECT * FROM screenshots WHERE id=?', String(ctx.params.id));
  if (!s || !shotSeen(s)) throw new HttpError(404, 'Screenshot not found');
  deleteShot(s);
  audit(u.username, 'screenshot.delete', s.agent_id);
  return { ok: true };
});

// ---------- role monitoring ----------

route('GET', '/api/roles', (ctx) => { need(ctx); return roleDashboard(isOnline); });
route('PUT', '/api/roles/levels', (ctx) => {
  const u = need(ctx, 'admin');
  const levels = savePackLevels(ctx.body.levels);
  audit(u.username, 'roles.levels', JSON.stringify(levels));
  return { levels };
});
route('POST', '/api/roles/detect', (ctx) => {
  const u = need(ctx, 'tech');
  const ids = Array.isArray(ctx.body.agent_ids) ? ctx.body.agent_ids.map(String) : null;
  const agents = (ids ? ids.map((id) => get('SELECT id, hostname, platform, last_seen, client_id, roles_manual FROM agents WHERE id=?', id)).filter((a) => a && deviceInScope(a))
    : all(`SELECT id, hostname, platform, last_seen, client_id, roles_manual FROM agents a WHERE ${agentScopeSql('a')}`)).filter((a) => isOnline(a) && a.roles_manual == null);
  const r = queueRoleDetect(agents, u.username);
  return { created: r.created, batch_id: r.batch_id };
});
// automatic detection on/off for all devices (role_scan_hours: 0 = off)
route('PUT', '/api/roles/auto', (ctx) => {
  const u = need(ctx, 'admin');
  const hours = clampInt(ctx.body.hours, 0, 24 * 30, 24);
  saveSettings({ role_scan_hours: hours });
  audit(u.username, 'roles.auto', hours ? `every ${hours} h` : 'off');
  return { auto_hours: hours };
});
// one device's roles: set by hand ({roles: [ids]}) or back to automatic ({roles: null})
route('PUT', '/api/agents/:id/roles', (ctx) => {
  const u = need(ctx, 'tech');
  const a = loadAgent(ctx.params.id);
  const ids = ctx.body.roles == null ? null : Array.isArray(ctx.body.roles) ? ctx.body.roles : [];
  const roles = setManualRoles(a.id, ids);
  audit(u.username, 'roles.set', `${a.hostname}: ${ids ? ids.join(', ') || 'none' : 'automatic'}`);
  return { roles, manual: ids != null };
});

// ---------- patch manager ----------

route('GET', '/api/patch/meta', (ctx) => { need(ctx); return { categories: CATEGORIES, timezone: patchTimeZone() }; });
route('GET', '/api/patch/dashboard', (ctx) => { need(ctx); return patchDashboard(); });
route('GET', '/api/patch/devices', (ctx) => { need(ctx); return patchDevices(); });
route('GET', '/api/patch/approvals', (ctx) => { need(ctx); return approvalQueue(); });
route('POST', '/api/patch/approvals', (ctx) => {
  const u = need(ctx, 'tech');
  if (!Array.isArray(ctx.body.keys)) throw new HttpError(400, 'Pick some updates');
  return { changed: setApprovals(ctx.body.keys.map(String), String(ctx.body.status), u.username) };
});
route('GET', '/api/patch/policies', (ctx) => {
  need(ctx);
  return listPolicies().map((p) => ({ ...p, target: hideTarget(p.target), window: describeWindow(p),
    devices: all(`SELECT id, platform, client_id, device_class, patch_override FROM agents a WHERE ${agentScopeSql('a')}`).filter((a) => effectivePolicy(a).policy?.id === p.id).length }));
});
route('POST', '/api/patch/policies', (ctx) => {
  const u = need(ctx, 'admin');
  const v = cleanPatchPolicy(ctx.body);
  const pos = (get('SELECT MAX(position) AS m FROM patch_policies').m ?? -1) + 1;
  const r = run('INSERT INTO patch_policies(name, position, enabled, target, schedule, options, reboot, approval, created_at, updated_at) VALUES(?,?,?,?,?,?,?,?,?,?)',
    v.name, pos, v.enabled, JSON.stringify(v.target), JSON.stringify(v.schedule), JSON.stringify(v.options), JSON.stringify(v.reboot), JSON.stringify(v.approval), Date.now(), Date.now());
  audit(u.username, 'patch.policy.create', v.name);
  const np = presentPatchPolicy(get('SELECT * FROM patch_policies WHERE id=?', r.lastInsertRowid));
  return { ...np, target: hideTarget(np.target) };
});
route('PUT', '/api/patch/policies/:id', (ctx) => {
  const u = need(ctx, 'admin');
  const p = get('SELECT * FROM patch_policies WHERE id=?', Number(ctx.params.id));
  if (!p) throw new HttpError(404, 'Patch policy not found');
  const v = cleanPatchPolicy(ctx.body);
  v.target = keepTarget(v.target, JSON.parse(p.target || '{}'));
  run('UPDATE patch_policies SET name=?, enabled=?, target=?, schedule=?, options=?, reboot=?, approval=?, updated_at=? WHERE id=?',
    v.name, v.enabled, JSON.stringify(v.target), JSON.stringify(v.schedule), JSON.stringify(v.options), JSON.stringify(v.reboot), JSON.stringify(v.approval), Date.now(), p.id);
  audit(u.username, 'patch.policy.update', v.name);
  const np = presentPatchPolicy(get('SELECT * FROM patch_policies WHERE id=?', p.id));
  return { ...np, target: hideTarget(np.target) };
});
route('DELETE', '/api/patch/policies/:id', (ctx) => {
  const u = need(ctx, 'admin');
  const p = get('SELECT * FROM patch_policies WHERE id=?', Number(ctx.params.id));
  if (!p) throw new HttpError(404, 'Patch policy not found');
  run('UPDATE agents SET patch_override=NULL WHERE patch_override=?', String(p.id));
  run('DELETE FROM patch_policies WHERE id=?', p.id);
  audit(u.username, 'patch.policy.delete', p.name);
  return { ok: true };
});
route('POST', '/api/patch/policies/order', (ctx) => {
  const u = need(ctx, 'admin');
  const ids = (Array.isArray(ctx.body.ids) ? ctx.body.ids : []).map(Number);
  tx(() => ids.forEach((id, i) => run('UPDATE patch_policies SET position=? WHERE id=?', i, id)));
  audit(u.username, 'patch.policy.order', ids.join(','));
  return { ok: true };
});
route('GET', '/api/agents/:id/patch', (ctx) => {
  need(ctx);
  const a = loadAgent(ctx.params.id);
  const eff = effectivePolicy(a);
  const manual = manualApprovals();
  return {
    override: a.patch_override, source: eff.source, wsus: !!a.wsus,
    policy: eff.policy ? { id: eff.policy.id, name: eff.policy.name, schedule: eff.policy.schedule, reboot: eff.policy.reboot, options: eff.policy.options, approval: eff.policy.approval, window: describeWindow(eff.policy) } : null,
    policies: listPolicies().map((p) => ({ id: p.id, name: p.name })),
    updates: all('SELECT uid, kb, title, severity, category, size FROM updates WHERE agent_id=? ORDER BY title', a.id)
      .map((u) => ({ ...u, key: ukey(a.platform, u), group: categorize(u), ...approvalFor(u, a.platform, eff.policy, manual) })),
  };
});
route('POST', '/api/agents/:id/patch/install-approved', async (ctx) => {
  const u = need(ctx, 'tech');
  const a = loadAgent(ctx.params.id);
  const eff = effectivePolicy(a);
  const manual = manualApprovals();
  const ids = all('SELECT uid, kb, title, severity, category FROM updates WHERE agent_id=?', a.id)
    .filter((x) => approvalFor(x, a.platform, eff.policy, manual).status === 'approved').map((x) => x.uid);
  if (!ids.length) throw new HttpError(400, 'No approved updates are waiting on this device');
  const mode = eff.policy?.reboot?.mode;
  return runTask(u, a, 'updates.install', { ids, reboot: mode === 'auto' || mode === 'notify', reboot_delay: mode === 'notify' ? eff.policy.reboot.delay : 2, restore: !!eff.policy?.options?.restore_point }, { wait: false });
});

// ---------- executive report ----------

route('GET', '/api/reports/executive', (ctx) => {
  need(ctx);
  const cid = ctx.query.get('client_id') ? Number(ctx.query.get('client_id')) : null;
  const client = cid ? get('SELECT id, name FROM clients WHERE id=?', cid) : null;
  if (cid && !client) throw new HttpError(404, 'Client not found');
  const s = getSettings();
  const agents = all(`${AGENT_SELECT} WHERE ${agentScopeSql('a')} ${cid ? 'AND a.client_id=?' : ''} ORDER BY a.hostname COLLATE NOCASE`, ...(cid ? [cid] : [])).map(presentAgent);
  const ids = new Set(agents.map((a) => a.id));
  const inSet = (rows) => rows.filter((r) => ids.has(r.agent_id));
  const since30 = Date.now() - 30 * 86400000;
  const alerts30 = inSet(all('SELECT agent_id, severity, type, status FROM alerts WHERE created_at > ?', since30));
  const openAlerts = inSet(all("SELECT agent_id, severity, message, created_at FROM alerts WHERE status IN ('open','ack')"));
  const pd = patchDevices().filter((d) => ids.has(d.id));
  const scanned = pd.filter((d) => d.updates_checked_at);
  const pr = inSet(all('SELECT agent_id, status FROM policy_results'));
  const prPass = pr.filter((r) => r.status === 'pass' || r.status === 'fixed').length, prFail = pr.filter((r) => r.status === 'fail' || r.status === 'error').length;
  const roles = roleDashboard(isOnline).packs.map((p) => ({ ...p, devices: p.devices.filter((d) => ids.has(d.id)) })).filter((p) => p.devices.length);
  const count = (arr, f) => arr.reduce((m, x) => { const k = f(x); m[k] = (m[k] || 0) + 1; return m; }, {});
  return {
    generated_at: Date.now(), client: client || null,
    devices: {
      total: agents.length, online: agents.filter((a) => a.online).length,
      by_class: count(agents, (a) => a.device_class), by_platform: count(agents, (a) => a.platform),
      stale: agents.filter((a) => !a.online && a.last_seen < Date.now() - 30 * 86400000).length,
    },
    alerts: { last_30_days: alerts30.length, by_severity_30: count(alerts30, (a) => a.severity), open: openAlerts.length, open_by_severity: count(openAlerts, (a) => a.severity) },
    patching: {
      compliance: scanned.length ? Math.round((scanned.filter((d) => d.compliant).length / scanned.length) * 100) : null,
      scanned: scanned.length, security_pending: pd.reduce((n, d) => n + (d.security_updates || 0), 0),
      pending: pd.reduce((n, d) => n + (d.pending_updates || 0), 0), reboot_required: pd.filter((d) => d.reboot_required).length,
      no_policy: pd.filter((d) => !d.policy).length,
    },
    policies: { checks: pr.length, passed: prPass, failed: prFail, compliance: pr.length ? Math.round((prPass / pr.length) * 100) : null },
    disks: agents.flatMap((a) => (a.disks || []).filter((d) => d.total > 0 && (d.total - d.free) / d.total * 100 >= s.disk_threshold)
      .map((d) => ({ hostname: a.hostname, mount: d.mount, pct: Math.round(((d.total - d.free) / d.total) * 100), free: d.free }))),
    roles: roles.map((p) => ({ id: p.id, label: p.label, devices: p.devices.length, failed: p.devices.filter((d) => d.state === 'failed').length })),
    top_alerts: Object.entries(count(openAlerts, (a) => a.agent_id)).sort((x, y) => y[1] - x[1]).slice(0, 10)
      .map(([id, n]) => ({ id, hostname: agents.find((a) => a.id === id)?.hostname || id, open: n })),
    inventory: agents.map((a) => ({ hostname: a.hostname, client: a.client_name, class: a.device_class, os: a.os_name, model: [a.manufacturer, a.model].filter(Boolean).join(' '),
      serial: a.serial, online: a.online, last_seen: a.last_seen, user: a.logged_user, contact: a.contact_name })),
  };
});

// ---------- Android app ----------
// The app signs in through the normal console (WebView), then registers for a notification token.
// That token can only read the notification feed below, so a lost phone can't drive devices with it.

function mobileDevice(ctx) {
  const m = /^Bearer ([a-f0-9]{64})$/.exec(String(ctx.req.headers.authorization || ''));
  const d = m && get(`SELECT d.token_hash, u.id, u.username, u.role, u.scope, u.devices FROM mobile_devices d JOIN users u ON u.id=d.user_id
                      WHERE d.token_hash=?`, sha256(m[1]));
  if (!d) throw new HttpError(401, 'This phone is no longer registered. Open the app and sign in again.');
  run('UPDATE mobile_devices SET last_seen=? WHERE token_hash=?', Date.now(), d.token_hash);
  return d;
}

route('POST', '/api/mobile/register', (ctx) => {
  const u = need(ctx);
  const name = String(ctx.body.name || 'Android phone').replace(/[\r\n\t]/g, ' ').slice(0, 80);
  const tok = randHex(32);
  // one token per phone: re-registering the same phone (same install id) replaces its old token
  const install = String(ctx.body.install_id || '').replace(/[^a-zA-Z0-9-]/g, '').slice(0, 64);
  if (install) run('DELETE FROM mobile_devices WHERE user_id=? AND name LIKE ?', u.id, `%[${install}]`);
  run('INSERT INTO mobile_devices(token_hash, user_id, name, created_at, last_seen) VALUES(?,?,?,?,?)',
    sha256(tok), u.id, install ? `${name} [${install}]` : name, Date.now(), Date.now());
  audit(u.username, 'mobile.register', name);
  // start every feed at "now", so a freshly signed-in phone isn't flooded with old items
  return { token: tok, role: u.role, username: u.username, ...mobileCursors() };
});

/** The newest position of every notification feed (what "nothing new yet" looks like); `only` = just that one. */
const MOBILE_CURSORS = {
  alerts_after: () => get('SELECT MAX(id) AS n FROM alerts').n || 0,
  chat_after: () => get('SELECT MAX(id) AS n FROM chat_messages').n || 0,
  // time cursors: never behind "now" (clocks are the server's own, so the phone's clock doesn't matter)
  resolved_after: () => Math.max(Date.now(), get("SELECT MAX(resolved_at) AS n FROM alerts WHERE status='resolved'").n || 0),
  tickets_after: () => get('SELECT MAX(id) AS n FROM tickets').n || 0,
  comments_after: () => get('SELECT MAX(id) AS n FROM ticket_comments').n || 0,
  jobs_after: () => Math.max(Date.now(), get('SELECT MAX(finished_at) AS n FROM jobs').n || 0),
  approvals_after: () => Math.max(Date.now(), get("SELECT MAX(created_at) AS n FROM jobs WHERE status='pending_approval'").n || 0),
};
function mobileCursors(only = null) {
  return Object.fromEntries(Object.entries(MOBILE_CURSORS).filter(([k]) => !only || k === only).map(([k, f]) => [k, f()]));
}

/**
 * Optional feed cursor from the query string: null = not asked for (older app versions: that section is left out),
 * 'latest' = start from now (returns no items, only the current cursor), else a number.
 */
function feedCursor(ctx, name) {
  const v = ctx.query.get(name);
  if (v == null) return null;
  if (v === '' || v === 'latest' || Number(v) < 0) return 'latest';
  return clampInt(v, 0, Number.MAX_SAFE_INTEGER, 0);
}

// background tasks that aren't "a script or command I ran" (same list as the console's notification bell)
const MOBILE_JOB_SKIP = "('metrics.live','netconn.watch','gps.watch','terminal.open','files.list','users.list','software.search','proc.list','svc.list','reg.list','fw.list','monitor.check')";

route('DELETE', '/api/mobile/register', (ctx) => {
  const d = mobileDevice(ctx);
  run('DELETE FROM mobile_devices WHERE token_hash=?', d.token_hash);
  return { ok: true };
});

route('GET', '/api/mobile/notifications', (ctx) => {
  const mu = mobileDevice(ctx);
  const sc = agentScopeSql('a', mu);
  const latest = (k) => mobileCursors(k)[k];
  // "latest" (or a negative number): start from now; older app versions always send a number
  const startAt = (k) => { const v = feedCursor(ctx, k); return v === 'latest' ? latest(k) : v ?? 0; };
  const alertsAfter = startAt('alerts_after');
  const chatAfter = startAt('chat_after');
  const alerts = all(`SELECT al.id, al.agent_id, a.hostname, COALESCE(al.client_id, a.client_id) AS client_id, c.name AS client_name,
                        al.severity, al.type, al.message, al.assigned_to, al.created_at
                      FROM alerts al JOIN agents a ON a.id=al.agent_id LEFT JOIN clients c ON c.id=COALESCE(al.client_id, a.client_id)
                      WHERE al.id>? AND al.status='open' AND ${sc} ORDER BY al.id LIMIT 20`, alertsAfter);
  const chat = all(`SELECT m.id, m.agent_id, a.hostname, a.client_id, m.author, m.body, m.created_at
                    FROM chat_messages m JOIN agents a ON a.id=m.agent_id
                    WHERE m.id>? AND m.direction='user' AND m.read_at IS NULL AND ${sc} ORDER BY m.id LIMIT 20`, chatAfter);
  const out = {
    alerts, chat,
    alerts_after: Math.max(alertsAfter, ...alerts.map((x) => x.id)),
    chat_after: Math.max(chatAfter, ...chat.map((x) => x.id)),
    open_alerts: get(`SELECT COUNT(*) AS n FROM alerts al JOIN agents a ON a.id=al.agent_id WHERE al.status='open' AND ${sc}`).n,
    unread_chat: get(`SELECT COUNT(*) AS n FROM chat_messages m JOIN agents a ON a.id=m.agent_id WHERE m.direction='user' AND m.read_at IS NULL AND ${sc}`).n,
    role: mu.role, username: mu.username,
  };

  // alerts that cleared (resolved) since a time cursor
  const resolvedAfter = feedCursor(ctx, 'resolved_after');
  if (resolvedAfter === 'latest') { out.resolved = []; out.resolved_after = latest('resolved_after'); }
  else if (resolvedAfter != null) {
    out.resolved = all(`SELECT al.id, al.agent_id, a.hostname, COALESCE(al.client_id, a.client_id) AS client_id, c.name AS client_name,
                          al.severity, al.type, al.message, al.assigned_to, al.resolved_by, al.resolved_at
                        FROM alerts al JOIN agents a ON a.id=al.agent_id LEFT JOIN clients c ON c.id=COALESCE(al.client_id, a.client_id)
                        WHERE al.status='resolved' AND al.resolved_at>? AND ${sc} ORDER BY al.resolved_at, al.id LIMIT 30`, resolvedAfter);
    out.resolved_after = Math.max(resolvedAfter, ...out.resolved.map((x) => x.resolved_at || 0));
  }

  // new tickets and customer replies, scoped like the console's ticket list
  const tsc = recordSql('t.client_id', 't.agent_id', mu);
  const ticketsAfter = feedCursor(ctx, 'tickets_after');
  if (ticketsAfter === 'latest') { out.tickets = []; out.tickets_after = latest('tickets_after'); }
  else if (ticketsAfter != null) {
    out.tickets = all(`SELECT t.id, t.subject, t.status, t.priority, t.source, t.assignee, t.client_id, c.name AS client_name, t.agent_id, a.hostname,
                         t.created_by, t.created_at, (t.assignee IS NOT NULL AND t.assignee=?) AS assigned_to_me
                       FROM tickets t LEFT JOIN clients c ON c.id=t.client_id LEFT JOIN agents a ON a.id=t.agent_id
                       WHERE t.id>? AND COALESCE(t.created_by,'')!=? AND ${tsc} ORDER BY t.id LIMIT 20`, mu.username, ticketsAfter, mu.username)
      .map((x) => ({ ...x, assigned_to_me: !!x.assigned_to_me }));
    // move past tickets this user opened / can't see too; when the page is full, continue after its last one
    out.tickets_after = out.tickets.length === 20 ? out.tickets[19].id : Math.max(ticketsAfter, latest('tickets_after'));
  }
  const commentsAfter = feedCursor(ctx, 'comments_after');
  if (commentsAfter === 'latest') { out.ticket_replies = []; out.comments_after = latest('comments_after'); }
  else if (commentsAfter != null) {
    out.ticket_replies = all(`SELECT tc.id, tc.ticket_id, t.subject, t.status, t.priority, t.assignee, t.client_id, c.name AS client_name, t.agent_id, a.hostname,
                                tc.author, substr(tc.body, 1, 400) AS body, tc.created_at, (t.assignee IS NOT NULL AND t.assignee=?) AS assigned_to_me
                              FROM ticket_comments tc JOIN tickets t ON t.id=tc.ticket_id LEFT JOIN clients c ON c.id=t.client_id LEFT JOIN agents a ON a.id=t.agent_id
                              WHERE tc.id>? AND tc.author_kind='contact' AND tc.internal=0 AND ${tsc} ORDER BY tc.id LIMIT 30`, mu.username, commentsAfter)
      .map((x) => ({ ...x, assigned_to_me: !!x.assigned_to_me }));
    // skip past comments we don't report (techs' own, internal notes) so the cursor keeps moving
    out.comments_after = out.ticket_replies.length === 30 ? out.ticket_replies[29].id : Math.max(commentsAfter, latest('comments_after'));
  }

  // the user's own scripts / commands that finished
  const jobsAfter = feedCursor(ctx, 'jobs_after');
  if (jobsAfter === 'latest') { out.jobs = []; out.jobs_after = latest('jobs_after'); }
  else if (jobsAfter != null) {
    out.jobs = all(`SELECT j.id, j.name, j.batch_id, j.agent_id, a.hostname, a.client_id, j.status, j.exit_code, j.finished_at
                    FROM jobs j JOIN agents a ON a.id=j.agent_id
                    WHERE j.created_by=? AND j.finished_at>? AND j.status NOT IN ('queued','running','pending_approval')
                      AND COALESCE(j.task,'') NOT IN ${MOBILE_JOB_SKIP} AND COALESCE(j.shell,'')!='_remote' AND ${sc}
                    ORDER BY j.finished_at, j.id LIMIT 50`, mu.username, jobsAfter);
    out.jobs_after = Math.max(jobsAfter, ...out.jobs.map((x) => x.finished_at || 0));
  }

  // admins: high-impact jobs waiting for approval (someone else's requests)
  const approvalsAfter = feedCursor(ctx, 'approvals_after');
  if (approvalsAfter === 'latest' || (approvalsAfter != null && mu.role !== 'admin')) {
    out.approvals = []; out.approvals_after = approvalsAfter === 'latest' ? latest('approvals_after') : approvalsAfter;
  } else if (approvalsAfter != null) {
    out.approvals = all(`SELECT j.batch_id, j.name, j.created_by, MIN(j.created_at) AS created_at, MAX(j.created_at) AS last_at, COUNT(*) AS devices,
                           GROUP_CONCAT(a.hostname, ', ') AS hosts
                         FROM jobs j JOIN agents a ON a.id=j.agent_id
                         WHERE j.status='pending_approval' AND j.created_by!=? AND ${sc}
                         GROUP BY j.batch_id HAVING MAX(j.created_at)>? ORDER BY created_at LIMIT 20`, mu.username, approvalsAfter)
      .map((x) => ({ ...x, hosts: String(x.hosts || '').split(', ').slice(0, 10) }));
    out.approvals_after = Math.max(approvalsAfter, ...out.approvals.map((x) => x.last_at || 0));
    out.pending_approvals = get(`SELECT COUNT(DISTINCT j.batch_id) AS n FROM jobs j JOIN agents a ON a.id=j.agent_id WHERE j.status='pending_approval' AND ${sc}`).n;
  }
  return out;
});

/** Clients this phone's user can see, for the app's client filter. */
route('GET', '/api/mobile/clients', (ctx) => {
  const mu = mobileDevice(ctx);
  return all(`SELECT c.id, c.name FROM clients c WHERE ${clientSeenSql('c.id', mu)} ORDER BY c.name COLLATE NOCASE`);
});

// Bootstrap the first admin account.
export function ensureAdmin() {
  if (get('SELECT COUNT(*) AS n FROM users').n > 0) return;
  const username = process.env.ADMIN_USER || 'admin';
  let password = process.env.ADMIN_PASSWORD;
  const generated = !password;
  if (generated) password = randHex(9);
  tx(() => run('INSERT INTO users(username, password_hash, role, created_at) VALUES(?,?,?,?)', username, hashPassword(password), 'admin', Date.now()));
  console.log('==========================================================');
  console.log(` Created admin user "${username}"`);
  if (generated) console.log(` Generated password: ${password}   (change it after login)`);
  console.log('==========================================================');
}

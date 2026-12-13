// HostPilot RMM web console (no build step, no dependencies)
import { attachSendFile } from './sendfile.js';

// ---------------- helpers ----------------
const $ = (sel, el = document) => el.querySelector(sel);
const $$ = (sel, el = document) => [...el.querySelectorAll(sel)];
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

const state = { user: null, timers: [], selected: new Set(), terminal: new Map(), devFilter: { q: '', client: '', status: '', platform: '' }, scripts: null,
  prefs: { favorites: [], columns: null, theme: 'auto', show_ids: false } };

/** Theme from Preferences (remembered locally too, so the page doesn't flash the wrong theme while loading). */
function applyTheme(theme) {
  if (theme === 'light' || theme === 'dark') document.documentElement.dataset.theme = theme;
  else delete document.documentElement.dataset.theme;
  try { localStorage.setItem('hp-theme', theme || 'auto'); } catch { /* storage blocked */ }
}
try { applyTheme(localStorage.getItem('hp-theme') || 'auto'); } catch { /* storage blocked */ }

/**
 * Mobile app mode: the Android technician app (a WebView with the HostPilotApp bridge) gets a phone-style console
 * (top app bar, bottom tabs, card lists, bottom sheets). Force it in a browser with ?app=1 (or localStorage
 * hp-app-mode = 1); ?app=0 clears the stored flag. Without it the desktop console is unchanged.
 */
const APP_MODE = (() => {
  let stored = false;
  try {
    if (/[?&]app=0\b/.test(location.search)) localStorage.removeItem('hp-app-mode');
    stored = localStorage.getItem('hp-app-mode') === '1';
  } catch { /* storage blocked */ }
  return !!window.HostPilotApp || /HostPilotApp\//.test(navigator.userAgent) || /[?&]app=1\b/.test(location.search) || stored;
})();
if (APP_MODE) {
  document.documentElement.classList.add('app-mode');
  const vp = document.querySelector('meta[name=viewport]');
  if (vp && !/viewport-fit/.test(vp.content)) vp.content += ', viewport-fit=cover';
}

async function loadPrefs() {
  try { state.prefs = await api('GET', '/api/me/prefs'); } catch { /* keep defaults */ }
  applyTheme(state.prefs.theme);
  document.body.classList.toggle('show-ids', !!state.prefs.show_ids);
}
async function savePrefs(patch) {
  state.prefs = await api('PUT', '/api/me/prefs', patch);
  applyTheme(state.prefs.theme);
  document.body.classList.toggle('show-ids', !!state.prefs.show_ids);
}

class ApiError extends Error { constructor(status, msg) { super(msg); this.status = status; } }

async function api(method, path, body) {
  // X-HostPilot marks the request as coming from this console (CSRF check), including body-less POSTs.
  const opts = { method, headers: { 'X-HostPilot': '1' } };
  if (body !== undefined) { opts.headers['Content-Type'] = 'application/json'; opts.body = JSON.stringify(body); }
  const r = await fetch(path, opts);
  const data = await r.json().catch(() => ({}));
  if (r.status === 401 && path !== '/api/login') { state.user = null; renderLogin(); throw new ApiError(401, 'Signed out'); }
  if (!r.ok) throw new ApiError(r.status, data.error || r.statusText);
  return data;
}

function toast(msg, type = 'ok') {
  const t = document.createElement('div');
  t.className = `toast ${type}`;
  t.textContent = msg;
  $('#toasts').append(t);
  setTimeout(() => t.remove(), 4500);
}

function guard(fn) {
  return async (...args) => {
    const nav = state.pageAbort;
    try { return await fn(...args); }
    catch (e) {
      // work started on a page the user has since left (a chart refresh, a poll) fails quietly
      if (nav && nav !== state.pageAbort && e instanceof TypeError) return;
      if (e.status !== 401) toast(e.message, 'error');
    }
  };
}

function every(ms, fn) { state.timers.push(setInterval(guard(fn), ms)); }
function clearTimers() { state.timers.forEach(clearInterval); state.timers = []; }

// techs get every feature admins have, except managing HostPilot users (isAdmin: Settings → Users, audit log, single sign-on)
const can = (role) => ({ viewer: 1, tech: 3, admin: 3 })[state.user?.role] >= ({ viewer: 1, tech: 2, admin: 3 })[role];
const isAdmin = () => state.user?.role === 'admin';

function fmtBytes(n) {
  if (n == null || isNaN(n)) return '—';
  const u = ['B', 'KB', 'MB', 'GB', 'TB', 'PB'];
  let i = 0; n = Number(n);
  while (n >= 1024 && i < u.length - 1) { n /= 1024; i++; }
  return `${n.toFixed(n >= 100 || i === 0 ? 0 : 1)} ${u[i]}`;
}
function fmtAgo(ts) {
  if (!ts) return 'never';
  const s = Math.round((Date.now() - ts) / 1000);
  if (s < 0) return 'just now';
  if (s < 60) return `${s}s ago`;
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  if (s < 86400) return `${Math.floor(s / 3600)}h ago`;
  return `${Math.floor(s / 86400)}d ago`;
}
function fmtDur(ms) {
  if (ms == null) return '—';
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m ${s % 60}s`;
  const h = Math.floor(s / 3600);
  return h < 48 ? `${h}h ${Math.floor((s % 3600) / 60)}m` : `${Math.floor(h / 24)}d ${h % 24}h`;
}
const fmtDate = (ts) => (ts ? new Date(ts).toLocaleString() : '—');
const fmtPct = (v) => (v == null ? '—' : `${Math.round(v)}%`);

function meter(v) {
  if (v == null) return '<span class="muted">—</span>';
  const cls = v >= 90 ? 'bad' : v >= 75 ? 'warn' : '';
  return `<div class="meter"><div class="bar ${cls}"><span style="width:${Math.min(100, v)}%"></span></div><span class="n">${Math.round(v)}%</span></div>`;
}
/** Memory meter plus "6.2 GB used of 16.0 GB" when the device's RAM size is known. */
function memMeter(pct, total) {
  if (pct == null || !total) return meter(pct);
  const used = (total * pct) / 100;
  const gb = (b) => `${(b / 1024 ** 3).toFixed(1)} GB`;
  return `${meter(pct)}<div class="small muted">${gb(used)} used of ${gb(total)} · ${gb(total - used)} free</div>`;
}

const ICONS = {
  windows: '<svg viewBox="0 0 24 24" fill="#38bdf8"><path d="M3 5.5 10.5 4.5v7H3zM11.5 4.3 21 3v8.5h-9.5zM3 12.5h7.5v7L3 18.5zM11.5 12.5H21V21l-9.5-1.3z"/></svg>',
  macos: '<svg viewBox="0 0 24 24" fill="#a3a3a3"><path d="M16.4 12.6c0-2.4 2-3.6 2.1-3.7-1.2-1.7-3-1.9-3.6-2-1.5-.2-3 .9-3.8.9s-2-.9-3.3-.9c-1.7 0-3.3 1-4.2 2.5-1.8 3.1-.5 7.7 1.3 10.2.9 1.2 1.9 2.6 3.2 2.6 1.3-.1 1.8-.8 3.3-.8s2 .8 3.3.8c1.4 0 2.3-1.3 3.1-2.5 1-1.4 1.4-2.8 1.4-2.9 0 0-2.8-1.1-2.8-4.2zM14 5.3c.7-.9 1.2-2 1-3.2-1 0-2.3.7-3 1.6-.7.8-1.2 2-1.1 3.1 1.2.1 2.3-.6 3.1-1.5z"/></svg>',
  android: '<svg viewBox="0 0 24 24" fill="#3ddc84"><path d="M6 18c0 .6.4 1 1 1h1v3.5c0 .8.7 1.5 1.5 1.5s1.5-.7 1.5-1.5V19h2v3.5c0 .8.7 1.5 1.5 1.5s1.5-.7 1.5-1.5V19h1c.6 0 1-.4 1-1V8H6v10zM3.5 8C2.7 8 2 8.7 2 9.5v7c0 .8.7 1.5 1.5 1.5S5 17.3 5 16.5v-7C5 8.7 4.3 8 3.5 8zm17 0c-.8 0-1.5.7-1.5 1.5v7c0 .8.7 1.5 1.5 1.5s1.5-.7 1.5-1.5v-7c0-.8-.7-1.5-1.5-1.5zm-4.97-5.84 1.3-1.3c.2-.2.2-.51 0-.71-.2-.2-.51-.2-.71 0l-1.48 1.48A5.84 5.84 0 0 0 12 1c-.96 0-1.86.23-2.66.63L7.85.15c-.2-.2-.51-.2-.71 0-.2.2-.2.51 0 .71l1.31 1.31A5.98 5.98 0 0 0 6 7h12c0-1.99-.97-3.75-2.47-4.84zM10 5H9V4h1v1zm5 0h-1V4h1v1z"/></svg>',
  linux: '<svg viewBox="0 0 24 24" fill="#f59e0b"><path d="M12 2c-2.2 0-3.5 1.9-3.5 4.3 0 1.5.3 2.4-.6 3.9C6.8 12 5 14.4 5 17c0 .8.2 1.4.5 1.9-.6.4-1 .9-1 1.5C4.5 21.5 6 22 8 22c1.3 0 2.3-.4 3-.9.3.1.6.1 1 .1s.7 0 1-.1c.7.5 1.7.9 3 .9 2 0 3.5-.5 3.5-1.6 0-.6-.4-1.1-1-1.5.3-.5.5-1.1.5-1.9 0-2.6-1.8-5-2.9-6.8-.9-1.5-.6-2.4-.6-3.9C15.5 3.9 14.2 2 12 2z"/></svg>',
  // firewall (pfSense / OPNsense): a shield; BusyBox appliance: a small box
  pfsense: '<svg viewBox="0 0 24 24" fill="#ef4444"><path d="M12 2 4 5v6c0 5 3.4 9.4 8 11 4.6-1.6 8-6 8-11V5l-8-3zm0 4.2 4.5 1.7V11c0 3.3-1.9 6.3-4.5 7.6V6.2z"/></svg>',
  busybox: '<svg viewBox="0 0 24 24" fill="#a78bfa"><path d="M12 2 3 6.5v11L12 22l9-4.5v-11L12 2zm0 2.3 6.3 3.2L12 10.6 5.7 7.5 12 4.3zM5 9.2l6 3v7.4l-6-3V9.2zm8 10.4v-7.4l6-3v7.4l-6 3z"/></svg>',
};
const APPLIANCE_PLATFORMS = ['pfsense', 'busybox'];
const isAppliance = (a) => APPLIANCE_PLATFORMS.includes(a.platform);
const osCell = (a) => `<span class="os">${ICONS[a.platform] || ''}${esc(a.os_name || a.platform || '')}</span>`;
const statusDot = (a) => `<span class="dot ${a.maintenance ? 'maint' : a.online ? 'on' : 'off'}" title="${a.maintenance ? 'Maintenance mode' : a.online ? 'Online' : 'Offline'}"></span>`;
/** The internet provider of the device's current public IP (the server looks it up), or ''. */
const ispOf = (a) => (a.isp && a.isp_ip === a.public_ip ? a.isp : '');
const badge = (s, cls = s) => `<span class="badge ${esc(cls)}">${esc(s)}</span>`;
const SHELLS_FOR = { windows: ['powershell', 'cmd', 'python'], linux: ['bash', 'sh', 'python'], macos: ['bash', 'zsh', 'sh', 'python'], pfsense: ['sh'], busybox: ['sh'] };
// shell -> platforms that can run it
const SHELL_OS = { powershell: ['windows'], cmd: ['windows'], bash: ['linux', 'macos'], sh: ['linux', 'macos', 'pfsense', 'busybox'], zsh: ['macos', 'linux'], python: ['windows', 'linux', 'macos'] };
const shellIcon = (sh) => { const p = SHELL_OS[sh] || []; return p.length === 1 ? ICONS[p[0]] : p.includes('windows') ? '' : ICONS.linux + ICONS.macos; };
const PLATFORM_NAME = { windows: 'Windows', linux: 'Linux', macos: 'macOS', android: 'Android', pfsense: 'pfSense / OPNsense', busybox: 'BusyBox / OpenWrt' };

async function copyText(text) {
  try { await navigator.clipboard.writeText(text); }
  catch {
    const ta = document.createElement('textarea');
    ta.value = text; document.body.append(ta); ta.select(); document.execCommand('copy'); ta.remove();
  }
  toast('Copied to clipboard');
}

// ---------------- modal ----------------
function openModal(title, bodyHtml, { wide = false, foot = '' } = {}) {
  const root = $('#modal-root');
  root.innerHTML = `<div class="modal-backdrop" data-action="modal-backdrop"><div class="modal ${wide ? 'wide' : ''}" role="dialog" aria-modal="true">
    <div class="modal-head"><h2>${esc(title)}</h2><button class="x" data-action="close-modal" aria-label="Close">×</button></div>
    <div class="modal-body">${bodyHtml}</div>${foot ? `<div class="modal-foot">${foot}</div>` : ''}</div></div>`;
  if (APP_MODE) mobileSheetify($('.modal', root));
  return $('.modal', root);
}
function closeModal() { $('#modal-root').innerHTML = ''; if (state.modalTimer) { clearInterval(state.modalTimer); state.modalTimer = null; } }

function confirmDialog(message, { okLabel = 'Confirm', danger = false } = {}) {
  return new Promise((resolve) => {
    const m = openModal('Please confirm', `<p>${esc(message)}</p>`, {
      foot: `<button class="btn" data-k="no">Cancel</button><button class="btn ${danger ? 'danger solid' : 'primary'}" data-k="yes">${esc(okLabel)}</button>`,
    });
    m.addEventListener('click', (e) => {
      const k = e.target.closest('[data-k]')?.dataset.k;
      if (k) { closeModal(); resolve(k === 'yes'); }
    });
  });
}

/**
 * A dialog with a form. submit(data, form) runs on OK: its result resolves the promise; if it throws, the error shows
 * in the dialog and it stays open. Cancel resolves null. data: field values (checkboxes true/false, multi-selects arrays).
 */
function formModal(title, bodyHtml, { okLabel = 'Save', submit = (d) => d, wide = false, danger = false } = {}) {
  return new Promise((resolve) => {
    const m = openModal(title, `<form id="fm-form">${bodyHtml}<div class="error-text" id="fm-err"></div><button type="submit" class="hidden"></button></form>`, {
      wide, foot: `<button class="btn" data-k="cancel">Cancel</button><button class="btn ${danger ? 'danger solid' : 'primary'}" data-k="ok">${esc(okLabel)}</button>`,
    });
    const form = $('#fm-form', m);
    const data = () => {
      const d = {};
      for (const el of form.elements) {
        if (!el.name) continue;
        if (el.type === 'checkbox') { if (el.dataset.multi) { (d[el.name] ||= []); if (el.checked) d[el.name].push(el.value); } else d[el.name] = el.checked; }
        else if (el.multiple) d[el.name] = [...el.selectedOptions].map((o) => o.value);
        else if (el.type === 'radio') { if (el.checked) d[el.name] = el.value; }
        else d[el.name] = el.value;
      }
      return d;
    };
    const ok = async () => {
      const btn = $('[data-k="ok"]', m); btn.disabled = true;
      try { const r = await submit(data(), form); closeModal(); resolve(r ?? true); }
      catch (e) { $('#fm-err', m).textContent = e.message; btn.disabled = false; }
    };
    form.addEventListener('submit', (e) => { e.preventDefault(); ok(); });
    m.addEventListener('click', (e) => {
      const k = e.target.closest('[data-k]')?.dataset.k;
      if (k === 'ok') ok();
      else if (k === 'cancel') { closeModal(); resolve(null); }
    });
    form.querySelector('input:not([type=hidden]),select,textarea')?.focus();
  });
}

// ---------------- chart ----------------
// network speeds are shown in bits per second, like link speeds
function fmtBits(bps) {
  if (bps == null || isNaN(bps)) return '—';
  const u = ['bps', 'Kbps', 'Mbps', 'Gbps', 'Tbps'];
  let i = 0; bps = Number(bps);
  while (bps >= 1000 && i < u.length - 1) { bps /= 1000; i++; }
  return `${bps.toFixed(bps >= 100 || i === 0 ? 0 : 1)} ${u[i]}`;
}
/** bytes/second → "12.34 Mbps" (always two decimals, for the live speed readout). */
function fmtSpeed(bytesPerSec) {
  if (bytesPerSec == null || isNaN(bytesPerSec)) return '—';
  const u = ['bps', 'Kbps', 'Mbps', 'Gbps', 'Tbps'];
  let i = 0, v = Number(bytesPerSec) * 8;
  while (v >= 1000 && i < u.length - 1) { v /= 1000; i++; }
  return `${v.toFixed(2)} ${u[i]}`;
}
/** MHz → "3.42 GHz" (or "800 MHz" below 1 GHz). */
const fmtFreq = (mhz) => (mhz == null || !(mhz > 0) ? '—' : mhz >= 1000 ? `${(mhz / 1000).toFixed(2)} GHz` : `${Math.round(mhz)} MHz`);
const niceCeil = (v) => { const p = 10 ** Math.floor(Math.log10(v)); return [1, 2, 5, 10].map((m) => m * p).find((n) => n >= v); };

/** rows: [{ts, key: value}]; percent series by default, or { rate: true } for bytes/second (auto-scaled). */
// Drawn by ndChart (the Network tab's style): dashed grid, labelled axes, an orange average line for single-series
// charts, and values on hover.
function chart(rows, series, { hours = 24, rate = false } = {}) {
  const to = Date.now(), from = to - hours * 3600000;
  const data = rows.map((r) => ({ ts: r.ts, v: series.map(([k]) => (r[k] == null ? null : rate ? r[k] * 8 : r[k])) }));
  let note = '';
  if (rate) {
    const peak = Math.max(0, ...data.flatMap((r) => r.v.map((v) => v || 0)));
    note = `<span class="muted">peak ${fmtBits(peak)}</span>`;
  }
  const legend = series.map(([, label, color]) => `<span><i style="background:${color}"></i>${label}</span>`).join('') + note;
  const one = series.length === 1;
  return `<div class="legend">${legend}${one ? '<span><i style="background:var(--avg)"></i>Average</span>' : ''}</div>` + ndHoverChart(data, {
    from, to, h: 190, avg: one,
    series: series.map(([, label, color]) => ({ label, color })),
    gapMs: hours < 1 ? 10000 : Math.max(5 * 60000, (hours * 3600000) / 150),
    yLabel: rate ? 'bits/sec' : 'percent', fixedMax: rate ? 0 : 100, minMax: 8000,
    fmtY: rate ? ndShort : (v) => `${Math.round(v)}%`,
    fmtTip: rate ? ndBits : (v) => (v == null ? '—' : `${Number(v).toFixed(1)}%`),
    empty: 'No data in this period',
  });
}

// ---------------- layout & routing ----------------
const NAV = [
  ['#/', 'Dashboard'], ['#/devices', 'Devices'], ['#/clients', 'Clients'], ['#/contacts', 'Contacts'], ['#/tickets', 'Tickets', 'tickets'], ['#/alerts', 'Alerts', 'alerts'], ['#/messages', 'Messages', 'chat'],
  null, ['#/patching', 'Patch manager'], ['#/monitors', 'Monitors'], ['#/roles', 'Role monitoring'], ['#/policies', 'Policies'], ['#/scripts', 'Scripts'], ['#/automation', 'Automation'], ['#/jobs', 'Job history'], ['#/software', 'Software'], ['#/network', 'Network'],
  null, ['#/docs', 'Documentation'], ['#/warranty', 'Warranty'], ['#/reports', 'Reports'], ['#/settings', 'Settings'],
];
// fleet-wide pages that users limited to some clients or devices don't get (the server refuses them too)
const LIMITED_HIDDEN = ['#/patching', '#/monitors', '#/roles', '#/policies', '#/automation', '#/network', '#/warranty', '#/reports'];
const hiddenForMe = (hash) => !!state.user?.limited && LIMITED_HIDDEN.some((p) => hash === p || hash.startsWith(p + '/'));

function renderShell() {
  if (APP_MODE) return renderAppShell();
  $('#root').innerHTML = `<div class="app">
    <aside class="sidebar" id="sidebar">
      <div class="brand"><img src="/favicon.svg" alt="">HostPilot RMM</div>
      <div id="nav-fav"></div>
      <nav class="nav">${NAV.filter((n) => !n || !hiddenForMe(n[0])).map((n) => (n ? `<a href="${n[0]}" data-nav="${n[0]}">${n[1]}${n[2] ? `<span class="badge hidden" id="nav-${n[2]}"></span>` : ''}</a>` : '<div class="sep"></div>')).join('')}
        ${window.HostPilotApp ? '<a href="#" data-action="app-settings">Phone app settings</a>' : ''}</nav>
    </aside>
    <div class="sidebar-scrim" data-action="toggle-menu"></div>
    <div class="main">
      <header class="topbar">
        <div class="row" style="min-width:0;flex-wrap:nowrap"><button class="btn sm menu-toggle" data-action="toggle-menu">☰</button><strong id="page-title"></strong>
          <button class="fav-star" id="fav-star" data-action="toggle-fav" title="Add this page to Favorites" aria-label="Favorite">☆</button></div>
        <div class="top-tools">
          <button class="btn sm search-btn" data-action="palette" title="Search devices, clients, scripts, pages (Ctrl+K)"><span aria-hidden="true">⌕</span><span class="search-label">Search or jump to…</span><kbd>Ctrl K</kbd></button>
          ${can('tech') ? '<button class="btn sm" data-action="new-menu" title="Create something new">+ New</button>' : ''}
          <button class="btn sm bell" data-action="bell" title="Notifications: your commands and scripts"><span aria-hidden="true">🔔</span><span class="badge bad hidden" id="bell-n"></span></button>
          <button class="btn sm" data-action="user-menu" title="Preferences and sign out">${esc(state.user.username)} <span class="muted small hide-sm">· ${esc(state.user.role)}</span> ▾</button>
        </div>
      </header>
      <main id="view"></main>
    </div></div>`;
  renderFavs();
  updateAlertBadge();
  setInterval(guard(updateAlertBadge), 30000);
  guard(updateTicketBadge)();
  setInterval(guard(updateTicketBadge), 60000);
  startBell();
  // inside the Android app: let it register this phone for alert / chat notifications
  try { window.HostPilotApp?.signedIn(state.user.username); } catch { /* older app */ }
}

async function updateAlertBadge() {
  if (!state.user) return;
  const d = await api('GET', '/api/alerts?status=open');
  const b = $('#nav-alerts');
  if (!b) return;
  b.textContent = d.length;
  b.classList.toggle('hidden', d.length === 0);
}

const ROUTES = [
  [/^#?\/?$/, pageDashboard, 'Dashboard'],
  [/^#\/devices$/, pageDevices, 'Devices'],
  [/^#\/devices\/([^/]+)(?:\/(\w+))?$/, pageDevice, 'Device'],
  [/^#\/clients$/, pageClients, 'Clients'],
  [/^#\/clients\/(\d+)$/, pageClient, 'Client'],
  [/^#\/scripts$/, pageScripts, 'Scripts'],
  [/^#\/scripts\/(new|\d+)$/, pageScriptEdit, 'Script'],
  [/^#\/automation$/, pageAutomation, 'Automation'],
  [/^#\/patching(?:\/(\w+))?(?:\/(\w+))?$/, pagePatching, 'Patch manager'],
  [/^#\/roles$/, pageRoles, 'Role monitoring'],
  [/^#\/reports$/, pageReports, 'Reports'],
  [/^#\/contacts$/, pageContacts, 'Contacts'],
  [/^#\/tickets$/, pageTickets, 'Tickets'],
  [/^#\/tickets\/(\d+)$/, pageTicket, 'Ticket'],
  [/^#\/monitors$/, pageMonitors, 'Monitors'],
  [/^#\/docs\/article\/(\d+)$/, pageDocArticle, 'Article'],
  [/^#\/docs(?:\/(articles|passwords))?$/, pageDocs, 'Documentation'],
  [/^#\/warranty$/, pageWarranty, 'Warranty'],
  [/^#\/jobs$/, pageJobs, 'Job history'],
  [/^#\/jobs\/batch\/([\w-]+)$/, pageBatch, 'Job results'],
  [/^#\/alerts$/, pageAlerts, 'Alerts'],
  [/^#\/software$/, pageSoftware, 'Software'],
  [/^#\/network$/, pageNetworks, 'Network'],
  [/^#\/messages$/, pageMessages, 'Messages'],
  [/^#\/policies$/, pagePolicies, 'Policies'],
  [/^#\/policies\/(new)$/, pagePolicyEdit, 'New policy'],
  [/^#\/policies\/(\d+)\/edit$/, pagePolicyEdit, 'Edit policy'],
  [/^#\/policies\/(\d+)$/, pagePolicy, 'Policy'],
  [/^#\/network\/(\d+)(?:\/(\w+))?$/, pageNetwork, 'Network'],
  [/^#\/settings(?:\/(\w+))?$/, pageSettings, 'Settings'],
  [/^#\/devices-health$/, pageDeviceHealth, 'Device health'],
  [/^#\/groups$/, pageGroups, 'Device groups'],
  [/^#\/api$/, pageApiReference, 'API reference'],
];

async function router() {
  if (!state.user) return;
  clearTimers();
  closeModal();
  $('#sidebar')?.classList.remove('open');
  const hash = location.hash || '#/';
  const r = ROUTES.find(([re]) => re.test(hash));
  const view = $('#view');
  if (APP_MODE) appChrome(hash);
  $$('.nav a').forEach((a) => {
    const n = a.dataset.nav;
    a.classList.toggle('active', n === '#/' ? hash === '#/' || hash === '' : hash.startsWith(n));
  });
  if (!r) { view.innerHTML = '<div class="card">Page not found.</div>'; return; }
  if (hiddenForMe(hash)) { $('#page-title').textContent = r[2]; view.innerHTML = '<div class="card">This page covers every client, so it is not available to users limited to some clients or devices.</div>'; return; }
  $('#page-title').textContent = r[2];
  document.title = `${r[2]} · HostPilot RMM`;
  state.pageAbort?.abort();
  state.pageAbort = new AbortController();
  view.innerHTML = '<div class="muted">Loading…</div>';
  const nav = state.pageAbort;
  syncFavStar();
  const page = (APP_MODE && MOBILE_PAGES.get(r[1])) || r[1];
  if (APP_MODE && page !== r[1]) { const t = MOBILE_TITLES.get(r[1]); if (t) { $('#page-title').textContent = t; document.title = `${t} · HostPilot RMM`; } }
  try {
    await page(view, ...hash.match(r[0]).slice(1));
    // app mode: the top bar already shows the title, so a page heading that only repeats it is hidden
    if (APP_MODE && nav === state.pageAbort) {
      const h = $('#view .page-head h1');
      if (h && h.textContent.trim() === $('#page-title').textContent.trim()) h.classList.add('m-dup');
    }
  } catch (e) {
    // a page that was left while it was still loading must not paint its error over the page now shown
    if (nav !== state.pageAbort) return;
    if (e.status !== 401) view.innerHTML = `<div class="card">Error: ${esc(e.message)}</div>`;
  }
}

// ---------------- login ----------------
/** may the signed-in user do this action? (server enforces it too) */
const allowed = (perm) => state.user?.can?.[perm] !== false;

async function startApp() {
  state.user = await api('GET', '/api/me');
  if (state.user.needs_2fa_setup) return renderTwoFactorSetup({ forced: true });
  await loadPrefs();
  renderShell(); router();
}

// "You've been signed out", then the sign-in page after 5 seconds (or straight away with the button).
function renderSignedOut() {
  clearTimers(); closeModal(); clearInterval(bellTimer);
  history.replaceState(null, '', '#/');
  document.title = 'Signed out · HostPilot RMM';
  let left = 5;
  $('#root').innerHTML = `<div class="login-wrap"><div class="card login" style="text-align:center">
    <div class="brand" style="justify-content:center"><img src="/favicon.svg" alt="">HostPilot RMM</div>
    <h2 style="margin:8px 0 4px">You've been signed out</h2>
    <p class="muted" style="margin:0 0 16px">Returning to the sign-in page in <span id="so-left"><b>${left}</b> seconds</span>…</p>
    <button type="button" class="btn primary" style="width:100%;justify-content:center" id="so-now">Sign in again</button></div></div>`;
  const t = setInterval(() => {
    if (!$('#so-left')) return clearInterval(t); // something else redrew the page
    left -= 1; $('#so-left').innerHTML = `<b>${left}</b> second${left === 1 ? '' : 's'}`;
    if (left <= 0) { clearInterval(t); renderLogin(); }
  }, 1000);
  $('#so-now').addEventListener('click', () => { clearInterval(t); renderLogin(); });
}

function renderLogin() {
  clearTimers();
  document.title = 'Sign in · HostPilot RMM';
  const ssoErr = /sso_error=([^&]+)/.exec(location.hash)?.[1];
  $('#root').innerHTML = `<div class="login-wrap"><form class="card login" id="login-form">
    <div class="brand"><img src="/favicon.svg" alt="">HostPilot RMM</div>
    <div id="login-step1">
      <div class="field"><label for="lu">Username</label><input id="lu" name="username" type="text" autocomplete="username" required autofocus></div>
      <div class="field"><label for="lp">Password</label><input id="lp" name="password" type="password" autocomplete="current-password" required></div>
    </div>
    <div id="login-step2" class="hidden">
      <p class="small muted" style="margin-top:0">Enter the 6-digit code from your authenticator app.</p>
      <div class="field"><label for="lc">Code</label><input id="lc" name="code" inputmode="numeric" autocomplete="one-time-code" pattern="[0-9 ]{6,7}" maxlength="7"></div>
    </div>
    <div class="error-text" id="login-err">${ssoErr ? esc(decodeURIComponent(ssoErr)) : ''}</div>
    <button class="btn primary" style="width:100%;justify-content:center" id="login-btn">Sign in</button>
    <div id="login-sso"></div></form></div>`;
  if (ssoErr) history.replaceState(null, '', '#/');
  api('GET', '/api/sso/config').then((c) => {
    if (c.enabled) $('#login-sso').innerHTML = `<div class="small muted" style="text-align:center;margin:12px 0 8px">or</div>
      <a class="btn" style="width:100%;justify-content:center" href="/sso/login">${esc(c.label || 'Single sign-on')}</a>`;
  }).catch(() => {});
  let ticket = null;
  $('#login-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const f = new FormData(e.target);
    try {
      if (ticket) {
        await api('POST', '/api/login/totp', { ticket, code: f.get('code') });
      } else {
        const r = await api('POST', '/api/login', { username: f.get('username'), password: f.get('password') });
        if (r.totp_required) {
          ticket = r.ticket;
          $('#login-step1').classList.add('hidden'); $('#login-step2').classList.remove('hidden');
          $('#login-btn').textContent = 'Verify'; $('#login-err').textContent = ''; $('#lc').focus();
          return;
        }
      }
      await startApp();
    } catch (err) {
      $('#login-err').textContent = err.message;
      if (ticket && /expired/i.test(err.message)) { ticket = null; renderLogin(); }
    }
  });
}

/** Two-factor setup: shown on its own when the server requires 2FA, or in a dialog from the account settings. */
async function renderTwoFactorSetup({ forced = false } = {}) {
  const r = await api('POST', '/api/me/2fa/setup');
  const html = `<p class="small">${forced ? 'This server requires two-factor sign-in. ' : ''}Scan or add this key in an authenticator app
      (Microsoft Authenticator, Google Authenticator, 1Password, Bitwarden…), then enter the 6-digit code it shows.</p>
    <div class="field"><label>Key</label><div class="copybox"><code style="letter-spacing:1px">${esc(r.secret.replace(/(.{4})/g, '$1 ').trim())}</code>
      <button type="button" class="btn sm" data-action="copy" data-text="${esc(r.secret)}">Copy</button></div></div>
    <p class="small"><a href="${esc(r.uri)}">Open in an authenticator app on this device</a></p>
    <div class="field"><label>Code from the app</label><input name="code" inputmode="numeric" autocomplete="one-time-code" maxlength="7" required></div>
    <div class="error-text" id="tfa-err"></div>`;
  if (forced) {
    $('#root').innerHTML = `<div class="login-wrap"><form class="card login" id="tfa-form"><div class="brand"><img src="/favicon.svg" alt="">Set up two-factor sign-in</div>
      ${html}<button class="btn primary" style="width:100%;justify-content:center">Turn on</button>
      <button type="button" class="btn" style="width:100%;justify-content:center;margin-top:8px" data-action="logout">Sign out</button></form></div>`;
    $('#tfa-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      try { await api('POST', '/api/me/2fa/enable', { code: new FormData(e.target).get('code') }); toast('Two-factor sign-in is on'); await startApp(); }
      catch (err) { $('#tfa-err').textContent = err.message; }
    });
    return;
  }
  const f = await formModal('Two-factor sign-in', html, { okLabel: 'Turn on', submit: (d) => api('POST', '/api/me/2fa/enable', { code: d.code }) });
  if (f) { toast('Two-factor sign-in is on. You will be asked for a code when you sign in.'); state.user.totp_on = true; }
}

// ---------------- dashboard ----------------
const pct = (n, d) => (d ? Math.round((n / d) * 100) : 0);
const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;
const devLink = (a, right) => `<tr class="clickable" data-href="#/devices/${a.id}"><td>${statusDot(a)}<strong>${esc(a.hostname)}</strong>${a.client_name ? `<div class="small muted">${esc(a.client_name)}</div>` : ''}</td><td class="right">${right}</td></tr>`;
const listCard = (title, rows, empty, link = '') => `<div class="card flush"><h2 class="row" style="justify-content:space-between">${title}${link}</h2>
  <div class="table-wrap"><table class="dash"><tbody>${rows || `<tr><td class="empty">${empty}</td></tr>`}</tbody></table></div></div>`;

// ---- dashboard widgets: donuts, bar charts and count legends ----
// widget colours: the status-tile palette of the Network tab (green / orange / red / grey) plus a few accents
const WC = { red: '#ea5a44', amber: '#f2b233', blue: '#3fc6e0', gray: '#8d96a5', green: '#3ccf6e', pink: '#e2589b', teal: '#2a9d80', purple: '#9b7cf0', olive: '#b5b52a', orange: '#f08a3a' };
// parts: [[value, color, label, href?]]
function wLegend(parts) {
  return `<div class="wlegend">${parts.map(([v, c, l, href]) => `<${href ? `a href="${href}"` : 'div'} class="wl-row"><span class="wl-n" style="background:${c}">${v}</span><span class="wl-l">${esc(l)}</span></${href ? 'a' : 'div'}>`).join('')}</div>`;
}
function wDonut(parts, center) {
  const total = parts.reduce((s, [v]) => s + v, 0);
  const R = 42, C = 2 * Math.PI * R;
  let off = 0;
  const segs = total ? parts.filter(([v]) => v > 0).map(([v, c, l]) => {
    const len = (v / total) * C;
    const seg = `<circle r="${R}" cx="60" cy="60" fill="none" stroke="${c}" stroke-width="18" stroke-dasharray="${len} ${C - len}" stroke-dashoffset="${-off}" transform="rotate(-90 60 60)"><title>${esc(l)}: ${v}</title></circle>`;
    off += len;
    return seg;
  }).join('') : '';
  return `<svg class="wdonut" viewBox="0 0 120 120"><circle r="${R}" cx="60" cy="60" fill="none" stroke="var(--panel-2)" stroke-width="18"/>${segs}
    <text x="60" y="60" text-anchor="middle" dominant-baseline="central" class="wdonut-n">${center}</text></svg>`;
}
function wBars(parts) {
  const max = Math.max(...parts.map(([v]) => v), 0);
  const step = max <= 4 ? 1 : max <= 10 ? 2 : niceCeil(max / 5);
  const top = Math.max(step, Math.ceil(max / step) * step);
  const W = 170, H = 120, L = 22, B = 14, bw = (W - L) / parts.length;
  const y = (v) => H - B - (v / top) * (H - B - 6);
  const ticks = []; for (let v = 0; v <= top; v += step) ticks.push(v);
  return `<svg class="wbars" viewBox="0 0 ${W} ${H}">${ticks.map((v) => `<line x1="${L}" x2="${W}" y1="${y(v)}" y2="${y(v)}" class="wgrid-line"/><text x="${L - 4}" y="${y(v)}" class="wtick" text-anchor="end" dominant-baseline="central">${v}</text>`).join('')}
    ${parts.map(([v, c, l], i) => `<rect x="${L + i * bw + bw * 0.18}" y="${y(v)}" width="${bw * 0.64}" height="${Math.max(0, H - B - y(v))}" fill="${c}"><title>${esc(l)}: ${v}</title></rect>`).join('')}</svg>`;
}
function wHBars(parts) {
  const max = Math.max(...parts.map(([v]) => v), 1);
  return `<div class="whbars">${parts.map(([v, c, l]) => `<div class="whb-row"><div class="whb-track"><span style="width:${(v / max) * 100}%;background:${c}"></span></div></div>`).join('')}</div>`;
}
const widget = (title, sub, body, { span = 1, href = '' } = {}) => `<section class="wcard${span > 1 ? ` span-${span}` : ''}">
  <div class="wtitle">${href ? `<a href="${href}">${esc(title)}</a>` : esc(title)}</div><div class="wsub">${esc(sub)}</div><div class="wbody">${body}</div></section>`;
const wKpi = (title, value, icon, cls, href) => `<a class="wcard wkpi ${cls}" href="${href}"><div class="wtitle">${esc(title)}</div><div class="wkpi-v">${icon}<span>${value}</span></div></a>`;
const ICON_DEV = '<svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" stroke-width="2"><rect x="3" y="4" width="18" height="12" rx="1.5"/><path d="M8 20h8M12 16v4"/></svg>';
const ICON_WARN = '<svg viewBox="0 0 24 24" width="22" height="22"><path d="M12 2 22 12 12 22 2 12z" fill="#e53b2f"/><path d="M12 7v6M12 16.5v.5" stroke="#fff" stroke-width="2.4" stroke-linecap="round"/></svg>';

// Values the widgets share, computed once per refresh.
function dashCtx(d) {
  const t = d.totals, r = d.resources, p = d.patching, n = d.network, h = d.health, sv = d.servers, ws = d.workstations;
  const osColors = [WC.blue, WC.pink, WC.teal, WC.amber, WC.purple, WC.gray];
  const shortOs = (s) => s.replace(/^Microsoft /, '').replace(/ (Standard|Datacenter|Enterprise|Professional)\b.*$/, '').replace(/ GNU\/Linux/, '').replace(/ LTS$/, '');
  const osParts = d.os.slice(0, 5).map((o, i) => [o.n, osColors[i], shortOs(o.name)]);
  const otherOs = d.os.slice(5).reduce((s, o) => s + o.n, 0);
  if (otherOs) osParts.push([otherOs, WC.gray, 'Other']);
  return {
    d, t, r, p, n, h, sv, ws, osParts,
    failed: (d.jobs_24h.failed || 0) + (d.jobs_24h.timeout || 0) + (d.jobs_24h.lost || 0),
    trendRows: d.trend.map((x) => ({ ts: x.ts + 1800000, cpu: x.cpu, mem: x.mem, devices: pct(x.devices, t.devices), net: x.net })),
    reboot: [[sv.uptime.d30, WC.blue, 'Servers > 30 days'], [sv.uptime.d60, WC.pink, 'Servers > 60 days'], [sv.uptime.d90, WC.teal, 'Servers > 90 days'],
      [ws.uptime.d30, WC.purple, 'Workstations > 30 days'], [ws.uptime.d60, WC.olive, 'Workstations > 60 days'], [ws.uptime.d90, WC.orange, 'Workstations > 90 days']],
    patchParts: [[p.devices_security, WC.red, 'Security'], [p.devices_pending - p.devices_security, WC.amber, 'Pending'],
      [p.reboot_required, WC.blue, 'Reboot'], [p.never_scanned, WC.gray, 'Not scanned'], [p.up_to_date, WC.green, 'Up to date']],
    resParts: [[r.high_cpu, WC.red, 'High CPU'], [r.high_mem, WC.amber, 'High memory'], [r.low_disk, WC.orange, 'Low disk'],
      [Math.max(0, t.online - Math.max(r.high_cpu, r.high_mem, 0)), WC.green, 'Normal']],
    agentParts: [[d.agents.outdated, WC.amber, 'Updating'], [d.agents.offline, WC.gray, 'Offline'], [d.agents.current, WC.green, 'Up to date']],
    jobParts: [[d.jobs_24h.failed || 0, WC.red, 'Failed'], [d.jobs_24h.timeout || 0, WC.amber, 'Timed out'],
      [(d.jobs_24h.running || 0) + (d.jobs_24h.queued || 0), WC.blue, 'Running'], [d.jobs_24h.lost || 0, WC.gray, 'Lost'], [d.jobs_24h.success || 0, WC.green, 'Succeeded']],
    clientParts: [[d.clients.filter((c) => c.alerts).length, WC.red, 'With alerts'], [d.clients.filter((c) => !c.alerts && c.patches).length, WC.amber, 'Need patches'],
      [d.clients.filter((c) => !c.alerts && !c.patches && c.devices).length, WC.green, 'Healthy'], [d.clients.filter((c) => !c.devices).length, WC.gray, 'No devices']],
  };
}

const groupDonut = (g) => `<div class="wsplit">${wDonut([[g.problems.failing, WC.red, 'Failing'], [g.problems.warning, WC.amber, 'Warning'], [g.problems.healthy, WC.gray, 'Healthy']], g.total)}
  ${wLegend([[g.problems.failing, WC.red, 'Failing', '#/alerts'], [g.problems.warning, WC.amber, 'Warning', '#/alerts'], [g.problems.healthy, WC.gray, 'Healthy']])}</div>`;
const groupBars = (g) => `<div class="wsplit">${wBars([[g.status.offline, WC.red, 'Offline'], [g.status.reboot, WC.blue, 'Reboot'], [g.status.patches, WC.gray, 'Patches pending'], [g.status.online, WC.green, 'Online']])}
  ${wLegend([[g.status.offline, WC.red, 'Offline'], [g.status.reboot, WC.blue, 'Reboot'], [g.status.patches, WC.gray, 'Patches'], [g.status.online, WC.green, 'Online']])}</div>`;
const warnKpi = (title, v, href) => wKpi(title, v, v ? ICON_WARN : '', v ? 'bad' : 'ok', href);
const COLLECTING = '<div class="muted">Collecting data… (hourly points appear as devices report)</div>';

/**
 * Every dashboard panel. span = default width in columns (1-4); group = section in the "Add widget" list;
 * hidden: true = available but not on the default dashboard.
 */
const DASH_WIDGETS = [
  { id: 'kpi-devices', group: 'Numbers', title: 'Devices', span: 1, render: (c) => wKpi('Devices', c.t.devices, ICON_DEV, '', '#/devices') },
  { id: 'kpi-problems', group: 'Numbers', title: 'Problem devices', span: 1, render: (c) => warnKpi('Problem devices', c.d.problem_devices, '#/devices') },
  { id: 'kpi-alerts', group: 'Numbers', title: 'Active alerts', span: 1, render: (c) => warnKpi('Active alerts', c.t.open_alerts, '#/alerts') },
  { id: 'kpi-security', group: 'Numbers', title: 'Security patches missing', span: 1, render: (c) => warnKpi('Security patches missing', c.p.devices_security, '#/patching') },
  { id: 'kpi-online', group: 'Numbers', title: 'Online devices', span: 1, hidden: true, render: (c) => wKpi('Online devices', c.t.online, ICON_DEV, 'ok', '#/devices') },
  { id: 'kpi-offline', group: 'Numbers', title: 'Offline devices', span: 1, hidden: true, render: (c) => warnKpi('Offline devices', c.t.offline, '#/devices') },
  { id: 'kpi-patches', group: 'Numbers', title: 'Pending patches', span: 1, hidden: true, render: (c) => warnKpi('Pending patches', c.p.pending, '#/patching') },
  { id: 'kpi-reboot', group: 'Numbers', title: 'Reboot required', span: 1, hidden: true, render: (c) => warnKpi('Reboot required', c.p.reboot_required, '#/patching') },
  { id: 'kpi-failed-jobs', group: 'Numbers', title: 'Failed jobs (24 h)', span: 1, hidden: true, render: (c) => warnKpi('Failed jobs (24 h)', c.failed, '#/jobs') },
  { id: 'kpi-clients', group: 'Numbers', title: 'Clients', span: 1, hidden: true, render: (c) => wKpi('Clients', c.t.clients, '', '', '#/clients') },
  { id: 'kpi-software', group: 'Numbers', title: 'Software titles', span: 1, hidden: true, render: (c) => wKpi('Software titles', c.t.software_titles, '', '', '#/software') },

  { id: 'problem-servers', group: 'Charts', title: 'Problem servers', span: 1, render: (c) => widget('Problem servers', 'With one or more active alerts', groupDonut(c.sv)) },
  { id: 'server-status', group: 'Charts', title: 'Server status', span: 1, render: (c) => widget('Server status', 'All clients', groupBars(c.sv)) },
  { id: 'problem-workstations', group: 'Charts', title: 'Problem workstations', span: 1, render: (c) => widget('Problem workstations', 'With one or more active alerts', groupDonut(c.ws)) },
  { id: 'workstation-status', group: 'Charts', title: 'Workstation status', span: 1, render: (c) => widget('Workstation status', 'All clients', groupBars(c.ws)) },
  { id: 'device-types', group: 'Charts', title: 'Device types', span: 1, render: (c) => {
    const parts = (c.d.device_classes || []).map((x) => [x.n, CLASS_INFO[x.class][1], `${CLASS_INFO[x.class][0]}s`.replace('Virtual machines', 'Virtual machines').replace(/machines?s$/, 'machines')]);
    return widget('Device types', 'Desktops, laptops, servers and VMs', `<div class="wsplit">${wDonut(parts, c.t.devices)}${wLegend(parts)}</div>`);
  } },
  { id: 'compliance', group: 'Charts', title: 'Policy compliance', span: 1, render: (c) => {
    const s = c.d.compliance || { policies: 0 };
    const parts = [[s.compliant || 0, WC.green, 'Compliant', '#/policies'], [s.non_compliant || 0, WC.red, 'Not compliant', '#/policies'], [s.not_checked || 0, WC.gray, 'Not checked', '#/policies']];
    return widget('Policy compliance', `${plural(s.policies, 'enabled policy').replace('policys', 'policies')} · device checks`, s.policies
      ? `<div class="wsplit">${wDonut(parts, `${(s.compliant + s.non_compliant) ? Math.round((s.compliant / (s.compliant + s.non_compliant)) * 100) : 0}%`)}${wLegend(parts)}</div>`
      : '<div class="small muted">No policies yet. <a href="#/policies">Create one →</a></div>', { href: '#/policies' });
  } },
  { id: 'devices-os', group: 'Charts', title: 'Devices by OS', span: 1, render: (c) => widget('Devices by OS', 'All clients', `<div class="wsplit">${wDonut(c.osParts, c.t.devices)}${wLegend(c.osParts.map(([v, col, l]) => [v, col, l.length > 26 ? `${l.slice(0, 25)}…` : l]))}</div>`) },
  { id: 'reboot-time', group: 'Charts', title: 'Last reboot time', span: 2, render: (c) => widget('Last reboot time', 'Online devices', `<div class="wsplit wide">${wHBars(c.reboot)}${wLegend(c.reboot)}</div>`) },
  { id: 'patch-status', group: 'Charts', title: 'Patch status', span: 1, render: (c) => widget('Patch status', 'All devices', `<div class="wsplit">${wBars(c.patchParts)}${wLegend(c.patchParts.map(([v, col, l]) => [v, col, l, '#/patching']))}</div>`, { href: '#/patching' }) },
  { id: 'resource-alerts', group: 'Charts', title: 'Resource alerts', span: 1, render: (c) => widget('Resource alerts', `Over ${c.r.thresholds.cpu}% CPU / ${c.r.thresholds.mem}% memory / ${c.r.thresholds.disk}% disk`, `<div class="wsplit">${wBars(c.resParts)}${wLegend(c.resParts)}</div>`) },
  { id: 'agent-status', group: 'Charts', title: 'Agent status', span: 1, render: (c) => widget('Agent status', 'HostPilot agents', `<div class="wsplit">${wBars(c.agentParts)}${wLegend(c.agentParts)}</div>`) },
  { id: 'jobs-24h', group: 'Charts', title: 'Jobs (24 h)', span: 1, render: (c) => widget('Jobs (24 h)', 'Scripts and tasks', `<div class="wsplit">${wBars(c.jobParts)}${wLegend(c.jobParts.map(([v, col, l]) => [v, col, l, '#/jobs']))}</div>`, { href: '#/jobs' }) },
  { id: 'network-now', group: 'Charts', title: 'Network right now', span: 1, render: (c) => widget('Network right now', `${plural(c.n.reporting, 'device')} reporting`, `<div class="wnet"><div><div class="small muted">Download</div><div class="big" style="color:${WC.teal}">${fmtBits(c.n.total_rx * 8)}</div></div>
      <div><div class="small muted">Upload</div><div class="big" style="color:${WC.pink}">${fmtBits(c.n.total_tx * 8)}</div></div></div>`) },
  { id: 'avg-utilisation', group: 'Charts', title: 'Average utilisation', span: 1, render: (c) => widget('Average utilisation', 'Online devices', `<div class="dash-meter"><span class="small">CPU</span>${meter(c.r.avg_cpu)}</div><div class="dash-meter"><span class="small">Memory</span>${meter(c.r.avg_mem)}</div><div class="dash-meter"><span class="small">Fullest disk</span>${meter(c.r.avg_disk)}</div>`) },
  { id: 'clients-chart', group: 'Charts', title: 'Clients', span: 1, render: (c) => widget('Clients', `${plural(c.t.clients, 'client')}${c.t.unassigned ? ` · ${plural(c.t.unassigned, 'device')} unassigned` : ''}`, `<div class="wsplit">${wDonut(c.clientParts, c.t.clients)}${wLegend(c.clientParts.map(([v, col, l]) => [v, col, l, '#/clients']))}</div>`, { href: '#/clients' }) },
  { id: 'fleet-trend', group: 'Charts', title: 'Fleet trend (24 h)', span: 2, render: (c) => widget('Fleet trend (24 h)', 'Devices reporting, average CPU and memory', c.trendRows.length > 1 ? chart(c.trendRows, [['devices', 'Devices reporting %', 'var(--ok)'], ['cpu', 'Avg CPU', 'var(--c1)'], ['mem', 'Avg memory', 'var(--c2)']], { hours: 24 }) : COLLECTING) },
  { id: 'network-trend', group: 'Charts', title: 'Network traffic (24 h)', span: 2, render: (c) => widget('Network traffic (24 h)', 'Whole fleet, download + upload', c.trendRows.filter((x) => x.net != null).length > 1 ? chart(c.trendRows, [['net', 'Download + upload', 'var(--c4)']], { hours: 24, rate: true }) : COLLECTING) },

  { id: 'network-devices', group: 'Charts', title: 'Discovered network devices', span: 1, render: (c) => {
    const rows = (c.d.net_devices || []).slice().sort((x, y) => y.n - x.n);
    const parts = rows.slice(0, 6).map((r) => [r.n, (NET_TYPE_INFO[r.type] || NET_TYPE_INFO.unknown)[1], (NET_TYPE_INFO[r.type] || NET_TYPE_INFO.unknown)[0], '#/network']);
    const rest = rows.slice(6).reduce((s, r) => s + r.n, 0);
    if (rest) parts.push([rest, WC.gray, 'Other', '#/network']);
    const total = rows.reduce((s, r) => s + r.n, 0);
    return widget('Discovered network devices', `${plural(c.d.networks || 0, 'network')} scanned`, total ? `<div class="wsplit">${wDonut(parts, total)}${wLegend(parts)}</div>`
      : '<div class="muted small">No networks scanned yet. <a href="#/network">Add a network →</a></div>', { href: '#/network' });
  } },
  { id: 'list-alerts', group: 'Lists', title: 'Active alerts', span: 1, render: (c) => listCard('Active alerts', c.d.recent_alerts.map((a) => `<tr class="clickable" data-href="#/devices/${a.agent_id}/alerts"><td>${badge(a.severity, a.severity === 'critical' ? 'bad' : 'warn')}</td><td><strong>${esc(a.hostname)}</strong><div class="small muted">${esc(a.message)}</div></td><td class="right muted small nowrap">${fmtAgo(a.created_at)}</td></tr>`).join(''), 'No active alerts 🎉', '<a href="#/alerts" class="small">All alerts →</a>') },
  { id: 'list-clients', group: 'Lists', title: 'Clients list', span: 1, render: (c) => listCard('Clients', c.d.clients.slice(0, 8).map((x) => `<tr class="clickable" data-href="#/clients/${x.id}"><td><strong>${esc(x.name)}</strong><div class="small muted">${x.online}/${x.devices} online</div></td>
      <td class="right">${x.alerts ? badge(`${x.alerts} alert${x.alerts > 1 ? 's' : ''}`, 'bad') : ''} ${x.patches ? badge(`${x.patches} patches`, 'warn') : ''}${!x.alerts && !x.patches ? badge('healthy', 'ok') : ''}</td></tr>`).join(''), 'No clients yet', '<a href="#/clients" class="small">All clients →</a>') },
  { id: 'list-network', group: 'Lists', title: 'Top network users', span: 1, render: (c) => listCard('Top network users', c.n.top.map((a) => devLink(a, `<span class="small"><span style="color:var(--c4)">↓ ${fmtBits(a.rx * 8)}</span> · <span style="color:var(--c5)">↑ ${fmtBits(a.tx * 8)}</span></span>`)).join(''), 'No network data yet') },
  { id: 'list-cpu', group: 'Lists', title: 'Highest CPU', span: 1, render: (c) => listCard('Highest CPU', c.r.top_cpu.map((a) => devLink(a, `<div style="min-width:130px">${meter(a.value)}</div>`)).join(''), 'No data') },
  { id: 'list-memory', group: 'Lists', title: 'Highest memory', span: 1, render: (c) => listCard('Highest memory', c.r.top_mem.map((a) => devLink(a, `<div style="min-width:130px">${meter(a.value)}</div>`)).join(''), 'No data') },
  { id: 'list-disks', group: 'Lists', title: 'Fullest disks', span: 1, render: (c) => listCard('Fullest disks', c.r.top_disk.map((a) => devLink(a, `<div style="min-width:130px">${meter(a.value)}</div>`)).join(''), 'No data') },
  { id: 'list-offline', group: 'Lists', title: 'Recently offline', span: 1, render: (c) => listCard('Recently offline', c.h.recently_offline.map((a) => devLink(a, `<span class="small muted">${fmtAgo(a.last_seen)}</span>`)).join(''), 'All devices are online 🎉',
      c.h.long_offline_count ? `<span class="small bad-text">${c.h.long_offline_count} offline &gt; 7 days</span>` : '') },
  { id: 'list-uptime', group: 'Lists', title: 'Running longest without reboot', span: 1, render: (c) => listCard('Running longest without reboot', c.h.long_uptime.map((a) => devLink(a, `<span class="small">${fmtDur(Date.now() - a.boot_time)}</span>`)).join(''), 'No device has been up for more than 30 days',
      c.h.long_uptime_count ? `<span class="small muted">${c.h.long_uptime_count} up &gt; 30 days</span>` : '') },
  { id: 'list-patches', group: 'Lists', title: 'Devices needing patches', span: 1, hidden: true, render: (c) => listCard('Devices needing patches', c.p.top.map((a) => devLink(a, `${a.security ? badge(`${a.security} security`, 'bad') + ' ' : ''}${badge(`${a.pending} pending`, 'warn')}${a.reboot ? ' ' + badge('reboot', 'info') : ''}`)).join(''), 'Everything scanned is up to date', '<a href="#/patching" class="small">Patching →</a>') },
  { id: 'list-schedules', group: 'Lists', title: 'Scheduled automation', span: 1, render: (c) => listCard('Scheduled automation', c.d.schedules.map((s) => `<tr class="clickable" data-href="#/automation"><td><strong>${esc(s.name || s.script)}</strong><div class="small muted">${esc(s.script)} · every ${fmtDur(s.interval_minutes * 60000)}</div></td>
      <td class="right small nowrap">${s.next_run <= Date.now() ? 'due now' : `in ${fmtDur(s.next_run - Date.now())}`}</td></tr>`).join(''), 'No scheduled tasks', '<a href="#/automation" class="small">Automation →</a>') },
  { id: 'list-jobs', group: 'Lists', title: 'Recent jobs', span: 1, render: (c) => listCard('Recent jobs', c.d.recent_jobs.map((j) => `<tr class="clickable" data-job="${j.id}"><td>${badge(j.status)}</td><td><strong>${esc(j.name)}</strong><div class="small muted">${esc(j.hostname)} · ${esc(j.created_by)}</div></td><td class="right muted small nowrap">${fmtAgo(j.created_at)}</td></tr>`).join(''), 'No jobs yet', '<a href="#/jobs" class="small">Job history →</a>') },
  { id: 'list-failed-jobs', group: 'Lists', title: 'Failed jobs (24 h)', span: 1, render: (c) => listCard('Failed jobs (24 h)', c.d.failed_jobs.map((j) => `<tr class="clickable" data-job="${j.id}"><td>${badge(j.status)}</td><td><strong>${esc(j.name)}</strong><div class="small muted">${esc(j.hostname)}</div></td><td class="right muted small nowrap">${fmtAgo(j.created_at)}</td></tr>`).join(''), 'No failed jobs 🎉') },
  { id: 'list-activity', group: 'Lists', title: 'Recent activity (admins)', span: 1, render: (c) => (c.d.activity ? listCard('Recent activity', c.d.activity.map((x) => `<tr><td><strong>${esc(x.username)}</strong> <span class="mono small">${esc(x.action)}</span><div class="small muted">${esc(x.detail || '')}</div></td><td class="right muted small nowrap">${fmtAgo(x.ts)}</td></tr>`).join(''), 'No activity yet', '<a href="#/settings" class="small">Audit log →</a>')
      : widget('Recent activity', 'Admins only', '<div class="muted small">The audit log is only shown to admins.</div>')) },
];
const WIDGET_BY_ID = new Map(DASH_WIDGETS.map((w) => [w.id, w]));
const DEFAULT_LAYOUT = () => DASH_WIDGETS.filter((w) => !w.hidden).map((w) => ({ id: w.id, span: w.span }));

async function pageDashboard(view) {
  let layout = null;
  try { layout = (await api('GET', '/api/me/dashboard')).layout; } catch { /* use default */ }
  layout = (layout || DEFAULT_LAYOUT()).filter((w) => WIDGET_BY_ID.has(w.id));
  let editing = false, data = null, saveTimer = null, dragId = null;

  const save = () => {
    clearTimeout(saveTimer);
    saveTimer = setTimeout(() => api('PUT', '/api/me/dashboard', { layout }).catch((e) => toast(`Couldn't save the layout: ${e.message}`, 'error')), 400);
  };
  const cell = (w, ctx) => {
    const def = WIDGET_BY_ID.get(w.id);
    let html;
    try { html = def.render(ctx); } catch (e) { html = widget(def.title, 'Error', `<div class="small bad-text">${esc(e.message)}</div>`); }
    const tools = editing ? `<div class="wedit" data-stop>
        <span class="wedit-handle" title="Drag to move">⠿</span>
        <button class="btn sm" data-w="left" title="Move earlier">←</button><button class="btn sm" data-w="right" title="Move later">→</button>
        <select data-w="span" title="Width">${[1, 2, 3, 4].map((s) => `<option value="${s}" ${s === w.span ? 'selected' : ''}>${s === 1 ? '1 column' : `${s} columns`}</option>`).join('')}</select>
        <button class="btn sm danger" data-w="remove" title="Remove from dashboard">✕</button></div>` : '';
    return `<div class="wcell span-${w.span}${def.id.startsWith('kpi-') ? ' kpi' : ''}" data-wid="${w.id}"${editing ? ' draggable="true"' : ''}>${tools}${html}</div>`;
  };

  const render = () => {
    if (!data) return;
    const t = data.totals;
    const hiddenList = DASH_WIDGETS.filter((w) => !layout.some((l) => l.id === w.id));
    const head = `<div class="page-head"><h1>Dashboard</h1><div class="row">
      ${editing ? `<select id="dash-add" style="width:auto"><option value="">+ Add widget…</option>${['Numbers', 'Charts', 'Lists'].map((g) => {
        const items = hiddenList.filter((w) => w.group === g);
        return items.length ? `<optgroup label="${g}">${items.map((w) => `<option value="${w.id}">${esc(w.title)}</option>`).join('')}</optgroup>` : '';
      }).join('')}</select>
        <button class="btn" id="dash-reset">Reset to default</button><button class="btn primary" id="dash-done">Done</button>`
      : `<span class="small muted">Updated ${new Date(data.generated_at).toLocaleTimeString()} · refreshes every 15 s</span><button class="btn" id="dash-edit">Customize</button>`}</div></div>`;
    if (t.devices === 0 && !editing) {
      view.innerHTML = `${head}<div class="card"><h2>Get started</h2>
        <p>1. Create a <a href="#/clients">client</a>. 2. On the client page, download the installer (Setup.exe or .sh) or copy the one-line command. 3. Run it on your Windows or Linux hosts. They appear here within a minute.</p></div>`;
    } else {
      const ctx = dashCtx(data);
      view.innerHTML = `${head}${editing ? '<div class="dash-hint small muted">Drag widgets (or use ← →) to reorder, pick a width, remove with ✕, and add more from “Add widget”. Changes save automatically.</div>' : ''}
        <div class="wgrid${editing ? ' editing' : ''}" id="dash-grid">${layout.map((w) => cell(w, ctx)).join('') || '<div class="card muted">No widgets. Use “Add widget” to put some back.</div>'}</div>`;
    }
    $('#dash-edit')?.addEventListener('click', () => { editing = true; render(); });
    $('#dash-done')?.addEventListener('click', () => { editing = false; save(); render(); toast('Dashboard saved'); });
    $('#dash-reset')?.addEventListener('click', guard(async () => {
      if (!await confirmDialog('Reset the dashboard to the default widgets and order?', { okLabel: 'Reset' })) return;
      layout = DEFAULT_LAYOUT();
      await api('PUT', '/api/me/dashboard', { layout: null });
      render();
    }));
    $('#dash-add')?.addEventListener('change', (e) => {
      const def = WIDGET_BY_ID.get(e.target.value);
      if (!def) return;
      layout.push({ id: def.id, span: def.span });
      save(); render();
      $(`[data-wid="${def.id}"]`)?.scrollIntoView({ behavior: 'smooth', block: 'center' });
    });
  };

  // edit controls (delegated, so they survive re-renders)
  const idx = (el) => layout.findIndex((w) => w.id === el.closest('[data-wid]')?.dataset.wid);
  view.addEventListener('click', (e) => {
    if (!editing || !e.target.closest('.wcell')) return;
    e.stopPropagation(); // widget links and rows are inactive while editing
    const b = e.target.closest('[data-w]');
    if (b?.dataset.w === 'span') return; // let the width dropdown open
    e.preventDefault();
    if (!b) return;
    const i = idx(b);
    if (i < 0) return;
    if (b.dataset.w === 'remove') layout.splice(i, 1);
    if (b.dataset.w === 'left' && i > 0) [layout[i - 1], layout[i]] = [layout[i], layout[i - 1]];
    if (b.dataset.w === 'right' && i < layout.length - 1) [layout[i + 1], layout[i]] = [layout[i], layout[i + 1]];
    if (b.dataset.w !== 'span') { save(); render(); }
  }, { capture: true, signal: state.pageAbort.signal });
  view.addEventListener('change', (e) => {
    const s = e.target.closest('[data-w="span"]');
    if (!s) return;
    const i = idx(s);
    if (i >= 0) { layout[i].span = Number(s.value); save(); render(); }
  }, { capture: false, signal: state.pageAbort.signal });
  // drag and drop (mouse); phones use the ← → buttons
  view.addEventListener('dragstart', (e) => {
    const c = e.target.closest?.('.wcell');
    if (!editing || !c) return;
    dragId = c.dataset.wid;
    c.classList.add('dragging');
    e.dataTransfer.effectAllowed = 'move';
    e.dataTransfer.setData('text/plain', dragId);
  }, { capture: false, signal: state.pageAbort.signal });
  view.addEventListener('dragover', (e) => {
    if (!dragId) return;
    const c = e.target.closest('.wcell');
    if (!c || c.dataset.wid === dragId) return;
    e.preventDefault();
    const r = c.getBoundingClientRect();
    const after = e.clientX > r.left + r.width / 2;
    view.querySelectorAll('.drop-before,.drop-after').forEach((x) => x.classList.remove('drop-before', 'drop-after'));
    c.classList.add(after ? 'drop-after' : 'drop-before');
  }, { capture: false, signal: state.pageAbort.signal });
  view.addEventListener('drop', (e) => {
    if (!dragId) return;
    e.preventDefault();
    const c = e.target.closest('.wcell');
    const from = layout.findIndex((w) => w.id === dragId);
    if (c && from >= 0 && c.dataset.wid !== dragId) {
      const [moved] = layout.splice(from, 1);
      let to = layout.findIndex((w) => w.id === c.dataset.wid);
      if (c.classList.contains('drop-after')) to += 1;
      layout.splice(to, 0, moved);
      save();
    }
    dragId = null;
    render();
  }, { capture: false, signal: state.pageAbort.signal });
  view.addEventListener('dragend', () => { if (dragId) { dragId = null; render(); } }, { signal: state.pageAbort.signal });

  const load = async () => {
    if (editing && data) return; // don't redraw under the user's hands
    data = await api('GET', '/api/dashboard');
    render();
  };
  await load();
  every(15000, load);
}

// ---------------- network discovery & topology ----------------
const NET_TYPE_INFO = {
  router: ['Router', WC.blue], firewall: ['Firewall', WC.red], switch: ['Switch', WC.teal], access_point: ['Access point', WC.purple],
  server: ['Server', '#2563eb'], workstation: ['Workstation', WC.pink], printer: ['Printer', WC.orange], camera: ['Camera', '#0ea5e9'],
  nas: ['NAS / storage', WC.olive], voip: ['VoIP phone', '#14b8a6'], phone: ['Phone / tablet', '#a855f7'], media: ['Media / TV', '#f43f5e'],
  iot: ['IoT / smart home', WC.amber], unknown: ['Unknown', WC.gray],
};
const NET_ORDER = Object.keys(NET_TYPE_INFO);
const ic = (d) => `<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">${d}</svg>`;
const NET_ICONS = {
  internet: ic('<path d="M7 18a4.5 4.5 0 0 1-.6-8.96A6 6 0 0 1 18 8.5a4 4 0 0 1 0 9.5z"/>'),
  router: ic('<rect x="3" y="13" width="18" height="7" rx="2"/><path d="M7 16.5h.01M11 16.5h.01M8 13l-2-6M16 13l2-6"/>'),
  firewall: ic('<rect x="3" y="4" width="18" height="16" rx="1.5"/><path d="M3 9.3h18M3 14.6h18M9 4v5.3M15 9.3v5.3M9 14.6V20"/>'),
  switch: ic('<rect x="2" y="7" width="20" height="10" rx="2"/><path d="M6 11h1M9 11h1M12 11h1M15 11h1M18 11h0M6 14h12"/>'),
  access_point: ic('<path d="M5 12.5a10 10 0 0 1 14 0M8.5 15.5a5 5 0 0 1 7 0"/><circle cx="12" cy="18.5" r="1"/><path d="M2 9.3a14.5 14.5 0 0 1 20 0"/>'),
  server: ic('<rect x="4" y="3" width="16" height="7" rx="1.5"/><rect x="4" y="14" width="16" height="7" rx="1.5"/><path d="M8 6.5h.01M8 17.5h.01"/>'),
  workstation: ic('<rect x="3" y="4" width="18" height="12" rx="1.5"/><path d="M8 20h8M12 16v4"/>'),
  printer: ic('<path d="M6 9V3h12v6"/><rect x="3" y="9" width="18" height="8" rx="2"/><path d="M6 14h12v7H6z"/>'),
  camera: ic('<path d="M3 8h13l5-3v14l-5-3H3z"/><circle cx="9.5" cy="12" r="2.5"/>'),
  nas: ic('<rect x="5" y="2" width="14" height="20" rx="2"/><path d="M9 6h6M9 10h6M12 17h.01"/>'),
  voip: ic('<path d="M5 3h4l2 5-3 2a11 11 0 0 0 6 6l2-3 5 2v4a2 2 0 0 1-2 2A17 17 0 0 1 3 5a2 2 0 0 1 2-2"/>'),
  phone: ic('<rect x="7" y="2" width="10" height="20" rx="2"/><path d="M11 18h2"/>'),
  media: ic('<rect x="2" y="5" width="20" height="13" rx="2"/><path d="M8 21h8"/><path d="m10 9 5 2.5-5 2.5z"/>'),
  iot: ic('<path d="M9 18h6M10 21h4M12 3a6 6 0 0 0-3.5 10.9c.6.5 1 1.2 1 2V16h5v-.1c0-.8.4-1.5 1-2A6 6 0 0 0 12 3"/>'),
  unknown: ic('<circle cx="12" cy="12" r="9"/><path d="M9.5 9a2.5 2.5 0 1 1 3.5 2.3c-.7.3-1 .9-1 1.7M12 17h.01"/>'),
};
const netName = (d) => d.name || d.hostname || d.ip;
const PORT_NAMES = { 21: 'FTP', 22: 'SSH', 23: 'Telnet', 53: 'DNS', 80: 'HTTP', 135: 'RPC', 139: 'NetBIOS', 443: 'HTTPS', 445: 'SMB', 515: 'LPD', 548: 'AFP', 554: 'RTSP', 631: 'IPP',
  1883: 'MQTT', 3389: 'RDP', 5000: 'UPnP/NAS', 5001: 'NAS (HTTPS)', 5060: 'SIP', 5900: 'VNC', 6668: 'Tuya', 7547: 'TR-069', 8000: 'HTTP alt', 8008: 'Cast', 8009: 'Cast',
  8080: 'HTTP alt', 8443: 'HTTPS alt', 8883: 'MQTT (TLS)', 9100: 'Printing', 37777: 'Dahua', 62078: 'iOS sync' };
const netTypeBadge = (t) => { const [l, c] = NET_TYPE_INFO[t] || NET_TYPE_INFO.unknown; return `<span class="ntype" style="--c:${c}">${NET_ICONS[t] || NET_ICONS.unknown}${l}</span>`; };

async function pageNetworks(view) {
  const draw = async () => {
    const nets = await api('GET', '/api/networks');
    view.innerHTML = `<div class="page-head"><h1>Network discovery</h1>${can('tech') ? '<button class="btn primary" id="net-add">+ Add network</button>' : ''}</div>
      <p class="muted small" style="margin-top:-8px">A HostPilot device on each network acts as the probe: it scans the subnet, identifies what it finds (routers, firewalls, switches, access points, computers, printers, cameras, IoT…) and maps the topology.</p>
      ${nets.length ? `<div class="grid cols-3">${nets.map((n) => `<a class="card netcard" href="#/network/${n.id}">
        <div class="row" style="justify-content:space-between"><strong>${esc(n.name)}</strong>${n.scanning ? badge('scanning…', 'info') : n.scan_error ? badge('scan failed', 'bad') : ''}</div>
        <div class="small muted">${esc(n.subnet)}${n.client_name ? ` · ${esc(n.client_name)}` : ''} · probe: ${esc(n.probe?.hostname || 'none')}</div>
        <div class="netcard-n"><span class="big">${n.total}</span> devices <span class="small muted">(${n.online} online)</span></div>
        <div class="netcard-types">${NET_ORDER.filter((t) => n.by_type[t]).map((t) => `<span title="${NET_TYPE_INFO[t][0]}" style="color:${NET_TYPE_INFO[t][1]}">${NET_ICONS[t]}<b>${n.by_type[t]}</b></span>`).join('') || '<span class="small muted">Not scanned yet</span>'}</div>
        <div class="small muted">${n.last_scan_at ? `Scanned ${fmtAgo(n.last_scan_at)}` : 'Never scanned'}${n.scan_hours ? ` · rescans every ${n.scan_hours} h` : ' · manual scans'}</div></a>`).join('')}</div>`
      : `<div class="card"><h2>No networks yet</h2><p>Click <strong>Add network</strong>, pick a device with the HostPilot agent on that network, and confirm its subnet (for example 192.168.1.0/24). The first scan takes about a minute.</p></div>`}`;
    $('#net-add')?.addEventListener('click', () => networkModal(null));
  };
  await draw();
  every(15000, draw);
}

async function networkModal(n) {
  const [agents, clients] = await Promise.all([api('GET', '/api/agents'), api('GET', '/api/clients')]);
  agents.sort((x, y) => (y.online - x.online) || x.hostname.localeCompare(y.hostname));
  const m = openModal(n ? `Edit ${n.name}` : 'Add network', `<form id="nw-form">
    <div class="field"><label>Name</label><input type="text" name="name" required maxlength="100" value="${esc(n?.name || '')}" placeholder="e.g. Head office LAN"></div>
    <div class="field"><label>Probe device (runs the scan)</label><select name="probe_agent_id" required>${agents.map((a) => `<option value="${a.id}" ${a.id === n?.probe_agent_id ? 'selected' : ''}>${esc(a.hostname)}${a.client_name ? ` (${esc(a.client_name)})` : ''}${a.online ? '' : ' (offline)'}</option>`).join('')}</select></div>
    <div class="field"><label>Subnet</label><input type="text" name="subnet" required value="${esc(n?.subnet || '')}" placeholder="192.168.1.0/24"><div class="small muted" id="nw-sugg"></div></div>
    <div class="form-grid">
      <div class="field"><label>Client (optional)</label><select name="client_id"><option value="">—</option>${clients.map((c) => `<option value="${c.id}" ${c.id === n?.client_id ? 'selected' : ''}>${esc(c.name)}</option>`).join('')}</select></div>
      <div class="field"><label>Rescan</label><select name="scan_hours">${[[0, 'Manually only'], [6, 'Every 6 hours'], [12, 'Every 12 hours'], [24, 'Daily'], [168, 'Weekly']].map(([v, l]) => `<option value="${v}" ${(n?.scan_hours ?? 24) === v ? 'selected' : ''}>${l}</option>`).join('')}</select></div>
    </div>
    <div class="field"><label>SNMP community (optional)</label><input type="text" name="community" value="${n ? '' : 'public'}" placeholder="${n?.community_set ? 'unchanged (leave blank to keep)' : 'public'}" autocomplete="off">
      <div class="small muted">Read-only SNMP lets switches, routers and firewalls report their model. Leave as "public" if you haven't changed it.</div></div>
    ${n ? '' : '<label class="check"><input type="checkbox" name="scan_now" checked> Scan now</label>'}
    <p class="small muted">Only private address ranges can be scanned (up to a /20). Some security tools flag network scans; let your client know.</p></form>`,
  { foot: `<button class="btn" data-action="close-modal">Cancel</button><button class="btn primary" form="nw-form">${n ? 'Save' : 'Add and scan'}</button>` });
  const f = $('#nw-form', m);
  const suggest = async () => {
    const id = f.elements.probe_agent_id.value;
    if (!id) return;
    const subs = await api('GET', `/api/agents/${id}/subnets`).catch(() => []);
    $('#nw-sugg', m).innerHTML = subs.length ? `This device is on: ${subs.map((s) => `<a href="#" data-sub="${s}">${s}</a>`).join(', ')}` : '';
    if (!f.elements.subnet.value && subs[0]) f.elements.subnet.value = subs[0];
  };
  f.elements.probe_agent_id.addEventListener('change', suggest);
  $('#nw-sugg', m).addEventListener('click', (e) => { const a = e.target.closest('[data-sub]'); if (a) { e.preventDefault(); f.elements.subnet.value = a.dataset.sub; } });
  suggest();
  f.addEventListener('submit', guard(async (e) => {
    e.preventDefault();
    const v = Object.fromEntries(new FormData(f));
    v.scan_now = !!f.elements.scan_now?.checked;
    if (n && !v.community) delete v.community;
    const r = n ? await api('PUT', `/api/networks/${n.id}`, v) : await api('POST', '/api/networks', v);
    closeModal();
    toast(n ? 'Network saved' : 'Network added. The first scan takes about a minute.');
    if (location.hash === `#/network/${r.id}`) router(); else location.hash = `#/network/${r.id}`;
  }));
}

async function pageNetwork(view, id, tab = 'map') {
  let n = null, filter = '', q = '';
  const draw = async () => {
    n = await api('GET', `/api/networks/${id}`);
    const ds = n.devices;
    const head = `<div class="page-head"><div><h1>${esc(n.name)}</h1>
        <div class="small muted" style="margin-top:4px">${esc(n.subnet)} · gateway ${esc(n.gateway || '?')} · probe ${n.probe ? `<a href="#/devices/${n.probe.id}">${esc(n.probe.hostname)}</a>` : 'none'}
        · ${n.scanning ? badge('scanning…', 'info') : n.last_scan_at ? `scanned ${fmtAgo(n.last_scan_at)}` : 'never scanned'}</div></div>
      <div class="row">${can('tech') ? `<button class="btn primary" id="nw-scan" ${n.scanning ? 'disabled' : ''}>${n.scanning ? 'Scanning…' : 'Scan now'}</button>
        <button class="btn" id="nw-edit">Edit</button><button class="btn danger" id="nw-del">Delete</button>` : ''}</div></div>
      ${n.scan_error ? `<div class="card" style="border-color:var(--bad);margin-bottom:12px"><strong>Last scan failed:</strong> <span class="small">${esc(cleanErr(n.scan_error))}</span></div>` : ''}
      <div class="netsum">${NET_ORDER.filter((t) => n.by_type[t]).map((t) => `<a href="#" data-ftype="${t}" class="${filter === t ? 'on' : ''}">${netTypeBadge(t)}<b>${n.by_type[t]}</b></a>`).join('')}</div>
      <nav class="tabs"><a href="#/network/${id}/map" class="${tab === 'map' ? 'active' : ''}">Topology map</a><a href="#/network/${id}/devices" class="${tab === 'devices' ? 'active' : ''}">Devices (${ds.length})</a></nav>`;
    if (!ds.length) {
      view.innerHTML = `${head}<div class="card muted">${n.scanning ? 'Scanning the network… devices appear here in about a minute.' : 'No devices yet. Click Scan now.'}</div>`;
    } else if (tab === 'devices') {
      const list = ds.filter((d) => (!filter || d.type === filter) && (!q || [netName(d), d.ip, d.mac, d.vendor, d.hostname].join(' ').toLowerCase().includes(q)));
      view.innerHTML = `${head}<div class="toolbar"><input type="search" id="nd-q" placeholder="Search name, IP, MAC, vendor…" value="${esc(q)}">
          <select id="nd-type"><option value="">All types</option>${NET_ORDER.filter((t) => n.by_type[t]).map((t) => `<option value="${t}" ${filter === t ? 'selected' : ''}>${NET_TYPE_INFO[t][0]}</option>`).join('')}</select></div>
        <div class="card flush"><div class="table-wrap"><table><thead><tr><th>Status</th><th>Device</th><th>Type</th><th>IP</th><th>MAC / vendor</th><th>Open ports</th><th>Last seen</th></tr></thead><tbody>
        ${list.map((d) => `<tr class="clickable" data-nd="${d.id}"><td>${d.online ? badge('online', 'ok') : badge('offline')}</td>
          <td><strong>${esc(netName(d))}</strong>${d.agent_id ? ` ${badge('HostPilot', 'info')}` : ''}${d.info.self ? ` ${badge('probe', 'info')}` : ''}</td>
          <td>${netTypeBadge(d.type)}</td><td class="mono small">${esc(d.ip)}</td>
          <td class="small"><span class="mono">${esc(d.mac || '—')}</span><div class="muted">${esc(d.vendor || '')}</div></td>
          <td class="small">${esc((d.ports || '').split(',').filter(Boolean).map((p) => PORT_NAMES[p] ? `${p} ${PORT_NAMES[p]}` : p).join(', '))}</td>
          <td class="small nowrap">${d.online ? 'now' : fmtAgo(d.last_seen)}</td></tr>`).join('') || '<tr><td colspan="7" class="empty">No matching devices</td></tr>'}
        </tbody></table></div></div>`;
      $('#nd-q').addEventListener('input', (e) => { q = e.target.value.toLowerCase(); const pos = e.target.selectionStart; draw().then(() => { const i = $('#nd-q'); i.focus(); i.setSelectionRange(pos, pos); }); });
      $('#nd-type').addEventListener('change', (e) => { filter = e.target.value; draw(); });
    } else {
      view.innerHTML = `${head}<div class="card topo-card"><div class="topo" id="topo">${topoHtml(n, filter)}</div>
        <p class="small muted" style="margin:10px 0 0">Links between devices are inferred from device types (the scan sees which devices exist, not which switch port each one uses). Faded devices weren't found in the last scan. Click a device for details.</p></div>`;
      requestAnimationFrame(() => drawTopoLines($('#topo')));
    }
    view.querySelectorAll('[data-ftype]').forEach((a) => a.addEventListener('click', (e) => { e.preventDefault(); filter = filter === a.dataset.ftype ? '' : a.dataset.ftype; draw(); }));
    $('#nw-scan')?.addEventListener('click', guard(async () => { await api('POST', `/api/networks/${id}/scan`); toast('Scan started. It usually takes about a minute.'); draw(); }));
    $('#nw-edit')?.addEventListener('click', guard(() => networkModal(n)));
    $('#nw-del')?.addEventListener('click', guard(async () => {
      if (!await confirmDialog(`Delete the network "${n.name}" and its ${n.total} discovered devices? Nothing is changed on the devices themselves.`, { okLabel: 'Delete', danger: true })) return;
      await api('DELETE', `/api/networks/${id}`); location.hash = '#/network';
    }));
  };
  view.addEventListener('click', (e) => {
    const el = e.target.closest('[data-nd]');
    if (el && n) { e.preventDefault(); e.stopPropagation(); netDeviceModal(n.devices.find((d) => String(d.id) === el.dataset.nd), draw); }
  }, { capture: true, signal: state.pageAbort.signal });
  window.addEventListener('resize', () => { const t = $('#topo'); if (t) drawTopoLines(t); }, { signal: state.pageAbort.signal });
  await draw();
  every(15000, () => (n?.scanning ? draw() : null));
}

// Topology: internet -> ISP -> gateway -> infrastructure (switches, APs, firewalls, other routers) -> grouped endpoints.
function topoHtml(n, filter) {
  const ds = n.devices.filter((d) => !filter || d.type === filter || ['router', 'firewall', 'switch', 'access_point'].includes(d.type));
  const node = (id, type, title, sub, extra = '', offline = false, nd = null) => `<div class="tnode${offline ? ' off' : ''}" data-tid="${id}"${nd ? ` data-nd="${nd}"` : ''} style="--c:${(NET_TYPE_INFO[type] || ['', WC.blue])[1]}">
    <div class="tnode-ic">${NET_ICONS[type] || NET_ICONS.unknown}</div><div class="tnode-t">${esc(title)}</div><div class="tnode-s">${esc(sub)}</div>${extra}</div>`;
  const gw = ds.find((d) => d.ip === n.gateway);
  const publicHop = (n.hops || []).find((h) => !/^(10\.|172\.(1[6-9]|2\d|3[01])\.|192\.168\.|100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.)/.test(h.ip));
  const infra = ds.filter((d) => d !== gw && ['firewall', 'router', 'switch', 'access_point'].includes(d.type))
    .sort((x, y) => ['firewall', 'router', 'switch', 'access_point'].indexOf(x.type) - ['firewall', 'router', 'switch', 'access_point'].indexOf(y.type));
  const ends = ds.filter((d) => d !== gw && !infra.includes(d));
  const groups = NET_ORDER.filter((t) => !['router', 'firewall', 'switch', 'access_point'].includes(t)).map((t) => [t, ends.filter((d) => d.type === t)]).filter(([, l]) => l.length);
  const sw = infra.find((d) => d.type === 'switch');
  const gwId = gw ? `d${gw.id}` : 'gw';
  const edges = [['internet', publicHop ? 'isp' : gwId]];
  if (publicHop) edges.push(['isp', gwId]);
  for (const d of infra) edges.push([d.type === 'access_point' && sw ? `d${sw.id}` : gwId, `d${d.id}`]);
  // every endpoint group hangs off one LAN bar under the main switch (or the gateway when there is no switch)
  if (groups.length) edges.push([sw ? `d${sw.id}` : gwId, 'bus']);
  // a node's title: its name, or its type when all we know is the IP (the IP is shown underneath anyway)
  const title = (d) => (d.name || d.hostname || (NET_TYPE_INFO[d.type] || NET_TYPE_INFO.unknown)[0]);
  const chipName = (d) => d.name || d.hostname || (d.vendor && !/^Private/.test(d.vendor) ? d.vendor : d.ip);
  const chip = (d) => `<div class="tchip${d.online ? '' : ' off'}" data-nd="${d.id}" title="${esc(`${netName(d)} · ${d.ip}${d.vendor ? ` · ${d.vendor}` : ''}`)}"><span class="dot ${d.online ? 'on' : 'off'}"></span><span class="tchip-n">${esc(chipName(d))}</span><span class="tchip-ip">.${esc(d.ip.split('.').pop())}</span></div>`;
  return `<svg class="topo-lines" data-edges='${JSON.stringify(edges)}'></svg>
    <div class="ttier">${node('internet', 'internet', 'Internet', n.probe ? 'via public IP' : '')}</div>
    ${publicHop ? `<div class="ttier">${node('isp', 'router', 'ISP', publicHop.ip)}</div>` : ''}
    <div class="ttier">${gw ? node(gwId, gw.type, title(gw), `${gw.ip} · gateway`, '', !gw.online, gw.id) : node('gw', 'router', 'Gateway', n.gateway || 'unknown')}</div>
    ${infra.length ? `<div class="ttier">${infra.map((d) => node(`d${d.id}`, d.type, title(d), d.ip, '', !d.online, d.id)).join('')}</div>` : ''}
    ${groups.length ? `<div class="tbus" data-tid="bus"><span>LAN · ${esc(n.subnet)}</span></div>` : ''}
    <div class="ttier groups">${groups.map(([t, list]) => `<div class="tgroup" data-tid="g${t}" style="--c:${NET_TYPE_INFO[t][1]}">
      <div class="tgroup-h">${NET_ICONS[t]}${NET_TYPE_INFO[t][0]} <b>${list.length}</b></div>
      <div class="tgroup-b">${list.sort((x, y) => (y.online - x.online) || netName(x).localeCompare(netName(y))).map(chip).join('')}</div></div>`).join('')}</div>`;
}

function drawTopoLines(root) {
  const svg = root.querySelector('.topo-lines');
  if (!svg) return;
  const box = root.getBoundingClientRect();
  svg.setAttribute('width', box.width); svg.setAttribute('height', root.scrollHeight);
  const pos = (id) => { const el = root.querySelector(`[data-tid="${id}"]`); if (!el) return null; const r = el.getBoundingClientRect(); return { x: r.left - box.left + r.width / 2, top: r.top - box.top, bottom: r.bottom - box.top }; };
  svg.innerHTML = JSON.parse(svg.dataset.edges).map(([a, b]) => {
    const p = pos(a), q = pos(b);
    if (!p || !q) return '';
    const my = (p.bottom + q.top) / 2;
    return `<path d="M${p.x},${p.bottom} C${p.x},${my} ${q.x},${my} ${q.x},${q.top}"/>`;
  }).join('');
}

function netDeviceModal(d, onSaved) {
  if (!d) return;
  const kv = (k, v) => (v ? `<dt>${k}</dt><dd>${v}</dd>` : '');
  const i = d.info || {};
  const ports = (d.ports || '').split(',').filter(Boolean);
  const web = ports.includes('443') ? `https://${d.ip}` : ports.includes('80') ? `http://${d.ip}` : ports.includes('8443') ? `https://${d.ip}:8443` : ports.includes('8080') ? `http://${d.ip}:8080` : '';
  const m = openModal(netName(d), `<dl class="kv">
      ${kv('Type', `${netTypeBadge(d.type)} <span class="small muted">${esc(d.reason || '')}</span>`)}
      ${kv('Status', d.online ? badge('online', 'ok') : `${badge('offline')} <span class="small muted">last seen ${fmtAgo(d.last_seen)}</span>`)}
      ${kv('IP address', `<span class="mono">${esc(d.ip)}</span>${web ? ` · <a href="${esc(web)}" target="_blank" rel="noopener noreferrer">open web interface ↗</a>` : ''}`)}
      ${kv('MAC address', `<span class="mono">${esc(d.mac)}</span>`)}${kv('Vendor', esc(d.vendor))}
      ${kv('Hostname', esc(d.hostname))}${kv('NetBIOS name', esc(i.netbios))}
      ${kv('Open ports', ports.map((p) => `${p}${PORT_NAMES[p] ? ` <span class="muted">${PORT_NAMES[p]}</span>` : ''}`).join(', '))}
      ${kv('SNMP', esc([i.snmp_name, i.snmp_descr].filter(Boolean).join(' — ')))}
      ${kv('Web server', esc([i.http_server, i.http_title && `“${i.http_title}”`].filter(Boolean).join(' ')))}
      ${kv('UPnP', esc([i.ssdp_name, i.ssdp_mfr, i.ssdp_model, i.ssdp_type && i.ssdp_type.replace(/^urn:schemas-upnp-org:device:/, '')].filter(Boolean).join(' · ')))}
      ${kv('Managed', d.agent_id ? `<a href="#/devices/${d.agent_id}">Open in HostPilot →</a>` : '')}
      ${kv('First seen', fmtDate(d.first_seen))}</dl>
    ${can('tech') ? `<form id="nd-form" style="margin-top:14px"><div class="form-grid">
      <div class="field"><label>Name</label><input type="text" name="name" maxlength="100" value="${esc(d.name || '')}" placeholder="${esc(d.hostname || d.ip)}"></div>
      <div class="field"><label>Type</label><select name="type"><option value="auto">Automatic (${esc((NET_TYPE_INFO[d.type] || [''])[0])})</option>
        ${NET_ORDER.map((t) => `<option value="${t}" ${d.type_manual && d.type === t ? 'selected' : ''}>${NET_TYPE_INFO[t][0]}</option>`).join('')}</select></div></div>
      <label class="check"><input type="checkbox" name="watch" ${d.watch ? 'checked' : ''}> Alert when it stops answering (checked at every scan of this network; the alert shows on the probe device)</label></form>` : ''}`,
  { wide: true, foot: can('tech') ? `<button class="btn danger" id="nd-forget">Forget device</button><span class="grow"></span>
      ${d.mac ? `<button class="btn" data-action="wake" data-net="${d.id}" title="Power on with a Wake-on-LAN magic packet">⏻ Power on</button>` : ''}
      <button class="btn" data-action="close-modal">Close</button><button class="btn primary" form="nd-form">Save</button>` : '<button class="btn" data-action="close-modal">Close</button>' });
  $('#nd-form', m)?.addEventListener('submit', guard(async (e) => {
    e.preventDefault();
    const v = Object.fromEntries(new FormData(e.target));
    v.watch = !!e.target.elements.watch?.checked;
    await api('PUT', `/api/net-devices/${d.id}`, v);
    closeModal(); toast('Saved'); onSaved();
  }));
  $('#nd-forget', m)?.addEventListener('click', guard(async () => {
    await api('DELETE', `/api/net-devices/${d.id}`);
    closeModal(); toast('Device removed (it reappears if found again)'); onSaved();
  }));
}

// ---------------- device class, per-core CPU ----------------
const CLASS_INFO = { desktop: ['Desktop', WC.pink], laptop: ['Laptop', WC.purple], server: ['Server', WC.blue], vm: ['Virtual machine', WC.teal], phone: ['Phone', WC.green], tablet: ['Tablet', WC.olive],
  firewall: ['Firewall', '#ef4444'], appliance: ['Appliance', '#a78bfa'] };
const classBadge = (c) => { const [l, col] = CLASS_INFO[c] || CLASS_INFO.desktop; return `<span class="badge" style="color:${col};border-color:${col}55">${l}</span>`; };
/** Per-core load bars; with freqs (MHz per core) each core also shows its clock in GHz. */
function coreGrid(loads, freqs = null) {
  const color = (v) => (v >= 90 ? 'var(--bad)' : v >= 70 ? 'var(--warn)' : 'var(--ok)');
  const f = (i) => (freqs && freqs[i] > 0 ? freqs[i] : null);
  return `<div class="cores${freqs ? ' with-freq' : ''}">${loads.map((v, i) => `<div class="core" title="CPU ${i}: ${v}%${f(i) ? ` · ${fmtFreq(f(i))}` : ''}"><div class="core-bar"><span style="height:${Math.max(2, v)}%;background:${color(v)}"></span></div><div class="core-n">${v}</div>${freqs ? `<div class="core-f">${f(i) ? (f(i) / 1000).toFixed(1) : '–'}</div>` : ''}</div>`).join('')}</div>`
    + (freqs ? '<div class="small muted" style="margin-top:4px">Top: load % · bottom: clock in GHz</div>' : '');
}

// ---------------- task manager: processes & services ----------------
async function devTaskManager(el, a) {
  if (!can('tech')) { el.innerHTML = '<div class="card">The task manager requires the tech role.</div>'; return; }
  let view = 'proc', procs = [], svcs = [], sort = 'cpu', q = '', svcFilter = '';
  el.innerHTML = `<div class="toolbar"><div class="seg"><button class="btn sm" data-v="proc">Processes</button><button class="btn sm" data-v="svc">Services</button></div>
      <input type="search" id="tm-q" placeholder="Filter…"><select id="tm-sf" class="hidden"><option value="">All services</option><option value="running">Running</option><option value="stopped">Stopped</option><option value="auto-stopped">Automatic but stopped</option></select>
      <span class="grow"></span><span class="small muted" id="tm-status"></span><button class="btn sm" id="tm-refresh">Refresh</button></div>
    <div class="card flush"><div class="table-wrap" id="tm-body"><div class="empty muted" style="padding:28px;text-align:center">Loading…</div></div></div>
    <p class="small muted">Runs in the background as ${isWin(a) ? 'SYSTEM' : 'root'}; the signed-in user isn't interrupted. CPU is measured over one second.</p>`;
  const status = (t) => { $('#tm-status').textContent = t; };
  const draw = () => {
    el.querySelectorAll('[data-v]').forEach((b) => b.classList.toggle('primary', b.dataset.v === view));
    $('#tm-sf').classList.toggle('hidden', view !== 'svc');
    if (view === 'proc') {
      const list = procs.filter((p) => !q || `${p.name} ${p.pid} ${p.user} ${p.path} ${p.desc}`.toLowerCase().includes(q))
        .sort((x, y) => (sort === 'name' ? x.name.localeCompare(y.name) : sort === 'mem' ? y.mem - x.mem : sort === 'pid' ? x.pid - y.pid : y.cpu - x.cpu || y.mem - x.mem));
      const th = (k, l, right) => `<th class="${right ? 'right' : ''}"><a href="#" data-sort="${k}">${l}${sort === k ? ' ▾' : ''}</a></th>`;
      $('#tm-body').innerHTML = `<table><thead><tr>${th('name', 'Process')}${th('pid', 'PID', 1)}${th('cpu', 'CPU', 1)}${th('mem', 'Memory', 1)}<th>User</th><th>Started</th><th></th></tr></thead><tbody>
        ${list.slice(0, 500).map((p) => `<tr data-pid="${p.pid}"><td><strong>${esc(p.name)}</strong>${p.desc && p.desc !== p.name ? `<div class="small muted">${esc(p.desc.slice(0, 120))}</div>` : ''}${p.path ? `<div class="small muted mono" title="${esc(p.path)}">${esc(p.path.length > 70 ? '…' + p.path.slice(-69) : p.path)}</div>` : ''}</td>
          <td class="right mono small">${p.pid}</td><td class="right nowrap"><span style="color:${p.cpu >= 50 ? 'var(--bad)' : p.cpu >= 10 ? 'var(--warn)' : 'inherit'}">${p.cpu.toFixed(1)}%</span></td>
          <td class="right nowrap">${fmtBytes(p.mem)}</td><td class="small">${esc(p.user || '')}</td><td class="small nowrap">${p.start ? fmtAgo(p.start) : ''}</td>
          <td class="right nowrap"><button class="btn sm danger" data-tm="kill">End</button> <button class="btn sm" data-tm="tree" title="End the process and everything it started">End tree</button></td></tr>`).join('')
          || '<tr><td colspan="7" class="empty">No processes</td></tr>'}</tbody></table>`;
      status(`${procs.length} processes · ${procs.reduce((s, p) => s + p.cpu, 0).toFixed(0)}% CPU · ${fmtBytes(procs.reduce((s, p) => s + p.mem, 0))}`);
    } else {
      const list = svcs.filter((s) => (!q || `${s.name} ${s.display} ${s.desc}`.toLowerCase().includes(q))
        && (!svcFilter || (svcFilter === 'auto-stopped' ? s.start.startsWith('auto') && s.state !== 'running' : s.state === svcFilter)))
        .sort((x, y) => (x.display || x.name).localeCompare(y.display || y.name));
      $('#tm-body').innerHTML = `<table><thead><tr><th>Service</th><th>Status</th><th>Startup</th><th>Account</th><th></th></tr></thead><tbody>
        ${list.map((s) => `<tr data-svc="${esc(s.name)}"><td><strong>${esc(s.display || s.name)}</strong><div class="small muted mono">${esc(s.name)}</div></td>
          <td>${s.state === 'running' ? badge('running', 'ok') : s.state === 'failed' ? badge('failed', 'bad') : badge(s.state)}</td>
          <td class="small">${esc(s.start)}</td><td class="small">${esc(s.account || '')}</td>
          <td class="right nowrap">${s.state === 'running' ? '<button class="btn sm" data-tm="restart">Restart</button> <button class="btn sm danger" data-tm="stop">Stop</button>' : '<button class="btn sm primary" data-tm="start">Start</button>'}
            <select data-tm="startup" style="width:auto;display:inline-block"><option value="">Startup…</option><option value="auto">Automatic</option><option value="manual">Manual</option><option value="disabled">Disabled</option></select></td></tr>`).join('')
          || '<tr><td colspan="5" class="empty">No services</td></tr>'}</tbody></table>`;
      status(`${svcs.filter((s) => s.state === 'running').length} running of ${svcs.length}`);
    }
  };
  const load = async () => {
    status('Loading…');
    try {
      if (view === 'proc') {
        const j = await deviceTask(a.id, 'proc.list');
        procs = parseTsv(j.stdout, 'T').map(([pid, name, cpu, mem, user, path, start, desc]) => ({ pid: Number(pid), name, cpu: Number(cpu) || 0, mem: Number(mem) || 0, user, path, start: Number(start) * 1000 || 0, desc }));
      } else {
        const j = await deviceTask(a.id, 'svc.list');
        svcs = parseTsv(j.stdout, 'S').map(([name, display, state, start, account, pid, desc]) => ({ name, display, state, start, account, pid, desc }));
      }
      draw();
    } catch (err) { status(err.message); }
  };
  el.querySelectorAll('[data-v]').forEach((b) => b.addEventListener('click', guard(async () => { view = b.dataset.v; draw(); await load(); })));
  $('#tm-q').addEventListener('input', (e) => { q = e.target.value.toLowerCase(); draw(); });
  $('#tm-sf').addEventListener('change', (e) => { svcFilter = e.target.value; draw(); });
  $('#tm-refresh').addEventListener('click', guard(load));
  $('#tm-body').addEventListener('click', guard(async (e) => {
    const s = e.target.closest('[data-sort]');
    if (s) { e.preventDefault(); sort = s.dataset.sort; draw(); return; }
    const b = e.target.closest('button[data-tm]');
    if (!b) return;
    const tr = b.closest('tr');
    if (tr.dataset.pid) {
      const p = procs.find((x) => x.pid === Number(tr.dataset.pid));
      if (!await confirmDialog(`End ${p.name} (PID ${p.pid})${b.dataset.tm === 'tree' ? ' and all the processes it started' : ''}? Unsaved work in it will be lost.`, { okLabel: 'End process', danger: true })) return;
      const j = await deviceTask(a.id, 'proc.kill', { pid: p.pid, tree: b.dataset.tm === 'tree' });
      toast(j.stdout.trim()); await load();
    } else {
      b.disabled = true;
      const j = await deviceTask(a.id, 'svc.control', { name: tr.dataset.svc, action: b.dataset.tm });
      toast(j.stdout.trim()); await load();
    }
  }));
  $('#tm-body').addEventListener('change', guard(async (e) => {
    const sel = e.target.closest('select[data-tm="startup"]');
    if (!sel || !sel.value) return;
    const j = await deviceTask(a.id, 'svc.control', { name: sel.closest('tr').dataset.svc, action: sel.value });
    toast(j.stdout.trim()); await load();
  }));
  await load();
}

// ---------------- network connection monitor ----------------
const CONN_PORTS = { 20: 'FTP data', 21: 'FTP', 22: 'SSH', 23: 'Telnet', 25: 'SMTP', 53: 'DNS', 67: 'DHCP', 80: 'HTTP', 88: 'Kerberos', 110: 'POP3', 123: 'NTP', 135: 'RPC',
  139: 'NetBIOS', 143: 'IMAP', 389: 'LDAP', 443: 'HTTPS', 445: 'SMB', 465: 'SMTPS', 587: 'SMTP', 636: 'LDAPS', 853: 'DNS over TLS', 993: 'IMAPS', 995: 'POP3S',
  1433: 'SQL Server', 1723: 'PPTP', 3306: 'MySQL', 3389: 'RDP', 5060: 'SIP', 5222: 'XMPP', 5228: 'Google push', 5432: 'PostgreSQL', 5900: 'VNC', 5985: 'WinRM',
  5986: 'WinRM (HTTPS)', 6379: 'Redis', 8080: 'HTTP alt', 8443: 'HTTPS alt', 27017: 'MongoDB' };
const CONN_DIR = { out: ['↗ Outbound', 'info'], in: ['↙ Inbound', 'warn'], listen: ['◉ Listening', 'muted'] };
const connState = (s) => {
  const k = String(s || '').toLowerCase().replace(/[^a-z]/g, '');
  return { estab: 'Established', established: 'Established', synsent: 'Connecting', synrecv: 'Connecting', synreceived: 'Connecting', listen: 'Listening',
    timewait: 'Closed', closewait: 'Closing', finwait: 'Closing', finwaitone: 'Closing', finwaittwo: 'Closing', lastack: 'Closing', closing: 'Closing' }[k.replace(/\d/g, '')] || s || '';
};
const hostPort = (h, p) => `${h.includes(':') ? `[${h}]` : h}:${p}`;

async function devConnections(el, a) {
  if (!['windows', 'linux', 'macos'].includes(a.platform)) { el.innerHTML = '<div class="card muted">Connection monitoring is available for Windows, Linux and macOS devices.</div>'; return; }
  let view = a.online ? 'open' : 'log', dir = 'conn', q = '', range = '24', data = null, logRows = [], more = false, summary = null, lastWatch = 0;
  el.innerHTML = `<div class="card" style="margin-bottom:12px"><div class="row" style="justify-content:space-between;gap:12px">
      <div><div id="nc-status" class="small">…</div><div id="nc-stats" class="small muted" style="margin-top:4px"></div></div>
      ${can('tech') ? `<label class="row small" style="margin:0;gap:8px;cursor:pointer" title="Keeps a sampler running on the device all the time, so every connection is documented even when nobody has this page open">
        <input type="checkbox" id="nc-logging"${a.netmon ? ' checked' : ''}> Log connections around the clock</label>` : ''}</div></div>
    <div class="toolbar"><div class="seg"><button class="btn sm" data-v="open">Open now</button><button class="btn sm" data-v="log">Connection log</button><button class="btn sm" data-v="summary">Top 24 h</button></div>
      <input type="search" id="nc-q" placeholder="Filter: program, IP, host name, port…">
      <select id="nc-dir" style="width:auto"><option value="conn">Connections</option><option value="out">Outbound only</option><option value="in">Inbound only</option><option value="listen">Listening ports</option><option value="">Everything</option></select>
      <select id="nc-range" style="width:auto"><option value="1">Last hour</option><option value="24" selected>Last 24 hours</option><option value="168">Last 7 days</option><option value="0">Everything kept</option></select>
      <span class="grow"></span><button class="btn sm" id="nc-csv" title="Download the connection log for the chosen range as a spreadsheet (CSV)">Export CSV</button></div>
    <div class="card flush"><div class="table-wrap" id="nc-body"><div class="empty muted" style="padding:28px;text-align:center">Loading…</div></div></div>
    <p class="small muted">Lists TCP connections and listening ports every 2 seconds and records each new one with the program that made it. Traffic inside the device (loopback) is left out.
      A connection that opens and closes between two samples can still be missed, though most are caught in their closing state.${a.platform === 'windows' ? '' : ' Runs as root.'}</p>`;

  const remoteCell = (r) => r.dir === 'listen' ? `<span class="muted">—</span>`
    : `${r.rhost ? `<strong>${esc(r.rhost)}</strong><div class="small muted mono">${esc(hostPort(r.raddr, r.rport))}</div>` : `<span class="mono">${esc(hostPort(r.raddr, r.rport))}</span>`}`
      + (CONN_PORTS[r.rport] && r.dir === 'out' ? ` <span class="small muted">${CONN_PORTS[r.rport]}</span>` : '');
  const localCell = (r) => `<span class="mono small">${esc(hostPort(r.laddr, r.lport))}</span>${CONN_PORTS[r.lport] && r.dir !== 'out' ? ` <span class="small muted">${CONN_PORTS[r.lport]}</span>` : ''}`;
  const progCell = (r) => r.process ? `<strong>${esc(r.process)}</strong>${r.pid ? ` <span class="small muted">PID ${r.pid}</span>` : ''}${r.path ? `<div class="small muted mono" title="${esc(r.path)}">${esc(r.path.length > 60 ? '…' + r.path.slice(-59) : r.path)}</div>` : ''}`
    : '<span class="muted" title="The connection was first seen after its program had already closed it">(closed before seen)</span>';
  const dirCell = (r) => badge(...(CONN_DIR[r.dir] || [r.dir, 'muted']));

  const drawStatus = () => {
    const m = data?.monitor;
    if (!m) return;
    $('#nc-status').innerHTML = !a.online ? `${badge('offline', 'bad')} The device is offline. The saved log is below.`
      : m.receiving ? `<span class="live-dot"></span><strong>Monitoring live</strong> <span class="muted">· last update ${fmtAgo(m.last_post)}</span>`
      : m.active ? '<span class="muted">Starting the monitor on the device… (usually a few seconds)</span>'
      : '<span class="muted">The monitor isn\'t running.</span>';
    if (summary) $('#nc-stats').textContent = `${summary.hour} new connection(s) in the last hour · ${summary.day} in 24 hours · ${summary.total} logged${summary.oldest ? ` since ${fmtDate(summary.oldest)}` : ''} · kept ${summary.retention_days} days`;
  };
  const draw = () => {
    el.querySelectorAll('[data-v]').forEach((b) => b.classList.toggle('primary', b.dataset.v === view));
    $('#nc-range').classList.toggle('hidden', view !== 'log');
    $('#nc-dir').classList.toggle('hidden', view === 'summary');
    $('#nc-q').classList.toggle('hidden', view === 'summary');
    drawStatus();
    const now = data?.now || Date.now();
    if (view === 'open') {
      const rows = data?.rows || [];
      const stale = data && !data.monitor.receiving;
      $('#nc-body').innerHTML = `<table><thead><tr><th>Since</th><th>Direction</th><th>Program</th><th>Remote</th><th>Local</th><th>State</th></tr></thead><tbody>
        ${rows.map((r) => `<tr class="${now - r.first_seen < 2500 ? 'conn-new' : ''}"><td class="small nowrap" title="${fmtDate(r.first_seen)}">${fmtAgo(r.first_seen)}</td><td>${dirCell(r)}</td>
          <td>${progCell(r)}</td><td>${remoteCell(r)}</td><td>${localCell(r)}</td><td class="small muted">${esc(connState(r.state))}</td></tr>`).join('')
          || `<tr><td colspan="6" class="empty">${stale ? 'Waiting for the device…' : 'No open connections match'}</td></tr>`}</tbody></table>
        ${stale && rows.length ? '<div class="small muted" style="padding:8px 12px">These were open the last time the monitor reported; they may have changed since.</div>' : ''}`;
    } else if (view === 'log') {
      $('#nc-body').innerHTML = `<table><thead><tr><th>Opened</th><th>Direction</th><th>Program</th><th>Remote</th><th>Local</th><th>Lasted</th></tr></thead><tbody>
        ${logRows.map((r) => `<tr class="${now - r.first_seen < 6000 ? 'conn-new' : ''}"><td class="small nowrap">${fmtDate(r.first_seen)}</td><td>${dirCell(r)}</td>
          <td>${progCell(r)}</td><td>${remoteCell(r)}</td><td>${localCell(r)}</td>
          <td class="small nowrap">${r.ended_at ? fmtDur(r.ended_at - r.first_seen) : badge('open', 'ok')}</td></tr>`).join('')
          || '<tr><td colspan="6" class="empty">No connections logged in this range</td></tr>'}</tbody></table>
        ${more ? '<div style="padding:10px;text-align:center"><button class="btn sm" id="nc-more">Load older</button></div>' : ''}`;
    } else {
      const s = summary;
      $('#nc-body').innerHTML = !s ? '<div class="empty muted" style="padding:28px">Loading…</div>' : `<div style="padding:12px;display:grid;gap:20px">
        <div style="min-width:0"><h3>Most contacted (outbound)</h3><div class="table-wrap"><table><thead><tr><th>Remote</th><th>Port</th><th class="right">Connections</th><th>Programs</th></tr></thead><tbody>
          ${s.top_remote.map((t) => `<tr><td>${esc(t.remote)}</td><td class="small">${t.rport}${CONN_PORTS[t.rport] ? ` <span class="muted">${CONN_PORTS[t.rport]}</span>` : ''}</td><td class="right">${t.n}</td>
            <td class="small muted">${esc((t.procs || '').split(',').filter(Boolean).slice(0, 4).join(', '))}</td></tr>`).join('') || '<tr><td colspan="4" class="empty">Nothing yet</td></tr>'}</tbody></table></div></div>
        <div style="min-width:0"><h3>Busiest programs</h3><div class="table-wrap"><table><thead><tr><th>Program</th><th class="right">Connections</th><th class="right">Distinct remotes</th></tr></thead><tbody>
          ${s.top_process.map((t) => `<tr><td><strong>${esc(t.process)}</strong></td><td class="right">${t.n}</td><td class="right">${t.remotes}</td></tr>`).join('') || '<tr><td colspan="3" class="empty">Nothing yet</td></tr>'}</tbody></table></div></div></div>`;
    }
  };
  const params = (extra = {}) => new URLSearchParams({ dir, q, ...extra }).toString();
  const rangeFrom = () => (range === '0' ? 0 : Date.now() - Number(range) * 3600_000);
  const load = async ({ withSummary = false } = {}) => {
    if (a.online && Date.now() - lastWatch > 10_000) { lastWatch = Date.now(); await api('POST', `/api/agents/${a.id}/connections/watch`).catch(() => {}); }
    const sum = withSummary || view === 'summary' || !summary ? '&summary=1' : '';
    if (view === 'log') {
      const r = await api('GET', `/api/agents/${a.id}/connections?view=log&${params({ from: rangeFrom() })}${sum}`);
      data = r; logRows = r.rows; more = r.more;
      if (r.summary) summary = r.summary;
    } else {
      const r = await api('GET', `/api/agents/${a.id}/connections?view=open&${params()}${sum}`);
      data = r;
      if (r.summary) summary = r.summary;
    }
    if (!$('#nc-body')) return; // navigated away
    draw();
  };
  el.querySelectorAll('[data-v]').forEach((b) => b.addEventListener('click', guard(async () => { view = b.dataset.v; draw(); await load({ withSummary: view === 'summary' }); })));
  let qTimer = null;
  $('#nc-q').addEventListener('input', (e) => { q = e.target.value.trim(); clearTimeout(qTimer); qTimer = setTimeout(guard(load), 300); });
  $('#nc-dir').addEventListener('change', guard(async (e) => { dir = e.target.value; await load(); }));
  $('#nc-range').addEventListener('change', guard(async (e) => { range = e.target.value; await load(); }));
  $('#nc-body').addEventListener('click', guard(async (e) => {
    if (!e.target.closest('#nc-more')) return;
    const r = await api('GET', `/api/agents/${a.id}/connections?view=log&${params({ from: rangeFrom(), before: logRows[logRows.length - 1].id })}`);
    logRows = logRows.concat(r.rows); more = r.more; draw();
  }));
  $('#nc-logging')?.addEventListener('change', guard(async (e) => {
    const on = e.target.checked;
    try {
      await api('PUT', `/api/agents/${a.id}/connections/logging`, { enabled: on });
      a.netmon = on ? 1 : 0;
      toast(on ? `Every connection on ${a.hostname} is now logged around the clock` : 'Around-the-clock logging is off. The monitor still runs while this page is open.');
    } catch (err) { e.target.checked = !on; throw err; }
  }));
  $('#nc-csv').addEventListener('click', guard(async () => {
    const r = await api('GET', `/api/agents/${a.id}/connections?view=log&limit=5000&${params({ from: rangeFrom() })}`);
    const cell = (v) => { const s = String(v ?? ''); return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };
    const iso = (t) => (t ? new Date(t).toISOString() : '');
    const lines = [['opened', 'closed', 'duration_s', 'direction', 'program', 'pid', 'path', 'remote_host', 'remote_ip', 'remote_port', 'local_ip', 'local_port', 'protocol', 'first_state'].join(',')]
      .concat(r.rows.map((x) => [iso(x.first_seen), iso(x.ended_at), x.ended_at ? Math.round((x.ended_at - x.first_seen) / 1000) : '', x.dir, x.process, x.pid, x.path, x.rhost, x.raddr, x.dir === 'listen' ? '' : x.rport,
        x.laddr, x.lport, x.proto, x.state].map(cell).join(',')));
    const url = URL.createObjectURL(new Blob(['﻿' + lines.join('\r\n')], { type: 'text/csv' }));
    const link = Object.assign(document.createElement('a'), { href: url, download: `connections-${a.hostname}-${new Date().toISOString().slice(0, 10)}.csv` });
    document.body.appendChild(link); link.click(); link.remove(); setTimeout(() => URL.revokeObjectURL(url), 5000);
    toast(`Exported ${r.rows.length} connection(s)${r.more ? ' (the newest 5000; pick a shorter range for the rest)' : ''}`);
  }));
  draw();
  await load({ withSummary: true });
  let ticks = 0;
  every(2000, async () => {
    ticks++;
    if (view === 'open') return load({ withSummary: ticks % 15 === 0 });
    if (view === 'log' && $('#nc-body') && !logRows.some((_, i) => i >= 300)) { if (ticks % 3 === 0) return load({ withSummary: ticks % 15 === 0 }); }
    else if (a.online && Date.now() - lastWatch > 10_000) { lastWatch = Date.now(); await api('POST', `/api/agents/${a.id}/connections/watch`).catch(() => {}); }
  });
}

// ---------------- registry editor (Windows) ----------------
const REG_TYPES = [['String', 'REG_SZ'], ['ExpandString', 'REG_EXPAND_SZ'], ['MultiString', 'REG_MULTI_SZ'], ['DWord', 'REG_DWORD'], ['QWord', 'REG_QWORD'], ['Binary', 'REG_BINARY']];
const regTypeName = (t) => (REG_TYPES.find(([k]) => k === t) || [t, t])[1];
async function devRegistry(el, a) {
  if (!can('tech')) { el.innerHTML = '<div class="card">The registry editor requires the tech role.</div>'; return; }
  if (!state.reg) state.reg = new Map();
  let path = state.reg.get(a.id) || '';
  let keys = [], values = [];
  el.innerHTML = `<div class="toolbar"><button class="btn sm" id="rg-up" title="Parent key">↑</button>
      <input type="text" id="rg-path" class="mono" placeholder="HKLM\\SOFTWARE\\…" style="flex:1;min-width:200px">
      <button class="btn sm" id="rg-go">Go</button><button class="btn sm" id="rg-refresh">Refresh</button>
      <button class="btn sm" id="rg-newkey">New key</button><button class="btn sm primary" id="rg-newval">New value</button></div>
    <div class="small muted" id="rg-status" style="margin-bottom:6px"></div>
    <div class="grid regsplit"><div class="card flush"><div class="table-wrap"><table><thead><tr><th>Keys</th><th></th></tr></thead><tbody id="rg-keys"></tbody></table></div></div>
      <div class="card flush"><div class="table-wrap"><table><thead><tr><th>Name</th><th>Type</th><th>Data</th><th></th></tr></thead><tbody id="rg-vals"></tbody></table></div></div></div>
    <p class="small muted">Edits apply immediately as SYSTEM. HKCU is per user: open HKU and pick the user's SID. Careful: wrong registry changes can break Windows.</p>`;
  const parent = (p) => (p.includes('\\') ? p.slice(0, p.lastIndexOf('\\')) : '');
  const draw = () => {
    $('#rg-path').value = path;
    $('#rg-newkey').disabled = !path; $('#rg-newval').disabled = !path;
    $('#rg-keys').innerHTML = keys.map(([n, c]) => `<tr><td><a href="#" data-key="${esc(n)}">📁 ${esc(n)}</a></td><td class="right nowrap">${path ? `<button class="btn sm danger" data-delkey="${esc(n)}">Delete</button>` : ''}</td></tr>`).join('')
      || '<tr><td colspan="2" class="empty">No subkeys</td></tr>';
    const show = (v) => { const d = v.data; if (v.type === 'DWord' || v.type === 'QWord') return `${d} <span class="muted">(0x${BigInt(d || 0).toString(16)})</span>`; return esc(d.length > 200 ? d.slice(0, 200) + '…' : d).replace(/\n/g, '<br>'); };
    $('#rg-vals').innerHTML = !path ? '<tr><td colspan="4" class="empty">Pick a hive on the left</td></tr>' : values.map((v, i) => `<tr data-i="${i}"><td><strong>${esc(v.name || '(Default)')}</strong></td><td class="small nowrap">${regTypeName(v.type)}</td>
        <td class="small mono">${show(v)}</td><td class="right nowrap"><button class="btn sm" data-rv="edit">Edit</button> <button class="btn sm danger" data-rv="del">Delete</button></td></tr>`).join('')
      || '<tr><td colspan="4" class="empty">No values</td></tr>';
  };
  const load = async () => {
    state.reg.set(a.id, path);
    $('#rg-status').textContent = 'Loading…';
    try {
      const j = await deviceTask(a.id, 'reg.list', { path });
      keys = parseTsv(j.stdout, 'K');
      values = parseTsv(j.stdout, 'V').map(([name, type, b]) => ({ name, type, data: new TextDecoder().decode(Uint8Array.from(atob(b || ''), (c) => c.charCodeAt(0))) }));
      $('#rg-status').textContent = path ? `${keys.length} subkeys · ${values.length} values` : 'Registry hives';
    } catch (err) { $('#rg-status').textContent = err.message; keys = []; values = []; }
    draw();
  };
  const go = (p) => { path = p.replace(/\//g, '\\').replace(/\\+$/, ''); return load(); };
  $('#rg-up').addEventListener('click', guard(() => go(parent(path))));
  $('#rg-go').addEventListener('click', guard(() => go($('#rg-path').value.trim())));
  $('#rg-path').addEventListener('keydown', (e) => { if (e.key === 'Enter') guard(() => go(e.target.value.trim()))(); });
  $('#rg-refresh').addEventListener('click', guard(load));
  $('#rg-keys').addEventListener('click', guard(async (e) => {
    const k = e.target.closest('[data-key]');
    if (k) { e.preventDefault(); return go(path ? `${path}\\${k.dataset.key}` : k.dataset.key); }
    const d = e.target.closest('[data-delkey]');
    if (d && await confirmDialog(`Delete the key ${path}\\${d.dataset.delkey} and everything under it? This cannot be undone.`, { okLabel: 'Delete key', danger: true })) {
      const j = await deviceTask(a.id, 'reg.delete', { path: `${path}\\${d.dataset.delkey}`, what: 'key' }); toast(j.stdout.trim()); await load();
    }
  }));
  const valueModal = (v) => {
    const m = openModal(v ? `Edit ${v.name || '(Default)'}` : 'New registry value', `<form id="rv-form">
      <div class="field"><label>Name</label><input type="text" name="name" value="${esc(v?.name || '')}" ${v ? 'readonly' : ''} placeholder="(leave empty for the default value)"></div>
      <div class="field"><label>Type</label><select name="type" ${v ? 'disabled' : ''}>${REG_TYPES.map(([k, l]) => `<option value="${k}" ${(v?.type || 'String') === k ? 'selected' : ''}>${l}</option>`).join('')}</select></div>
      <div class="field"><label>Data</label><textarea name="data" rows="4" class="mono">${esc(v?.data || '')}</textarea>
        <div class="small muted">DWORD/QWORD: decimal or 0x hex. Multi-string: one per line. Binary: hex bytes (e.g. 01 a0 ff).</div></div></form>`,
    { foot: '<button class="btn" data-action="close-modal">Cancel</button><button class="btn primary" form="rv-form">Save</button>' });
    $('#rv-form', m).addEventListener('submit', guard(async (e) => {
      e.preventDefault();
      const f = e.target.elements;
      const j = await deviceTask(a.id, 'reg.set', { path, name: f.name.value, type: v?.type || f.type.value, data: f.data.value });
      closeModal(); toast(j.stdout.trim()); await load();
    }));
  };
  $('#rg-vals').addEventListener('click', guard(async (e) => {
    const b = e.target.closest('[data-rv]');
    if (!b) return;
    const v = values[Number(b.closest('tr').dataset.i)];
    if (b.dataset.rv === 'edit') valueModal(v);
    else if (await confirmDialog(`Delete the value "${v.name || '(Default)'}"?`, { okLabel: 'Delete', danger: true })) {
      const j = await deviceTask(a.id, 'reg.delete', { path, name: v.name, what: 'value' }); toast(j.stdout.trim()); await load();
    }
  }));
  $('#rg-newval').addEventListener('click', () => valueModal(null));
  $('#rg-newkey').addEventListener('click', guard(async () => {
    const name = await promptDialog('New key', 'Key name');
    if (!name) return;
    const j = await deviceTask(a.id, 'reg.newkey', { path, name }); toast(j.stdout.trim()); await load();
  }));
  await load();
}

// ---------------- compliance (policies on one device) ----------------
const RESULT_BADGE = { pass: ['Compliant', 'ok'], fixed: ['Fixed', 'info'], fail: ['Not compliant', 'bad'], error: ['Error', 'warn'], na: ['N/A', ''] };
const resultBadge = (s) => { const [l, c] = RESULT_BADGE[s] || [s || 'not checked', '']; return badge(l, c); };
async function devCompliance(el, a) {
  const [pols, catalog] = await Promise.all([api('GET', `/api/agents/${a.id}/compliance`), api('GET', '/api/policy-rules')]);
  const ruleTitle = (r) => (r.type === 'custom_script' ? r.params.label : catalog.find((c) => c.id === r.type)?.title || r.type) + (r.params?.name && r.type.startsWith('service_') ? `: ${r.params.name}` : '');
  el.innerHTML = pols.length ? pols.map((p) => {
    const res = new Map(p.results.map((r) => [r.rule_key, r]));
    const at = Math.max(0, ...p.results.map((r) => r.checked_at));
    return `<div class="card" style="margin-bottom:14px"><div class="row" style="justify-content:space-between;margin-bottom:8px">
        <div><strong>${esc(p.name)}</strong> ${p.enforce ? badge('enforced', 'info') : badge('report only')}${p.enabled ? '' : ` ${badge('disabled', 'warn')}`}
          <div class="small muted">${at ? `Checked ${fmtAgo(at)}` : 'Not checked yet'}</div></div>
        ${can('tech') ? `<button class="btn sm" data-run="${p.id}">Check now</button>` : ''}</div>
      <table class="dash"><tbody>${p.rules.map((r) => { const x = res.get(r.key); return `<tr><td>${esc(ruleTitle(r))}</td><td class="small muted">${esc(x?.detail || '')}</td><td class="right">${x ? resultBadge(x.status) : badge('not checked')}</td></tr>`; }).join('')}
      ${res.get('_run') ? `<tr><td colspan="3" class="small bad-text">${esc(res.get('_run').detail)}</td></tr>` : ''}</tbody></table></div>`;
  }).join('') : `<div class="card">No policies apply to this device. ${can('admin') ? '<a href="#/policies">Create a policy →</a>' : ''}</div>`;
  el.addEventListener('click', guard(async (e) => {
    const b = e.target.closest('[data-run]');
    if (!b) return;
    b.disabled = true;
    const r = await api('POST', `/api/policies/${b.dataset.run}/run`, { agent_id: a.id });
    toast(r.created ? 'Policy check queued. Results appear here when it finishes.' : 'A check is already queued for this device');
    if (r.jobs?.[0]) { await pollJob(r.jobs[0].id); router(); }
  }));
}

// ---------------- chat with the signed-in user ----------------
async function devChat(el, a) {
  if (!can('tech')) { el.innerHTML = '<div class="card">Chat requires the tech role.</div>'; return; }
  let lastId = 0, msgs = [], alive = true;
  el.innerHTML = `<div class="card chatcard"><div class="row" style="justify-content:space-between;margin-bottom:8px"><h3 style="margin:0">Chat with ${esc(a.logged_user || 'the signed-in user')}</h3>
      <span class="small muted" id="ch-status"></span></div>
    <div class="chatlog" id="ch-log"><div class="muted small">Loading…</div></div>
    <form id="ch-form" class="chatform"><textarea name="body" rows="2" placeholder="Write a message… (Enter to send, Shift+Enter for a new line)" maxlength="4000"></textarea><button class="btn primary">Send</button></form>
    <p class="small muted" style="margin:8px 0 0">The message pops up on the device through the HostPilot taskbar/tray icon, and the user can reply. Users can also start a chat from the icon's menu. Needs the icon (Settings → Taskbar / tray icon)${a.platform === 'linux' ? ', which runs on Linux machines with a desktop (GNOME, KDE, Xfce, Cinnamon, MATE…) and python3-gi' : ''}.</p></div>`;
  const draw = () => {
    const log = $('#ch-log');
    if (!log) { alive = false; return; }
    const stick = log.scrollTop + log.clientHeight >= log.scrollHeight - 30;
    log.innerHTML = msgs.map((m) => `<div class="msg ${m.direction}"><div class="msg-b">${esc(m.body).replace(/\n/g, '<br>')}</div>
      <div class="msg-m">${m.direction === 'tech' ? esc(m.author) : esc(m.author || 'User')} · ${new Date(m.created_at).toLocaleString([], { dateStyle: 'short', timeStyle: 'short' })}${m.direction === 'tech' ? (m.read_at ? ' · delivered' : ' · waiting for the device') : ''}</div></div>`).join('')
      || '<div class="muted small">No messages yet. Say hello!</div>';
    if (stick) log.scrollTop = log.scrollHeight;
  };
  const merge = (list) => { for (const m of list) { const i = msgs.findIndex((x) => x.id === m.id); if (i >= 0) msgs[i] = m; else msgs.push(m); lastId = Math.max(lastId, m.id); } };
  const first = await api('GET', `/api/agents/${a.id}/chat`);
  merge(first.messages);
  draw(); $('#ch-log').scrollTop = 1e9;
  $('#ch-status').textContent = a.online ? 'Device online' : 'Device offline: messages are delivered when it reconnects';
  (async () => { // long-poll for replies and delivery receipts
    while (alive && $('#ch-log')) {
      try {
        const r = await api('GET', `/api/agents/${a.id}/chat?after=${lastId}&wait=25`);
        merge(r.messages);
        // refresh delivery state of our own recent messages
        const pending = msgs.filter((m) => m.direction === 'tech' && !m.read_at);
        if (pending.length) { const all2 = await api('GET', `/api/agents/${a.id}/chat`); merge(all2.messages); }
        draw();
      } catch { await new Promise((r) => setTimeout(r, 5000)); }
    }
  })();
  const form = $('#ch-form');
  form.body.addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); form.requestSubmit(); } });
  form.addEventListener('submit', guard(async (e) => {
    e.preventDefault();
    const body = form.body.value.trim();
    if (!body) return;
    const m = await api('POST', `/api/agents/${a.id}/chat`, { body });
    form.body.value = '';
    merge([m]); draw(); $('#ch-log').scrollTop = 1e9;
  }));
  form.body.focus();
}

async function pageMessages(view) {
  const draw = async () => {
    const list = await api('GET', '/api/chat/conversations');
    view.innerHTML = `<div class="page-head"><h1>Messages</h1></div>
      <p class="small muted" style="margin-top:-8px">Chats with signed-in users through the HostPilot taskbar/tray icon (Windows and Linux desktops). Open a device's Chat tab to start one.</p>
      <div class="card flush"><div class="table-wrap"><table><thead><tr><th>Device</th><th>Last message</th><th>When</th><th></th></tr></thead><tbody>
      ${list.map((c) => `<tr class="clickable" data-href="#/devices/${c.agent_id}/chat"><td><strong>${esc(c.hostname)}</strong><div class="small muted">${esc(c.logged_user || '')}</div></td>
        <td class="small">${c.last_dir === 'tech' ? '<span class="muted">You: </span>' : ''}${esc((c.last_body || '').slice(0, 120))}</td><td class="small nowrap">${fmtAgo(c.last_at)}</td>
        <td class="right">${c.unread ? badge(`${c.unread} new`, 'bad') : ''}</td></tr>`).join('') || '<tr><td colspan="4" class="empty">No conversations yet</td></tr>'}</tbody></table></div></div>`;
  };
  await draw();
  every(10000, draw);
}

// ---------------- policies (configuration baselines) ----------------
const TARGET_CLASSES = [['desktop', 'Desktops'], ['laptop', 'Laptops'], ['server', 'Servers'], ['vm', 'Virtual machines']];
function targetSummary(t, clients) {
  if (t.agents?.length) return `${plural(t.agents.length, 'selected device')}`;
  const parts = [t.platform === 'any' ? 'All platforms' : t.platform === 'windows' ? 'Windows' : 'Linux'];
  parts.push(t.classes?.length ? t.classes.map((c) => (TARGET_CLASSES.find(([k]) => k === c) || [c, c])[1]).join(', ') : 'all device types');
  if (t.clients?.length) parts.push(t.clients.map((id) => clients.find((c) => c.id === id)?.name || `#${id}`).join(', '));
  else parts.push('all clients');
  return parts.join(' · ');
}

async function pagePolicies(view) {
  const [pols, clients] = await Promise.all([api('GET', '/api/policies'), api('GET', '/api/clients')]);
  view.innerHTML = `<div class="page-head"><h1>Policies</h1>${can('admin') ? '<a class="btn primary" href="#/policies/new">+ New policy</a>' : ''}</div>
    <p class="small muted" style="margin-top:-8px">Configuration baselines and security policies. Each policy targets a group of devices (by client, device type, platform, or a hand-picked list) and checks its rules on a schedule. With <strong>Enforce</strong> on, settings that drift are fixed automatically.</p>
    ${pols.length ? `<div class="grid cols-2">${pols.map((p) => { const c = p.compliance; const pc = c.checked ? Math.round((c.compliant / c.checked) * 100) : null; return `<a class="card netcard" href="#/policies/${p.id}">
      <div class="row" style="justify-content:space-between"><strong>${esc(p.name)} <span class="obj-id">#${p.id}</span></strong><span>${p.enforce ? badge('enforce', 'info') : badge('report only')}${p.enabled ? '' : ` ${badge('disabled', 'warn')}`}</span></div>
      <div class="small muted">${esc(targetSummary(p.target, clients))} · ${plural(p.rules.length, 'rule')} · every ${p.interval_hours} h</div>
      <div>${pc == null ? '<span class="small muted">Not checked yet</span>' : `<div class="meter"><div class="bar ${pc < 70 ? 'bad' : pc < 100 ? 'warn' : ''}"><span style="width:${pc}%"></span></div><span class="n">${pc}%</span></div>`}</div>
      <div class="small">${badge(`${c.compliant} compliant`, 'ok')} ${c.non_compliant ? badge(`${c.non_compliant} not compliant`, 'bad') : ''} ${c.not_checked ? badge(`${c.not_checked} not checked`) : ''}${c.fixed ? ` ${badge(`${c.fixed} auto-fixed`, 'info')}` : ''}</div></a>`; }).join('')}</div>`
    : `<div class="card"><h2>No policies yet</h2><p>Start with a baseline such as: firewall on, Defender real-time protection, SMBv1 off, screen lock after 15 minutes, and "Spooler stopped" on servers.</p></div>`}`;
}

/** Target pickers shared by policies, monitors and patch policies: device groups, and exceptions (devices it never applies to). */
function targetExtrasHtml(t, groups, agents) {
  return `<div class="field"><label>Device groups (ticked = only devices in one of these groups)</label><div class="row">${groups.map((g) => `<label class="check"><input type="checkbox" name="grp-${g.id}" ${t.groups?.includes(g.id) ? 'checked' : ''}> ${esc(g.name)}</label>`).join('') || '<span class="small muted">No groups yet (Devices → Groups)</span>'}</div></div>
    <details ${t.exclude?.length ? 'open' : ''}><summary class="small">Exceptions: devices this never applies to${t.exclude?.length ? ` (${t.exclude.length})` : ''}</summary>
      <div class="pickgrid">${agents.map((x) => `<label class="check small"><input type="checkbox" name="exc-${x.id}" ${t.exclude?.includes(x.id) ? 'checked' : ''}> ${esc(x.hostname)} <span class="muted">${esc(x.client_name || '')}</span></label>`).join('')}</div></details>`;
}
const readTargetExtras = (form, groups, agents) => ({
  groups: groups.map((g) => g.id).filter((id) => form.elements.namedItem(`grp-${id}`)?.checked),
  exclude: agents.map((a) => a.id).filter((id) => form.elements.namedItem(`exc-${id}`)?.checked),
});

async function pagePolicyEdit(view, id) {
  if (!can('admin')) { view.innerHTML = '<div class="card">Only admins can create or edit policies.</div>'; return; }
  const [catalog, clients, agents, existing, gi] = await Promise.all([api('GET', '/api/policy-rules'), api('GET', '/api/clients'), api('GET', '/api/agents'),
    id === 'new' ? null : api('GET', `/api/policies/${id}`), api('GET', '/api/groups')]);
  const groups = gi.groups;
  const p = existing || { name: '', description: '', enabled: true, enforce: false, interval_hours: 24, target: { platform: 'any', clients: [], classes: [], agents: [] }, rules: [] };
  let rules = p.rules.map((r) => ({ type: r.type, params: { ...r.params } }));
  const byId = new Map(catalog.map((c) => [c.id, c]));
  const paramInput = (r, i, d) => {
    const v = r.params[d.key] ?? d.default ?? '';
    const name = `p-${i}-${d.key}`;
    if (d.type === 'select') return `<select name="${name}">${d.options.map(([o, l]) => `<option value="${esc(o)}" ${String(v) === o ? 'selected' : ''}>${esc(l)}</option>`).join('')}</select>`;
    if (d.type === 'textarea') return `<textarea name="${name}" rows="4" class="code" style="min-height:80px">${esc(v)}</textarea>`;
    return `<input type="${d.type === 'number' ? 'number' : 'text'}" name="${name}" value="${esc(v)}" ${d.required ? 'required' : ''}>`;
  };
  const drawRules = () => {
    $('#pe-rules').innerHTML = rules.map((r, i) => { const d = byId.get(r.type); return `<div class="rulecard" data-i="${i}">
      <div class="row" style="justify-content:space-between"><div><strong>${esc(d.title)}</strong> <span class="small muted">${d.platforms.map((x) => (x === 'windows' ? 'Windows' : 'Linux')).join(' + ')}${d.fixable ? '' : ' · report only'}</span></div>
        <button type="button" class="btn sm danger" data-rm="${i}">Remove</button></div>
      ${d.description ? `<div class="small muted" style="margin:4px 0 6px">${esc(d.description)}</div>` : ''}
      ${d.params.length ? `<div class="form-grid">${d.params.map((pd) => `<div class="field" ${pd.type === 'textarea' ? 'style="grid-column:1/-1"' : ''}><label>${esc(pd.label)}</label>${paramInput(r, i, pd)}</div>`).join('')}</div>` : ''}</div>`; }).join('')
      || '<div class="muted small">No rules yet. Add some below.</div>';
  };
  const cats = [...new Set(catalog.map((c) => c.category))];
  view.innerHTML = `<div class="page-head"><h1>${existing ? `Edit policy` : 'New policy'}</h1></div>
    <form id="pe-form" class="stack">
      <div class="card"><div class="form-grid"><div class="field"><label>Name</label><input type="text" name="name" required maxlength="100" value="${esc(p.name)}" placeholder="e.g. Workstation security baseline"></div>
        <div class="field"><label>Check every</label><select name="interval_hours">${[[1, '1 hour'], [4, '4 hours'], [12, '12 hours'], [24, 'Day'], [168, 'Week']].map(([v, l]) => `<option value="${v}" ${p.interval_hours === v ? 'selected' : ''}>${l}</option>`).join('')}</select></div></div>
        <div class="field"><label>Description (optional)</label><input type="text" name="description" maxlength="500" value="${esc(p.description)}"></div>
        <label class="check"><input type="checkbox" name="enabled" ${p.enabled ? 'checked' : ''}> Enabled</label>
        <label class="check" style="margin-top:6px"><input type="checkbox" name="enforce" ${p.enforce ? 'checked' : ''}> <span><strong>Enforce</strong>: automatically fix settings that aren't compliant (otherwise report only)</span></label></div>
      <div class="card"><h2>Devices</h2>
        <div class="form-grid"><div class="field"><label>Platform</label><select name="platform">${[['any', 'Windows and Linux'], ['windows', 'Windows only'], ['linux', 'Linux only']].map(([v, l]) => `<option value="${v}" ${p.target.platform === v ? 'selected' : ''}>${l}</option>`).join('')}</select></div></div>
        <div class="field"><label>Device types (none ticked = all)</label><div class="row">${TARGET_CLASSES.map(([k, l]) => `<label class="check"><input type="checkbox" name="cls-${k}" ${p.target.classes?.includes(k) ? 'checked' : ''}> ${l}</label>`).join('')}</div></div>
        <div class="field"><label>Clients (none ticked = all)</label><div class="row">${clients.map((c) => `<label class="check"><input type="checkbox" name="cli-${c.id}" ${p.target.clients?.includes(c.id) ? 'checked' : ''}> ${esc(c.name)}</label>`).join('') || '<span class="small muted">No clients</span>'}</div></div>
        ${targetExtrasHtml(p.target, groups, agents)}
        <details ${p.target.agents?.length ? 'open' : ''}><summary class="small">Or pick specific devices (overrides the filters above)</summary>
          <div class="pickgrid">${agents.map((x) => `<label class="check small"><input type="checkbox" name="agt-${x.id}" ${p.target.agents?.includes(x.id) ? 'checked' : ''}> ${esc(x.hostname)} <span class="muted">${esc(x.client_name || '')}</span></label>`).join('')}</div></details>
        <div class="small muted" id="pe-count" style="margin-top:8px"></div></div>
      <div class="card"><h2>Rules</h2><div id="pe-rules" class="stack"></div>
        <div class="row" style="margin-top:12px"><select id="pe-add" style="width:auto"><option value="">+ Add rule…</option>${cats.map((c) => `<optgroup label="${esc(c)}">${catalog.filter((x) => x.category === c).map((x) => `<option value="${x.id}">${esc(x.title)}${x.platforms.length === 1 ? ` (${x.platforms[0] === 'windows' ? 'Windows' : 'Linux'})` : ''}</option>`).join('')}</optgroup>`).join('')}</select></div></div>
      <div class="row"><button class="btn primary">${existing ? 'Save' : 'Create and run'}</button>${existing ? '<label class="check"><input type="checkbox" name="run_now" checked> Run now after saving</label>' : ''}
        <a class="btn" href="${existing ? `#/policies/${existing.id}` : '#/policies'}">Cancel</a>${existing ? '<span class="grow"></span><button type="button" class="btn danger" id="pe-del">Delete policy</button>' : ''}</div>
    </form>`;
  const f = $('#pe-form');
  const collectParams = () => rules.forEach((r, i) => byId.get(r.type).params.forEach((d) => { const el2 = f.elements.namedItem(`p-${i}-${d.key}`); if (el2) r.params[d.key] = el2.value; }));
  const target = () => ({
    platform: f.elements.platform.value,
    classes: TARGET_CLASSES.map(([k]) => k).filter((k) => f.elements.namedItem(`cls-${k}`).checked),
    clients: clients.map((c) => c.id).filter((cid) => f.elements.namedItem(`cli-${cid}`).checked),
    agents: agents.map((x) => x.id).filter((aid) => f.elements.namedItem(`agt-${aid}`)?.checked),
    ...readTargetExtras(f, groups, agents),
  });
  const count = () => {
    const t = target();
    const n = t.agents.length ? t.agents.length : agents.filter((x) => (t.platform === 'any' || x.platform === t.platform) && (!t.classes.length || t.classes.includes(x.device_class)) && (!t.clients.length || t.clients.includes(x.client_id))).length;
    $('#pe-count').textContent = `Applies to ${plural(n, 'device')} right now (new devices that match are included automatically${t.agents.length ? ', except with hand-picked devices' : ''}).`;
  };
  drawRules(); count();
  f.addEventListener('change', (e) => { if (!e.target.name?.startsWith('p-')) count(); });
  $('#pe-add').addEventListener('change', (e) => {
    const d = byId.get(e.target.value);
    e.target.value = '';
    if (!d) return;
    collectParams();
    rules.push({ type: d.id, params: Object.fromEntries(d.params.map((pd) => [pd.key, pd.default ?? ''])) });
    drawRules();
  });
  $('#pe-rules').addEventListener('click', (e) => { const b = e.target.closest('[data-rm]'); if (b) { collectParams(); rules.splice(Number(b.dataset.rm), 1); drawRules(); } });
  f.addEventListener('submit', guard(async (e) => {
    e.preventDefault();
    collectParams();
    const body = { name: f.elements.name.value, description: f.elements.description.value, enabled: f.elements.enabled.checked, enforce: f.elements.enforce.checked,
      interval_hours: Number(f.elements.interval_hours.value), target: target(), rules, run_now: existing ? f.elements.run_now?.checked : true };
    if (body.enforce && !existing?.enforce && !await confirmDialog('Enforce mode changes settings on the targeted devices automatically. Continue?', { okLabel: 'Enforce' })) return;
    const r = existing ? await api('PUT', `/api/policies/${existing.id}`, body) : await api('POST', '/api/policies', body);
    toast(existing ? 'Policy saved' : 'Policy created and queued on the targeted devices');
    location.hash = `#/policies/${r.id}`;
  }));
  $('#pe-del')?.addEventListener('click', guard(async () => {
    if (!await confirmDialog(`Delete the policy "${existing.name}"? Settings already applied to devices stay as they are.`, { okLabel: 'Delete', danger: true })) return;
    await api('DELETE', `/api/policies/${existing.id}`); location.hash = '#/policies';
  }));
}

async function pagePolicy(view, id) {
  const draw = async () => {
    const [p, clients, catalog] = await Promise.all([api('GET', `/api/policies/${id}`), api('GET', '/api/clients'), api('GET', '/api/policy-rules')]);
    const c = p.compliance;
    const title = (r) => (r.type === 'custom_script' ? r.params.label : catalog.find((x) => x.id === r.type)?.title || r.type) + (r.params?.name && r.type.startsWith('service_') ? `: ${r.params.name}` : '');
    const cell = (res) => { if (!res) return '<span class="cstat none" title="Not checked">–</span>'; const cls = { pass: 'ok', fixed: 'fix', fail: 'bad', error: 'err', na: 'na' }[res.status] || 'none';
      return `<span class="cstat ${cls}" title="${esc(`${RESULT_BADGE[res.status]?.[0] || res.status}: ${res.detail || ''}`)}">${{ pass: '✓', fixed: '✓', fail: '✕', error: '!', na: '–' }[res.status] || '?'}</span>`; };
    view.innerHTML = `<div class="page-head"><div><h1>${esc(p.name)}</h1><div class="small muted" style="margin-top:4px">${esc(targetSummary(p.target, clients))} · every ${p.interval_hours} h · ${p.enforce ? 'enforced' : 'report only'}${p.enabled ? '' : ' · disabled'}${p.last_run ? ` · last run ${fmtAgo(p.last_run)}` : ''}</div></div>
      <div class="row">${can('tech') ? '<button class="btn primary" id="pp-run">Run now</button>' : ''}${can('admin') ? `<a class="btn" href="#/policies/${p.id}/edit">Edit</a>` : ''}</div></div>
      ${p.description ? `<p class="small muted" style="margin-top:-8px">${esc(p.description)}</p>` : ''}
      <div class="row" style="margin-bottom:12px">${badge(`${c.compliant} compliant`, 'ok')} ${badge(`${c.non_compliant} not compliant`, c.non_compliant ? 'bad' : '')} ${badge(`${c.not_checked} not checked`)} ${c.fixed ? badge(`${c.fixed} auto-fixed`, 'info') : ''}</div>
      <div class="card flush"><div class="table-wrap"><table class="matrix"><thead><tr><th>Device</th>${p.rules.map((r) => `<th class="rot" title="${esc(title(r))}"><span>${esc(title(r))}</span></th>`).join('')}<th>Checked</th></tr></thead><tbody>
      ${p.devices.map((d) => { const res = new Map(d.results.map((x) => [x.rule_key, x])); const at = Math.max(0, ...d.results.map((x) => x.checked_at));
        return `<tr><td><a href="#/devices/${d.id}/compliance"><strong>${esc(d.hostname)}</strong></a><div class="small muted">${esc(CLASS_INFO[d.device_class]?.[0] || '')} · ${esc(d.platform)}</div></td>
          ${p.rules.map((r) => `<td class="center">${cell(res.get(r.key))}</td>`).join('')}<td class="small nowrap">${at ? fmtAgo(at) : '—'}${res.get('_run') ? ` ${badge('failed', 'bad')}` : ''}</td></tr>`; }).join('')
        || `<tr><td colspan="${p.rules.length + 2}" class="empty">No devices match this policy</td></tr>`}</tbody></table></div></div>
      <p class="small muted">✓ compliant (blue: fixed automatically) · ✕ not compliant · ! error · – not applicable / not checked. Hover a cell for details.</p>`;
    $('#pp-run')?.addEventListener('click', guard(async () => { const r = await api('POST', `/api/policies/${id}/run`); toast(`Queued on ${plural(r.created, 'device')}`); }));
  };
  await draw();
  every(15000, draw);
}

// unread chat badge in the menu
async function updateChatBadge() {
  try {
    const u = await api('GET', '/api/chat/unread');
    const n = u.reduce((s, x) => s + x.unread, 0);
    const b = $('#nav-chat');
    if (b) { b.textContent = n; b.classList.toggle('hidden', !n); }
    const known = state.chatSeen || 0;
    const newest = Math.max(0, ...u.map((x) => x.last_at));
    if (newest > known && state.chatSeen != null && !location.hash.endsWith('/chat')) {
      const c = u.find((x) => x.last_at === newest);
      toast(`New message from ${c.hostname}: ${c.last_body.slice(0, 80)}`);
    }
    state.chatSeen = Math.max(known, newest);
  } catch { /* signed out */ }
}
setInterval(() => { if (state.user && can('tech')) updateChatBadge(); }, 15000);

// ---------------- device groups (saved filters) ----------------
async function pageGroups(view) {
  const info = await api('GET', '/api/groups');
  view.innerHTML = `<div class="page-head"><h1>Device groups</h1><div class="row">${can('tech') && allowed('policies') ? '<button class="btn primary" id="grp-new">+ New group</button>' : ''}<a class="btn" href="#/devices">Devices</a></div></div>
    <p class="small muted">A group is a saved filter: devices that match its conditions belong to it, and new devices join by themselves. Use groups to filter the device list and as targets for scripts, schedules, monitors, configuration and patch policies (pilot groups, servers of one site, all "VIP" laptops…).</p>
    <div class="card flush"><div class="table-wrap"><table><thead><tr><th>Group</th><th>Conditions</th><th class="right">Devices</th><th></th></tr></thead><tbody>
    ${info.groups.map((g) => `<tr><td><strong>${esc(g.name)}</strong></td><td class="small">${esc(describeRules(g.rules, info))}</td><td class="right"><a href="#/devices" data-group-show="${g.id}">${g.count}</a></td>
      <td class="right nowrap">${can('tech') && allowed('policies') ? `<button class="btn sm" data-grp-edit="${g.id}">Edit</button> <button class="btn sm danger" data-grp-del="${g.id}">Delete</button>` : ''}</td></tr>`).join('')
      || '<tr><td colspan="4" class="empty">No groups yet</td></tr>'}</tbody></table></div></div>`;
  $$('[data-group-show]').forEach((a) => a.addEventListener('click', () => { state.devFilter.group = a.dataset.groupShow; }));
  $('#grp-new')?.addEventListener('click', guard(() => editGroupModal(null, info)));
  $$('[data-grp-edit]').forEach((b) => b.addEventListener('click', guard(() => editGroupModal(info.groups.find((g) => g.id === Number(b.dataset.grpEdit)), info))));
  $$('[data-grp-del]').forEach((b) => b.addEventListener('click', guard(async () => {
    if (!await confirmDialog('Delete this group? Monitors and policies that target it stop matching its devices.', { okLabel: 'Delete', danger: true })) return;
    await api('DELETE', `/api/groups/${b.dataset.grpDel}`); router();
  })));
}
const describeRules = (r, info) => (r?.conditions || []).map((c) => `${info.fields[c.field] || c.field}${c.field === 'custom' ? ` "${c.key}"` : ''} ${info.ops[c.op] || c.op}${c.op === 'missing' ? '' : ` "${c.value}"`}`).join(r?.match === 'any' ? ' or ' : ' and ');
async function editGroupModal(g, info) {
  const conds = g ? g.rules.conditions.map((c) => ({ ...c })) : [{ field: 'tag', op: 'is', value: '', key: '' }];
  let match = g?.rules.match || 'all';
  const m = openModal(g ? `Edit group ${g.name}` : 'New device group', `<div class="field"><label>Name</label><input id="grp-name" value="${esc(g?.name || '')}"></div>
    <div class="field"><label>Devices that match <select id="grp-match" style="width:auto"><option value="all">all</option><option value="any">any</option></select> of these conditions</label><div id="grp-conds"></div>
      <button class="btn sm" id="grp-add" type="button">+ Condition</button></div>
    <div class="small muted" id="grp-preview">…</div><div class="error-text" id="grp-err"></div>`,
  { wide: true, foot: '<button class="btn" data-action="close-modal">Cancel</button><button class="btn primary" id="grp-save">Save</button>' });
  $('#grp-match', m).value = match;
  const preview = async () => {
    try { const r = await api('POST', '/api/groups/preview', { rules: { match, conditions: conds } }); $('#grp-preview', m).innerHTML = `<strong>${r.count}</strong> device(s) match now: ${r.devices.slice(0, 12).map((d) => esc(d.hostname)).join(', ')}${r.count > 12 ? '…' : ''}`; }
    catch (e) { $('#grp-preview', m).textContent = e.message; }
  };
  let pt = null;
  const draw = () => {
    $('#grp-conds', m).innerHTML = conds.map((c, i) => `<div class="row" style="margin-bottom:6px;flex-wrap:nowrap">
      <select data-ci="${i}" data-k="field" style="width:auto">${Object.entries(info.fields).map(([k, l]) => `<option value="${k}" ${c.field === k ? 'selected' : ''}>${esc(l)}</option>`).join('')}</select>
      ${c.field === 'custom' ? `<select data-ci="${i}" data-k="key" style="width:auto">${info.custom_fields.map((f) => `<option value="${esc(f.key)}" ${c.key === f.key ? 'selected' : ''}>${esc(f.label)}</option>`).join('') || '<option value="">(no custom fields)</option>'}</select>` : ''}
      <select data-ci="${i}" data-k="op" style="width:auto">${Object.entries(info.ops).map(([k, l]) => `<option value="${k}" ${c.op === k ? 'selected' : ''}>${esc(l)}</option>`).join('')}</select>
      ${c.op === 'missing' ? '' : `<input data-ci="${i}" data-k="value" value="${esc(c.value)}" placeholder="${esc({ platform: 'windows, linux, macos, android, pfsense, busybox', class: 'desktop, laptop, server, vm…', online: 'yes or no', client: 'client name', tag: 'tag' }[c.field] || 'value')}">`}
      <button class="btn sm" type="button" data-cdel="${i}">×</button></div>`).join('');
  };
  m.addEventListener('input', (e) => {
    const t = e.target.closest('[data-ci]');
    if (t) { conds[Number(t.dataset.ci)][t.dataset.k] = t.value; if (t.tagName === 'SELECT') draw(); }
    if (e.target.id === 'grp-match') match = e.target.value;
    clearTimeout(pt); pt = setTimeout(preview, 300);
  });
  m.addEventListener('change', (e) => { if (e.target.id === 'grp-match') { match = e.target.value; preview(); } });
  m.addEventListener('click', guard(async (e) => {
    if (e.target.id === 'grp-add') { conds.push({ field: 'tag', op: 'is', value: '', key: info.custom_fields[0]?.key || '' }); draw(); }
    const d = e.target.closest('[data-cdel]'); if (d) { conds.splice(Number(d.dataset.cdel), 1); draw(); preview(); }
    if (e.target.id === 'grp-save') {
      try {
        const body = { name: $('#grp-name', m).value, rules: { match, conditions: conds } };
        await (g ? api('PUT', `/api/groups/${g.id}`, body) : api('POST', '/api/groups', body));
        closeModal(); toast('Group saved'); router();
      } catch (err) { $('#grp-err', m).textContent = err.message; }
    }
  }));
  draw(); preview();
}

// ---------------- API reference ----------------
async function pageApiReference(view) {
  const routes = await api('GET', '/api/reference');
  view.innerHTML = `<div class="page-head"><h1>API reference</h1></div>
    <div class="card"><p class="small">Everything the console does goes through this REST API. Authenticate with a personal key (user menu → API keys):
      <code>Authorization: Bearer hpk_…</code>. A key acts as its owner, capped at the role chosen for it, and sees only the clients its owner may see.
      Bodies are JSON; errors come back as <code>{"error": "…"}</code> with a 4xx/5xx status. CSV exports: <code>/api/export/devices|software|alerts|jobs|patches</code>.
      Webhooks: alert notifications are POSTed as <code>{"text": "…", "alert": {id, agent_id, hostname, type, severity, message, state}}</code> (state open, resolved or escalated).</p>
      <pre class="out">curl -H "Authorization: Bearer hpk_…" ${esc(location.origin)}/api/agents
curl -H "Authorization: Bearer hpk_…" -H "Content-Type: application/json" -d '{"agent_ids":["…"],"script_id":12}' ${esc(location.origin)}/api/jobs</pre></div>
    <div class="card flush"><div class="table-wrap"><table><thead><tr><th>Method</th><th>Path</th></tr></thead><tbody>
    ${routes.map((r) => `<tr><td><span class="badge ${{ GET: 'ok', POST: 'info', PUT: 'warn', DELETE: 'bad' }[r.method] || ''}">${r.method}</span></td><td class="mono small">${esc(r.path)}</td></tr>`).join('')}</tbody></table></div></div>`;
}

// ---------------- fleet hygiene: stale, duplicate, outdated ----------------
async function pageDeviceHealth(view) {
  const h = await api('GET', '/api/devices/health?stale_days=30');
  const row = (d, extra = '') => `<tr class="clickable" data-href="#/devices/${d.id}"><td><strong>${esc(d.hostname)}</strong>${d.client_name ? `<div class="small muted">${esc(d.client_name)}</div>` : ''}</td>
    <td class="small">${d.last_seen ? fmtAgo(d.last_seen) : 'never'}</td><td class="small">${extra}</td>
    <td class="right" data-stop>${can('admin') ? `<button class="btn sm danger" data-action="delete-agent-here" data-id="${d.id}" data-name="${esc(d.hostname)}">Remove record</button>` : ''}</td></tr>`;
  const section = (title, hint, rows, empty) => `<div class="card flush" style="margin-bottom:14px"><h2 style="padding:12px 14px 0">${title}</h2><p class="small muted" style="padding:0 14px">${hint}</p>
    <div class="table-wrap"><table><thead><tr><th>Device</th><th>Last seen</th><th>Detail</th><th></th></tr></thead><tbody>${rows || `<tr><td colspan="4" class="empty">${empty}</td></tr>`}</tbody></table></div></div>`;
  view.innerHTML = `<div class="page-head"><h1>Device health</h1><a class="btn" href="#/devices">Devices</a></div>
    ${section(`Possible duplicates (${h.duplicates.length})`, 'Records that share a serial number, network adapter (MAC) or name within one client: usually a reinstalled agent or a re-imaged machine. Keep the newest (top) and remove the old record.',
      h.duplicates.map((g) => `<tr><td colspan="4" class="small" style="background:var(--panel-2)"><strong>${esc(g.why)}</strong></td></tr>${g.devices.map((d, i) => row(d, i === 0 ? badge('newest', 'ok') : `enrolled ${d.enrolled_at ? fmtDate(d.enrolled_at) : '?'}`)).join('')}`).join(''), 'No duplicates found')}
    ${section(`Not seen for ${h.stale_days}+ days (${h.stale.length})`, 'Retired, lost or switched-off machines. Uninstall or remove them so they stop counting in reports.', h.stale.map((d) => row(d, esc(PLATFORM_NAME[d.platform] || d.platform))).join(''), 'Every device checked in recently')}
    ${section(`Agent not up to date (${h.outdated.length})`, 'Online in the last week but still on an older agent. Agents update themselves when idle; "Update HostPilot agent now" on the Devices page forces it.', h.outdated.map((d) => row(d, `<span class="mono">${esc(d.agent_version)}</span>`)).join(''), 'All agents current')}
    ${section(`No inventory yet (${h.no_inventory.length})`, 'Enrolled but never sent a software inventory.', h.no_inventory.map((d) => row(d)).join(''), 'None')}`;
}

// ---------------- devices ----------------
async function pageDevices(view) {
  const [clients, groupsInfo] = await Promise.all([api('GET', '/api/clients'), api('GET', '/api/groups')]);
  const f = state.devFilter;
  const cols = deviceColumns();
  view.innerHTML = `
    <div class="page-head"><h1>Devices</h1>
      <div class="row">
        ${can('tech') ? `<select id="bulk-sel" style="width:auto" disabled><option value="">More actions…</option>
          <option value="tags">Edit tags / site…</option>
          <option value="scan">Scan for OS updates</option><option value="patch">Install all OS updates</option>
          <option value="patch-reboot">Install all OS updates + reboot if required</option><option value="software">Install software…</option>
          <option value="agent-update">Update HostPilot agent now</option></select>
          ${allowed('scripts') ? '<button class="btn primary" data-action="run-selected" id="run-sel" disabled>Run script on selected</button>' : ''}` : ''}
        <a class="btn" href="#/groups">Groups</a><a class="btn" href="#/devices-health">Health</a>
        <a class="btn" href="/api/export/devices" title="Every device you can see, with all inventory fields, as a spreadsheet (CSV)">Export CSV</a>
        <a class="btn" href="#/clients">+ Add devices</a></div></div>
    <div class="toolbar">
      <input type="search" id="dev-q" placeholder="Search any field: name, IP, user, serial, model, #tag, online…" value="${esc(f.q)}">
      <select id="dev-client"><option value="">All clients</option>${clients.map((c) => `<option value="${c.id}" ${String(f.client) === String(c.id) ? 'selected' : ''}>${esc(c.name)}</option>`).join('')}</select>
      <select id="dev-group"><option value="">All devices</option>${groupsInfo.groups.map((g) => `<option value="${g.id}" ${String(f.group) === String(g.id) ? 'selected' : ''}>▸ ${esc(g.name)} (${g.count})</option>`).join('')}</select>
      <select id="dev-status"><option value="">Any status</option><option value="online">Online</option><option value="offline">Offline</option><option value="alerts">With alerts</option><option value="maintenance">Maintenance</option></select>
      <select id="dev-platform"><option value="">All platforms</option><option value="windows">Windows</option><option value="linux">Linux</option><option value="macos">macOS</option><option value="android">Android</option><option value="pfsense">pfSense / OPNsense</option><option value="busybox">BusyBox / OpenWrt</option></select>
      <select id="dev-class"><option value="">All device types</option>${Object.entries(CLASS_INFO).map(([k, [l]]) => `<option value="${k}">${esc(l)}</option>`).join('')}</select>
      <span class="muted small" id="dev-count"></span><span class="grow"></span>
      <button class="btn sm" data-action="dev-columns" title="Show, hide and reorder columns">☷ Columns</button>
    </div>
    <div class="card flush"><div class="table-wrap"><table>
      <thead><tr><th style="width:32px"><input type="checkbox" id="dev-all"></th><th>Hostname</th>${cols.map((c) => `<th>${esc(c.label)}</th>`).join('')}</tr></thead>
      <tbody id="dev-body"><tr><td colspan="${cols.length + 2}" class="empty">Loading…</td></tr></tbody></table></div></div>`;
  $('#dev-status').value = f.status;
  $('#dev-platform').value = f.platform;
  $('#dev-class').value = f.cls || '';
  let agents = [], groupIds = null;
  const loadGroup = async () => { groupIds = f.group ? new Set((await api('GET', `/api/groups/${f.group}/devices`)).map((d) => d.id)) : null; };
  const filtered = () => {
    const q = f.q.toLowerCase();
    return agents.filter((a) => {
      if (groupIds && !groupIds.has(a.id)) return false;
      if (f.client && String(a.client_id) !== String(f.client)) return false;
      if (f.platform && a.platform !== f.platform) return false;
      if (f.cls && a.device_class !== f.cls) return false;
      if (f.status === 'online' && !a.online) return false;
      if (f.status === 'offline' && a.online) return false;
      if (f.status === 'alerts' && !a.open_alerts) return false;
      if (f.status === 'maintenance' && !a.maintenance) return false;
      // every field (shown or not) is searchable, plus words like "online", "offline", "maintenance", "alerts"
      if (q) {
        const hay = [a.hostname, a.id, ...DEV_COLS.map((c) => c.text(a)), a.maintenance ? 'maintenance' : '', a.open_alerts ? 'alerts' : ''].join(' ').toLowerCase();
        if (!q.split(/\s+/).every((w) => hay.includes(w))) return false;
      }
      return true;
    });
  };
  const drawRows = () => {
    const list = filtered();
    $('#dev-count').textContent = `${list.length} of ${agents.length}`;
    $('#dev-body').innerHTML = list.map((a) => `<tr class="clickable" data-href="#/devices/${a.id}">
      <td data-stop><input type="checkbox" class="dev-cb" value="${a.id}" ${state.selected.has(a.id) ? 'checked' : ''}></td>
      <td class="nowrap">${statusDot(a)}<strong>${esc(a.hostname)}</strong>${a.open_alerts ? ` ${badge(a.open_alerts + ' alert' + (a.open_alerts > 1 ? 's' : ''), 'bad')}` : ''}</td>
      ${cols.map((c) => `<td>${c.cell(a)}</td>`).join('')}</tr>`).join('')
      || `<tr><td colspan="${cols.length + 2}" class="empty">${agents.length ? 'No devices match the filters' : 'No devices yet. Go to a client page to get an install command.'}</td></tr>`;
    syncSel();
  };
  const syncSel = () => {
    const ids = new Set(agents.map((a) => a.id));
    for (const id of [...state.selected]) if (!ids.has(id)) state.selected.delete(id);
    const b = $('#run-sel');
    if (b) { b.disabled = !state.selected.size; b.textContent = `Run script on selected${state.selected.size ? ` (${state.selected.size})` : ''}`; }
    const bs = $('#bulk-sel');
    if (bs) bs.disabled = !state.selected.size;
    const vis = filtered();
    $('#dev-all').checked = vis.length > 0 && vis.every((a) => state.selected.has(a.id));
  };
  const load = async () => { [agents] = await Promise.all([api('GET', '/api/agents'), loadGroup()]); drawRows(); };
  $('#dev-q').addEventListener('input', (e) => { f.q = e.target.value; drawRows(); });
  $('#dev-client').addEventListener('change', (e) => { f.client = e.target.value; drawRows(); });
  $('#dev-group').addEventListener('change', guard(async (e) => { f.group = e.target.value; await loadGroup(); drawRows(); }));
  $('#dev-status').addEventListener('change', (e) => { f.status = e.target.value; drawRows(); });
  $('#dev-platform').addEventListener('change', (e) => { f.platform = e.target.value; drawRows(); });
  $('#dev-class').addEventListener('change', (e) => { f.cls = e.target.value; drawRows(); });
  $('#dev-body').addEventListener('change', (e) => {
    if (!e.target.classList.contains('dev-cb')) return;
    e.target.checked ? state.selected.add(e.target.value) : state.selected.delete(e.target.value);
    syncSel();
  });
  $('#dev-all').addEventListener('change', (e) => {
    for (const a of filtered()) e.target.checked ? state.selected.add(a.id) : state.selected.delete(a.id);
    drawRows();
  });
  $('#bulk-sel')?.addEventListener('change', guard(async (e) => {
    const op = e.target.value;
    e.target.value = '';
    const ids = [...state.selected];
    if (!op || !ids.length) return;
    if (op === 'software') { await bulkSoftwareModal(ids); return; }
    if (op === 'tags') {
      const r = await formModal(`Tags and site for ${ids.length} device(s)`, `
        <div class="field"><label>Add tags (comma separated)</label><input name="add"></div>
        <div class="field"><label>Remove tags</label><input name="remove"></div>
        <div class="field"><label class="check"><input type="checkbox" name="set_site"> Set the site to</label><input name="site" placeholder="empty = no site"></div>`,
      { okLabel: 'Apply', submit: (d) => api('POST', '/api/agents/bulk-edit', { agent_ids: ids, add_tags: d.add, remove_tags: d.remove, ...(d.set_site ? { site: d.site } : {}) }) });
      if (r) { toast(`Updated ${r.updated} device(s)`); await load(); }
      return;
    }
    if (op === 'agent-update') {
      if (!await confirmDialog(`Update the HostPilot agent on ${ids.length} device(s)? Each agent downloads the latest version and restarts (running jobs are abandoned).`, { okLabel: 'Update' })) return;
      const r = await api('POST', '/api/agents/update-agent', { agent_ids: ids });
      toast(`Agent update queued on ${r.created} device(s)`);
      location.hash = `#/jobs/batch/${r.batch_id}`;
      return;
    }
    const label = { scan: 'Scan for OS updates', patch: 'Install all OS updates', 'patch-reboot': 'Install all OS updates and reboot where required' }[op];
    if (!await confirmDialog(`${label} on ${ids.length} device(s)?`, { okLabel: 'Go' })) return;
    const r = await api('POST', '/api/tasks', op === 'scan'
      ? { agent_ids: ids, task: 'updates.scan' }
      : { agent_ids: ids, task: 'updates.install', args: { ids: 'all', reboot: op === 'patch-reboot' } });
    toast(`Queued on ${r.created} device(s)`);
    location.hash = `#/jobs/batch/${r.batch_id}`;
  }));
  await load();
  every(15000, load);
}

// ---------------- device detail ----------------
async function pageDevice(view, id, tab = 'overview') {
  const a = await api('GET', `/api/agents/${id}`);
  const win = a.platform === 'windows';
  if (a.platform === 'android') return pageAndroid(view, a, tab);
  // pfSense / BusyBox run the small POSIX agent: inventory, monitoring, sh scripts and restart, but no file browser, terminal or task manager
  const tabs = isAppliance(a) ? [['overview', 'Overview'], ['network', 'Network'], ['terminal', 'Run command'], ['software', 'Packages'], ['history', 'History'], ['jobs', 'Script history'],
    ['alerts', 'Alerts'], ['tickets', 'Tickets'], ['docs', 'Docs'], ['settings', 'Settings']] : [['overview', 'Overview'], ['network', 'Network'], ['terminal', 'Run command'], ['files', 'Files'], ['tasks', 'Task manager'], ['connections', 'Connections'], ...(win ? [['registry', 'Registry']] : []),
    ['updates', 'Updates'], ['software', 'Software'], ['users', 'Users'], ['hardware', 'Hardware'], ['firewall', 'Firewall'], ['compliance', 'Compliance'],
    ...(win || a.platform === 'linux' ? [['chat', 'Chat']] : []), ...(win ? [['screenshots', 'Screenshots']] : []), ['history', 'History'], ['jobs', 'Script history'], ['alerts', 'Alerts'],
    ['tickets', 'Tickets'], ['docs', 'Docs'], ['settings', 'Settings']].filter(([k]) => k !== 'files' || allowed('files'));
  if (!tabs.some(([k]) => k === tab)) tab = 'overview';
  const term = (shell, label) => `<a class="btn" href="/terminal.html#${encodeURIComponent(a.id)}${shell ? `/${shell}` : ''}" target="_blank" rel="noopener" title="Opens a background session as SYSTEM/root; the signed-in user sees nothing">${label}</a>`;
  view.innerHTML = `
    <div class="page-head"><div>
      <h1>${statusDot(a)}${esc(a.hostname)} <span class="obj-id">${esc(a.id)}</span></h1>
      <div class="muted small" style="margin-top:4px">${osCell(a)} · ${classBadge(a.device_class)} · ${a.client_name ? `<a href="#/clients/${a.client_id}">${esc(a.client_name)}</a>` : 'No client'} · ${a.maintenance ? badge('maintenance', 'warn') : a.online ? badge('online', 'ok') : badge(`offline · ${fmtAgo(a.last_seen)}`, 'bad')}${privacyBadge(a)}</div></div>
      <div class="row">${can('tech') && win && allowed('remote') ? `<a class="btn primary" href="/remote.html#${encodeURIComponent(a.id)}" target="_blank" rel="noopener">Remote control</a>${allowed('terminal') ? term('powershell', 'PowerShell') + term('cmd', 'Command Prompt') : ''}` : ''}
      ${can('tech') && !win && !isAppliance(a) && allowed('terminal') ? `<a class="btn primary" href="/terminal.html#${encodeURIComponent(a.id)}" target="_blank" rel="noopener">Terminal</a>` : ''}
      ${can('tech') && isAppliance(a) ? `<a class="btn primary" href="#/devices/${a.id}/terminal">Run command</a>` : ''}
      ${can('tech') ? `<button class="btn${a.online ? '' : ' primary'}" data-action="wake" data-id="${a.id}" title="Power on with Wake-on-LAN: a magic packet sent from another HostPilot device on the same network">⏻ Power on</button>` : ''}
      ${can('tech') ? `<button class="btn" data-action="reboot" data-id="${a.id}" ${a.online ? '' : 'disabled'} title="${a.online ? 'Restart this device now or after a warning' : 'The device is offline'}">↻ Reboot</button>` : ''}
      ${can('tech') ? `<button class="btn" data-action="shutdown" data-id="${a.id}" ${a.online ? '' : 'disabled'} title="${a.online ? 'Shut this device down now or after a warning' : 'The device is offline'}">⏼ Shut down</button>` : ''}
      ${can('tech') && !isAppliance(a) ? [['message', '💬 Send message', 'Show a message to whoever is signed in']]
        .map(([k, l, t]) => `<button class="btn" data-action="device-cmd" data-cmd="${k}" data-id="${a.id}" ${a.online ? '' : 'disabled'} title="${a.online ? t : 'The device is offline'}">${l}</button>`).join('') : ''}
      ${can('tech') ? `<button class="btn" data-action="run-on" data-ids="${a.id}">Run script</button><button class="btn" data-action="refresh-inv" data-id="${a.id}">Refresh inventory</button>` : ''}</div></div>
    <nav class="tabs">${tabs.map(([k, l]) => `<a href="#/devices/${a.id}/${k}" class="${k === tab ? 'active' : ''}">${l}</a>`).join('')}</nav>
    <div id="tab"></div>`;
  if (APP_MODE) mobileDeviceHead(view, a);
  const el = $('#tab');
  const fn = {
    overview: devOverview, network: devNetwork, terminal: devTerminal, files: devFiles, updates: devUpdates, software: devSoftware, users: devUsers,
    hardware: devHardware, firewall: devFirewall, tasks: devTaskManager, connections: devConnections, registry: devRegistry, compliance: devCompliance, chat: devChat,
    jobs: devJobs, alerts: devAlerts, settings: devSettings, history: devHistory, screenshots: devScreenshots, tickets: devTickets, docs: devDocs,
  }[tab] || devOverview;
  await fn(el, a);
}

/** Header badge: the device's user turned on privacy mode from the tray icon / agent app. */
const privacyBadge = (a) => (a.privacy_mode
  ? ` · <span class="badge warn" title="The user blocked remote control, screenshots, the terminal and live location from the tray icon${a.privacy_by ? ` (${esc(a.privacy_by)}${a.privacy_at ? `, ${esc(fmtAgo(a.privacy_at))}` : ''})` : ''}. ${isAdmin() ? 'As an admin you can still connect: the user is told when you do.' : 'Only an admin can override it.'}">🔒 privacy mode</span>`
  : '');

// ---------------- live location map ----------------
// A small OpenStreetMap viewer (no library): tiles, drag to pan, wheel / buttons to zoom, a track line and markers.
const MAP_TILE = 'https://tile.openstreetmap.org';
const mapProj = (lat, lon, z) => {
  const s = 256 * 2 ** z, r = Math.sin((Math.max(-85.05, Math.min(85.05, lat)) * Math.PI) / 180);
  return [((lon + 180) / 360) * s, (0.5 - Math.log((1 + r) / (1 - r)) / (4 * Math.PI)) * s];
};
const mapUnproj = (x, y, z) => {
  const s = 256 * 2 ** z, n = Math.PI - (2 * Math.PI * y) / s;
  return [(180 / Math.PI) * Math.atan(Math.sinh(n)), (x / s) * 360 - 180];
};
function osmMap(box, { center = [20, 0], zoom = 2 } = {}) {
  box.classList.add('osm');
  box.innerHTML = `<div class="osm-tiles"></div><svg class="osm-over"></svg>
    <div class="osm-zoom"><button type="button" data-z="1" title="Zoom in">+</button><button type="button" data-z="-1" title="Zoom out">−</button></div>
    <div class="osm-attr">© <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noopener noreferrer">OpenStreetMap</a> contributors</div>`;
  const tiles = $('.osm-tiles', box), svg = $('.osm-over', box);
  const m = { lat: center[0], lon: center[1], z: zoom, layers: { track: [], points: [] }, onMove: null };
  const size = () => [box.clientWidth || 600, box.clientHeight || 400];
  const origin = () => { const [w, h] = size(); const [cx, cy] = mapProj(m.lat, m.lon, m.z); return [cx - w / 2, cy - h / 2]; };
  m.px = (lat, lon) => { const [ox, oy] = origin(); const [x, y] = mapProj(lat, lon, m.z); return [x - ox, y - oy]; };
  // metres per pixel at a latitude (for accuracy circles)
  m.mpp = (lat) => (156543.03 * Math.cos((lat * Math.PI) / 180)) / 2 ** m.z;
  m.draw = () => {
    const [w, h] = size(), [ox, oy] = origin(), n = 2 ** m.z;
    const html = [];
    for (let ty = Math.floor(oy / 256); ty * 256 < oy + h; ty++) {
      if (ty < 0 || ty >= n) continue;
      for (let tx = Math.floor(ox / 256); tx * 256 < ox + w; tx++) {
        const wx = ((tx % n) + n) % n;
        html.push(`<img src="${MAP_TILE}/${m.z}/${wx}/${ty}.png" style="left:${Math.round(tx * 256 - ox)}px;top:${Math.round(ty * 256 - oy)}px" alt="" draggable="false" loading="lazy" referrerpolicy="strict-origin-when-cross-origin">`);
      }
    }
    tiles.innerHTML = html.join('');
    svg.setAttribute('viewBox', `0 0 ${w} ${h}`);
    const track = m.layers.track.map(([la, lo]) => m.px(la, lo).map((v) => v.toFixed(1)).join(',')).join(' ');
    svg.innerHTML = (m.layers.track.length > 1 ? `<polyline class="osm-track" points="${track}"/>` : '')
      + m.layers.points.map((p) => {
        const [x, y] = m.px(p.lat, p.lon), r = Math.min(2000, (p.acc || 0) / m.mpp(p.lat));
        return `${r > 6 ? `<circle class="osm-acc ${p.cls || ''}" cx="${x}" cy="${y}" r="${r.toFixed(1)}"/>` : ''}<circle class="osm-pt ${p.cls || ''}" cx="${x}" cy="${y}" r="${p.r || 7}"${p.id ? ` data-map-id="${esc(p.id)}"` : ''}><title>${esc(p.title || '')}</title></circle>
          ${p.label ? `<text class="osm-label" x="${x + 10}" y="${y + 4}">${esc(p.label)}</text>` : ''}`;
      }).join('');
  };
  m.setView = (lat, lon, z = m.z) => { m.lat = lat; m.lon = lon; m.z = Math.max(1, Math.min(19, Math.round(z))); m.draw(); };
  /** Zooms to show all [lat, lon] points (with a margin). */
  m.fit = (pts, maxZ = 16) => {
    if (!pts.length) return;
    const [w, h] = size();
    let z = maxZ;
    for (; z > 1; z--) {
      const xy = pts.map(([la, lo]) => mapProj(la, lo, z));
      const xs = xy.map((p) => p[0]), ys = xy.map((p) => p[1]);
      if (Math.max(...xs) - Math.min(...xs) < w - 80 && Math.max(...ys) - Math.min(...ys) < h - 80) break;
    }
    const xy = pts.map(([la, lo]) => mapProj(la, lo, z));
    const cx = (Math.min(...xy.map((p) => p[0])) + Math.max(...xy.map((p) => p[0]))) / 2, cy = (Math.min(...xy.map((p) => p[1])) + Math.max(...xy.map((p) => p[1]))) / 2;
    const [lat, lon] = mapUnproj(cx, cy, z);
    m.setView(lat, lon, z);
  };
  const zoomAt = (dz, px, py) => {
    const [w, h] = size(), [ox, oy] = origin();
    const [la, lo] = mapUnproj(ox + (px ?? w / 2), oy + (py ?? h / 2), m.z);
    const nz = Math.max(1, Math.min(19, m.z + dz));
    if (nz === m.z) return;
    // keep the point under the cursor in place
    const [x, y] = mapProj(la, lo, nz);
    const [lat, lon] = mapUnproj(x - (px ?? w / 2) + w / 2, y - (py ?? h / 2) + h / 2, nz);
    m.setView(lat, lon, nz);
    m.onMove?.();
  };
  box.addEventListener('click', (e) => { const b = e.target.closest('[data-z]'); if (b) zoomAt(Number(b.dataset.z)); });
  box.addEventListener('wheel', (e) => { e.preventDefault(); const r = box.getBoundingClientRect(); zoomAt(e.deltaY < 0 ? 1 : -1, e.clientX - r.left, e.clientY - r.top); }, { passive: false });
  let drag = null;
  box.addEventListener('pointerdown', (e) => { if (e.target.closest('button,a,[data-map-id]')) return; drag = { x: e.clientX, y: e.clientY, c: mapProj(m.lat, m.lon, m.z) }; box.setPointerCapture(e.pointerId); box.classList.add('dragging'); });
  box.addEventListener('pointermove', (e) => {
    if (!drag) return;
    const [lat, lon] = mapUnproj(drag.c[0] - (e.clientX - drag.x), drag.c[1] - (e.clientY - drag.y), m.z);
    m.lat = lat; m.lon = ((lon + 540) % 360) - 180; m.draw();
  });
  const end = () => { if (drag) { drag = null; box.classList.remove('dragging'); m.onMove?.(); } };
  box.addEventListener('pointerup', end);
  box.addEventListener('pointercancel', end);
  new ResizeObserver(() => m.draw()).observe(box);
  m.draw();
  return m;
}

const GPS_RANGES = [['live', 'Live (since opened)'], ['1h', 'Last hour'], ['24h', 'Last 24 hours'], ['7d', 'Last 7 days'], ['30d', 'Last 30 days']];
const GPS_SRC = { gps: 'GPS', network: 'Wi-Fi / cell network', fused: 'Combined (GPS + network)', windows: 'Windows location service', android: 'Phone', ip: 'Public IP (approximate)' };
/** Location card at the bottom of a device's Overview: stored track, and live tracking while switched on. */
async function devLocation(el, a) {
  const canLive = a.platform === 'android' || a.platform === 'windows';
  let live = false;
  let range = localStorage.getItem('hp-gps-range') || '24h', follow = true, data = null;
  const opened = Date.now();
  el.innerHTML = `<div class="card"><div class="row" style="justify-content:space-between;gap:12px;flex-wrap:wrap;margin-bottom:12px">
      <div><h3 style="margin:0;display:inline">Location</h3> <span id="gps-state" class="small"></span>
        <div class="small muted" id="gps-sub"></div></div>
      <div class="row">${canLive ? '<button class="btn sm" id="gps-live">▶ Track live</button>' : ''}<select id="gps-range" style="width:auto">${GPS_RANGES.map(([k, l]) => `<option value="${k}" ${k === range ? 'selected' : ''}>${l}</option>`).join('')}</select>
        <label class="check small"><input type="checkbox" id="gps-follow" checked> Follow</label>
        <button class="btn sm" id="gps-fit">Show all</button></div></div>
    <div class="gps-wrap">
      <div id="gps-map" class="gps-map"></div>
      <div><dl class="kv" id="gps-last"><dd class="muted">Loading…</dd></dl>
        <div class="row" id="gps-links" style="margin-top:8px"></div></div></div></div>`;
  const map = osmMap($('#gps-map', el), { center: [30, 0], zoom: 2 });
  map.onMove = () => { if ($('#gps-follow', el).checked) $('#gps-follow', el).checked = false; follow = false; };
  const sinceFor = () => ({ live: opened, '1h': Date.now() - 3600e3, '24h': Date.now() - 86400e3, '7d': Date.now() - 7 * 86400e3, '30d': Date.now() - 30 * 86400e3 }[range] || Date.now() - 86400e3);
  let first = true;
  const draw = async () => {
    if (!$('#gps-map')) return;
    data = await api('GET', `/api/agents/${a.id}/gps?since=${Math.round(sinceFor())}&live=${live ? 1 : 0}`);
    const pts = data.points, last = data.last;
    const fallback = !last && a.mobile?.location?.lat != null ? { ...a.mobile.location, source: a.mobile.location.provider || 'android' } : null;
    const cur = last || fallback || (data.ip ? { lat: data.ip.lat, lon: data.ip.lon, acc: 5000, source: 'ip' } : null);
    map.layers.track = pts.map((p) => [p.lat, p.lon]);
    map.layers.points = [
      ...pts.slice(0, -1).filter((_, i, arr) => arr.length < 300 || i % Math.ceil(arr.length / 300) === 0).map((p) => ({ lat: p.lat, lon: p.lon, r: 3, cls: 'old', title: `${fmtDate(p.ts)} · within ${Math.round(p.acc || 0)} m` })),
      ...(cur ? [{ lat: cur.lat, lon: cur.lon, acc: cur.acc, cls: cur.source === 'ip' ? 'approx' : 'now', title: cur.source === 'ip' ? 'Approximate (public IP)' : `${a.hostname}: ${fmtDate(cur.ts)}`, label: a.hostname }] : []),
    ];
    if (cur && (first || follow)) {
      if (first && map.layers.track.length > 1) map.fit(map.layers.track);
      else map.setView(cur.lat, cur.lon, first ? (cur.source === 'ip' ? 11 : 16) : map.z);
    } else map.draw();
    if (cur) first = false; // zoom in on the first position, even when it arrives later
    const st = $('#gps-state', el);
    const fresh = last && Date.now() - last.ts < Math.max(90e3, data.interval * 3000);
    st.innerHTML = !canLive && cur?.source === 'ip' ? badge('approximate', 'info') : !live ? '' : data.live ? (fresh ? badge('● live', 'ok') : badge(data.status || 'waiting for a position', 'warn')) : badge('not tracking');
    $('#gps-sub', el).textContent = !canLive ? 'This device has no location service HostPilot can read: the map shows the approximate place of its public IP address.'
      : live ? `While live tracking is on, the device reports its position about every ${data.interval} s${a.platform === 'android' ? ' (a sleeping phone may report less often)' : ''}. It stops by itself when you leave this page.`
      : `Stored positions${a.platform === 'android' ? ' (from Locate and live tracking)' : ''}. Click Track live to follow the device.`;
    const kv = (k, v) => (v ? `<dt>${k}</dt><dd>${v}</dd>` : '');
    $('#gps-last', el).innerHTML = cur ? kv('Position', `<span class="mono">${cur.lat.toFixed(6)}, ${cur.lon.toFixed(6)}</span>`)
      + kv('Accuracy', cur.acc != null ? `within ${Math.round(cur.acc).toLocaleString()} m` : '')
      + kv('When', cur.ts ? `${fmtDate(cur.ts)} <span class="muted">(${fmtAgo(cur.ts)})</span>` : '')
      + kv('Speed', cur.speed != null && cur.speed > 0.5 ? `${(cur.speed * 3.6).toFixed(0)} km/h` : '')
      + kv('Source', esc(GPS_SRC[cur.source] || cur.source || ''))
      + kv('Place', cur.source === 'ip' && data.ip?.place ? esc(data.ip.place) : '')
      + kv('Points', pts.length ? `${pts.length} in this range` : '')
      : `<dd class="muted">${live ? (data.status || 'No position yet. Waiting for the device…') : canLive ? 'No stored position. Click Track live.' : 'No location known for this device.'}</dd>`;
    $('#gps-links', el).innerHTML = cur ? `<a class="btn sm" href="https://www.openstreetmap.org/?mlat=${cur.lat}&mlon=${cur.lon}#map=17/${cur.lat}/${cur.lon}" target="_blank" rel="noopener noreferrer">OpenStreetMap</a>
      <a class="btn sm" href="https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(`${cur.lat},${cur.lon}`)}" target="_blank" rel="noopener noreferrer">Google Maps</a>` : '';
  };
  $('#gps-range', el).addEventListener('change', guard(async (e) => { range = e.target.value; localStorage.setItem('hp-gps-range', range); first = true; await draw(); }));
  $('#gps-follow', el).addEventListener('change', (e) => { follow = e.target.checked; if (follow) draw(); });
  $('#gps-fit', el).addEventListener('click', () => { if (map.layers.track.length > 1) map.fit(map.layers.track); else if (map.layers.points.length) { const p = map.layers.points.at(-1); map.setView(p.lat, p.lon, 15); } });
  await draw().catch((err) => { $('#gps-last', el).innerHTML = `<dd style="color:var(--bad)">${esc(err.message)}</dd>`; });
  $('#gps-live', el)?.addEventListener('click', guard(async (e) => {
    live = !live;
    e.target.textContent = live ? '■ Stop live' : '▶ Track live';
    e.target.classList.toggle('primary', live);
    if (live && range !== 'live') { first = true; }
    await draw().catch((err) => { live = false; e.target.textContent = '▶ Track live'; e.target.classList.remove('primary'); toast(err.message, 'bad'); });
  }));
  every(5000, () => (live ? draw().catch(() => {}) : null));
  every(60000, () => (live ? null : draw().catch(() => {})));
}

// ---------------- Android phones & tablets ----------------
// No shell on Android: the agent app runs a fixed set of commands (ring, lock, message, locate) and reports
// inventory, battery, security posture and installed apps.
async function pageAndroid(view, a, tab) {
  const tech = can('tech');
  const tabs = [['overview', 'Overview'], ['software', 'Apps'], ['history', 'History'], ['jobs', 'Command history'], ['alerts', 'Alerts'],
    ['tickets', 'Tickets'], ['docs', 'Docs'], ['settings', 'Settings']];
  const cmd = (k, label, title) => `<button class="btn" data-action="android-cmd" data-cmd="${k}" data-id="${a.id}" title="${esc(title)}">${label}</button>`;
  view.innerHTML = `
    <div class="page-head"><div>
      <h1>${statusDot(a)}${esc(a.hostname)} <span class="obj-id">${esc(a.id)}</span></h1>
      <div class="muted small" style="margin-top:4px">${osCell(a)} · ${classBadge(a.device_class)} · ${a.client_name ? `<a href="#/clients/${a.client_id}">${esc(a.client_name)}</a>` : 'No client'} · ${a.maintenance ? badge('maintenance', 'warn') : a.online ? badge('online', 'ok') : badge(`offline · ${fmtAgo(a.last_seen)}`, 'bad')}${privacyBadge(a)}</div></div>
      <div class="row">${tech ? `<a class="btn primary" href="/remote.html#${encodeURIComponent(a.id)}" target="_blank" rel="noopener" title="See and control the screen (needs Remote control turned on in the app on the phone)">Remote control</a>${cmd('unlock', '🔓 Unlock', 'Wake the screen and unlock it, typing the PIN if you give it')}${cmd('ring', '🔔 Ring', 'Play a loud sound for a while, even on silent, to find the device')}${cmd('locate', '📍 Locate', 'Ask the device for its current position')}${cmd('lock', '🔒 Lock', 'Lock the screen now')}${cmd('watch', '⌚ Show on watch', 'Send the HostPilot status to the smart watch paired with this phone (as a notification its watch app forwards)')}${cmd('message', '💬 Send message', 'Show a notification on the device')}<button class="btn" data-action="refresh-inv" data-id="${a.id}">Refresh inventory</button>` : ''}</div></div>
    ${a.online ? '' : `<div class="card small" style="margin-bottom:12px;border-color:var(--warn)">The device hasn't checked in for ${fmtAgo(a.last_seen).replace(/ ago$/, '')}. Commands wait and run when it's back online. If it stays offline while the phone is on, check that the HostPilot Agent app is allowed to use the battery without restrictions.</div>`}
    <nav class="tabs">${tabs.map(([k, l]) => `<a href="#/devices/${a.id}/${k}" class="${k === tab ? 'active' : ''}">${l}</a>`).join('')}</nav>
    <div id="tab"></div>`;
  if (APP_MODE) mobileDeviceHead(view, a);
  const fn = { overview: androidOverview, software: devSoftware, history: devHistory, jobs: devJobs, alerts: devAlerts, tickets: devTickets, docs: devDocs, settings: devSettings }[tab] || androidOverview;
  await fn($('#tab'), a);
}

async function androidOverview(el, a) {
  const kv = (k, v) => `<dt>${k}</dt><dd>${v || '<span class="muted">—</span>'}</dd>`;
  const m = a.mobile || {}, b = m.battery || {}, s = m.security || {}, p = m.agent || {};
  const yes = (v, good = true) => v == null ? '' : badge(v ? 'yes' : 'no', v === good ? 'ok' : 'bad');
  const patchAge = s.patch ? Math.floor((Date.now() - Date.parse(s.patch)) / 86400000) : null;
  const loc = m.location;
  const disks = a.disks || [];
  const perm = (on, label, hint) => `<tr><td>${label}<div class="small muted">${hint}</div></td><td class="right">${on ? badge('allowed', 'ok') : badge('not allowed', 'warn')}</td></tr>`;
  el.innerHTML = `<div class="grid cols-2">
    <div class="card"><h3>Device</h3><dl class="kv">
      ${kv('Model', esc([a.manufacturer, a.model].filter(Boolean).join(' ')))}${kv('Android', esc(a.os_version))}
      ${kv('Processor', esc(a.cpu_model) + (a.cpu_cores ? ` <span class="muted">(${a.cpu_cores} cores)</span>` : ''))}${kv('Memory', a.ram_total ? fmtBytes(a.ram_total) : '')}
      ${kv('Build', `<span class="mono small">${esc(m.build)}</span>`)}${kv('Android ID', `<span class="mono small">${esc(m.android_id)}</span>`)}
    </dl></div>
    <div class="card"><h3>Battery & storage</h3><dl class="kv">
      ${kv('Battery', b.level != null ? `${batteryMeter(b.level)}<div class="small muted">${b.charging ? `charging${b.plugged ? ` (${esc(b.plugged)})` : ''}` : 'on battery'}</div>` : '')}
      ${kv('Battery health', b.health ? (b.health === 'good' ? badge('good', 'ok') : badge(b.health, 'bad')) : '')}${kv('Temperature', b.temp_c != null ? `${b.temp_c} °C` : '')}
      ${kv('Memory in use', `<div>${meter(a.mem_pct)}</div>`)}
      ${disks.map((d) => kv(esc(d.mount), `${meter(d.total ? ((d.total - d.free) / d.total) * 100 : null)}<div class="small muted">${fmtBytes(d.free)} free of ${fmtBytes(d.total)}</div>`)).join('')}
    </dl></div>
    <div class="card"><h3>Security</h3><dl class="kv">
      ${kv('Screen lock', yes(s.screen_lock))}${kv('Encrypted', yes(s.encrypted))}
      ${kv('Security patch', s.patch ? `${esc(s.patch)} ${patchAge > 90 ? badge(`${Math.floor(patchAge / 30)} months old`, 'bad') : patchAge > 45 ? badge(`${patchAge} days old`, 'warn') : ''}` : '')}
      ${kv('Developer options', yes(s.dev_options, false))}${kv('USB debugging', yes(s.usb_debugging, false))}${kv('Rooted', yes(s.rooted, false))}
    </dl></div>
    <div class="card"><h3>Network & agent</h3><dl class="kv">
      ${kv('Connection', esc(m.connection))}${kv('Carrier', esc(m.carrier || m.sim))}
      ${kv('Local IPs', (a.ip_addrs || []).map((i) => `<span class="mono">${esc(i)}</span>`).join('<br>'))}${kv('Public IP', `<span class="mono">${esc(a.public_ip)}</span>`)}${kv('Internet provider', ispOf(a) ? esc(ispOf(a)) : '')}
      ${kv('Started', a.boot_time ? `${fmtDate(a.boot_time)} <span class="muted">(up ${fmtDur(Date.now() - a.boot_time)})</span>` : '')}
      ${kv('Last seen', `${fmtDate(a.last_seen)} <span class="muted">(${fmtAgo(a.last_seen)})</span>`)}${kv('Enrolled', fmtDate(a.enrolled_at))}${kv('Added by', a.added_by_name ? esc(a.added_by_name) : '<span class="muted">an admin (before tracking)</span>')}
      ${kv('Agent version', `<span class="mono">${esc(a.agent_version)}</span>${a.update_pending ? ' ' + badge('update available', 'info') : ''}`)}
      ${kv('Apps inventory', a.inventory_at ? fmtAgo(a.inventory_at) : 'pending')}
    </dl></div>
    <div class="card"><h3>What the agent may do</h3><table class="dash"><tbody>
      ${perm(p.battery_unrestricted, 'Stay connected', 'Battery unrestricted, so it checks in while the screen is off')}
      ${perm(p.notifications, 'Notifications', 'Needed for Send message and the Ring alert')}
      ${perm(p.location && p.background_location, 'Location (all the time)', p.location && !p.background_location ? 'Only while the app is open: Locate fails in the background' : 'Needed for Locate')}
      ${perm(p.remote, 'Remote control & unlock', p.screen_view === false ? 'Accessibility service. Needed for Remote control and Unlock (seeing the screen needs Android 11+)' : 'Accessibility service. Needed for Remote control and Unlock')}
      ${perm(p.lock, 'Remote lock', 'Device admin, needed for Lock')}
    </tbody></table><div class="small muted" style="margin-top:8px">The user turns these on in the HostPilot Agent app on the device.</div></div>
    <div class="card"><h3>Smart watch</h3><dl class="kv">${kv('Status on watch', a.watch_auto ? badge('automatic', 'ok') + ' <span class="small muted">sent whenever it changes</span>' : badge('on request') + ' <span class="small muted">sent with Show on watch</span>')}</dl>
      <div class="small muted" style="margin:8px 0">The phone shows its HostPilot status (connected, alerts, privacy mode, update, battery) as a notification. A basic watch such as a Matast T60 displays it when its phone app (GloryFit) forwards notifications from <strong>HostPilot Agent</strong>.</div>
      ${can('tech') ? `<div class="row"><button class="btn sm" data-action="android-cmd" data-cmd="watch" data-id="${a.id}">⌚ Show on watch</button><button class="btn sm" id="watch-auto">${a.watch_auto ? 'Turn automatic off' : 'Send automatically'}</button></div>` : ''}</div>
    <div class="card" id="ov-assign"><h3>Contact, roles & patching</h3><div class="muted small">Loading…</div></div>
    ${chartCard('perf', 'Memory & storage')}
    ${a.notes ? `<div class="card"><h3>Notes</h3><div style="white-space:pre-wrap">${esc(a.notes)}</div></div>` : ''}
  </div>${can('tech') ? '<div id="ov-loc" class="ov-loc"></div>' : ''}`;
  const perf = chartPanel(a, 'perf', [['mem', 'Memory', 'var(--c2)'], ['disk', 'Storage', 'var(--c3)']]);
  if (can('tech')) devLocation($('#ov-loc', el), a).catch(() => {});
  $('#watch-auto', el)?.addEventListener('click', guard(async () => {
    await api('PUT', `/api/agents/${a.id}/watch`, { auto: !a.watch_auto });
    toast(a.watch_auto ? 'The watch now gets the status only on request' : 'The watch now gets the status whenever it changes');
    router();
  }));
  await Promise.all([perf(), devAssignCard(a).catch(() => {})]);
}

/** Battery bar: full is good, so the colours run the other way from the usage meters. */
function batteryMeter(level) {
  const cls = level <= 15 ? 'bad' : level <= 30 ? 'warn' : '';
  return `<div class="meter"><div class="bar ${cls}"><span style="width:${Math.max(0, Math.min(100, level))}%"></span></div><span class="n">${Math.round(level)}%</span></div>`;
}

/** Send message (phones and computers); Ring, Lock, Unlock and Locate (phones only). */
async function androidCommand(a, cmd) {
  const phone = a.platform === 'android';
  if (!phone && cmd !== 'message') return toast('Only available on Android phones', 'bad');
  const send = async (task, args, what) => {
    const j = await deviceTask(a.id, phone ? task : task.replace(/^android\./, 'session.'), args, { wait: false });
    closeModal();
    toast(a.online ? `${what}: sent to ${a.hostname}` : `${what}: queued until ${a.hostname} checks in`);
    // show how it went (e.g. "Locked", or why it couldn't be done) once the device reports back
    if (task !== 'android.unlock') watchJob(j.id, a, what);
    return j;
  };
  if (cmd === 'ring') {
    const m = openModal(`Ring ${esc(a.hostname)}`, `<form id="ar-form"><p class="small muted">Plays the alarm sound at full volume, even when the device is on silent, until someone taps Stop or the time runs out.</p>
      <div class="field"><label>Ring for</label><select name="seconds"><option value="15">15 seconds</option><option value="30" selected>30 seconds</option><option value="60">1 minute</option><option value="120">2 minutes</option><option value="300">5 minutes</option></select></div></form>`,
    { foot: '<button class="btn" data-action="close-modal">Cancel</button><button class="btn primary" form="ar-form">Ring</button>' });
    $('#ar-form', m).addEventListener('submit', guard(async (e) => { e.preventDefault(); await send('android.ring', { seconds: Number(new FormData(e.target).get('seconds')) }, 'Ring'); }));
  } else if (cmd === 'message') {
    const m = openModal(`Message ${esc(a.hostname)}`, `<form id="am-form"><div class="field"><label>Title</label><input name="title" type="text" maxlength="100" value="Message from IT"></div>
      <div class="field"><label>Message</label><textarea name="text" rows="4" maxlength="1000" required autofocus></textarea></div>
      <p class="small muted">${phone ? 'Shows as a notification on the device.' : 'Shows in a window on the screen of everyone signed in, until they close it.'} ${a.mobile?.agent?.notifications === false ? '<strong style="color:var(--warn)">Notifications are turned off for the app on this device, so it can\'t be shown.</strong>' : ''}</p></form>`,
    { foot: '<button class="btn" data-action="close-modal">Cancel</button><button class="btn primary" form="am-form">Send</button>' });
    $('#am-form', m).addEventListener('submit', guard(async (e) => { e.preventDefault(); const f = new FormData(e.target); await send('android.message', { title: f.get('title'), text: f.get('text') }, 'Message'); }));
  } else if (cmd === 'lock') {
    const off = a.mobile?.agent?.lock === false;
    const m = openModal(`Lock ${esc(a.hostname)}`, `<form id="al-form"><p>Locks the screen right away. The user unlocks it with their PIN, pattern, password or fingerprint as usual.</p>
      ${a.mobile?.security?.screen_lock === false ? '<p class="small" style="color:var(--warn)">This device has no screen lock set, so anyone can unlock it with a swipe.</p>' : ''}
      ${off ? '<p class="small" style="color:var(--warn)">Remote lock isn\'t turned on in the app on this device, so this will fail until the user allows it.</p>' : ''}
      <div class="field"><label>Message to show after locking <span class="muted">(optional)</span></label><input name="message" type="text" maxlength="300" placeholder="e.g. This phone was reported lost. Call 555-0100."></div></form>`,
    { foot: '<button class="btn" data-action="close-modal">Cancel</button><button class="btn danger" form="al-form">Lock now</button>' });
    $('#al-form', m).addEventListener('submit', guard(async (e) => { e.preventDefault(); await send('android.lock', { message: new FormData(e.target).get('message') }, 'Lock'); }));
  } else if (cmd === 'unlock') {
    const noRemote = a.mobile?.agent?.remote === false;
    const m = openModal(`Unlock ${esc(a.hostname)}`, `<form id="au-form"><p>Wakes the screen and swipes the lock screen away. If the device has a PIN or password, enter it here and the agent types it in. It isn't saved anywhere and is masked in the command history.</p>
      ${noRemote ? '<p class="small" style="color:var(--warn)">Remote control isn\'t turned on in the app on this device, so this will fail until the user allows it.</p>' : ''}
      <div class="field"><label>PIN or password <span class="muted">(optional)</span></label><input name="pin" type="password" maxlength="64" autocomplete="off" autofocus></div>
      <p class="small muted">Pattern locks can't be typed: use <strong>Remote control</strong> to draw it, or ask the user. After several wrong tries Android makes everyone wait before trying again.</p></form>`,
    { foot: '<button class="btn" data-action="close-modal">Cancel</button><button class="btn primary" form="au-form">Unlock</button>' });
    $('#au-form', m).addEventListener('submit', guard(async (e) => {
      e.preventDefault();
      const j = await send('android.unlock', { pin: new FormData(e.target).get('pin') || '' }, 'Unlock');
      watchJob(j.id, a, 'Unlock');
    }));
  } else if (cmd === 'locate') {
    await send('android.locate', {}, 'Locate');
  } else if (cmd === 'watch') {
    await send('android.watch', {}, 'Show on watch');
  }
}

/** Follows a queued command and opens its result when it finishes (Locate shows the position). */
function watchJob(id, a, what = 'Locate') {
  let n = 0;
  const t = setInterval(guard(async () => {
    const j = await api('GET', `/api/jobs/${id}`).catch(() => null);
    if (++n > 60 || !j || ['success', 'failed', 'timeout', 'cancelled'].includes(j.status)) {
      clearInterval(t);
      if (!j || !['success', 'failed', 'timeout'].includes(j.status)) return;
      if (j.status === 'success') toast(what === 'Locate' ? `${a.hostname} located` : `${what}: ${(j.stdout || 'done').split('\n')[0]}`);
      else toast(`${what} failed: ${(j.stderr || j.stdout || j.status).split('\n')[0]}`, 'error');
      if (location.hash.startsWith(`#/devices/${a.id}`)) router();
    }
  }), 3000);
  state.timers.push(t);
}

// pfSense / BusyBox agent: how it is started after a restart, and whether that entry is still in place
const AUTOSTART = { pfsense: 'pfSense boot script', procd: 'OpenWrt service', systemd: 'systemd service', openrc: 'OpenRC service', inittab: 'BusyBox init (inittab)',
  rcd: 'init script (rcS)', rclocal: '/etc/rc.local', altf: 'Alt-F user script', funplug: 'fun_plug on the hard disk', jffs: 'JFFS services-start script', nvram: 'nvram startup commands', none: 'nothing' };
function autostartCell(s) {
  const label = `${esc(AUTOSTART[s.method] || s.method)}${s.where && s.method !== 'none' ? ` <span class="small muted mono">${esc(s.where)}</span>` : ''}`;
  return s.ok ? `${badge('yes', 'ok')} ${label}`
    : `${badge('no', 'bad')} ${label}<div class="small" style="color:var(--bad)">The agent won't come back after this device restarts. Run the install command again to set it up${s.method === 'altf' ? ', or check Services → User in the Alt-F web page and save the settings' : ''}.</div>`;
}

async function devOverview(el, a) {
  const kv = (k, v) => `<dt>${k}</dt><dd>${v || '<span class="muted">—</span>'}</dd>`;
  el.innerHTML = `<div class="grid cols-2">
    <div class="card"><h3>System</h3><dl class="kv">
      ${kv('OS', esc(a.os_name))}${kv('Version', esc(a.os_version))}${kv('Architecture', esc(a.arch))}
      ${kv('Manufacturer', esc(a.manufacturer))}${kv('Model', esc(a.model))}${kv('Serial', `<span class="mono">${esc(a.serial)}</span>`)}
      ${kv('CPU', esc(a.cpu_model) + (a.cpu_cores ? ` <span class="muted">(${a.cpu_cores} threads)</span>` : ''))}${kv('Memory', a.ram_total ? fmtBytes(a.ram_total) : '')}
      ${kv('Logged-in user', esc(a.logged_user))}
      ${a.load_avg ? kv('Load average', `<span class="mono">${esc(a.load_avg)}</span> <span class="small muted">(1 / 5 / 15 min${a.cpu_cores ? `, ${a.cpu_cores} cores` : ''})</span>`) : ''}
      ${a.site || a.tags?.length ? kv('Site & tags', `${a.site ? esc(a.site) : ''}${a.tags?.length ? ` ${a.tags.map((t) => `<span class="badge muted">${esc(t)}</span>`).join(' ')}` : ''}`) : ''}
      ${Object.entries(a.custom || {}).map(([k, v]) => kv(esc(k.replace(/_/g, ' ')), esc(v))).join('')}
      ${a.unexpected_boot && Date.now() - a.unexpected_boot < 7 * 86400000 ? kv('Unexpected restart', `<span style="color:var(--warn)">${fmtDate(a.unexpected_boot)}</span> <span class="small muted">(not started by HostPilot)</span>`) : ''}
      ${a.parent_id ? kv('Depends on', `<a href="#/devices/${a.parent_id}">${esc(a.parent_name || 'parent device')}</a>`) : ''}
    </dl></div>
    <div class="card"><h3>Network & agent</h3><dl class="kv">
      ${kv('Local IPs', (a.ip_addrs || []).map((i) => `<span class="mono">${esc(i)}</span>`).join('<br>'))}${kv('Public IP', `<span class="mono">${esc(a.public_ip)}</span>`)}${kv('Internet provider', ispOf(a) ? esc(ispOf(a)) : '')}
      ${kv('Booted', a.boot_time ? `${fmtDate(a.boot_time)} <span class="muted">(up ${fmtDur(Date.now() - a.boot_time)})</span>` : '')}
      ${kv('Last seen', `${fmtDate(a.last_seen)} <span class="muted">(${fmtAgo(a.last_seen)})</span>`)}${kv('Enrolled', fmtDate(a.enrolled_at))}${kv('Added by', a.added_by_name ? esc(a.added_by_name) : '<span class="muted">an admin (before tracking)</span>')}
      ${kv('Agent version', `<span class="mono">${esc(a.agent_version)}</span>${a.update_pending ? ' ' + badge('update pending', 'info') : ''}`)}
      ${a.autostart ? kv('Starts at boot', autostartCell(a.autostart)) : ''}
      ${kv('Inventory', a.inventory_at ? fmtAgo(a.inventory_at) : 'pending')}${kv('Device ID', `<span class="mono small">${esc(a.id)}</span>`)}
    </dl></div>
    <div class="card"><div class="row" style="justify-content:space-between;margin-bottom:12px"><h3 style="margin:0">Utilization</h3><span id="ov-live" class="small muted"></span></div>
      <dl class="kv">${kv('CPU', `<div id="ov-cpu">${meter(a.cpu_pct)}</div>`)}
      ${a.online ? kv('Frequency', '<div id="ov-freq" class="muted">Waiting for live data…</div>') : ''}
      ${(Array.isArray(a.core_load) && a.core_load.length) || a.online ? kv(`Per core <span class="small muted" id="ov-cores-n">${a.core_load?.length ? `(${a.core_load.length})` : ''}</span>`, `<div id="ov-cores">${a.core_load?.length ? coreGrid(a.core_load) : '<span class="muted">—</span>'}</div>`) : ''}
      ${kv('Memory', `<div id="ov-mem">${memMeter(a.mem_pct, a.ram_total)}</div>`)}${kv('Uptime', a.boot_time ? fmtDur(Date.now() - a.boot_time) : '')}
      ${(a.disks || []).map((d) => {
        const bar = `${meter(d.total ? ((d.total - d.free) / d.total) * 100 : null)}<div class="small muted">${fmtBytes(d.free)} free of ${fmtBytes(d.total)}</div>`;
        return kv(esc(d.mount), can('tech') && !isAppliance(a) ? `<a class="meter-link" href="#/devices/${a.id}/files" data-action="open-drive" data-id="${a.id}" data-path="${esc(drivePath(a, d.mount))}" title="Browse ${esc(d.mount)} in Files">${bar}</a>` : bar);
      }).join('')}</dl>
      ${can('tech') && !isAppliance(a) ? `<div class="small muted">Click a drive's bar to browse it · <a href="#/devices/${a.id}/hardware">Disk health, network interfaces & details</a></div>` : ''}</div>
    ${isAppliance(a) ? `<div class="card" style="grid-column:1/-1"><h3>Interfaces</h3>${ifaceTable(a.net_ifaces)}
      <div class="small muted" style="margin-top:6px">Network traffic below is the WAN interface (the one with the default route).</div></div>` : ''}
    <div class="card"><h3>Monitored services</h3>${(a.services || []).length ? `<table class="dash"><tbody>${a.services.map((s) => `<tr><td><strong>${esc(s.display || s.name)}</strong>${s.display ? `<div class="small muted mono">${esc(s.name)}</div>` : ''}</td>
        <td class="small muted">${esc(s.start)}</td><td class="right">${s.status === 'running' ? badge('running', 'ok') : s.status === 'missing' ? badge('not installed', 'warn') : badge(s.status, 'bad')}</td></tr>`).join('')}</tbody></table>`
      : '<div class="small muted">No services are monitored on this device. Add them in Settings (all devices), on this device\'s Settings tab, or with a "Service running" policy rule. You get an alert when a monitored service stops.</div>'}</div>
    <div class="card" id="ov-assign"><h3>Contact, roles & patching</h3><div class="muted small">Loading…</div></div>
    ${chartCard('perf', 'Performance', a.online)}
    ${chartCard('net', 'Network traffic', a.online, `<div class="net-now" id="net-now">
      <div><div class="l"><span style="color:var(--c4)">↓</span> Download</div><div class="v" id="net-rx">${a.online ? '…' : '—'}</div></div>
      <div><div class="l"><span style="color:var(--c5)">↑</span> Upload</div><div class="v" id="net-tx">${a.online ? '…' : '—'}</div></div>
      <div class="l" id="net-now-note" style="align-self:flex-end">${a.online ? 'Current speed, updated every 2 seconds' : 'Device is offline'}</div></div>`)}
    ${a.notes ? `<div class="card"><h3>Notes</h3><div style="white-space:pre-wrap">${esc(a.notes)}</div></div>` : ''}
  </div>${can('tech') ? '<div id="ov-loc" class="ov-loc"></div>' : ''}`;
  if (can('tech')) devLocation($('#ov-loc', el), a).catch(() => {});
  const perf = chartPanel(a, 'perf', [['cpu', 'CPU', 'var(--c1)'], ['mem', 'Memory', 'var(--c2)'], ['disk', 'Fullest disk', 'var(--c3)']]);
  const net = chartPanel(a, 'net', [['net_rx', 'Download', 'var(--c4)'], ['net_tx', 'Upload', 'var(--c5)']], { rate: true });
  liveUtilization(a);
  await Promise.all([perf(), net(), devAssignCard(a).catch(() => {})]);
}

/** Keeps the overview's CPU / per-core / memory meters current with the device's 2-second live sampler. */
function liveUtilization(a) {
  if (!a.online) return;
  const tag = $('#ov-live');
  let lastStart = 0, lastTs = 0, failed = false;
  const tick = async () => {
    if (!$('#ov-cpu') || failed) { clearInterval(timer); return; } // navigated away
    let r = await api('GET', `/api/agents/${a.id}/live`);
    if (!r.active && Date.now() - lastStart > 20000) {
      lastStart = Date.now();
      try { await api('POST', `/api/agents/${a.id}/live`); } catch (e) { failed = true; tag.textContent = ''; return; }
      r = await api('GET', `/api/agents/${a.id}/live`);
    }
    const s = r.samples[r.samples.length - 1];
    if (!s || s.ts === lastTs || !$('#ov-cpu')) {
      if (!lastTs) tag.innerHTML = 'Connecting to live data…';
      else if (Date.now() - lastTs > 10000) tag.innerHTML = 'Live data paused';
      return;
    }
    lastTs = s.ts;
    tag.innerHTML = '<span class="live-dot"></span>Live';
    if (s.cpu != null) $('#ov-cpu').innerHTML = meter(s.cpu);
    if (s.mem != null) $('#ov-mem').innerHTML = memMeter(s.mem, a.ram_total);
    const freq = $('#ov-freq');
    if (freq) {
      const cf = (s.core_freq || []).filter((v) => v > 0);
      freq.className = s.freq ? '' : 'muted';
      freq.innerHTML = s.freq
        ? `<strong style="font-size:16px">${fmtFreq(s.freq)}</strong>${cf.length > 1 ? ` <span class="small muted">average · cores ${fmtFreq(Math.min(...cf))} – ${fmtFreq(Math.max(...cf))}</span>` : ''}`
        : 'Not reported by this device';
    }
    const cores = $('#ov-cores');
    if (cores && Array.isArray(s.cores) && s.cores.length) {
      cores.innerHTML = coreGrid(s.cores.map((v) => Math.round(v)), s.core_freq?.length === s.cores.length ? s.core_freq : null);
      $('#ov-cores-n').textContent = `(${s.cores.length})`;
    }
    if ($('#net-rx')) { $('#net-rx').textContent = fmtSpeed(s.net_rx); $('#net-tx').textContent = fmtSpeed(s.net_tx); }
  };
  const safe = () => tick().catch(() => {}); // a hiccup shouldn't toast every 2 s
  const timer = setInterval(safe, 2000);
  state.timers.push(timer);
  safe();
}

/** Range defaults to live while the device is online (live needs the device), otherwise 24 hours. */
const chartCard = (id, title, live = false, extra = '') => `<div class="card"><div class="row" style="justify-content:space-between;margin-bottom:8px"><h3 style="margin:0">${title}</h3>
  <select id="${id}-range" style="width:auto"><option value="live"${live ? ' selected' : ''}>1 minute (live)</option><option value="1">1 hour</option><option value="24"${live ? '' : ' selected'}>24 hours</option><option value="168">7 days</option></select></div>
  ${extra}<div id="${id}-chart" class="muted">Loading…</div></div>`;

/** Wires a chartCard: history from /metrics, or live 2-second samples (shared device sampler) for "1 minute". */
function chartPanel(a, id, series, { rate = false } = {}) {
  const box = () => $(`#${id}-chart`);
  const sel = () => $(`#${id}-range`)?.value;
  let liveTimer = null, lastStart = 0;
  const stopLive = () => { clearInterval(liveTimer); liveTimer = null; };
  const drawLive = async () => {
    if (!box() || sel() !== 'live') return stopLive(); // navigated away or range changed
    const r = await api('GET', `/api/agents/${a.id}/live`);
    // (re)start the device-side sampler if it isn't running
    if (!r.active && Date.now() - lastStart > 20000) { lastStart = Date.now(); await api('POST', `/api/agents/${a.id}/live`); }
    if (!box()) return stopLive(); // left the page while waiting
    const rows = r.samples.filter((s) => series.some(([k]) => s[k] != null));
    box().innerHTML = rows.length
      ? chart(rows, series, { hours: 1 / 60, rate }) + '<div class="small muted">Live · a sample every 2 seconds</div>'
      : '<div class="muted">Starting live monitoring on the device… (usually a few seconds)</div>';
  };
  const draw = async () => {
    const v = sel();
    if (!v) return;
    if (v === 'live') {
      if (!liveTimer) {
        box().innerHTML = '<div class="muted">Starting live monitoring on the device…</div>';
        lastStart = Date.now();
        try { await api('POST', `/api/agents/${a.id}/live`); } catch (e) { if (box()) box().innerHTML = `<div class="muted">${esc(e.message)}</div>`; return; }
        if (!box()) return;
        liveTimer = setInterval(guard(drawLive), 2000);
        state.timers.push(liveTimer);
      }
      return drawLive();
    }
    stopLive();
    const hours = Number(v);
    const rows = (await api('GET', `/api/agents/${a.id}/metrics?hours=${hours}`)).filter((r) => series.some(([k]) => r[k] != null));
    if (!box() || sel() !== v) return; // left the page, or the range changed while loading
    box().innerHTML = rows.length ? chart(rows, series, { hours, rate })
      : `<div class="muted">${rate ? 'No network data yet. It appears after the agent has checked in twice with this version.' : 'No metrics yet.'}</div>`;
  };
  $(`#${id}-range`).addEventListener('change', guard(draw));
  every(60000, () => { if (sel() !== 'live') return draw(); });
  return draw;
}

const IFACE_KIND = { ethernet: 'Ethernet', wifi: 'Wi-Fi', vpn: 'VPN', virtual: 'Virtual', bluetooth: 'Bluetooth', cellular: 'Cellular', other: 'Other' };
function ifaceTable(list) {
  if (!list) return '<div class="muted">Not reported yet. The interface list appears after the agent updates itself and checks in.</div>';
  if (!list.length) return '<div class="muted">No network interfaces reported.</div>';
  const rows = [...list].sort((x, y) => (y.connected - x.connected) || (x.kind === 'vpn') - (y.kind === 'vpn'));
  return `<div class="table-wrap"><table><thead><tr><th>Name</th><th>Type</th><th>Make</th><th>Model</th><th>Status</th><th>Speed</th><th>MAC</th><th>IP addresses</th></tr></thead><tbody>
    ${rows.map((i) => `<tr><td><strong>${esc(i.name)}</strong></td><td>${i.kind === 'vpn' ? badge('VPN', 'info') : esc(IFACE_KIND[i.kind] || i.kind)}</td>
      <td>${esc(i.make) || '<span class="muted">—</span>'}</td><td>${esc(i.model) || '<span class="muted">—</span>'}</td>
      <td>${i.connected ? badge('Connected', 'ok') : badge('Disconnected', 'muted')}</td>
      <td class="nowrap">${i.connected && i.speed ? fmtBits(i.speed) : '<span class="muted">—</span>'}</td>
      <td class="mono small">${esc(i.mac) || '<span class="muted">—</span>'}</td>
      <td class="mono small">${i.ips.map(esc).join('<br>') || '<span class="muted">—</span>'}</td></tr>`).join('')}
  </tbody></table></div>`;
}

// ---------------- Network tab: live monitoring of each network interface ----------------
// The device's 2-second live sampler (the same one the overview uses) also sends every interface's counters;
// the server turns them into rates. This page keeps its own buffer (up to 30 minutes) and asks only for newer samples.
const ND_RANGES = [[2, 'Last 2 minutes'], [5, 'Last 5 minutes'], [15, 'Last 15 minutes'], [30, 'Last 30 minutes']];
/** bits/s → ['12.4', 'Mbps'] */
function ndRate(bps) {
  if (bps == null || !Number.isFinite(bps)) return ['—', ''];
  const u = ['bps', 'Kbps', 'Mbps', 'Gbps', 'Tbps'];
  let i = 0;
  while (bps >= 1000 && i < u.length - 1) { bps /= 1000; i++; }
  return [i === 0 || bps >= 100 ? bps.toFixed(0) : bps >= 10 ? bps.toFixed(1) : bps.toFixed(2), u[i]];
}
const ndBits = (bps) => ndRate(bps).join(' ');
/** short axis numbers: 1.5K, 12M, 3G */
function ndShort(v) {
  const u = ['', 'K', 'M', 'G', 'T'];
  let i = 0;
  while (Math.abs(v) >= 1000 && i < u.length - 1) { v /= 1000; i++; }
  return `${v >= 10 || v === 0 || Number.isInteger(v) ? Math.round(v) : v.toFixed(1)}${u[i]}`;
}
const ndPps = (v) => (v == null ? '—' : v >= 1000 ? ndShort(v) : v >= 10 ? Math.round(v) : v.toFixed(1));
const ndNice = (v) => { const p = 10 ** Math.floor(Math.log10(v)); const m = v / p; return (m <= 1 ? 1 : m <= 2 ? 2 : m <= 2.5 ? 2.5 : m <= 5 ? 5 : 10) * p; };
const ndTime = (ts, span) => (span > 48 * 3600000 ? new Date(ts).toLocaleDateString([], { month: 'short', day: 'numeric' })
  : new Date(ts).toLocaleTimeString([], span <= 2 * 60000 ? { hour: '2-digit', minute: '2-digit', second: '2-digit' } : { hour: '2-digit', minute: '2-digit' }));
const ND_GEOM = { W: 560, L: 52, R: 12, T: 12, B: 24 };

/** Line/area chart in the NOC dashboard style. rows: [{ts, v: [..per series]}]; series: [{label, color, area}] */
function ndChart(rows, o) {
  const { W, L, R, T, B } = ND_GEOM, H = o.h || 200, pw = W - L - R, ph = H - T - B;
  const vals = rows.flatMap((r) => r.v).filter((v) => v != null);
  if (!vals.length) return `<div class="nd-empty">${o.empty || 'Waiting for data…'}</div>`;
  const max = o.fixedMax || ndNice(Math.max(...vals, o.minMax || 1));
  const gap = o.gapMs || 7000;
  const x = (ts) => (L + ((ts - o.from) / (o.to - o.from)) * pw).toFixed(1);
  const y = (v) => (T + ph - (Math.min(v, max) / max) * ph).toFixed(1);
  let g = '';
  for (let i = 0; i <= 4; i++) {
    const v = (max * i) / 4, yy = y(v);
    g += `<line x1="${L}" x2="${W - R}" y1="${yy}" y2="${yy}" class="${i ? 'ndg' : 'nda'}"/>`;
    if (i) g += `<text x="${L - 6}" y="${Number(yy) + 4}" text-anchor="end">${o.fmtY(v)}</text>`;
  }
  for (let i = 0; i <= 4; i++) {
    const ts = o.from + ((o.to - o.from) * i) / 4;
    g += `<text x="${x(ts)}" y="${H - 5}" text-anchor="${i === 0 ? 'start' : i === 4 ? 'end' : 'middle'}">${ndTime(ts, o.to - o.from)}</text>`;
  }
  g += `<text transform="translate(11 ${T + ph / 2}) rotate(-90)" text-anchor="middle" style="font-size:11px">${o.yLabel}</text>`;
  // one path per run of samples; a gap of more than 3 sample intervals breaks the line
  o.series.forEach((s, k) => {
    let d = '', fill = '', run = [];
    const flush = () => {
      if (!run.length) return;
      d += run.map(([px, py], j) => `${j ? 'L' : 'M'}${px} ${py}`).join('');
      if (s.area) fill += `M${run[0][0]} ${T + ph}` + run.map(([px, py]) => `L${px} ${py}`).join('') + `L${run[run.length - 1][0]} ${T + ph}Z`;
      run = [];
    };
    let prevTs = 0;
    for (const r of rows) {
      const v = r.v[k];
      if (v == null || (prevTs && r.ts - prevTs > gap)) flush();
      if (v != null) run.push([x(r.ts), y(v)]);
      prevTs = r.ts;
    }
    flush();
    if (fill) g += `<path d="${fill}" style="fill:${s.color};fill-opacity:${s.opacity ?? 0.75}"/>`;
    if (d && !s.area) g += `<path d="${d}" style="fill:none;stroke:${s.color};stroke-width:1.6;stroke-linejoin:round"/>`;
  });
  if (o.avg) {
    const av = rows.map((r) => r.v[0]).filter((v) => v != null);
    const m = av.reduce((p, c) => p + c, 0) / (av.length || 1);
    g += `<line x1="${L}" x2="${W - R}" y1="${y(m)}" y2="${y(m)}" class="ndavg"><title>Average ${o.fmtTip(m)}</title></line>`;
  }
  return `<svg viewBox="0 0 ${W} ${H}" preserveAspectRatio="xMidYMid meet">${g}</svg>`;
}

/** Hover readout for an ndChart: a cursor line and the values at the sample nearest to fx (0..1 across the chart). */
function ndTip(box, c, fx) {
  const tip = box.querySelector('.nd-tip'), cur = box.querySelector('.nd-cur');
  const hide = () => { tip.classList.add('hidden'); cur.classList.add('hidden'); };
  if (fx == null || !c || !c.rows.length) return hide();
  const { W, L, R, T, B } = ND_GEOM, svg = box.querySelector('svg');
  if (!svg) return hide();
  const ts = c.from + ((fx * W - L) / (W - L - R)) * (c.to - c.from);
  let best = null;
  for (const r of c.rows) if (r.v.some((v) => v != null) && (!best || Math.abs(r.ts - ts) < Math.abs(best.ts - ts))) best = r;
  if (!best || Math.abs(best.ts - ts) > (c.gapMs || 8000)) return hide();
  const scale = svg.clientWidth / W, px = (L + ((best.ts - c.from) / (c.to - c.from)) * (W - L - R)) * scale;
  cur.style.cssText = `position:absolute;left:${px}px;top:${T * scale}px;height:${(svg.clientHeight - (T + B) * scale)}px;width:1px;background:rgba(255,255,255,.4);pointer-events:none`;
  cur.classList.remove('hidden');
  const when = c.to - c.from > 86400000 ? new Date(best.ts).toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }) : new Date(best.ts).toLocaleTimeString();
  tip.innerHTML = `<div class="t">${when}</div>${c.series.map((s, k) => `<div><span class="nd-dot" style="background:${s.color}"></span>${s.label}: <b>${c.fmt(best.v[k])}</b></div>`).join('')}`;
  tip.classList.remove('hidden');
  const tw = tip.offsetWidth;
  tip.style.left = `${px + 12 + tw > svg.clientWidth ? px - tw - 12 : px + 12}px`;
  tip.style.top = `${T * scale}px`;
}

// charts rendered as HTML strings elsewhere (overview, dashboard): their hover data lives here, keyed by data-ndc
const ND_REG = new Map();
let ndSeq = 0;
function ndHoverChart(rows, o) {
  if (ND_REG.size > 60) for (const k of ND_REG.keys()) if (!document.querySelector(`[data-ndc="${k}"]`)) ND_REG.delete(k);
  const id = ++ndSeq;
  ND_REG.set(id, { rows, from: o.from, to: o.to, series: o.series, fmt: o.fmtTip, gapMs: o.gapMs });
  return `<div class="nd-chart" data-ndc="${id}"><div class="nd-svg">${ndChart(rows, o)}</div><div class="nd-cur hidden"></div><div class="nd-tip hidden"></div></div>`;
}
document.addEventListener('mousemove', (e) => {
  const box = e.target.closest?.('[data-ndc]');
  if (!box) return;
  const rect = box.getBoundingClientRect();
  ndTip(box, ND_REG.get(Number(box.dataset.ndc)), (e.clientX - rect.left) / rect.width);
});
document.addEventListener('mouseout', (e) => {
  const box = e.target.closest?.('[data-ndc]');
  if (box && !box.contains(e.relatedTarget)) ndTip(box, null, null);
});

async function devNetwork(el, a) {
  const inv = new Map((a.net_ifaces || []).map((i) => [i.name, i]));
  if (!a.online) {
    el.innerHTML = `<div class="nd"><div class="nd-msg">${esc(a.hostname)} is offline. Live network monitoring starts when it's back online.</div></div>
      <div class="card" style="margin-top:12px"><h3>Interfaces (last inventory)</h3>${ifaceTable(a.net_ifaces)}</div>`;
    return;
  }
  let selName = localStorage.getItem(`hp-net-if-${a.id}`) || '';
  let picked = !!selName; // chosen by the user (now or on an earlier visit)
  let mins = Number(localStorage.getItem('hp-net-range')) || 5;
  if (!ND_RANGES.some(([m]) => m === mins)) mins = 5;
  let showIdle = localStorage.getItem('hp-net-idle') === '1';
  const buf = [];
  let meta = {}, lastTs = 0, lastStart = 0, skew = 0, startErr = '', optKey = '', polls = 0;
  const charts = {};   // chart id -> what the hover tooltip needs
  const mouse = {};    // chart id -> last mouse x (0..1) while hovering
  const chartBox = (id, title) => `<div class="nd-panel nd-span2"><h4 id="nd-h-${id}">${title}</h4>
    <div class="nd-chart" data-c="${id}"><div class="nd-svg"><div class="nd-empty">Waiting for data…</div></div><div class="nd-cur hidden"></div><div class="nd-tip hidden"></div></div></div>`;
  const tile = (id) => `<div class="nd-panel nd-tile" id="nd-k-${id}"><h4>&nbsp;</h4></div>`;
  el.innerHTML = `<div class="nd" id="nd-root">
    <div class="nd-bar">
      <select id="nd-if" title="Interface shown in the tiles and charts"><option>Loading interfaces…</option></select>
      <span class="nd-upd" id="nd-upd">Starting live monitoring on the device…</span>
      <span class="nd-spacer"></span>
      <label class="nd-chk"><input type="checkbox" id="nd-idle" ${showIdle ? 'checked' : ''}> Show inactive <span id="nd-idle-n"></span></label>
      <select id="nd-range">${ND_RANGES.map(([m, l]) => `<option value="${m}"${m === mins ? ' selected' : ''}>${l}</option>`).join('')}</select>
    </div>
    <div class="nd-grid">
      ${tile('rx')}${tile('tx')}${tile('avail')}${tile('loss')}${tile('count')}
      <div class="nd-panel nd-tile nd-clock" id="nd-k-clock"><h4>Date &amp; Time</h4></div>
      <div class="nd-panel nd-span2"><h4>Current status of all interfaces <span class="nd-live">Live</span></h4><div class="nd-tiles" id="nd-tiles"></div>
        <div class="nd-legend"><span><i style="background:#3ccf6e"></i>Up</span><span><i style="background:#f08a3a"></i>Errors, drops or &gt;80% busy</span>
          <span><i style="background:#ea5a44"></i>Went down</span><span><i style="background:#c8cbd0"></i>Down / no link</span></div></div>
      ${chartBox('in', 'In traffic')}${chartBox('out', 'Out traffic')}
      <div class="nd-panel nd-span2"><h4>Total traffic · physical interfaces</h4>
        <div class="nd-chart" data-c="total"><div class="nd-svg"><div class="nd-empty">Waiting for data…</div></div><div class="nd-cur hidden"></div><div class="nd-tip hidden"></div></div>
        <div class="nd-legend"><span><i style="background:#2a9d80"></i>Download (bits/sec)</span><span><i style="background:#3fc6e0"></i>Upload (bits/sec)</span></div></div>
      ${chartBox('prx', 'Packets received')}${chartBox('ptx', 'Packets sent')}
      <div class="nd-panel nd-span6"><h4>All interfaces</h4><div class="table-wrap" id="nd-table"></div></div>
    </div></div>`;

  const pick = (name) => { selName = name; picked = true; localStorage.setItem(`hp-net-if-${a.id}`, name); render(); };
  $('#nd-if').addEventListener('change', (e) => pick(e.target.value));
  $('#nd-range').addEventListener('change', (e) => { mins = Number(e.target.value); localStorage.setItem('hp-net-range', String(mins)); render(); });
  $('#nd-idle').addEventListener('change', (e) => { showIdle = e.target.checked; localStorage.setItem('hp-net-idle', showIdle ? '1' : '0'); render(); });
  $('#nd-root').addEventListener('click', (e) => { const t = e.target.closest('[data-if]'); if (t) pick(t.dataset.if); });

  // hover: a cursor line and the values at the nearest sample
  const showTip = (id) => { const box = $(`#nd-root .nd-chart[data-c="${id}"]`); if (box) ndTip(box, charts[id], mouse[id]); };
  $('#nd-root').addEventListener('mousemove', (e) => {
    const box = e.target.closest('.nd-chart');
    if (!box) return;
    const rect = box.getBoundingClientRect();
    mouse[box.dataset.c] = (e.clientX - rect.left) / rect.width;
    showTip(box.dataset.c);
  });
  $('#nd-root').addEventListener('mouseout', (e) => {
    const box = e.target.closest('.nd-chart');
    if (box && !box.contains(e.relatedTarget)) { delete mouse[box.dataset.c]; showTip(box.dataset.c); }
  });

  const drawChart = (id, rows, o) => {
    const box = $(`#nd-root .nd-chart[data-c="${id}"] .nd-svg`);
    if (!box) return;
    charts[id] = { rows, from: o.from, to: o.to, series: o.series, fmt: o.fmtTip };
    box.innerHTML = ndChart(rows, o);
    showTip(id);
  };
  const setTile = (id, html) => { const t = $(`#nd-k-${id}`); if (t) t.innerHTML = html; };

  function render() {
    if (!$('#nd-root')) return;
    const now = Date.now() + skew, from = now - mins * 60000;
    const rows = buf.filter((s) => s.ts >= from);
    // per-interface statistics over the selected window
    const st = {};
    let prevTs = 0;
    for (const s of rows) {
      const dt = prevTs ? Math.min((s.ts - prevTs) / 1000, 10) : 2;
      prevTs = s.ts;
      for (const i of s.ifs || []) {
        const x = (st[i.n] ||= { n: i.n, samples: 0, upN: 0, rx: 0, tx: 0, pk: 0, err: 0, drop: 0, peakRx: 0, peakTx: 0, last: null });
        x.samples++; x.upN += i.up; x.last = i;
        x.rx += (i.rx || 0) * dt; x.tx += (i.tx || 0) * dt; x.pk += ((i.rp || 0) + (i.tp || 0)) * dt;
        x.err += ((i.re || 0) + (i.te || 0)) * dt; x.drop += ((i.rd || 0) + (i.td || 0)) * dt;
        x.peakRx = Math.max(x.peakRx, i.rx || 0); x.peakTx = Math.max(x.peakTx, i.tx || 0);
      }
    }
    const all = Object.keys(meta).map((n) => {
      const m = meta[n], x = st[n] || { n, samples: 0, upN: 0, rx: 0, tx: 0, pk: 0, err: 0, drop: 0, peakRx: 0, peakTx: 0, last: null };
      const busy = m.speed && x.last ? Math.max(x.last.rx || 0, x.last.tx || 0) * 8 / m.speed : 0;
      const status = !m.up ? (x.upN > 0 ? 'bad' : 'down') : (x.err + x.drop >= 1 || busy > 0.8 ? 'warn' : 'up');
      return { ...x, ...m, name: n, busy, status, idle: !m.up && x.rx + x.tx === 0 && x.upN === 0 };
    }).sort((p, q) => q.up - p.up || (q.rx + q.tx) - (p.rx + p.tx) || p.name.localeCompare(q.name));
    const list = all.filter((i) => showIdle || !i.idle || i.name === selName);
    const hidden = all.length - list.length;
    $('#nd-idle-n').textContent = hidden ? `(${hidden} hidden)` : '';
    // until someone picks one, follow the busiest interface (the first samples have no rates yet, so wait for traffic)
    if (!list.some((i) => i.name === selName) || (!picked && !(list.find((i) => i.name === selName)?.rx > 0))) selName = list[0]?.name || '';
    const sel = list.find((i) => i.name === selName);

    // toolbar: interface picker (rebuilt only when the list changes, so an open dropdown isn't disturbed) and freshness
    const key = list.map((i) => i.name).join('\n');
    const pickEl = $('#nd-if');
    if (key !== optKey) {
      optKey = key;
      pickEl.innerHTML = list.length ? list.map((i) => `<option value="${esc(i.name)}">${esc(i.name)}${i.desc && i.desc !== i.name ? ` — ${esc(i.desc)}` : ''}</option>`).join('') : '<option>No interfaces yet</option>';
    }
    if (sel) pickEl.value = sel.name;
    const ago = lastTs ? Math.max(0, Math.round((now - lastTs) / 1000)) : null;
    $('#nd-upd').innerHTML = startErr && !lastTs ? esc(startErr)
      : ago == null ? 'Starting live monitoring on the device… (usually a few seconds)'
      : ago > 10 ? `<span style="color:#e8892b">Live data paused</span> · last updated <b>${ago} seconds</b> ago`
      : `<span class="nd-live">Live</span> &nbsp;Last updated <b>${ago <= 1 ? 'just now' : `${ago} seconds ago`}</b> · a sample every 2 seconds`;

    // KPI tiles for the selected interface
    const head = (t) => `<h4 title="${esc(t)}">${esc(t)}</h4>`;
    if (sel) {
      const [rv, ru] = ndRate(sel.last?.rx != null ? sel.last.rx * 8 : null), [tv, tu] = ndRate(sel.last?.tx != null ? sel.last.tx * 8 : null);
      setTile('rx', `${head(sel.name)}<div class="lbl">Download</div><div class="big">${rv}<small>${ru}</small></div><div class="foot">Peak ${ndBits(sel.peakRx * 8)}</div>`);
      setTile('tx', `${head(sel.name)}<div class="lbl">Upload</div><div class="big">${tv}<small>${tu}</small></div><div class="foot">Peak ${ndBits(sel.peakTx * 8)}</div>`);
      const avail = sel.samples ? (sel.upN / sel.samples) * 100 : (sel.up ? 100 : 0);
      setTile('avail', `${head(sel.name)}<div class="lbl">Availability</div><div class="big ${avail >= 99.9 ? 'ok' : avail >= 90 ? 'warn' : 'bad'}">${avail >= 99.95 || avail === 0 ? Math.round(avail) : avail.toFixed(1)}<small>%</small></div>
        <div class="foot">${sel.up ? `Link up${sel.speed ? ` · ${fmtBits(sel.speed)}` : ''}` : 'Link down'}</div>`);
      const loss = sel.pk ? ((sel.err + sel.drop) / sel.pk) * 100 : 0;
      setTile('loss', `${head(sel.name)}<div class="lbl">Packet loss</div><div class="big ${loss === 0 ? '' : loss < 1 ? 'warn' : 'bad'}">${loss === 0 ? '0' : loss < 0.01 ? '<0.01' : loss < 10 ? loss.toFixed(2) : Math.round(loss)}<small>%</small></div>
        <div class="foot">${Math.round(sel.err)} errors · ${Math.round(sel.drop)} drops</div>`);
    } else {
      for (const k of ['rx', 'tx', 'avail', 'loss']) setTile(k, `<h4>&nbsp;</h4><div class="lbl">${{ rx: 'Download', tx: 'Upload', avail: 'Availability', loss: 'Packet loss' }[k]}</div><div class="big" style="color:#8d96a5">—</div>`);
    }
    const upN = all.filter((i) => i.up).length;
    setTile('count', `<h4>${esc(a.hostname)}</h4><div class="lbl">Connected</div><div class="big">${all.length ? upN : '—'}</div><div class="foot">of ${all.length} interface${all.length === 1 ? '' : 's'}</div>`);
    const d = new Date(), off = -d.getTimezoneOffset();
    const tzName = new Intl.DateTimeFormat([], { timeZoneName: 'short' }).formatToParts(d).find((p) => p.type === 'timeZoneName')?.value || '';
    setTile('clock', `<h4>Date &amp; Time</h4><div class="big">${d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}</div>
      <div class="tz">(GMT${off < 0 ? '-' : '+'}${String(Math.floor(Math.abs(off) / 60)).padStart(2, '0')}:${String(Math.abs(off) % 60).padStart(2, '0')}) ${esc(tzName)}</div>
      <div class="day">${d.toLocaleDateString([], { day: 'numeric', month: 'short', year: 'numeric' })}</div>`);

    // status tiles
    $('#nd-tiles').innerHTML = list.length ? list.map((i) => `<div class="nd-if ${i.status}${i.name === selName ? ' sel' : ''}" data-if="${esc(i.name)}"
        title="${esc(`${i.name}${i.desc ? ` (${i.desc})` : ''}\n${i.up ? `Up${i.speed ? `, ${fmtBits(i.speed)}` : ''}` : 'Down'}\n↓ ${ndBits(i.last?.rx != null ? i.last.rx * 8 : null)}  ↑ ${ndBits(i.last?.tx != null ? i.last.tx * 8 : null)}${i.err + i.drop >= 1 ? `\n${Math.round(i.err)} errors, ${Math.round(i.drop)} drops in this window` : ''}`)}">${
        // pfSense names its interfaces (WAN, LAN, …): show that above the device name
        isAppliance(a) && i.desc && i.desc.length <= 14 ? `${esc(i.desc)}<br>${esc(i.name)}` : esc(i.name.length > 18 ? `${i.name.slice(0, 17)}…` : i.name)}</div>`).join('')
      : `<div class="nd-empty" style="padding:20px 0">${lastTs ? 'Waiting for interface data…' : 'Waiting for the device…'}</div>`;

    // charts
    const lbl = sel ? esc(sel.name) : '—';
    $('#nd-h-in').innerHTML = `In traffic of ${lbl}`; $('#nd-h-out').innerHTML = `Out traffic of ${lbl}`;
    $('#nd-h-prx').innerHTML = `Packets received of ${lbl}`; $('#nd-h-ptx').innerHTML = `Packets sent of ${lbl}`;
    const pickIf = (s) => (s.ifs || []).find((i) => i.n === selName);
    const series = (k, mul = 1) => rows.map((s) => { const i = pickIf(s); return { ts: s.ts, v: [i && i[k] != null ? i[k] * mul : null] }; });
    const base = { from, to: now, avg: true, empty: lastTs ? 'Collecting samples…' : 'Waiting for the device…' };
    const bitsOpt = { ...base, yLabel: 'bits/sec', fmtY: ndShort, fmtTip: ndBits };
    const pktOpt = { ...base, yLabel: 'packets/sec', fmtY: ndShort, fmtTip: (v) => `${ndPps(v)} /s` };
    drawChart('in', series('rx', 8), { ...bitsOpt, series: [{ label: 'In', color: '#3fc6e0' }] });
    drawChart('out', series('tx', 8), { ...bitsOpt, series: [{ label: 'Out', color: '#3fc6e0' }] });
    drawChart('prx', series('rp'), { ...pktOpt, series: [{ label: 'Received', color: '#3fc6e0' }] });
    drawChart('ptx', series('tp'), { ...pktOpt, series: [{ label: 'Sent', color: '#3fc6e0' }] });
    drawChart('total', rows.map((s) => ({ ts: s.ts, v: [s.rx != null ? s.rx * 8 : null, s.tx != null ? s.tx * 8 : null] })),
      { ...bitsOpt, avg: false, series: [{ label: 'Download', color: '#2a9d80', area: true, opacity: 0.85 }, { label: 'Upload', color: '#3fc6e0', area: true, opacity: 0.55 }] });

    // table
    $('#nd-table').innerHTML = list.length ? `<table class="nd-tbl"><thead><tr><th>Interface</th><th>Status</th><th>IP addresses</th>
        <th class="r">Download</th><th class="r">Upload</th><th class="r">Peak ↓ / ↑</th><th class="r">Packets in / out</th><th class="r">Errors</th><th class="r">Drops</th><th class="r">Received / sent</th></tr></thead><tbody>
      ${list.map((i) => { const iv = inv.get(i.name); const col = { up: '#3ccf6e', warn: '#f08a3a', bad: '#ea5a44', down: '#8d96a5' }[i.status];
        return `<tr data-if="${esc(i.name)}" class="${i.name === selName ? 'sel' : ''}">
        <td><b>${esc(i.name)}</b>${i.desc && i.desc !== i.name ? `<div class="m">${esc(i.desc)}</div>` : ''}${iv?.kind === 'vpn' ? ' <span class="m">VPN</span>' : ''}</td>
        <td class="nowrap"><span class="nd-dot" style="background:${col}"></span>${i.up ? 'Up' : 'Down'}${i.up && i.speed ? ` <span class="m">${fmtBits(i.speed)}</span>` : ''}${i.up && i.busy > 0.01 ? ` <span class="m">· ${Math.round(i.busy * 100)}% busy</span>` : ''}</td>
        <td class="mono small">${(iv?.ips || []).map(esc).join('<br>') || '<span class="m">—</span>'}</td>
        <td class="r">${ndBits(i.last?.rx != null ? i.last.rx * 8 : null)}</td><td class="r">${ndBits(i.last?.tx != null ? i.last.tx * 8 : null)}</td>
        <td class="r m">${ndBits(i.peakRx * 8)} / ${ndBits(i.peakTx * 8)}</td>
        <td class="r">${ndPps(i.last?.rp)} / ${ndPps(i.last?.tp)} <span class="m">/s</span></td>
        <td class="r"${i.err >= 1 ? ' style="color:#f08a3a"' : ''}>${Math.round(i.err)}</td><td class="r"${i.drop >= 1 ? ' style="color:#f08a3a"' : ''}>${Math.round(i.drop)}</td>
        <td class="r m">${fmtBytes(i.rx_total)} / ${fmtBytes(i.tx_total)}</td></tr>`; }).join('')}
      </tbody></table><div class="m" style="margin-top:6px;font-size:12px">Errors and drops are counted over the selected window. Received / sent are the totals since the interface came up.${hidden ? ` ${hidden} inactive interface${hidden === 1 ? ' is' : 's are'} hidden (down, no traffic).` : ''}</div>`
      : '<div class="nd-empty">Waiting for interface data…</div>';
  }

  const poll = async () => {
    if (!$('#nd-root')) return;
    const get = () => api('GET', `/api/agents/${a.id}/live/net?since=${lastTs}`);
    let r = await get();
    if (!r.active && Date.now() - lastStart > 20000) {
      lastStart = Date.now();
      try { await api('POST', `/api/agents/${a.id}/live`); startErr = ''; } catch (e) { startErr = e.message; }
      r = await get();
    }
    if (!$('#nd-root')) return;
    if (r.now) skew = r.now - Date.now();
    if (Object.keys(r.ifaces || {}).length) meta = r.ifaces;
    for (const s of r.samples) if (s.ts > lastTs) { buf.push(s); lastTs = s.ts; }
    const cut = Date.now() + skew - 30 * 60000;
    while (buf.length && buf[0].ts < cut) buf.shift();
    polls++;
    render();
  };
  render();
  const safe = () => poll().catch(() => {}); // a hiccup shouldn't toast every 2 s
  state.timers.push(setInterval(safe, 2000));
  await safe();
}

function termEntryHtml(j) {
  const running = ['queued', 'running'].includes(j.status);
  return `<div class="term-entry" data-term="${j.id}">
    <div class="head"><code>${esc(j.shell)}&gt; ${esc((j.body || j.name || '').split('\n')[0])}</code>
      <span class="row">${j.exit_code != null ? `<span class="small muted">exit ${j.exit_code}</span>` : ''}${badge(j.status)}${running && j.status === 'queued' ? `<button class="btn sm" data-action="cancel-job" data-id="${j.id}">Cancel</button>` : ''}</span></div>
    ${running ? `<pre class="out muted">${j.status === 'queued' ? 'Waiting for device to pick up the job…' : 'Running…'}</pre>`
      : `${j.stdout ? `<pre class="out">${esc(j.stdout)}</pre>` : ''}${j.stderr ? `<pre class="out err">${esc(j.stderr)}</pre>` : ''}${!j.stdout && !j.stderr ? '<pre class="out muted">(no output)</pre>' : ''}`}
  </div>`;
}

async function devTerminal(el, a) {
  if (!can('tech')) { el.innerHTML = '<div class="card">Your role cannot run commands.</div>'; return; }
  const shells = SHELLS_FOR[a.platform] || ['bash'];
  const hist = state.terminal.get(a.id) || [];
  state.terminal.set(a.id, hist);
  el.innerHTML = `<div class="card" style="margin-bottom:16px">
    <form id="term-form">
      <div class="row" style="margin-bottom:8px">
        <select name="shell" style="width:auto">${shells.map((s) => `<option>${s}</option>`).join('')}</select>
        <label class="row small" style="margin:0">Timeout (s) <input name="timeout" type="number" value="300" min="5" max="86400" style="width:100px"></label>
        <span class="grow"></span><span class="small muted">Ctrl+Enter to run · runs as ${a.platform === 'windows' ? 'SYSTEM' : 'root'}</span>
        ${isAppliance(a) ? '<span id="term-file-slot" style="display:contents"></span>' : ''}
        <button class="btn primary">Run</button>
      </div>
      <textarea name="body" class="code" style="min-height:110px" placeholder="${a.platform === 'windows' ? 'Get-Service | Where-Object Status -eq Stopped' : 'systemctl status nginx'}" spellcheck="false"></textarea>
    </form>
    ${a.online ? '' : `<div class="small" style="color:var(--warn);margin-top:8px">Device is offline. Commands will be queued and run when it reconnects (up to 7 days).</div>`}
  </div><div id="term-out"></div>`;
  // appliances have no live terminal, so "Send file…" lives here
  if (isAppliance(a)) attachSendFile({ agentId: a.id, platform: a.platform, mount: $('#term-file-slot'), panelHost: el, buttonClass: 'btn', allowed: allowed('files') });
  const out = $('#term-out');
  const draw = async () => {
    const jobs = await Promise.all(hist.map((jid) => api('GET', `/api/jobs/${jid}`).catch(() => null)));
    out.innerHTML = jobs.filter(Boolean).map(termEntryHtml).join('') || '<div class="muted small">Output appears here.</div>';
  };
  const form = $('#term-form');
  const submit = guard(async () => {
    const f = new FormData(form);
    if (!String(f.get('body')).trim()) return;
    const r = await api('POST', '/api/jobs', { agent_ids: [a.id], shell: f.get('shell'), body: f.get('body'), timeout: Number(f.get('timeout')) });
    if (r.skipped.length) toast(`Shell not supported on ${r.skipped.join(', ')}`, 'error');
    if (r.jobs[0]) hist.unshift(r.jobs[0].id);
    await draw();
  });
  form.addEventListener('submit', (e) => { e.preventDefault(); submit(); });
  form.body.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); submit(); }
    if (e.key === 'Tab') { e.preventDefault(); const t = e.target, s = t.selectionStart; t.setRangeText('    ', s, t.selectionEnd, 'end'); }
  });
  form.body.focus();
  await draw();
  every(2000, async () => { if ($('.term-entry .badge.queued, .term-entry .badge.running')) await draw(); });
}

function jobsTable(jobs, { showHost = false } = {}) {
  return `<div class="card flush"><div class="table-wrap"><table>
    <thead><tr><th>Status</th><th>Script / command</th>${showHost ? '<th>Device</th>' : ''}<th>By</th><th>Queued</th><th>Duration</th><th>Exit</th></tr></thead>
    <tbody>${jobs.map((j) => `<tr class="clickable" data-job="${j.id}"><td>${badge(j.status)}</td><td>${esc(j.name)}</td>
      ${showHost ? `<td>${esc(j.hostname)}</td>` : ''}<td class="small">${esc(j.created_by)}</td><td class="small nowrap" title="${fmtDate(j.created_at)}">${fmtAgo(j.created_at)}</td>
      <td class="small">${j.finished_at && j.sent_at ? fmtDur(j.finished_at - j.sent_at) : '—'}</td><td class="mono small">${j.exit_code ?? ''}</td></tr>`).join('')
      || `<tr><td colspan="7" class="empty">No jobs</td></tr>`}</tbody></table></div></div>`;
}

async function devJobs(el, a) {
  const draw = async () => { el.innerHTML = jobsTable(await api('GET', `/api/agents/${a.id}/jobs`)); };
  await draw();
  every(10000, draw);
}

async function devSoftware(el, a) {
  const sw = await api('GET', `/api/agents/${a.id}/software`);
  const tech = can('tech');
  const manage = tech && !['macos', 'android', 'pfsense', 'busybox'].includes(a.platform);
  let sort = state.swSort || 'name';
  const total = sw.reduce((n, s) => n + (s.size || 0), 0);
  const sized = sw.filter((s) => s.size).length;
  el.innerHTML = `<div class="toolbar"><input type="search" id="sw-q" placeholder="Filter ${sw.length} packages: name, publisher or folder…">
      <span class="muted small">Inventory updated ${fmtAgo(a.inventory_at)}${sized ? ` · ${fmtBytes(total)} in ${sized} package${sized === 1 ? '' : 's'} with a known size` : ''}</span><span class="grow"></span>
      ${manage ? '<button class="btn primary" id="sw-install">Install software…</button>' : ''}</div>
    <div class="card flush"><div class="table-wrap"><table><thead><tr>
      ${[['name', 'Name'], ['version', 'Version'], ['publisher', 'Publisher'], ['size', 'Size', 'right'], ['installed_at', 'Installed'], ['location', 'Location']]
        .map(([k, l, cls]) => `<th class="${cls || ''}"><a href="#" data-sort="${k}">${l}<span data-arrow="${k}"></span></a></th>`).join('')}
      ${tech ? '<th></th>' : ''}</tr></thead><tbody id="sw-body"></tbody></table></div></div>
    <p class="small muted">Size, install date and folder are what ${a.platform === 'windows' ? 'each program registered with Windows (some installers leave them out; the date then comes from when the program\'s folder was created)'
      : a.platform === 'macos' ? 'macOS reports for each app bundle in /Applications' : a.platform === 'android' ? 'Android reports (size = the app\'s installed files, without its data)'
      : 'the package manager recorded (dpkg, rpm, pkg, opkg; apk and pacman report no sizes or dates)'}. They appear after the device's next inventory with the updated agent.</p>`;
  const draw = () => {
    const q = $('#sw-q').value.toLowerCase();
    const dir = sort.startsWith('-') ? -1 : 1, key = sort.replace(/^-/, '');
    const val = (s) => s[key] ?? (key === 'size' || key === 'installed_at' ? -1 : '');
    const rows = sw.filter((s) => !q || `${s.name} ${s.publisher} ${s.location || ''}`.toLowerCase().includes(q))
      .sort((x, y) => { const a1 = val(x), b1 = val(y); return (typeof a1 === 'number' ? a1 - b1 : String(a1).localeCompare(String(b1), undefined, { numeric: true, sensitivity: 'base' })) * dir; });
    $$('[data-arrow]', el).forEach((s) => { s.textContent = s.dataset.arrow === key ? (dir > 0 ? ' ▴' : ' ▾') : ''; });
    $('#sw-body').innerHTML = rows.slice(0, 2000).map((s) => `<tr><td>${esc(s.name)}</td><td class="mono small">${esc(s.version)}</td><td class="small muted">${esc(s.publisher)}</td>
      <td class="right nowrap small">${s.size ? fmtBytes(s.size) : '<span class="muted">—</span>'}</td>
      <td class="nowrap small" ${s.installed_at ? `title="${esc(fmtDate(s.installed_at))}"` : ''}>${s.installed_at ? new Date(s.installed_at).toLocaleDateString() : '<span class="muted">—</span>'}</td>
      <td class="small mono" style="max-width:300px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis" ${s.location ? `title="${esc(s.location)}"` : ''}>${s.location ? esc(s.location) : '<span class="muted">—</span>'}</td>
      ${tech && !manage ? '<td class="right small muted">—</td>' : ''}${manage ? `<td class="right nowrap"><button class="btn sm" data-sw="reinstall" data-name="${esc(s.name)}">Reinstall</button> <button class="btn sm danger" data-sw="uninstall" data-name="${esc(s.name)}">Uninstall</button></td>` : ''}</tr>`).join('')
      || `<tr><td colspan="7" class="empty">No software inventory yet</td></tr>`;
  };
  $('#sw-q').addEventListener('input', draw);
  el.querySelector('thead').addEventListener('click', (e) => {
    const k = e.target.closest('[data-sort]')?.dataset.sort;
    if (!k) return;
    e.preventDefault();
    // first click on size / date sorts biggest / newest first
    sort = state.swSort = sort === k ? `-${k}` : sort === `-${k}` ? k : (k === 'size' || k === 'installed_at' ? `-${k}` : k);
    draw();
  });
  draw();
  if (!tech) return;
  $('#sw-install')?.addEventListener('click', () => installSoftwareModal(a));
  $('#sw-body').addEventListener('click', guard(async (e) => {
    const b = e.target.closest('[data-sw]');
    if (!b) return;
    const { sw: op, name } = b.dataset;
    const msg = op === 'uninstall'
      ? `Uninstall "${name}" from ${a.hostname}? It runs silently; some programs may still close running apps or require a reboot.`
      : `Reinstall "${name}" on ${a.hostname}?${a.platform === 'windows' ? ' (Uses winget; works when the name matches a winget package exactly.)' : ''}`;
    if (!await confirmDialog(msg, { okLabel: op === 'uninstall' ? 'Uninstall' : 'Reinstall', danger: op === 'uninstall' })) return;
    const j = await deviceTask(a.id, `software.${op}`, { name }, { wait: false });
    openJobModal(j.id);
  }));
}

function installSoftwareModal(a) {
  const win = a.platform === 'windows';
  const m = openModal(`Install software on ${a.hostname}`, `
    <p class="small muted" style="margin-top:0">${win ? 'Installs machine-wide with <strong>winget</strong> (Windows Package Manager), silently.' : 'Installs with the system package manager (apt, dnf, yum, zypper, apk or pacman).'}</p>
    <form id="si-search" class="row" style="flex-wrap:nowrap"><input type="text" name="q" placeholder="Search, e.g. ${win ? 'chrome, 7zip, vlc' : 'htop, nginx, git'}" required><button class="btn">Search</button></form>
    <div id="si-results" style="margin:12px 0;max-height:340px;overflow:auto"></div>
    <label>Or install by ${win ? 'winget ID' : 'package name'}</label>
    <form id="si-direct" class="row" style="flex-wrap:nowrap"><input type="text" name="id" placeholder="${win ? 'e.g. Google.Chrome' : 'e.g. htop'}" required><button class="btn primary">Install</button></form>`, { wide: true });
  const install = guard(async (id) => {
    const j = await deviceTask(a.id, 'software.install', { id }, { wait: false });
    closeModal();
    openJobModal(j.id);
  });
  $('#si-search', m).addEventListener('submit', guard(async (e) => {
    e.preventDefault();
    const out = $('#si-results', m);
    out.innerHTML = '<div class="muted small">Searching on the device…</div>';
    try {
      const j = await deviceTask(a.id, 'software.search', { query: e.target.q.value });
      const rows = parseTsv(j.stdout, 'P');
      out.innerHTML = rows.length
        ? `<table><tbody>${rows.map(([id, name, ver]) => `<tr><td><strong>${esc(name || id)}</strong><div class="small muted mono">${esc(id)}</div></td><td class="small">${esc(ver)}</td>
            <td class="right"><button class="btn sm primary" data-id="${esc(id)}">Install</button></td></tr>`).join('')}</tbody></table>`
        : `<pre class="out">${esc(j.stdout || 'No results')}</pre>`;
    } catch (err) { out.innerHTML = `<div class="small" style="color:var(--bad)">${esc(err.message)}</div>`; }
  }));
  $('#si-results', m).addEventListener('click', (e) => { const b = e.target.closest('[data-id]'); if (b) install(b.dataset.id); });
  $('#si-direct', m).addEventListener('submit', (e) => { e.preventDefault(); install(e.target.id.value.trim()); });
}

// ---------------- device tasks: shared helpers ----------------
const parseTsv = (s, tag) => String(s || '').split(/\r?\n/)
  .filter((l) => (tag ? l.startsWith(`${tag}\t`) : l.trim()))
  .map((l) => l.split('\t').slice(tag ? 1 : 0));

// PowerShell error records are noisy ("C:\...\jobs\x.ps1 : message\nAt line:..."); keep the message.
function cleanErr(s) {
  const lines = String(s || '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  if (!lines.length) return '';
  const first = lines[0].replace(/^[A-Za-z]:\\.*?\.ps1\s*:\s*/, '').replace(/^Exception calling .*?" with "\d+" argument\(s\): /, '');
  return first.replace(/^"|"$/g, '');
}

async function deviceTask(agentId, task, args = {}, { wait = true } = {}) {
  const j = await api('POST', `/api/agents/${agentId}/task`, { task, args, wait });
  if (!wait) return j;
  if (['queued', 'running'].includes(j.status)) throw new Error('The device is taking a while. The result will appear in Script history.');
  if (j.status !== 'success') throw new Error(cleanErr(j.stderr) || cleanErr(j.stdout) || `Task ${j.status}`);
  return j;
}

async function pollJob(id, onTick) {
  for (;;) {
    const j = await api('GET', `/api/jobs/${id}`);
    if (onTick) onTick(j);
    if (!['queued', 'running'].includes(j.status)) return j;
    await new Promise((r) => setTimeout(r, 1500));
  }
}

// ---------------- files ----------------
const isWin = (a) => a.platform === 'windows';
// "C:" -> "C:\" ; Linux mount points are already paths
const drivePath = (a, mount) => (isWin(a) && /^[A-Za-z]:$/.test(mount) ? `${mount}\\` : mount);
function fsJoin(a, dir, name) {
  if (isWin(a)) return dir ? `${dir.replace(/\\+$/, '')}\\${name}` : name;
  return dir === '/' ? `/${name}` : `${dir.replace(/\/+$/, '')}/${name}`;
}
function fsParent(a, p) {
  if (isWin(a)) {
    if (!p || /^[A-Za-z]:\\?$/.test(p)) return '';
    const t = p.replace(/\\+$/, '');
    const par = t.slice(0, t.lastIndexOf('\\'));
    return /^[A-Za-z]:$/.test(par) ? `${par}\\` : par;
  }
  const t = p.replace(/\/+$/, '');
  const i = t.lastIndexOf('/');
  return i <= 0 ? '/' : t.slice(0, i);
}
function fsCrumbs(a, p) {
  if (isWin(a)) {
    const out = [['This PC', '']];
    const parts = p.split('\\').filter(Boolean);
    parts.forEach((part, i) => out.push([part, i === 0 ? `${part}\\` : parts.slice(0, i + 1).join('\\')]));
    return out;
  }
  const out = [['/', '/']];
  const parts = p.split('/').filter(Boolean);
  parts.forEach((part, i) => out.push([part, `/${parts.slice(0, i + 1).join('/')}`]));
  return out;
}

function xhrUpload(url, file, onProgress) {
  return new Promise((resolve, reject) => {
    const x = new XMLHttpRequest();
    x.open('POST', url);
    x.setRequestHeader('X-HostPilot', '1');
    x.setRequestHeader('Content-Type', 'application/octet-stream');
    x.upload.onprogress = (e) => { if (e.lengthComputable) onProgress(Math.round((e.loaded * 100) / e.total)); };
    x.onload = () => {
      let d = {};
      try { d = JSON.parse(x.responseText); } catch { /* not json */ }
      if (x.status < 300) resolve(d); else reject(new Error(d.error || x.statusText));
    };
    x.onerror = () => reject(new Error('Upload failed'));
    x.send(file);
  });
}

async function devFiles(el, a) {
  if (!can('tech')) { el.innerHTML = '<div class="card">File access requires the tech role.</div>'; return; }
  if (!state.files) state.files = new Map();
  const st = state.files.get(a.id) || { path: isWin(a) ? '' : '/' };
  state.files.set(a.id, st);
  el.innerHTML = `<div class="toolbar">
      <button class="btn sm" data-f="up" title="Parent folder">↑</button><div class="crumbs" id="f-crumbs"></div><span class="grow"></span>
      <input type="search" id="f-q" placeholder="Filter…" style="max-width:160px">
      <button class="btn sm" data-f="refresh">Refresh</button><button class="btn sm" data-f="mkdir">New folder</button>
      <label class="btn sm primary" style="margin:0;color:#fff">Upload<input type="file" id="f-up" multiple hidden></label></div>
    <div class="small muted" id="f-status" style="min-height:18px;margin-bottom:6px"></div>
    <div class="card flush dropzone" id="f-zone"><div class="table-wrap"><table>
      <thead><tr><th>Name</th><th class="right">Size</th><th>Modified</th><th></th></tr></thead><tbody id="f-body"></tbody></table></div></div>
    <p class="small muted">Drag files onto the list to upload into the current folder. Folders download as ${isWin(a) ? '.zip' : '.tar.gz'}. Runs as ${isWin(a) ? 'SYSTEM' : 'root'}.</p>`;
  let entries = [];
  const status = (t) => { const s = $('#f-status'); if (s) s.textContent = t; };
  const draw = () => {
    const q = ($('#f-q')?.value || '').toLowerCase();
    const root = isWin(a) && !st.path;
    $('#f-body').innerHTML = entries.filter((e) => !q || e.name.toLowerCase().includes(q)).map((e) => `<tr data-name="${esc(e.name)}" data-dir="${e.dir ? 1 : 0}">
        <td><span class="fname"><span class="ic">${e.dir ? (root ? '💽' : '📁') : '📄'}</span>${e.dir ? `<a href="#" data-fa="open">${esc(e.name)}</a>` : esc(e.name)}</span></td>
        <td class="right small nowrap">${e.dir && !root ? '' : fmtBytes(e.size)}</td>
        <td class="small nowrap">${e.mtime ? new Date(e.mtime).toLocaleString() : ''}</td>
        <td class="right nowrap">${root ? '' : `<button class="btn sm" data-fa="download">Download</button> <button class="btn sm" data-fa="rename">Rename</button> <button class="btn sm danger" data-fa="delete">Delete</button>`}</td></tr>`).join('')
      || '<tr><td colspan="4" class="empty">Empty folder</td></tr>';
  };
  const load = async () => {
    $('#f-crumbs').innerHTML = fsCrumbs(a, st.path).map(([l, p]) => `<a href="#" data-crumb="${esc(p)}">${esc(l)}</a>`).join('<span class="muted">›</span>');
    status('Loading…');
    $('#f-body').innerHTML = '<tr><td colspan="4" class="empty">Loading…</td></tr>';
    try {
      const j = await deviceTask(a.id, 'files.list', { path: st.path });
      entries = parseTsv(j.stdout).map(([t, size, mt, ...rest]) => ({ dir: t === 'd', size: Number(size) || 0, mtime: Number(mt) * 1000, name: rest.join('\t') }))
        .filter((e) => e.name)
        .sort((x, y) => (y.dir - x.dir) || x.name.localeCompare(y.name, undefined, { numeric: true, sensitivity: 'base' }));
      status(`${entries.length} item${entries.length === 1 ? '' : 's'}`);
    } catch (err) {
      entries = [];
      status(err.message);
    }
    draw();
  };
  const go = (p) => { st.path = p; $('#f-q').value = ''; load(); };

  const download = async (e) => {
    const p = fsJoin(a, st.path, e.name);
    status(`Preparing ${e.name}…`);
    const r = await api('POST', `/api/agents/${a.id}/files/download`, { path: p, is_dir: e.dir });
    const j = await pollJob(r.job.id, (jj) => status(`${e.name}: ${jj.status === 'queued' ? 'waiting for the device' : 'the device is sending the file'}…`));
    if (j.status !== 'success') throw new Error(cleanErr(j.stderr) || 'Download failed');
    const link = document.createElement('a');
    link.href = `/api/transfers/${r.transfer_id}`;
    link.download = '';
    document.body.append(link);
    link.click();
    link.remove();
    status(`Downloaded ${e.name}`);
  };

  const upload = async (files) => {
    if (isWin(a) && !st.path) { toast('Open a drive or folder first', 'error'); return; }
    for (const f of files) {
      if (entries.some((x) => x.name.toLowerCase() === f.name.toLowerCase())
        && !await confirmDialog(`${f.name} already exists here. Overwrite it?`, { okLabel: 'Overwrite', danger: true })) continue;
      const dest = fsJoin(a, st.path, f.name);
      const r = await xhrUpload(`/api/agents/${a.id}/files/upload?path=${encodeURIComponent(dest)}`, f, (pct) => status(`Uploading ${f.name}… ${pct}%`));
      const j = await pollJob(r.job.id, () => status(`Sending ${f.name} to the device…`));
      if (j.status === 'success') toast(`Uploaded ${f.name}`); else toast(`${f.name}: ${cleanErr(j.stderr) || 'upload failed'}`, 'error');
    }
    await load();
  };

  el.addEventListener('click', guard(async (ev) => {
    const crumb = ev.target.closest('[data-crumb]');
    if (crumb) { ev.preventDefault(); go(crumb.dataset.crumb); return; }
    const fb = ev.target.closest('[data-f]');
    if (fb) {
      const op = fb.dataset.f;
      if (op === 'up') go(fsParent(a, st.path));
      if (op === 'refresh') load();
      if (op === 'mkdir') {
        if (isWin(a) && !st.path) { toast('Open a drive first', 'error'); return; }
        const name = await promptDialog('New folder', 'Folder name');
        if (!name) return;
        await deviceTask(a.id, 'files.mkdir', { path: fsJoin(a, st.path, name) });
        load();
      }
      return;
    }
    const act = ev.target.closest('[data-fa]');
    if (!act) return;
    ev.preventDefault();
    const row = act.closest('tr');
    const e = entries.find((x) => x.name === row.dataset.name);
    if (!e) return;
    const p = fsJoin(a, st.path, e.name);
    switch (act.dataset.fa) {
      case 'open': go(isWin(a) && !st.path ? e.name : p); break;
      case 'download': await download(e); break;
      case 'rename': {
        const to = await promptDialog(`Rename ${e.name}`, 'New name', e.name);
        if (!to || to === e.name) return;
        await deviceTask(a.id, 'files.rename', { path: p, to });
        load();
        break;
      }
      case 'delete':
        if (!await confirmDialog(`Delete ${e.dir ? 'the folder' : ''} ${p}${e.dir ? ' and everything in it' : ''}? This cannot be undone.`, { okLabel: 'Delete', danger: true })) return;
        status(`Deleting ${e.name}…`);
        await deviceTask(a.id, 'files.delete', { path: p });
        toast(`Deleted ${e.name}`);
        load();
        break;
      default:
    }
  }));
  $('#f-q').addEventListener('input', draw);
  $('#f-up').addEventListener('change', guard(async (ev) => { const files = [...ev.target.files]; ev.target.value = ''; await upload(files); }));
  const zone = $('#f-zone');
  zone.addEventListener('dragover', (ev) => { ev.preventDefault(); zone.classList.add('drag'); });
  zone.addEventListener('dragleave', () => zone.classList.remove('drag'));
  zone.addEventListener('drop', guard(async (ev) => { ev.preventDefault(); zone.classList.remove('drag'); await upload([...ev.dataTransfer.files]); }));
  await load();
}

function promptDialog(title, label, value = '') {
  return new Promise((resolve) => {
    const m = openModal(title, `<form id="pd-form"><div class="field"><label>${esc(label)}</label><input type="text" name="v" value="${esc(value)}" required></div></form>`,
      { foot: '<button class="btn" data-k="no">Cancel</button><button class="btn primary" form="pd-form">OK</button>' });
    const input = $('input', m);
    input.focus();
    input.select();
    $('#pd-form', m).addEventListener('submit', (e) => { e.preventDefault(); const v = input.value.trim(); closeModal(); resolve(v); });
    m.addEventListener('click', (e) => { if (e.target.closest('[data-k="no"]')) { closeModal(); resolve(null); } });
  });
}

// ---------------- OS updates ----------------
async function devUpdates(el, a) {
  const sel = new Set();
  let reboot = false;
  let busy = false;
  let updKeys = new Map(); // uid -> fleet-wide approval key
  const draw = async () => {
    const [d, patch] = await Promise.all([api('GET', `/api/agents/${a.id}/updates`), api('GET', `/api/agents/${a.id}/patch`)]);
    busy = !!d.running;
    const sec = (u) => /critical|important|security/i.test(`${u.severity} ${u.category}`);
    const ids = new Set(d.updates.map((u) => u.uid));
    for (const id of [...sel]) if (!ids.has(id)) sel.delete(id);
    const appr = new Map(patch.updates.map((u) => [u.uid, u]));
    const nApproved = patch.updates.filter((u) => u.status === 'approved').length;
    const p = patch.policy;
    el.innerHTML = `<div class="card" style="margin-bottom:16px"><div class="row" style="justify-content:space-between;align-items:flex-start"><div>
        <strong>Patch policy:</strong> ${p ? `<a href="#/patching/policies/${p.id}">${esc(p.name)}</a>${patch.source === 'override' ? ` ${badge('override for this device', 'warn')}` : ''}
          <div class="small muted">${esc(windowText(p))} · ${esc(REBOOT_TEXT[p.reboot.mode])} · ${p.window.open ? `window open until ${esc(p.window.open_until)}` : `next window ${esc(p.window.next_start || '—')}`}</div>`
    : patch.source === 'override-none' ? `${badge('patching disabled on this device', 'warn')}` : '<span class="muted">none</span> <span class="small muted">(no patch policy targets this device)</span>'}
        ${patch.wsus ? `<div class="small" style="color:var(--warn)">⚠ Windows Update on this device points at a WSUS server, so it may not see every update.</div>` : ''}</div>
        ${can('tech') ? `<div class="row"><label class="small muted" for="u-override">Override</label><select id="u-override" style="width:auto">
          <option value="">Follow patch policies</option><option value="none" ${patch.override === 'none' ? 'selected' : ''}>Never patch this device</option>
          ${patch.policies.map((x) => `<option value="${x.id}" ${String(patch.override) === String(x.id) ? 'selected' : ''}>Always use: ${esc(x.name)}</option>`).join('')}</select>
          <button class="btn" data-u="approved-now" ${busy || !nApproved ? 'disabled' : ''} title="Install the approved updates now instead of waiting for the window">Install ${nApproved} approved now</button></div>` : ''}
      </div></div>
      <div class="card" style="margin-bottom:16px"><div class="row" style="justify-content:space-between">
        <div><strong>${d.checked_at ? `${d.updates.length} pending update${d.updates.length === 1 ? '' : 's'}` : 'Not scanned yet'}</strong>
          ${d.updates.filter(sec).length ? badge(`${d.updates.filter(sec).length} security`, 'bad') : ''} ${d.reboot_required ? badge('reboot required', 'warn') : ''}
          <div class="small muted">${d.checked_at ? `Last scanned ${fmtAgo(d.checked_at)}` : ''}${busy ? ` · ${d.running.task === 'updates.install' ? 'Installing updates' : 'Scanning'} (${d.running.status})…` : ''}
          · ${a.platform === 'windows' ? 'Windows Update' : 'system package manager'}</div></div>
        ${can('tech') ? `<div class="row"><label class="check small" style="margin:0"><input type="checkbox" id="u-reboot" ${reboot ? 'checked' : ''}> Reboot if required</label>
          <button class="btn" data-u="scan" ${busy ? 'disabled' : ''}>Scan now</button>
          <button class="btn" data-u="approve" ${!sel.size ? 'disabled' : ''} title="Approve for every device">Approve (${sel.size})</button>
          <button class="btn" data-u="deny" ${!sel.size ? 'disabled' : ''} title="Deny for every device">Deny</button>
          <button class="btn" data-u="selected" ${busy || !sel.size ? 'disabled' : ''}>Install selected (${sel.size})</button>
          <button class="btn primary" data-u="all" ${busy || !d.updates.length ? 'disabled' : ''}>Install all</button></div>` : ''}
      </div></div>
      <div class="card flush"><div class="table-wrap"><table>
        <thead><tr>${can('tech') ? '<th style="width:32px"><input type="checkbox" id="u-all"></th>' : ''}<th>Update</th><th>Severity</th><th>Category / repo</th><th>Approval</th></tr></thead>
        <tbody>${d.updates.map((u) => `<tr>${can('tech') ? `<td><input type="checkbox" data-uid="${esc(u.uid)}" ${sel.has(u.uid) ? 'checked' : ''}></td>` : ''}
          <td>${esc(u.title)}${u.kb ? ` <span class="small muted mono">${esc(u.kb)}</span>` : ''}</td>
          <td>${u.severity ? badge(u.severity, sec(u) ? 'bad' : 'info') : (sec(u) ? badge('security', 'bad') : '')}</td><td class="small">${esc(u.category)}</td>
          <td class="nowrap">${appr.has(u.uid) ? approvalBadge(appr.get(u.uid).status, appr.get(u.uid).by) : ''}</td></tr>`).join('')
          || `<tr><td colspan="5" class="empty">${d.checked_at ? 'Up to date 🎉' : 'Click "Scan now" to check for updates.'}</td></tr>`}</tbody></table></div></div>
      ${['windows', 'linux'].includes(a.platform) ? `<div class="card flush" style="margin-top:16px"><div class="row" style="justify-content:space-between;padding:12px 14px 0"><h2 style="margin:0">Installed update history</h2>
        <div class="row">${a.platform === 'windows' && can('tech') ? '<button class="btn sm" data-u="rollback" title="Uninstall a Windows update by its KB number">Uninstall an update…</button>' : ''}<button class="btn sm" data-u="history">Load history</button></div></div>
        <div class="table-wrap" id="u-hist"><div class="small muted" style="padding:8px 14px 14px">What was installed or removed, and when (${a.platform === 'windows' ? 'Windows Update history and installed hotfixes' : 'package manager log'}).</div></div></div>` : ''}`;
    $('#u-override', el)?.addEventListener('change', guard(async (e) => {
      await api('PUT', `/api/agents/${a.id}`, { patch_override: e.target.value || null });
      toast('Patch override saved'); await draw();
    }));
    updKeys = new Map(patch.updates.map((u) => [u.uid, u.key]));
  };
  el.addEventListener('change', (e) => {
    if (e.target.id === 'u-reboot') reboot = e.target.checked;
    if (e.target.dataset.uid) { e.target.checked ? sel.add(e.target.dataset.uid) : sel.delete(e.target.dataset.uid); draw(); }
    if (e.target.id === 'u-all') { $$('[data-uid]', el).forEach((cb) => { e.target.checked ? sel.add(cb.dataset.uid) : sel.delete(cb.dataset.uid); }); draw(); }
  });
  el.addEventListener('click', guard(async (e) => {
    const b = e.target.closest('[data-u]');
    if (!b) return;
    const op = b.dataset.u;
    if (op === 'approve' || op === 'deny') {
      const keys = [...sel].map((uid) => updKeys.get(uid)).filter(Boolean);
      const r = await api('POST', '/api/patch/approvals', { keys, status: op === 'approve' ? 'approved' : 'denied' });
      toast(`${r.changed} update(s) ${op === 'approve' ? 'approved' : 'denied'} for every device`);
      sel.clear(); await draw(); return;
    }
    if (op === 'history') {
      $('#u-hist').innerHTML = '<div class="small muted" style="padding:8px 14px 14px">Reading the history on the device…</div>';
      const j = await deviceTask(a.id, 'updates.history', {});
      const rows = parseTsv(j.stdout, 'H').sort((x, y) => String(y[0]).localeCompare(String(x[0])));
      $('#u-hist').innerHTML = `<table><thead><tr><th>Date</th><th>Update</th><th>Result</th><th></th></tr></thead><tbody>${rows.map(([dt, kb, res, title]) => `<tr><td class="small nowrap">${dt ? fmtDate(Date.parse(dt)) : '—'}</td>
        <td>${esc(title)}${kb ? ` <span class="mono small muted">${esc(kb)}</span>` : ''}</td><td>${badge(res, res === 'failed' ? 'bad' : res === 'uninstalled' ? 'warn' : 'ok')}</td>
        <td class="right">${a.platform === 'windows' && kb && res === 'installed' && can('tech') ? `<button class="btn sm" data-u="rollback" data-kb="${esc(kb)}">Uninstall</button>` : ''}</td></tr>`).join('') || '<tr><td colspan="4" class="empty">No history found</td></tr>'}</tbody></table>`;
      return;
    }
    if (op === 'rollback') {
      const r = await formModal(`Uninstall an update on ${a.hostname}`, `<div class="field"><label>Update (KB number)</label><input name="kb" value="${esc(b.dataset.kb || '')}" placeholder="KB5034441" required></div>
        <label class="check"><input type="checkbox" name="reboot"> Restart afterwards if needed (in 60 seconds)</label>
        <p class="small muted">Uses Windows' own uninstall (wusa). Servicing-stack and some cumulative updates can't be removed; the result says so. To keep it from coming back, deny it under Patch manager → Approvals.</p>`,
      { okLabel: 'Uninstall', danger: true, submit: (d) => deviceTask(a.id, 'updates.uninstall', { kb: d.kb, reboot: d.reboot }, { wait: false }) });
      if (r) toast('Uninstall started. The result is in Script history.');
      return;
    }
    if (op === 'approved-now') {
      if (!await confirmDialog(`Install the approved updates on ${a.hostname} now, using its patch policy's reboot setting?`, { okLabel: 'Install' })) return;
      await api('POST', `/api/agents/${a.id}/patch/install-approved`);
      toast('Installation started. Progress is in Script history.'); await draw(); return;
    }
    if (op === 'scan') await deviceTask(a.id, 'updates.scan', {}, { wait: false });
    else {
      const n = op === 'all' ? 'all pending updates' : `${sel.size} selected update(s)`;
      if (!await confirmDialog(`Install ${n} on ${a.hostname}${reboot ? ' and reboot automatically if required' : ''}?`, { okLabel: 'Install' })) return;
      await deviceTask(a.id, 'updates.install', { ids: op === 'all' ? 'all' : [...sel], reboot }, { wait: false });
      sel.clear();
    }
    toast(op === 'scan' ? 'Scan started' : 'Installation started. Progress is in Script history.');
    await draw();
  }));
  await draw();
  every(5000, async () => { if (busy) await draw(); });
}

// ---------------- local users ----------------
async function devUsers(el, a) {
  if (!can('tech')) { el.innerHTML = '<div class="card">Managing users requires the tech role.</div>'; return; }
  el.innerHTML = `<div class="toolbar"><span class="muted small" id="us-status">Loading…</span><span class="grow"></span>
      <button class="btn sm" id="us-refresh">Refresh</button><button class="btn primary" id="us-new">New user</button></div>
    <div class="card flush"><div class="table-wrap"><table><thead><tr><th>User</th><th>Full name</th><th>Status</th><th>Admin</th><th>${isWin(a) ? 'Last logon' : 'Home / shell'}</th><th></th></tr></thead>
    <tbody id="us-body"><tr><td colspan="6" class="empty">Loading…</td></tr></tbody></table></div></div>
    <p class="small muted">Local accounts only${isWin(a) ? ' (domain accounts are managed in Active Directory)' : ''}. Passwords are masked in job history.</p>`;
  let users = [];
  const load = async () => {
    $('#us-status').textContent = 'Loading…';
    try {
      const j = await deviceTask(a.id, 'users.list');
      users = parseTsv(j.stdout, 'U').map(([name, enabled, admin, fullname, last, extra]) => ({ name, enabled: enabled === '1', admin: admin === '1', fullname, last: Number(last) * 1000, extra }));
      $('#us-status').textContent = `${users.length} account${users.length === 1 ? '' : 's'}`;
    } catch (err) { $('#us-status').textContent = err.message; }
    $('#us-body').innerHTML = users.map((u) => `<tr data-user="${esc(u.name)}"><td><strong>${esc(u.name)}</strong></td><td>${esc(u.fullname)}</td>
      <td>${u.enabled ? badge('enabled', 'ok') : badge('disabled')}</td><td>${u.admin ? badge('admin', 'warn') : ''}</td>
      <td class="small">${isWin(a) ? (u.last ? fmtAgo(u.last) : 'never') : esc(u.extra)}</td>
      <td class="right nowrap"><button class="btn sm" data-ua="password">Reset password</button>
        <button class="btn sm" data-ua="${u.enabled ? 'disable' : 'enable'}">${u.enabled ? 'Disable' : 'Enable'}</button>
        <button class="btn sm" data-ua="${u.admin ? 'unadmin' : 'admin'}">${u.admin ? 'Remove admin' : 'Make admin'}</button>
        <button class="btn sm danger" data-ua="delete">Delete</button></td></tr>`).join('') || '<tr><td colspan="6" class="empty">No users</td></tr>';
  };
  const runUpdate = async (args, done) => {
    const j = await deviceTask(a.id, 'users.update', args);
    toast(done || (j.stdout || 'Done').trim().split('\n').pop());
    await load();
  };
  $('#us-refresh').addEventListener('click', guard(load));
  $('#us-new').addEventListener('click', () => userFormModal(a, null, guard(async (vals) => {
    const j = await deviceTask(a.id, 'users.create', vals);
    toast((j.stdout || 'User created').trim().split('\n').pop());
    closeModal();
    await load();
  })));
  $('#us-body').addEventListener('click', guard(async (e) => {
    const b = e.target.closest('[data-ua]');
    if (!b) return;
    const name = b.closest('tr').dataset.user;
    switch (b.dataset.ua) {
      case 'password':
        userFormModal(a, name, guard(async (vals) => { await runUpdate({ name, password: vals.password, must_change: vals.must_change }, `Password changed for ${name}`); closeModal(); }));
        break;
      case 'enable': await runUpdate({ name, enabled: true }); break;
      case 'disable':
        if (await confirmDialog(`Disable ${name}? They won't be able to sign in.`, { okLabel: 'Disable', danger: true })) await runUpdate({ name, enabled: false });
        break;
      case 'admin':
        if (await confirmDialog(`Give ${name} administrator rights on ${a.hostname}?`, { okLabel: 'Make admin' })) await runUpdate({ name, admin: true });
        break;
      case 'unadmin': await runUpdate({ name, admin: false }); break;
      case 'delete': {
        const m = openModal(`Delete ${name}`, `<p>Delete the local account <strong>${esc(name)}</strong> on ${esc(a.hostname)}?</p>
          <label class="check"><input type="checkbox" id="ud-home"> Also delete ${isWin(a) ? 'their profile folder' : 'their home folder'} (cannot be undone)</label>`,
        { foot: '<button class="btn" data-k="no">Cancel</button><button class="btn danger solid" data-k="yes">Delete</button>' });
        m.addEventListener('click', guard(async (ev) => {
          const k = ev.target.closest('[data-k]')?.dataset.k;
          if (!k) return;
          const home = $('#ud-home', m).checked;
          closeModal();
          if (k === 'yes') { const j = await deviceTask(a.id, 'users.delete', { name, remove_home: home }); toast((j.stdout || 'Deleted').trim().split('\n')[0]); await load(); }
        }));
        break;
      }
      default:
    }
  }));
  await load();
}

// ---------------- hardware: disks (SMART), USB, printers & scanners ----------------
const USB_VENDORS = {
  '03f0': 'HP', '0403': 'FTDI', '040a': 'Kodak', '041e': 'Creative', '0424': 'Microchip (SMSC)', '0451': 'Texas Instruments', '045e': 'Microsoft', '046a': 'Cherry',
  '046d': 'Logitech', '04a9': 'Canon', '04b8': 'Epson', '04d9': 'Holtek', '04e6': 'Identiv', '04e8': 'Samsung', '04f2': 'Chicony', '04f9': 'Brother',
  '0502': 'Acer', '0518': 'EzKEY', '054c': 'Sony', '056a': 'Wacom', '05ac': 'Apple', '05e3': 'Genesys Logic', '0624': 'Avocent', '067b': 'Prolific',
  '06cb': 'Synaptics', '0781': 'SanDisk', '07ca': 'AVerMedia', '0846': 'NETGEAR', '08bb': 'Texas Instruments (audio)', '090c': 'Silicon Motion', '0930': 'Toshiba',
  '0951': 'Kingston', '0a12': 'Cambridge Silicon Radio', '0a5c': 'Broadcom', '0b05': 'ASUS', '0b95': 'ASIX', '0bc2': 'Seagate', '0bda': 'Realtek', '0c45': 'Microdia',
  '0cf3': 'Qualcomm Atheros', '0d8c': 'C-Media', '0e6f': 'PDP', '0e8d': 'MediaTek', '0fd9': 'Elgato', '1050': 'Yubico', '1058': 'Western Digital', '10c4': 'Silicon Labs',
  '1209': 'Generic (pid.codes)', '13fe': 'Phison', '1395': 'Sennheiser', '1462': 'MSI', '152a': 'Thesycon / XMOS', '1532': 'Razer', '154b': 'PNY', '1631': 'Good Way',
  '17ef': 'Lenovo', '18d1': 'Google', '1915': 'Nordic Semiconductor', '1a40': 'Terminus Technology', '1a86': 'QinHeng (CH340)', '1b1c': 'Corsair', '1d6b': 'Linux Foundation',
  '1e71': 'NZXT', '2109': 'VIA Labs', '2357': 'TP-Link', '2516': 'Cooler Master', '258a': 'SINO WEALTH', '2717': 'Xiaomi', '22b8': 'Motorola', '2a70': 'OnePlus',
  '2f96': 'Ugreen', '3297': 'ZSA', '413c': 'Dell', '8087': 'Intel', '8086': 'Intel', '8564': 'Transcend', '0c76': 'JMTek', '2833': 'Oculus',
  '28de': 'Valve', '0079': 'DragonRise', '1038': 'SteelSeries', '0b0e': 'Jabra', '047f': 'Plantronics (Poly)', '0d8d': 'Generic audio', '048d': 'ITE Tech', '1d50': 'OpenMoko',
};
const DISK_MAKERS = [[/^samsung/i, 'Samsung'], [/^(wdc|wd[ _]|western)/i, 'Western Digital'], [/^(st\d|seagate)/i, 'Seagate'], [/^toshiba|^kioxia/i, 'Toshiba / Kioxia'],
  [/^(ct\d|crucial)/i, 'Crucial'], [/^kingston|^sa400|^suv|^skc|^sedc/i, 'Kingston'], [/^intel|^ssdpe|^ssdsc/i, 'Intel'], [/^sandisk|^sd[0-9a-z]{2}/i, 'SanDisk'],
  [/^micron|^mtfd/i, 'Micron'], [/^(hgst|hitachi|hds|hus)/i, 'HGST / Hitachi'], [/^sk ?hynix|^hfs|^hfm/i, 'SK hynix'], [/^adata|^asx|^su\d/i, 'ADATA'],
  [/^corsair/i, 'Corsair'], [/^lexar/i, 'Lexar'], [/^transcend|^ts\d/i, 'Transcend'], [/^(pny|cs\d{4})/i, 'PNY'], [/^mkn|^mushkin/i, 'Mushkin'], [/^phison|^ps\d/i, 'Phison'],
  [/^teamgroup|^t-force|^team/i, 'TEAMGROUP'], [/^patriot/i, 'Patriot'], [/^(msft|microsoft) virtual/i, 'Microsoft (virtual)'], [/^vmware/i, 'VMware (virtual)'],
  [/^qemu/i, 'QEMU (virtual)'], [/^virtual|^vbox/i, 'Virtual disk'], [/^apple/i, 'Apple'], [/^lenovo/i, 'Lenovo'], [/^hp\b|^hewlett/i, 'HP'], [/^dell/i, 'Dell'],
  [/^nvme ?(ca|ss)/i, ''], [/^wd/i, 'Western Digital'], [/^my passport|^elements|^easystore/i, 'Western Digital']];
function diskMake(make, model) {
  const m = String(make || '').trim();
  if (m && !/^\(standard|^ata$|^nvme$|^usb$/i.test(m)) return m === 'WD' ? 'Western Digital' : m;
  const hit = DISK_MAKERS.find(([re]) => re.test(String(model || '').trim()));
  return hit ? hit[1] : '';
}
const fmtHours = (h) => (h === '' || h == null ? '' : `${Number(h).toLocaleString()} h <span class="muted">(${(Number(h) / 8766).toFixed(1)} years)</span>`);
const HEALTH_BADGE = { OK: ['Healthy', 'ok'], Warning: ['Warning', 'warn'], Failing: ['Failing', 'bad'], Unknown: ['Unknown', ''] };

async function devHardware(el, a) {
  // network interfaces come from the regular check-in, so everyone can see them
  const ifaces = `<div class="card" id="hw-net" style="margin-bottom:16px"><h3>Network interfaces</h3>${ifaceTable(a.net_ifaces)}</div>`;
  if (!can('tech')) { el.innerHTML = ifaces + '<div class="card">Disk, USB and printer details require the tech role.</div>'; return; }
  const section = (id, title, extra = '') => `<div class="card" id="${id}" style="margin-bottom:16px"><div class="row" style="justify-content:space-between;margin-bottom:10px">
    <h3 style="margin:0">${title}</h3><div class="row">${extra}<button class="btn sm" data-hw-refresh="${id}">Refresh</button></div></div><div class="hw-body muted">Loading…</div></div>`;
  el.innerHTML = section('hw-disks', 'Disks') + ifaces
    + section('hw-usb', 'USB devices', `<label class="check small"><input type="checkbox" id="usb-hubs"> Show hubs</label>
        <select id="usb-filter" style="width:auto"><option value="all">Connected & previously connected</option><option value="on">Connected only</option><option value="off">Not connected only</option></select>`)
    + section('hw-print', 'Printers & scanners');
  const body = (id) => $(`#${id} .hw-body`);
  const fail = (id, err) => { body(id).innerHTML = `<div class="small" style="color:var(--bad)">${esc(err.message)}</div>`; };

  const loadDisks = async () => {
    body('hw-disks').innerHTML = '<div class="muted">Reading disks and SMART data…</div>';
    try {
      const j = await deviceTask(a.id, 'hardware.disks');
      const disks = parseTsv(j.stdout, 'D').map(([id, make, model, serial, size, media, bus, health, temp, poh, wear, realloc, errs, vols, fw, note]) =>
        ({ id, make: diskMake(make, model), model, serial, size: Number(size), media, bus, health, temp, poh, wear, realloc, errs, vols: (vols || '').split(' ').filter(Boolean), fw, note }));
      const kv = (k, v) => (v === '' || v == null ? '' : `<dt>${k}</dt><dd>${v}</dd>`);
      body('hw-disks').innerHTML = disks.length ? `<div class="grid cols-2">${disks.map((d) => {
        const [hl, hc] = HEALTH_BADGE[d.health] || HEALTH_BADGE.Unknown;
        const vols = d.vols.map((v) => `<a href="#" data-action="open-drive" data-id="${a.id}" data-path="${esc(drivePath(a, v))}">${esc(v)}</a>`).join(' ');
        return `<div class="card" style="background:var(--panel-2)"><div class="row" style="justify-content:space-between;margin-bottom:8px">
            <strong>${esc((d.make && !d.model.toLowerCase().startsWith(d.make.toLowerCase().split(' ')[0]) ? `${d.make} ${d.model}` : d.model) || `Disk ${d.id}`)}</strong><span class="row">${badge(hl, hc)}${d.media ? badge(d.media, 'info') : ''}</span></div>
          <dl class="kv">${kv('Make', esc(d.make))}${kv('Model', esc(d.model))}${kv('Serial number', `<span class="mono">${esc(d.serial)}</span>`)}${kv('Capacity', fmtBytes(d.size))}
            ${kv('Interface', esc(d.bus))}${kv('Firmware', esc(d.fw))}${kv(isWin(a) ? 'Drives' : 'Mounted at', vols)}
            ${kv('Temperature', d.temp ? `${esc(d.temp)} °C` : '')}${kv('Powered on', fmtHours(d.poh))}
            ${kv('Life used', d.wear !== '' ? `${meter(Number(d.wear))}` : '')}${kv('Reallocated sectors', esc(d.realloc))}${kv('Uncorrected errors', esc(d.errs))}</dl>
          ${d.note ? `<div class="small muted" style="margin-top:8px">${esc(d.note)}</div>` : ''}</div>`;
      }).join('')}</div>` : '<div class="muted">No physical disks reported.</div>';
    } catch (err) { fail('hw-disks', err); }
  };

  let usb = [];
  const drawUsb = () => {
    const hubs = $('#usb-hubs').checked, f = $('#usb-filter').value;
    const rows = usb.filter((u) => (hubs || !u.hub) && (f === 'all' || (f === 'on') === u.on))
      .sort((x, y) => (y.on - x.on) || (y.arrived - x.arrived) || x.name.localeCompare(y.name));
    const n = usb.filter((u) => !u.hub);
    const ctl = usbCtl && can('tech');
    const acts = (u, i) => !ctl || !u.on || !u.ctlId ? '' : u.off
      ? `<button class="btn sm primary" data-usb="${i}" data-act="enable">Reconnect</button>`
      : `<span class="row" style="gap:4px;flex-wrap:nowrap"><button class="btn sm" data-usb="${i}" data-act="cycle" title="Disconnect and reconnect it, like unplugging it and plugging it back in">Power-cycle</button><button class="btn sm" data-usb="${i}" data-act="disable" title="Disconnect it until you reconnect it">Disconnect</button></span>`;
    body('hw-usb').innerHTML = `<div class="small muted" style="margin-bottom:8px">${n.filter((u) => u.on).length} connected · ${n.filter((u) => !u.on).length} previously connected${isWin(a) ? '' : ' (from the kernel log)'}${ctl ? ' · Disconnect or power-cycle a device to troubleshoot it without anyone touching the cable' : ''}</div>
      <div class="table-wrap"><table class="rtable"><thead><tr><th>Status</th><th>Device</th><th>Manufacturer</th><th>Type</th><th>VID:PID</th><th>Serial</th><th>Last connected</th>${ctl ? '<th></th>' : ''}</tr></thead><tbody>
      ${rows.map((u) => `<tr><td data-label="Status">${u.on && u.off ? badge('Disconnected', 'warn') : u.on ? badge('Connected', 'ok') : badge('Not connected')}</td><td data-label="Device"><strong>${esc(u.name || 'Unknown device')}</strong></td>
        <td data-label="Manufacturer">${esc(u.make) || '<span class="muted">—</span>'}</td><td data-label="Type">${esc(u.cls)}</td>
        <td data-label="VID:PID" class="mono small">${esc(u.vid)}:${esc(u.pid)}</td><td data-label="Serial" class="mono small">${esc(u.serial) || '<span class="muted">—</span>'}</td>
        <td data-label="Last connected" class="small nowrap">${u.on ? 'now' : u.arrived ? fmtAgo(u.arrived) : '<span class="muted">unknown</span>'}</td>
        ${ctl ? `<td class="nowrap">${acts(u, usb.indexOf(u))}</td>` : ''}</tr>`).join('')
        || `<tr><td colspan="${ctl ? 8 : 7}" class="empty">No USB devices</td></tr>`}</tbody></table></div>`;
  };
  // virtual unplug / replug: Windows (Device Manager disable/enable) and Linux (sysfs), not macOS
  const usbCtl = ['windows', 'linux'].includes(a.platform);
  const loadUsb = async () => {
    body('hw-usb').innerHTML = '<div class="muted">Listing USB devices…</div>';
    try {
      const j = await deviceTask(a.id, 'hardware.usb');
      usb = parseTsv(j.stdout, 'U').map(([on, name, mfr, cls, vid, pid, serial, hub, arr, , id, off]) => ({
        on: on === '1', name, make: mfr || USB_VENDORS[String(vid).toLowerCase()] || '', cls: cls === 'HIDClass' ? 'Input (HID)' : cls, rawCls: cls,
        vid: String(vid).toLowerCase(), pid: String(pid).toLowerCase(), serial, hub: hub === '1', arrived: Number(arr) * 1000 || 0,
        ctlId: /^(USB\\|usb\/)/.test(id || '') ? id : '', off: off === '1' }));
      drawUsb();
    } catch (err) { fail('hw-usb', err); }
  };
  body('hw-usb').addEventListener('click', guard(async (e) => {
    const b = e.target.closest('[data-usb]');
    if (!b) return;
    const u = usb[Number(b.dataset.usb)], act = b.dataset.act;
    const name = u.name || `USB device ${u.vid}:${u.pid}`;
    // devices whose loss could lock the technician out or stop the user working
    const risky = u.hub ? `It's a hub: everything plugged into it is disconnected too.`
      : /hid|input|keyboard|mouse/i.test(`${u.rawCls} ${u.name}`) ? 'If it is the keyboard or mouse, the user can\'t use it until it is reconnected.'
        : /net|communications|wireless|ethernet|wi-?fi|lan/i.test(`${u.rawCls} ${u.name}`) ? 'If it is the network adapter this device uses, the device goes offline and you can\'t reconnect it from here. Use Power-cycle instead: it reconnects by itself.'
          : '';
    let seconds = 5;
    if (act === 'cycle') {
      const v = prompt(`Power-cycle ${name}: reconnect it after how many seconds? (1-600)`, '5');
      if (v == null) return;
      seconds = Math.round(Number(v));
      if (!(seconds >= 1 && seconds <= 600)) return toast('Enter 1-600 seconds', 'bad');
    } else if (act === 'disable' && !await confirmDialog(`Disconnect ${name}? It stays disconnected until you reconnect it here (or the computer restarts${isWin(a) ? ' — on Windows it stays disabled after a restart' : ''}). ${risky}`, { okLabel: 'Disconnect', danger: !!risky })) return;
    if (act === 'cycle' && risky && !await confirmDialog(`Power-cycle ${name}? ${risky.replace(/ Use Power-cycle instead: it reconnects by itself\./, ' It reconnects by itself.')}`, { okLabel: 'Power-cycle' })) return;
    b.disabled = true;
    b.textContent = act === 'cycle' ? 'Power-cycling…' : act === 'enable' ? 'Reconnecting…' : 'Disconnecting…';
    try {
      const j = await deviceTask(a.id, 'hardware.usbctl', { id: u.ctlId, action: act, seconds, label: name.slice(0, 120) });
      toast((j.stdout || '').trim().split('\n').pop() || 'Done');
    } catch (err) { toast(err.message, 'bad'); }
    await loadUsb();
  }));

  const loadPrinters = async () => {
    body('hw-print').innerHTML = '<div class="muted">Listing printers and scanners…</div>';
    try {
      const j = await deviceTask(a.id, 'hardware.printers');
      const queues = parseTsv(j.stdout, 'P').map(([name, driver, port, status, conn, shared, def, loc, virt]) => ({ name, driver, port, status, conn, shared: shared === '1', def: def === '1', loc, virt: virt === '1' }));
      const hw = parseTsv(j.stdout, 'H').map(([kind, on, name, mfr, arr]) => ({ kind, on: on === '1', name, mfr, arrived: Number(arr) * 1000 || 0 }));
      const note = parseTsv(j.stdout, 'NOTE').map(([t]) => t);
      const connCell = (q) => (q.virt ? badge('Virtual') : q.conn === '1' ? badge('Connected', 'ok') : badge('Not connected', 'bad'));
      body('hw-print').innerHTML = `${note.map((t) => `<div class="small muted">${esc(t)}</div>`).join('')}
        <div class="small muted" style="margin:4px 0 6px">Printers (print queues)</div>
        <div class="table-wrap"><table class="rtable"><thead><tr><th>Name</th><th>Connection</th><th>Status</th><th>Driver / model</th><th>Port</th><th>Shared</th></tr></thead><tbody>
        ${queues.sort((x, y) => (x.virt - y.virt) || x.name.localeCompare(y.name)).map((q) => `<tr><td data-label="Name"><div><strong>${esc(q.name)}</strong>${q.def ? ' ' + badge('default', 'info') : ''}${q.loc ? `<div class="small muted">${esc(q.loc)}</div>` : ''}</div></td>
          <td data-label="Connection">${connCell(q)}</td><td data-label="Status" class="small">${esc(q.status)}</td><td data-label="Driver" class="small">${esc(q.driver)}</td>
          <td data-label="Port" class="small mono">${esc(q.port)}</td><td data-label="Shared">${q.shared ? 'Yes' : 'No'}</td></tr>`).join('') || '<tr><td colspan="6" class="empty">No printers</td></tr>'}
        </tbody></table></div>
        <div class="small muted" style="margin:14px 0 6px">Printer & scanner hardware</div>
        <div class="table-wrap"><table class="rtable"><thead><tr><th>Type</th><th>Device</th><th>Manufacturer</th><th>Status</th><th>Last connected</th></tr></thead><tbody>
        ${hw.sort((x, y) => (y.on - x.on) || x.kind.localeCompare(y.kind)).map((h) => `<tr><td data-label="Type">${h.kind === 'scanner' ? 'Scanner' : 'Printer'}</td><td data-label="Device"><strong>${esc(h.name)}</strong></td>
          <td data-label="Manufacturer">${esc(h.mfr) || '<span class="muted">—</span>'}</td><td data-label="Status">${h.on ? badge('Connected', 'ok') : badge('Not connected')}</td>
          <td data-label="Last connected" class="small">${h.on ? 'now' : h.arrived ? fmtAgo(h.arrived) : '<span class="muted">unknown</span>'}</td></tr>`).join('') || '<tr><td colspan="5" class="empty">None found</td></tr>'}
        </tbody></table></div>`;
    } catch (err) { fail('hw-print', err); }
  };

  const loaders = { 'hw-disks': loadDisks, 'hw-usb': loadUsb, 'hw-print': loadPrinters };
  el.addEventListener('click', (e) => { const b = e.target.closest('[data-hw-refresh]'); if (b) guard(loaders[b.dataset.hwRefresh])(); });
  $('#usb-hubs').addEventListener('change', drawUsb);
  $('#usb-filter').addEventListener('change', drawUsb);
  await Promise.all([loadDisks(), loadUsb(), loadPrinters()]);
}

// ---------------- firewall ----------------
async function devFirewall(el, a) {
  if (!can('tech')) { el.innerHTML = '<div class="card">Firewall management requires the tech role.</div>'; return; }
  el.innerHTML = `<div class="card" style="margin-bottom:16px"><div class="row" style="justify-content:space-between"><h3 style="margin:0">Firewall</h3>
      <span class="muted small" id="fw-status">Loading…</span></div><div id="fw-profiles" class="row" style="margin-top:10px"></div></div>
    <div class="toolbar"><input type="search" id="fw-q" placeholder="Search name, port, address, program…">
      <select id="fw-dir"><option value="">In & out</option><option value="in">Inbound</option><option value="out">Outbound</option></select>
      <select id="fw-show"><option value="enabled">Enabled rules</option><option value="all">All rules</option><option value="custom">Custom rules (no group)</option><option value="block">Block rules</option></select>
      <span class="grow"></span><button class="btn sm" id="fw-refresh">Refresh</button><button class="btn primary" id="fw-new">New rule</button></div>
    <div class="card flush"><div class="table-wrap"><table class="rtable"><thead><tr><th>Name</th><th>Direction</th><th>Action</th><th>Protocol / ports</th><th>Remote address</th>${isWin(a) ? '<th>Program</th><th>Profiles</th>' : ''}<th>Enabled</th><th></th></tr></thead>
      <tbody id="fw-body"><tr><td colspan="9" class="empty">Loading…</td></tr></tbody></table></div></div>
    <p class="small muted" id="fw-foot"></p>`;
  let rules = [], backend = isWin(a) ? 'windows' : '';
  const managed = () => isWin(a) || ['ufw', 'firewalld'].includes(backend);
  const draw = () => {
    const q = $('#fw-q').value.toLowerCase(), dir = $('#fw-dir').value, show = $('#fw-show').value;
    const list = rules.filter((r) => (!dir || r.dir === dir)
      && (show === 'all' || (show === 'enabled' && r.enabled) || (show === 'custom' && !r.group) || (show === 'block' && r.action === 'block'))
      && (!q || [r.name, r.lport, r.rport, r.raddr, r.program, r.group, r.proto, r.desc].join(' ').toLowerCase().includes(q)));
    const shown = list.slice(0, 400);
    $('#fw-body').innerHTML = shown.map((r, i) => {
      const ro = r.source !== 'local' || !managed();
      const ports = r.proto === 'Any' || r.proto === 'any' ? 'Any' : `${esc(r.proto)}${r.lport && r.lport.toLowerCase() !== 'any' ? ` ${esc(r.lport)}` : ''}${r.rport && r.rport.toLowerCase() !== 'any' ? ` → ${esc(r.rport)}` : ''}`;
      return `<tr data-i="${rules.indexOf(r)}"><td data-label="Name"><div><strong>${esc(r.name || r.id)}</strong>${r.group ? `<div class="small muted">${esc(r.group)}</div>` : ''}</div></td>
        <td data-label="Direction">${r.dir === 'out' ? 'Outbound' : 'Inbound'}</td><td data-label="Action">${r.action === 'block' ? badge('Block', 'bad') : badge('Allow', 'ok')}</td>
        <td data-label="Protocol / ports" class="small">${ports}</td><td data-label="Remote address" class="small mono">${esc(r.raddr || 'Any')}</td>
        ${isWin(a) ? `<td data-label="Program" class="small" title="${esc(r.program)}">${esc(r.program ? r.program.split('\\').pop() : '')}</td><td data-label="Profiles" class="small">${esc(r.profiles)}</td>` : ''}
        <td data-label="Enabled">${ro || !isWin(a) ? (r.enabled ? 'Yes' : 'No') : `<label class="switch"><input type="checkbox" data-fw="toggle" ${r.enabled ? 'checked' : ''}><span></span></label>`}</td>
        <td class="right nowrap">${ro ? `<span class="small muted">${r.source === 'gpo' ? 'Group Policy' : 'read-only'}</span>` : '<button class="btn sm" data-fw="edit">Edit</button> <button class="btn sm danger" data-fw="delete">Delete</button>'}</td></tr>`;
    }).join('') || '<tr><td colspan="9" class="empty">No matching rules</td></tr>';
    $('#fw-foot').textContent = `${list.length} of ${rules.length} rules shown${list.length > shown.length ? ' (first 400; search to narrow down)' : ''}.`;
  };
  const load = async () => {
    $('#fw-status').textContent = 'Loading…';
    try {
      const j = await deviceTask(a.id, 'fw.list');
      backend = parseTsv(j.stdout, 'B')[0]?.[0] || backend;
      const profs = parseTsv(j.stdout, 'F');
      rules = parseTsv(j.stdout, 'R').map(([id, name, en, dir, action, proto, lport, rport, raddr, program, profiles, group, source, desc]) =>
        ({ id, name, enabled: en === '1', dir, action, proto, lport, rport, raddr, program, profiles, group, source, desc }));
      $('#fw-profiles').innerHTML = profs.map(([name, on, din, dout]) => `<span class="badge ${on === '1' ? 'ok' : 'bad'}">${esc(name)}: ${on === '1' ? 'on' : 'off'}</span>
        ${din ? `<span class="small muted">in: ${esc(din)} · out: ${esc(dout)}</span>` : ''}`).join(' ');
      $('#fw-status').textContent = isWin(a) ? 'Windows Defender Firewall' : ({ ufw: 'ufw', firewalld: 'firewalld', 'ufw-inactive': 'ufw (not enabled)', nftables: 'nftables (read-only)', iptables: 'iptables (read-only)', none: 'No firewall found' }[backend] || backend);
      $('#fw-new').disabled = !managed();
      if (!managed()) $('#fw-foot').textContent = a.platform === 'macos' ? 'macOS Application Firewall (read-only): it allows or blocks apps, not ports. Change it in System Preferences or with a script.' : 'Rule management needs ufw or firewalld on Linux.';
    } catch (err) { $('#fw-status').textContent = err.message; }
    draw();
  };
  ['fw-q', 'fw-dir', 'fw-show'].forEach((id) => $(`#${id}`).addEventListener('input', draw));
  $('#fw-refresh').addEventListener('click', guard(load));
  const save = async (task, args, msg) => { const j = await deviceTask(a.id, task, args); toast(msg || (j.stdout || 'Done').trim().split('\n').pop()); await load(); };
  $('#fw-new').addEventListener('click', () => fwRuleModal(a, null, guard(async (vals) => { await save('fw.create', vals); closeModal(); })));
  $('#fw-body').addEventListener('change', guard(async (e) => {
    const c = e.target.closest('[data-fw="toggle"]');
    if (!c) return;
    const r = rules[Number(c.closest('tr').dataset.i)];
    c.disabled = true;
    try { await save('fw.update', { id: r.id, enabled: c.checked }, `${c.checked ? 'Enabled' : 'Disabled'} "${r.name}"`); } catch (err) { c.checked = !c.checked; c.disabled = false; throw err; }
  }));
  $('#fw-body').addEventListener('click', guard(async (e) => {
    const b = e.target.closest('[data-fw]');
    if (!b || b.dataset.fw === 'toggle') return;
    const r = rules[Number(b.closest('tr').dataset.i)];
    if (b.dataset.fw === 'edit') fwRuleModal(a, r, guard(async (vals) => { await save('fw.update', { id: r.id, ...vals }); closeModal(); }));
    if (b.dataset.fw === 'delete' && await confirmDialog(`Delete the firewall rule "${r.name || r.id}" on ${a.hostname}?`, { okLabel: 'Delete', danger: true })) await save('fw.delete', { id: r.id });
  }));
  await load();
}

function fwRuleModal(a, r, onSubmit) {
  const win = isWin(a);
  const v = r || { name: '', dir: 'in', action: 'allow', proto: 'TCP', lport: '', rport: '', raddr: '', program: '', profiles: 'Any', enabled: true, desc: '' };
  const sel = (name, opts, cur) => `<select name="${name}">${opts.map(([val, label]) => `<option value="${val}" ${String(cur).toLowerCase() === val ? 'selected' : ''}>${label}</option>`).join('')}</select>`;
  const anyBlank = (s) => (!s || String(s).toLowerCase() === 'any' ? '' : s);
  const profs = String(v.profiles || 'Any').toLowerCase();
  const m = openModal(r ? 'Edit firewall rule' : `New firewall rule on ${a.hostname}`, `<form id="fw-form">
    <div class="field"><label>Name</label><input type="text" name="name" required maxlength="200" value="${esc(v.name)}"></div>
    <div class="form-grid">
      <div class="field"><label>Direction</label>${sel('direction', [['in', 'Inbound (to this device)'], ['out', 'Outbound (from this device)']], v.dir)}</div>
      <div class="field"><label>Action</label>${sel('action', [['allow', 'Allow'], ['block', 'Block']], v.action)}</div>
      <div class="field"><label>Protocol</label>${sel('protocol', [['tcp', 'TCP'], ['udp', 'UDP'], ['any', 'Any'], ['icmpv4', 'ICMPv4 (ping)'], ['icmpv6', 'ICMPv6']], String(v.proto).toLowerCase())}</div>
    </div>
    <div class="form-grid">
      <div class="field"><label>Local port(s)</label><input type="text" name="local_port" value="${esc(anyBlank(v.lport))}" placeholder="Any, or 443, 8000-8100, 80,443"></div>
      ${win ? `<div class="field"><label>Remote port(s)</label><input type="text" name="remote_port" value="${esc(anyBlank(v.rport))}" placeholder="Any"></div>` : ''}
    </div>
    <div class="field"><label>Remote address(es)</label><input type="text" name="remote_address" value="${esc(anyBlank(v.raddr))}" placeholder="Any, or 192.168.1.0/24, 10.0.0.5${win ? ', LocalSubnet' : ''}"></div>
    ${win ? `<div class="field"><label>Program (optional)</label><input type="text" name="program" value="${esc(v.program)}" placeholder="C:\\Program Files\\App\\app.exe"></div>
      <div class="field"><label>Profiles</label><div class="row">${['domain', 'private', 'public'].map((p) => `<label class="check"><input type="checkbox" name="prof_${p}" ${profs === 'any' || profs.includes(p) ? 'checked' : ''}> ${p[0].toUpperCase() + p.slice(1)}</label>`).join('')}</div></div>
      <div class="field"><label>Description (optional)</label><input type="text" name="description" maxlength="500" value="${esc(v.desc)}"></div>
      <label class="check"><input type="checkbox" name="enabled" ${v.enabled ? 'checked' : ''}> Enabled</label>`
    : '<p class="small muted">On Linux the rule is added with ufw or firewalld. The name is stored as the rule comment (ufw).</p>'}
    </form>`, { foot: `<button class="btn" data-action="close-modal">Cancel</button><button class="btn primary" form="fw-form">${r ? 'Save changes' : 'Create rule'}</button>` });
  $('#fw-form', m).addEventListener('submit', (e) => {
    e.preventDefault();
    const f = e.target.elements;
    const val = (n) => f.namedItem(n)?.value.trim() ?? '';
    const vals = { name: val('name'), direction: val('direction'), action: val('action'), protocol: val('protocol'), local_port: val('local_port') || 'any', remote_address: val('remote_address') || 'any' };
    if (win) {
      const ps = ['domain', 'private', 'public'].filter((p) => f.namedItem(`prof_${p}`).checked);
      if (!ps.length) { toast('Pick at least one profile', 'error'); return; }
      Object.assign(vals, { remote_port: val('remote_port') || 'any', program: val('program'), profile: ps.length === 3 ? 'any' : ps.join(','), description: val('description'), enabled: f.namedItem('enabled').checked });
    }
    onSubmit(vals);
  });
}

function userFormModal(a, existing, onSubmit) {
  const m = openModal(existing ? `Reset password for ${existing}` : `New local user on ${a.hostname}`, `<form id="uf-form">
    ${existing ? '' : `<div class="form-grid"><div class="field"><label>Username</label><input type="text" name="name" required maxlength="${isWin(a) ? 20 : 32}" autocomplete="off"></div>
      <div class="field"><label>Full name (optional)</label><input type="text" name="fullname" maxlength="100"></div></div>`}
    <div class="form-grid"><div class="field"><label>Password (min 8 chars)</label><input type="password" name="password" minlength="8" required autocomplete="new-password"></div>
      <div class="field"><label>Confirm password</label><input type="password" name="confirm" minlength="8" required autocomplete="new-password"></div></div>
    ${existing ? '' : '<label class="check"><input type="checkbox" name="admin"> Administrator</label>'}
    <label class="check"><input type="checkbox" name="must_change"> Must change password at next sign-in</label>
    <div class="error-text" id="uf-err" style="margin-top:8px"></div></form>`,
  { foot: `<button class="btn" data-action="close-modal">Cancel</button><button class="btn primary" form="uf-form">${existing ? 'Reset password' : 'Create user'}</button>` });
  $('#uf-form', m).addEventListener('submit', (e) => {
    e.preventDefault();
    const f = e.target.elements;
    if (f.password.value !== f.confirm.value) { $('#uf-err', m).textContent = 'Passwords do not match'; return; }
    onSubmit({
      name: f.namedItem('name') ? f.namedItem('name').value.trim() : undefined,
      fullname: f.namedItem('fullname') ? f.namedItem('fullname').value : '',
      password: f.password.value, admin: f.namedItem('admin') ? f.namedItem('admin').checked : undefined,
      must_change: f.must_change.checked,
    });
  });
}

function alertsTable(alerts, { showHost = true } = {}) {
  return `<div class="card flush"><div class="table-wrap"><table>
    <thead><tr><th>Severity</th>${showHost ? '<th>Device</th><th>Client</th>' : ''}<th>Type</th><th>Message</th><th>Status</th><th>Raised</th><th></th></tr></thead>
    <tbody>${alerts.map((al) => `<tr><td>${badge(al.severity)}</td>
      ${showHost ? `<td><a href="#/devices/${al.agent_id}">${esc(al.hostname)}</a></td><td class="small">${esc(al.client_name || '—')}</td>` : ''}
      <td>${esc(al.type)}</td><td>${esc(al.message)}</td>
      <td>${badge(al.status)}${al.assigned_to ? `<div class="small">→ ${esc(al.assigned_to)}</div>` : ''}${al.snooze_until > Date.now() ? `<div class="small muted">snoozed until ${fmtDate(al.snooze_until)}</div>` : ''}${al.escalated_at ? `<div class="small" style="color:var(--bad)">escalated</div>` : ''}</td>
      <td class="small nowrap" title="${fmtDate(al.created_at)}">${fmtAgo(al.created_at)}${al.ack_by ? `<div class="muted">ack ${esc(al.ack_by)}</div>` : ''}${al.resolved_at ? `<div class="muted">resolved ${fmtAgo(al.resolved_at)}${al.resolved_by && al.resolved_by !== 'auto' ? ` by ${esc(al.resolved_by)}` : ''}</div>` : ''}</td>
      <td class="right nowrap">${can('tech') && al.status === 'open' ? `<button class="btn sm" data-action="alert" data-op="ack" data-id="${al.id}">Ack</button> ` : ''}${can('tech') && al.status !== 'resolved' ? `<button class="btn sm" data-action="alert" data-op="resolve" data-id="${al.id}">Resolve</button> <button class="btn sm" data-action="alert-more" data-id="${al.id}" title="Assign or snooze">⋯</button>` : ''}${can('tech') ? ` <button class="btn sm" data-action="alert-ticket" data-id="${al.id}" title="Open a ticket for this alert (or go to its ticket)">🎫 Ticket</button>` : ''}</td></tr>`).join('')
      || `<tr><td colspan="8" class="empty">No alerts</td></tr>`}</tbody></table></div></div>`;
}

async function devAlerts(el, a) {
  el.innerHTML = alertsTable(await api('GET', `/api/agents/${a.id}/alerts`), { showHost: false });
}

async function devSettings(el, a) {
  if (!can('tech')) { el.innerHTML = '<div class="card">Read-only access.</div>'; return; }
  const [clients, allAgents, groupsInfo] = await Promise.all([api('GET', '/api/clients'), api('GET', '/api/agents'), api('GET', '/api/groups')]);
  const defs = groupsInfo.custom_fields || [];
  const untilTxt = a.maintenance && a.maintenance_until ? ` (ends ${fmtDate(a.maintenance_until)})` : a.maintenance ? ' (until turned off)' : '';
  el.innerHTML = `<div class="grid cols-2">
    <form class="card" id="dev-form"><h2>Device settings</h2>
      <div class="form-grid"><div class="field"><label>Client</label><select name="client_id"><option value="">— none —</option>${clients.map((c) => `<option value="${c.id}" ${c.id === a.client_id ? 'selected' : ''}>${esc(c.name)}</option>`).join('')}</select></div>
        <div class="field"><label>Site / location</label><input name="site" value="${esc(a.site || '')}" placeholder="e.g. Head office" list="site-list"><datalist id="site-list"></datalist></div></div>
      <div class="field"><label>Tags (comma separated)</label><input name="tags" value="${esc((a.tags || []).join(', '))}" placeholder="e.g. finance, VIP, kiosk"></div>
      ${defs.map((f) => `<div class="field"><label>${esc(f.label)}</label><input name="cf_${esc(f.key)}" value="${esc(a.custom?.[f.key] || '')}"></div>`).join('')}
      <div class="field"><label>Depends on</label><select name="parent_id"><option value="">— nothing —</option>${allAgents.filter((x) => x.id !== a.id).map((x) => `<option value="${x.id}" ${x.id === a.parent_id ? 'selected' : ''}>${esc(x.hostname)}${x.client_name ? ` (${esc(x.client_name)})` : ''}</option>`).join('')}</select>
        <div class="small muted">The router, firewall or host it reaches the internet through. While that device is offline, this one doesn't raise its own offline alert.</div></div>
      <div class="field"><label>Notes</label><textarea name="notes" rows="4">${esc(a.notes)}</textarea></div>
      <div class="field"><label class="check"><input type="checkbox" name="maintenance" ${a.maintenance ? 'checked' : ''}> Maintenance mode (no alerts)${esc(untilTxt)}</label>
        <select name="maintenance_minutes" style="width:auto;margin-top:6px"><option value="0">until I turn it off</option>${[[60, '1 hour'], [240, '4 hours'], [480, '8 hours'], [1440, '1 day'], [4320, '3 days'], [10080, '1 week']].map(([m, l]) => `<option value="${m}">for ${l}</option>`).join('')}</select></div>
      ${a.platform === 'android' ? '' : `<div class="field"><label>Extra services to monitor on this device</label><input type="text" name="watch_services" value="${esc(a.watch_services || '')}" placeholder="${a.platform === 'windows' ? 'e.g. MSSQLSERVER, W3SVC' : a.platform === 'pfsense' ? 'e.g. unbound, dpinger, openvpn, sshd' : a.platform === 'busybox' ? 'e.g. dnsmasq, dropbear, uhttpd' : 'e.g. nginx, postgresql'}">
        <div class="small muted">Comma separated service names. You get an alert when one stops. Services for all devices are set in Settings.</div></div>`}
      <button class="btn primary">Save</button></form>
    ${a.platform === 'android' ? `<div class="card"><h2>Agent</h2><p class="small muted">Installed version <span class="mono">${esc(a.agent_version) || '—'}</span>${a.update_pending ? ' · a newer version is available' : ' · up to date'}. Android only installs an app when the user confirms, so "Offer update" shows an update notification on the device; the user taps it and installs.</p>
      <button class="btn" data-action="update-agent" data-id="${a.id}">Offer update</button></div>` : `<div class="card"><h2>Agent</h2><p class="small muted">Installed version <span class="mono">${esc(a.agent_version) || '—'}</span>${a.update_pending ? ' · a newer version is available (it installs automatically)' : ' · up to date'}.
      "Update agent now" makes the agent download the latest version${a.platform === 'windows' ? ', runner and taskbar icon' : ''} and restart, even if it looks up to date.
      ${a.online ? '' : 'The device is offline, so the update runs when it reconnects.'}</p>
      <button class="btn" data-action="update-agent" data-id="${a.id}">Update agent now</button></div>`}
    ${can('admin') ? `<div class="card"><h2>Danger zone</h2>
      <p class="small muted">Uninstall removes the agent from the host the next time it checks in, then you can remove the device record.</p>
      <div class="row"><button class="btn danger" data-action="uninstall-agent" data-id="${a.id}">Uninstall agent</button>
      <button class="btn danger solid" data-action="delete-agent" data-id="${a.id}">Remove device record</button></div></div>` : ''}
  </div>`;
  $('#dev-form').addEventListener('submit', guard(async (e) => {
    e.preventDefault();
    const f = new FormData(e.target);
    await api('PUT', `/api/agents/${a.id}`, { client_id: f.get('client_id') || null, notes: f.get('notes'), maintenance: f.get('maintenance') === 'on', watch_services: f.get('watch_services') ?? undefined,
      maintenance_minutes: Number(f.get('maintenance_minutes')) || 0, site: f.get('site'), tags: f.get('tags'), parent_id: f.get('parent_id') || null,
      custom: Object.fromEntries(defs.map((d) => [d.key, f.get(`cf_${d.key}`) || ''])) });
    toast('Device saved');
    router();
  }));
  api('GET', '/api/tags').then((t) => { const dl = $('#site-list'); if (dl) dl.innerHTML = t.sites.map((s) => `<option value="${esc(s.site)}">`).join(''); }).catch(() => {});
}

// ---------------- run-script modal ----------------
async function openRunModal(agentIds, scriptId = null) {
  const [scripts, agents] = await Promise.all([api('GET', '/api/scripts'), api('GET', '/api/agents')]);
  const targets = agents.filter((a) => agentIds.includes(a.id));
  const platforms = new Set(targets.map((t) => t.platform));
  const compatible = (shell) => (SHELL_OS[shell] || []).some((p) => platforms.has(p));
  const shellOpts = Object.keys(SHELL_OS).filter(compatible);
  const m = openModal(`Run on ${targets.length === 1 ? targets[0].hostname : targets.length + ' devices'}`, `
    <div class="tabs"><a href="#" class="active" data-mode="library">From library</a><a href="#" data-mode="adhoc">Ad-hoc command</a></div>
    <div data-pane="library">
      <div class="field"><label>Script</label><select id="rm-script">${scripts.filter((s) => compatible(s.shell)).map((s) => `<option value="${s.id}">[${esc(s.category)}] ${esc(s.name)} (${s.shell})</option>`).join('') || '<option value="">No compatible scripts</option>'}</select></div>
      <div class="small muted" id="rm-desc"></div>
      <div id="rm-params"></div>
      <pre class="out" id="rm-preview" style="max-height:220px;margin-top:8px"></pre>
    </div>
    <div data-pane="adhoc" class="hidden">
      <div class="field"><label>Shell</label><select id="rm-shell">${shellOpts.map((s) => `<option>${s}</option>`).join('')}</select></div>
      <div class="field"><label>Command</label><textarea id="rm-body" class="code" style="min-height:160px" spellcheck="false"></textarea></div>
      <div class="small muted">Use <code>{{vault:Entry name}}</code> for a password from the client's password vault: it's filled in on the device and masked in the output.</div>
    </div>
    <div class="form-grid" style="margin-top:12px"><div class="field"><label>Timeout (seconds, blank = script default)</label><input id="rm-timeout" type="number" min="5" max="86400"></div>
      <div class="field"><label>If it fails, try again</label><select id="rm-retries"><option value="0">no</option><option value="1">once</option><option value="2">twice</option><option value="3">3 times</option></select></div></div>
    <div class="small muted">Target: ${targets.length} device(s)${targets.length <= 8 ? `: ${targets.map((t) => esc(t.hostname)).join(', ')}` : ''}. Offline devices run it when they reconnect (queued up to 7 days).</div>
    <div class="small" id="rm-approval" style="color:var(--warn)"></div>
    ${platforms.size > 1 ? '<div class="small muted">Mixed Windows/Linux selection: devices that cannot run the chosen shell are skipped.</div>' : ''}
  `, { wide: true, foot: '<button class="btn" data-action="close-modal">Cancel</button><button class="btn primary" id="rm-go">Run now</button>' });
  let mode = 'library';
  const limit = state.user.role === 'admin' ? 0 : (await api('GET', '/api/me')).approval_devices || 0;
  const preview = () => {
    const s = scripts.find((x) => String(x.id) === $('#rm-script', m).value);
    $('#rm-desc', m).textContent = s ? `${s.description || ''} · timeout ${s.timeout}s${s.min_role === 'admin' ? ' · admins only' : ''}` : '';
    $('#rm-preview', m).textContent = s ? s.body : '';
    $('#rm-params', m).innerHTML = (s?.params || []).length ? `<div class="form-grid" style="margin-top:8px">${s.params.map((p) => `<div class="field"><label>${esc(p.label || p.name)}${p.required ? ' *' : ''}</label>
      <input data-param="${esc(p.name)}" type="${p.secret ? 'password' : 'text'}" value="${esc(p.secret ? '' : p.default || '')}" placeholder="${esc(p.secret && p.default ? '(default set)' : '')}" autocomplete="off"></div>`).join('')}</div>` : '';
    const needs = state.user.role !== 'admin' && ((mode === 'library' && s?.needs_approval) || (limit && targets.length > limit));
    $('#rm-approval', m).textContent = needs ? 'This needs an admin\'s approval: it waits under Job history → Waiting for approval, and runs once approved.' : '';
    $('#rm-go', m).textContent = needs ? 'Request approval' : 'Run now';
  };
  if (scriptId != null && $(`#rm-script option[value="${Number(scriptId)}"]`, m)) $('#rm-script', m).value = String(scriptId);
  preview();
  $('#rm-script', m).addEventListener('change', preview);
  $$('[data-mode]', m).forEach((t) => t.addEventListener('click', (e) => {
    e.preventDefault();
    mode = t.dataset.mode;
    $$('[data-mode]', m).forEach((x) => x.classList.toggle('active', x === t));
    $$('[data-pane]', m).forEach((p) => p.classList.toggle('hidden', p.dataset.pane !== mode));
  }));
  $('#rm-go', m).addEventListener('click', guard(async () => {
    const timeout = Number($('#rm-timeout', m).value) || undefined;
    const retries = Number($('#rm-retries', m).value) || 0;
    const params = Object.fromEntries($$('[data-param]', m).filter((i) => i.value !== '').map((i) => [i.dataset.param, i.value]));
    const body = mode === 'library'
      ? { agent_ids: agentIds, script_id: Number($('#rm-script', m).value), timeout, retries, params }
      : { agent_ids: agentIds, shell: $('#rm-shell', m).value, body: $('#rm-body', m).value, timeout, retries };
    const r = await api('POST', '/api/jobs', body);
    closeModal();
    if (r.status === 'pending_approval') { toast(`Sent for approval (${r.created} device(s)). It runs once an admin approves it.`); location.hash = '#/jobs'; return; }
    toast(`Queued on ${r.created} device(s)${r.skipped.length ? `, skipped ${r.skipped.length} (incompatible)` : ''}`);
    if (r.created) location.hash = `#/jobs/batch/${r.batch_id}`;
  }));
  $$('[data-mode]', m).forEach((t) => t.addEventListener('click', preview));
}

async function openJobModal(id) {
  const m = openModal('Job output', '<div class="muted">Loading…</div>', { wide: true });
  const draw = async () => {
    const j = await api('GET', `/api/jobs/${id}`);
    $('.modal-body', m).innerHTML = `
      <dl class="kv" style="margin-bottom:14px">
        <dt>Device</dt><dd><a href="#/devices/${j.agent_id}">${esc(j.hostname)}</a></dd>
        <dt>Script</dt><dd>${esc(j.name)} <span class="muted">(${esc(j.shell)})</span></dd>
        <dt>Status</dt><dd>${badge(j.status)} ${j.exit_code != null ? `<span class="muted">exit code ${j.exit_code}</span>` : ''}</dd>
        <dt>Queued</dt><dd>${fmtDate(j.created_at)} by ${esc(j.created_by)}</dd>
        <dt>Duration</dt><dd>${j.finished_at && j.sent_at ? fmtDur(j.finished_at - j.sent_at) : '—'}</dd></dl>
      <h3>Output</h3><pre class="out">${esc(j.stdout) || '<span class="muted">(none)</span>'}</pre>
      ${j.stderr ? `<h3 style="margin-top:12px">Errors</h3><pre class="out err">${esc(j.stderr)}</pre>` : ''}
      <details style="margin-top:12px"><summary class="small muted">Script source</summary><pre class="out" style="margin-top:8px">${esc(j.body)}</pre></details>
      ${j.status === 'queued' && can('tech') ? `<div style="margin-top:12px"><button class="btn danger" data-action="cancel-job" data-id="${j.id}">Cancel job</button></div>` : ''}`;
    if (!['queued', 'running'].includes(j.status) && state.modalTimer) { clearInterval(state.modalTimer); state.modalTimer = null; }
  };
  await draw();
  state.modalTimer = setInterval(guard(draw), 2500);
}

// ---------------- clients ----------------
async function pageClients(view) {
  const clients = await api('GET', '/api/clients');
  view.innerHTML = `<div class="page-head"><h1>Clients</h1>${can('tech') ? '<button class="btn primary" data-action="new-client">+ New client</button>' : ''}</div>
    <div class="card flush"><div class="table-wrap"><table><thead><tr><th>Name</th><th>Devices</th><th>Online</th><th>Notes</th></tr></thead><tbody>
    ${clients.map((c) => `<tr class="clickable" data-href="#/clients/${c.id}"><td><strong>${esc(c.name)}</strong> <span class="obj-id">#${c.id}</span></td><td>${c.device_count}</td>
      <td>${c.online_count}/${c.device_count}</td><td class="small muted">${esc(c.notes).slice(0, 120)}</td></tr>`).join('')
      || '<tr><td colspan="4" class="empty">No clients yet. Create one to start enrolling devices.</td></tr>'}
    </tbody></table></div></div>`;
}

function newClientModal() {
  const m = openModal('New client', `<form id="nc-form"><div class="field"><label>Name</label><input name="name" type="text" required autofocus></div>
    <div class="field"><label>Notes</label><textarea name="notes" rows="3"></textarea></div></form>`,
  { foot: '<button class="btn" data-action="close-modal">Cancel</button><button class="btn primary" form="nc-form">Create</button>' });
  $('#nc-form', m).addEventListener('submit', guard(async (e) => {
    e.preventDefault();
    const f = new FormData(e.target);
    const c = await api('POST', '/api/clients', { name: f.get('name'), notes: f.get('notes') });
    closeModal();
    location.hash = `#/clients/${c.id}`;
  }));
}

const dlUrl = (server, token, file) => `${server}/download/${token}/${file}`;

function installCommands(server, token) {
  return {
    windows: `irm '${server}/install/windows?token=${token}' | iex`,
    linux: `curl -fsSL '${server}/install/linux?token=${token}' | sudo bash`,
    macos: `curl -fsSL '${server}/install/macos?token=${token}' | sudo bash`,
    pfsense: `curl -fsSL '${server}/install/pfsense?token=${token}' | sh`,
    busybox: `wget -qO- '${server}/install/busybox?token=${token}' | sh`,
  };
}

async function pageClient(view, id) {
  const c = await api('GET', `/api/clients/${id}`);
  const tokens = c.tokens.filter((t) => !t.expires_at || t.expires_at > Date.now());
  const latest = tokens[0];
  const cmds = latest ? installCommands(c.server_url, latest.token) : null;
  view.innerHTML = `
    <div class="page-head"><h1>${esc(c.name)}</h1><div class="row">
      ${can('tech') && c.devices.length ? `<button class="btn primary" data-action="run-on" data-ids="${c.devices.map((d) => d.id).join(',')}">Run script on all ${c.devices.length}</button>` : ''}
      ${can('tech') ? '<button class="btn" data-action="edit-client">Edit</button>' : ''}${can('admin') ? `<button class="btn danger" data-action="delete-client" data-id="${c.id}">Delete</button>` : ''}</div></div>
    ${c.notes ? `<div class="card" style="margin-bottom:16px;white-space:pre-wrap">${esc(c.notes)}</div>` : ''}
    <div class="card flush" style="margin-bottom:16px"><div class="row" style="justify-content:space-between;padding:12px 14px 0"><h2 style="margin:0">Contacts</h2>
        ${can('tech') ? `<button class="btn sm" data-action="new-contact" data-client="${c.id}">+ Add contact</button>` : ''}</div>
      ${(c.contacts || []).length ? `<div class="table-wrap"><table><thead><tr><th>Name</th><th>Email</th><th>Phone</th><th class="right">Devices</th></tr></thead><tbody id="cl-contacts">
        ${contactRows(c.contacts.map((x) => ({ ...x, devices: c.devices.filter((d) => d.contact_id === x.id).length })), false)}</tbody></table></div>`
    : '<p class="small muted" style="padding:0 14px 12px">No contacts yet. Add the people you support here, then assign them to their devices.</p>'}</div>
    ${can('tech') ? `<div class="card" style="margin-bottom:16px"><h2>Install the agent</h2>
      ${cmds ? `
        <p class="small muted">Devices enroll into <strong>${esc(c.name)}</strong>. Token ${latest.expires_at ? `expires ${fmtDate(latest.expires_at)}` : 'never expires'}.</p>
        <h3>Download an installer</h3>
        <div class="row field">
          <a class="btn primary" href="${esc(dlUrl(c.server_url, latest.token, 'HostPilot-Setup.exe'))}">⬇ Windows installer (.exe)</a>
          <button class="btn sm" data-action="copy" data-text="${esc(dlUrl(c.server_url, latest.token, 'HostPilot-Setup.exe'))}">Copy link</button>
          <span style="width:12px"></span>
          <a class="btn" href="${esc(dlUrl(c.server_url, latest.token, 'hostpilot-install.sh'))}">⬇ Linux installer (.sh)</a>
          <button class="btn sm" data-action="copy" data-text="${esc(dlUrl(c.server_url, latest.token, 'hostpilot-install.sh'))}">Copy link</button>
        </div>
        <div class="row field">
          <a class="btn primary" href="${esc(dlUrl(c.server_url, latest.token, 'HostPilot-Installer.pkg'))}">⬇ macOS installer (.pkg)</a>
          <button class="btn sm" data-action="copy" data-text="${esc(dlUrl(c.server_url, latest.token, 'HostPilot-Installer.pkg'))}">Copy link</button>
          <span style="width:12px"></span>
          <a class="btn" href="${esc(dlUrl(c.server_url, latest.token, 'hostpilot-install-macos.sh'))}">⬇ macOS install script (.sh)</a>
          <button class="btn sm" data-action="copy" data-text="${esc(dlUrl(c.server_url, latest.token, 'hostpilot-install-macos.sh'))}">Copy link</button>
        </div>
        ${c.android_agent ? `<div class="row field">
          <a class="btn primary" href="${esc(dlUrl(c.server_url, latest.token, 'HostPilot-Agent.apk'))}">⬇ Android agent (.apk)</a>
          <button class="btn sm" data-action="copy" data-text="${esc(dlUrl(c.server_url, latest.token, 'HostPilot-Agent.apk'))}">Copy link</button>
          <span class="small muted">Phones and tablets, Android 8 or newer</span>
        </div>` : ''}
        <p class="small muted">Email the link to the client. Windows: double-click the .exe and approve the admin prompt. It isn't code-signed, so SmartScreen may warn
          ("More info → Run anyway"); <code>HostPilot-Setup.exe /quiet</code> installs silently (e.g. via GPO/Intune). Linux: <code>sudo bash hostpilot-install.sh</code>. macOS (10.15 Catalina or newer): open the .pkg; it isn't signed, so the first time right-click it → <strong>Open</strong> → Open (or System Preferences → Security &amp; Privacy → Open Anyway). Silent: <code>sudo installer -pkg HostPilot-Installer.pkg -target /</code>.
          ${c.android_agent ? 'Android: open the link <em>on the phone</em>, open the downloaded file and allow installing from the browser when asked. When the app opens it enrolls by itself (the server and token are inside the file), then the user taps <strong>Allow</strong> for the features you need: stay connected, notifications, location and remote lock.' : ''}
          Links stop working when the token expires or is revoked.</p>
        <h3>Or use a one-line command</h3>
        <label>Windows: elevated PowerShell (Windows 10 / Server 2016 or newer)</label>
        <div class="copybox field"><code>${esc(cmds.windows)}</code><button class="btn" data-action="copy" data-text="${esc(cmds.windows)}">Copy</button></div>
        <label>Linux: any systemd distro, as root</label>
        <div class="copybox field"><code>${esc(cmds.linux)}</code><button class="btn" data-action="copy" data-text="${esc(cmds.linux)}">Copy</button></div>
        <label>macOS: Terminal (10.15 Catalina or newer)</label>
        <div class="copybox field"><code>${esc(cmds.macos)}</code><button class="btn" data-action="copy" data-text="${esc(cmds.macos)}">Copy</button></div>
        <label>pfSense / OPNsense: Diagnostics → Command Prompt (Execute Shell Command), or SSH → option 8 (Shell)</label>
        <div class="copybox field"><code>${esc(cmds.pfsense)}</code><button class="btn" data-action="copy" data-text="${esc(cmds.pfsense)}">Copy</button></div>
        <label>BusyBox / OpenWrt / embedded Linux: as root (uses curl instead of wget if you prefer: <code>curl -fsSL '…' | sh</code>)</label>
        <div class="copybox field"><code>${esc(cmds.busybox)}</code><button class="btn" data-action="copy" data-text="${esc(cmds.busybox)}">Copy</button></div>
        <p class="small muted">pfSense and BusyBox devices get inventory, live monitoring, alerts, scripts (<code>sh</code>), restart / shut down and agent updates.
          OpenWrt needs HTTPS support in wget (built in since OpenWrt 21.02) or <code>opkg install curl</code>.
          Download the scripts instead: <a href="${esc(dlUrl(c.server_url, latest.token, 'hostpilot-install-pfsense.sh'))}">pfSense installer</a> ·
          <a href="${esc(dlUrl(c.server_url, latest.token, 'hostpilot-install-busybox.sh'))}">BusyBox installer</a> (run with <code>sh</code>).</p>
        ${c.server_url.startsWith('http://') && !/localhost|127\.0\.0\.1/.test(c.server_url) ? '<p class="small" style="color:var(--warn)">⚠ The server is being reached over plain HTTP. Put it behind HTTPS (see README) before enrolling hosts over the internet.</p>' : ''}`
      : '<p class="muted">No active enrollment token. Create one to get install commands.</p>'}
      <details ${cmds ? '' : 'open'}><summary class="small">Manage enrollment tokens (${tokens.length} active)</summary>
        <div class="row" style="margin:12px 0"><select id="tok-days" style="width:auto"><option value="1">Expires in 1 day</option><option value="7">7 days</option><option value="30" selected>30 days</option><option value="365">1 year</option><option value="0">Never</option></select>
          <button class="btn" data-action="new-token" data-id="${c.id}">Create token</button></div>
        <table><thead><tr><th>Token</th><th>Created</th><th>Expires</th><th>Uses</th><th></th></tr></thead><tbody>
        ${c.tokens.map((t) => `<tr><td class="mono small">${esc(t.token.slice(0, 10))}…</td><td class="small">${fmtDate(t.created_at)}</td>
          <td class="small">${t.expires_at ? (t.expires_at < Date.now() ? badge('expired', 'bad') : fmtDate(t.expires_at)) : 'never'}</td><td>${t.uses}</td>
          <td class="right"><button class="btn sm danger" data-action="revoke-token" data-token="${t.token}">Revoke</button></td></tr>`).join('') || '<tr><td colspan="5" class="empty">No tokens</td></tr>'}
        </tbody></table></details></div>` : ''}
    <h2>Devices (${c.devices.length})</h2>
    <div class="card flush"><div class="table-wrap"><table><thead><tr><th>Hostname</th><th>OS</th><th>CPU</th><th>RAM</th><th>Disk</th><th>Last seen</th></tr></thead><tbody>
    ${c.devices.map((a) => `<tr class="clickable" data-href="#/devices/${a.id}"><td>${statusDot(a)}<strong>${esc(a.hostname)}</strong></td><td>${osCell(a)}</td>
      <td>${meter(a.cpu_pct)}</td><td>${meter(a.mem_pct)}</td><td>${meter(a.disk_pct)}</td><td class="small">${a.online ? 'Online' : fmtAgo(a.last_seen)}</td></tr>`).join('')
      || '<tr><td colspan="6" class="empty">No devices enrolled yet</td></tr>'}</tbody></table></div></div>`;
  state.currentClient = c;
  $('#cl-contacts')?.addEventListener('click', (e) => {
    const r = e.target.closest('[data-contact]');
    if (r && can('tech') && !e.target.closest('[data-stop]')) contactModal(c.contacts.find((x) => String(x.id) === r.dataset.contact));
  });
}

function editClientModal() {
  const c = state.currentClient;
  const m = openModal('Edit client', `<form id="ec-form"><div class="field"><label>Name</label><input name="name" type="text" value="${esc(c.name)}" required></div>
    <div class="field"><label>Notes</label><textarea name="notes" rows="5">${esc(c.notes)}</textarea></div></form>`,
  { foot: '<button class="btn" data-action="close-modal">Cancel</button><button class="btn primary" form="ec-form">Save</button>' });
  $('#ec-form', m).addEventListener('submit', guard(async (e) => {
    e.preventDefault();
    const f = new FormData(e.target);
    await api('PUT', `/api/clients/${c.id}`, { name: f.get('name'), notes: f.get('notes') });
    closeModal(); router();
  }));
}

// ---------------- scripts ----------------
async function pageScripts(view) {
  const scripts = await api('GET', '/api/scripts');
  const cats = [...new Set(scripts.map((s) => s.category))];
  view.innerHTML = `<div class="page-head"><h1>Script library</h1>${can('tech') ? '<a class="btn primary" href="#/scripts/new">+ New script</a>' : ''}</div>
    <div class="toolbar"><input type="search" id="sc-q" placeholder="Filter scripts…">
      <select id="sc-os"><option value="">All platforms</option><option value="windows">Windows</option><option value="linux">Linux</option><option value="macos">macOS</option></select></div>
    <div id="sc-list"></div>`;
  const draw = () => {
    const q = $('#sc-q').value.toLowerCase();
    const os = $('#sc-os').value;
    const vis = scripts.filter((s) => (!q || `${s.name} ${s.description} ${s.category}`.toLowerCase().includes(q)) && (!os || (SHELL_OS[s.shell] || []).includes(os)));
    $('#sc-list').innerHTML = cats.map((cat) => {
      const rows = vis.filter((s) => s.category === cat);
      if (!rows.length) return '';
      return `<h3 style="margin-top:18px">${esc(cat)}</h3><div class="card flush"><div class="table-wrap"><table><tbody>
        ${rows.map((s) => `<tr class="clickable" data-href="#/scripts/${s.id}"><td style="width:34%"><strong>${esc(s.name)}</strong> <span class="obj-id">#${s.id}</span></td>
          <td><span class="os">${shellIcon(s.shell)}${esc(s.shell)}</span></td><td class="small muted">${esc(s.description)}</td><td class="small nowrap">${s.timeout}s</td></tr>`).join('')}
        </tbody></table></div></div>`;
    }).join('') || '<div class="card muted">No scripts match.</div>';
  };
  $('#sc-q').addEventListener('input', draw);
  $('#sc-os').addEventListener('change', draw);
  draw();
}

async function pageScriptEdit(view, id) {
  const isNew = id === 'new';
  const s = isNew ? { name: '', category: 'General', shell: 'powershell', timeout: 300, description: '', body: '', params: [], min_role: 'tech', needs_approval: false } : await api('GET', `/api/scripts/${id}`);
  const ro = !can('tech') || (!can('admin') && (s.min_role === 'admin' || s.needs_approval));
  const params = (s.params || []).map((p) => ({ ...p }));
  view.innerHTML = `<div class="page-head"><h1>${isNew ? 'New script' : esc(s.name)}</h1><div class="row">
      ${!isNew && can('tech') ? `<button class="btn" data-action="run-script-pick" data-id="${s.id}">Run on devices…</button><button class="btn danger" data-action="delete-script" data-id="${s.id}">Delete</button>` : ''}</div></div>
    <form class="card" id="sc-form"><fieldset ${ro ? 'disabled' : ''} style="border:0;padding:0;margin:0">
      <div class="form-grid">
        <div class="field"><label>Name</label><input name="name" type="text" value="${esc(s.name)}" required></div>
        <div class="field"><label>Category</label><input name="category" type="text" value="${esc(s.category)}"></div>
        <div class="field"><label>Shell</label><select name="shell">${Object.keys(SHELL_OS).map((sh) => `<option ${sh === s.shell ? 'selected' : ''}>${sh}</option>`).join('')}</select></div>
        <div class="field"><label>Timeout (seconds)</label><input name="timeout" type="number" min="5" max="86400" value="${s.timeout}"></div>
      </div>
      <div class="field"><label>Description</label><input name="description" type="text" value="${esc(s.description)}"></div>
      <div class="field"><label>Parameters <span class="small muted">— asked when the script runs; available as variables ($Name in PowerShell, $Name in bash/sh, Name in Python). Secret ones are masked in history and output.</span></label>
        <div id="sc-params"></div><button type="button" class="btn sm" id="sc-addp">+ Parameter</button></div>
      <div class="field"><label>Script</label><textarea name="body" class="code" spellcheck="false">${esc(s.body)}</textarea>
        <div class="small muted">Passwords from the password vault: <code>{{vault:Entry name}}</code> (or <code>.username</code>), filled in per device's client and masked in the output.</div></div>
      ${can('admin') ? `<div class="form-grid"><div class="field"><label>Who may run it</label><select name="min_role"><option value="tech" ${s.min_role !== 'admin' ? 'selected' : ''}>Technicians and admins</option><option value="admin" ${s.min_role === 'admin' ? 'selected' : ''}>Admins only</option></select></div>
        <div class="field"><label>Approval</label><select name="needs_approval"><option value="0" ${s.needs_approval ? '' : 'selected'}>Runs straight away</option><option value="1" ${s.needs_approval ? 'selected' : ''}>A technician's run waits for an admin's approval</option></select></div></div>` : ''}
      <div class="row"><button class="btn primary">${isNew ? 'Create' : 'Save'}</button><a class="btn" href="#/scripts">Back</a>
      <span class="small muted">Exit code 0 = success. Output is captured from stdout/stderr (max 1 MB each).</span></div>
    </fieldset></form>
    ${isNew ? '' : '<div class="card flush" style="margin-top:14px"><h2 style="padding:12px 14px 0">Version history</h2><div class="table-wrap"><table><thead><tr><th>Saved</th><th>By</th><th>Name</th><th></th></tr></thead><tbody id="sc-versions"><tr><td colspan="4" class="empty">Loading…</td></tr></tbody></table></div></div>'}`;
  const form = $('#sc-form');
  const drawParams = () => {
    $('#sc-params').innerHTML = params.map((p, i) => `<div class="row" style="margin-bottom:6px;flex-wrap:nowrap">
      <input data-pi="${i}" data-k="name" value="${esc(p.name)}" placeholder="Name (e.g. Domain)" style="max-width:170px">
      <input data-pi="${i}" data-k="label" value="${esc(p.label || '')}" placeholder="Label shown when running">
      <input data-pi="${i}" data-k="default" value="${esc(p.default || '')}" placeholder="Default" type="${p.secret ? 'password' : 'text'}" style="max-width:170px">
      <label class="check small"><input type="checkbox" data-pi="${i}" data-k="secret" ${p.secret ? 'checked' : ''}> secret</label>
      <label class="check small"><input type="checkbox" data-pi="${i}" data-k="required" ${p.required ? 'checked' : ''}> required</label>
      <button type="button" class="btn sm" data-pdel="${i}">×</button></div>`).join('') || '<div class="small muted">No parameters</div>';
  };
  drawParams();
  $('#sc-params').addEventListener('input', (e) => { const t = e.target.closest('[data-pi]'); if (t) params[Number(t.dataset.pi)][t.dataset.k] = t.type === 'checkbox' ? t.checked : t.value; if (t?.type === 'checkbox') drawParams(); });
  $('#sc-params').addEventListener('click', (e) => { const d = e.target.closest('[data-pdel]'); if (d) { params.splice(Number(d.dataset.pdel), 1); drawParams(); } });
  $('#sc-addp')?.addEventListener('click', () => { params.push({ name: '', label: '', default: '', secret: false }); drawParams(); });
  if (!isNew) api('GET', `/api/scripts/${id}/versions`).then((vs) => {
    $('#sc-versions').innerHTML = vs.map((v) => `<tr><td class="small">${fmtDate(v.saved_at)}</td><td class="small">${esc(v.saved_by || '')}</td><td>${esc(v.name)} <span class="small muted">(${esc(v.shell)})</span></td>
      <td class="right nowrap"><button class="btn sm" data-ver-view="${v.id}">View</button> ${ro ? '' : `<button class="btn sm" data-ver-restore="${v.id}">Restore</button>`}</td></tr>`).join('') || '<tr><td colspan="4" class="empty">No earlier versions (each save keeps the previous one)</td></tr>';
    $$('[data-ver-view]').forEach((b) => b.addEventListener('click', () => { const v = vs.find((x) => x.id === Number(b.dataset.verView)); openModal(`Version from ${fmtDate(v.saved_at)}`, `<pre class="out">${esc(v.body)}</pre>`, { wide: true }); }));
    $$('[data-ver-restore]').forEach((b) => b.addEventListener('click', () => {
      const v = vs.find((x) => x.id === Number(b.dataset.verRestore));
      form.body.value = v.body; form.name.value = v.name; form.shell.value = v.shell; params.splice(0, params.length, ...(v.params || [])); drawParams();
      toast('Earlier version loaded into the editor: Save to make it current (the current one is kept in the history)');
    }));
  }).catch(() => {});
  form.body.addEventListener('keydown', (e) => {
    if (e.key === 'Tab') { e.preventDefault(); const t = e.target; t.setRangeText('    ', t.selectionStart, t.selectionEnd, 'end'); }
  });
  form.addEventListener('submit', guard(async (e) => {
    e.preventDefault();
    const f = Object.fromEntries(new FormData(form));
    f.timeout = Number(f.timeout);
    f.params = params.filter((p) => p.name);
    f.needs_approval = f.needs_approval === '1';
    const saved = isNew ? await api('POST', '/api/scripts', f) : await api('PUT', `/api/scripts/${id}`, f);
    toast('Script saved');
    if (isNew) location.hash = `#/scripts/${saved.id}`; else router();
  }));
}

async function pickDevicesModal(title, onPick) {
  const agents = await api('GET', '/api/agents');
  const m = openModal(title, `<div class="toolbar"><input type="search" id="pk-q" placeholder="Filter devices…"><label class="check small"><input type="checkbox" id="pk-all"> all visible</label></div>
    <div style="max-height:380px;overflow:auto" id="pk-list"></div>`,
  { foot: '<button class="btn" data-action="close-modal">Cancel</button><button class="btn primary" id="pk-go">Continue</button>' });
  const sel = new Set();
  const draw = () => {
    const q = $('#pk-q', m).value.toLowerCase();
    $('#pk-list', m).innerHTML = agents.filter((a) => !q || `${a.hostname} ${a.client_name} ${a.os_name}`.toLowerCase().includes(q))
      .map((a) => `<label class="check" style="padding:5px 0"><input type="checkbox" value="${a.id}" ${sel.has(a.id) ? 'checked' : ''}>${statusDot(a)}${esc(a.hostname)} <span class="muted small">${esc(a.client_name || '')} · ${esc(a.platform)}</span></label>`).join('')
      || '<div class="muted">No devices</div>';
  };
  draw();
  $('#pk-q', m).addEventListener('input', draw);
  $('#pk-list', m).addEventListener('change', (e) => { e.target.checked ? sel.add(e.target.value) : sel.delete(e.target.value); });
  $('#pk-all', m).addEventListener('change', (e) => { $$('#pk-list input', m).forEach((cb) => { cb.checked = e.target.checked; e.target.checked ? sel.add(cb.value) : sel.delete(cb.value); }); });
  $('#pk-go', m).addEventListener('click', () => { if (!sel.size) return toast('Select at least one device', 'error'); onPick([...sel]); });
}

// ---------------- automation ----------------
const INTERVALS = [[15, 'Every 15 minutes'], [60, 'Hourly'], [360, 'Every 6 hours'], [720, 'Every 12 hours'], [1440, 'Daily'], [10080, 'Weekly'], [43200, 'Every 30 days']];
const fmtInterval = (m) => (INTERVALS.find((i) => i[0] === m)?.[1]) || `Every ${m} min`;

async function pageAutomation(view) {
  const [schedules, clients, agents, gi] = await Promise.all([api('GET', '/api/schedules'), api('GET', '/api/clients'), api('GET', '/api/agents'), api('GET', '/api/groups')]);
  state.autoRefs = { clients, agents, schedules, groups: gi.groups };
  const targetName = (s) => {
    if (s.target_type === 'all') return 'All devices';
    if (s.target_type === 'group') return `Group: ${gi.groups.find((g) => String(g.id) === String(s.target_id))?.name || '?'}`;
    if (s.target_type === 'platform') return `All ${s.target_id} devices`;
    if (s.target_type === 'client') return `Client: ${clients.find((c) => String(c.id) === s.target_id)?.name || '?'}`;
    return `Device: ${agents.find((a) => a.id === s.target_id)?.hostname || '?'}`;
  };
  view.innerHTML = `<div class="page-head"><h1>Automation</h1>${can('tech') ? '<button class="btn primary" data-action="edit-schedule">+ New scheduled task</button>' : ''}</div>
    <p class="muted small">Scheduled tasks run a library script on a recurring interval. Offline devices get the job queued and run it when they reconnect.</p>
    <div class="card flush"><div class="table-wrap"><table><thead><tr><th>Name</th><th>Script</th><th>Targets</th><th>Interval</th><th>Last run</th><th>Enabled</th><th></th></tr></thead><tbody>
    ${schedules.map((s) => `<tr><td><strong>${esc(s.name)}</strong></td><td>${esc(s.script_name)} <span class="muted small">(${s.shell})</span></td><td>${esc(targetName(s))}</td>
      <td>${fmtInterval(s.interval_minutes)}</td><td class="small">${s.last_run ? fmtAgo(s.last_run) : 'never'}</td><td>${s.enabled ? badge('on', 'ok') : badge('off')}</td>
      <td class="right nowrap">${can('tech') ? `<button class="btn sm" data-action="run-schedule" data-id="${s.id}">Run now</button> <button class="btn sm" data-action="edit-schedule" data-id="${s.id}">Edit</button> <button class="btn sm danger" data-action="delete-schedule" data-id="${s.id}">Delete</button>` : ''}</td></tr>`).join('')
      || '<tr><td colspan="7" class="empty">No scheduled tasks</td></tr>'}</tbody></table></div></div>`;
}

async function editScheduleModal(id) {
  const { clients, agents, schedules, groups = [] } = state.autoRefs;
  const scripts = await api('GET', '/api/scripts');
  const s = schedules.find((x) => String(x.id) === String(id)) || { name: '', script_id: scripts[0]?.id, target_type: 'all', target_id: '', interval_minutes: 1440, enabled: 1 };
  const m = openModal(id ? 'Edit scheduled task' : 'New scheduled task', `<form id="sch-form">
    <div class="field"><label>Name</label><input name="name" type="text" value="${esc(s.name)}" required></div>
    <div class="field"><label>Script</label><select name="script_id">${scripts.map((x) => `<option value="${x.id}" ${x.id === s.script_id ? 'selected' : ''}>[${esc(x.category)}] ${esc(x.name)} (${x.shell})</option>`).join('')}</select></div>
    <div class="form-grid">
      <div class="field"><label>Target</label><select name="target_type">
        <option value="all">All devices</option><option value="platform">Platform</option><option value="client">Client</option><option value="group">Device group</option><option value="agent">Single device</option></select></div>
      <div class="field"><label>&nbsp;</label><select name="target_id"></select></div></div>
    <div class="field"><label>Interval</label><select name="interval_minutes">${INTERVALS.map(([v, l]) => `<option value="${v}" ${v === s.interval_minutes ? 'selected' : ''}>${l}</option>`).join('')}
      ${INTERVALS.some((i) => i[0] === s.interval_minutes) ? '' : `<option value="${s.interval_minutes}" selected>Every ${s.interval_minutes} min</option>`}</select></div>
    <label class="check"><input type="checkbox" name="enabled" ${s.enabled ? 'checked' : ''}> Enabled</label></form>`,
  { foot: '<button class="btn" data-action="close-modal">Cancel</button><button class="btn primary" form="sch-form">Save</button>' });
  const form = $('#sch-form', m);
  form.target_type.value = s.target_type;
  const fillTargets = () => {
    const t = form.target_type.value;
    const opts = t === 'client' ? clients.map((c) => [c.id, c.name]) : t === 'agent' ? agents.map((a) => [a.id, a.hostname]) : t === 'group' ? groups.map((g) => [g.id, g.name])
      : t === 'platform' ? Object.entries(PLATFORM_NAME).filter(([k]) => k !== 'android') : [];
    form.target_id.innerHTML = opts.map(([v, l]) => `<option value="${esc(v)}" ${String(v) === String(s.target_id) ? 'selected' : ''}>${esc(l)}</option>`).join('');
    form.target_id.disabled = t === 'all';
  };
  fillTargets();
  form.target_type.addEventListener('change', fillTargets);
  form.addEventListener('submit', guard(async (e) => {
    e.preventDefault();
    const body = { name: form.name.value, script_id: Number(form.script_id.value), target_type: form.target_type.value, target_id: form.target_id.value, interval_minutes: Number(form.interval_minutes.value), enabled: form.enabled.checked };
    await api(id ? 'PUT' : 'POST', id ? `/api/schedules/${id}` : '/api/schedules', body);
    closeModal(); router();
  }));
}

// ---------------- jobs ----------------
async function pageJobs(view) {
  const draw = async () => {
    const [jobs, pending] = await Promise.all([api('GET', '/api/jobs?limit=300'), can('tech') ? api('GET', '/api/approvals') : []]);
    view.innerHTML = `<div class="page-head"><h1>Job history</h1><a class="btn sm" href="/api/export/jobs?days=30" title="Jobs of the last 30 days as a spreadsheet (CSV)">Export CSV</a></div>
      ${pending.length ? `<div class="card flush" style="margin-bottom:14px"><h2 style="padding:12px 14px 0">Waiting for approval (${pending.length})</h2><div class="table-wrap"><table><thead><tr><th>Job</th><th>Requested by</th><th>Devices</th><th></th></tr></thead><tbody>
        ${pending.map((p) => `<tr><td><strong>${esc(p.name)}</strong><details><summary class="small muted">script</summary><pre class="out" style="max-height:200px">${esc(p.body)}</pre></details></td><td class="small">${esc(p.created_by)}<div class="muted">${fmtAgo(p.created_at)}</div></td>
          <td class="small">${p.devices}: ${p.hosts.map(esc).join(', ')}${p.devices > p.hosts.length ? '…' : ''}</td>
          <td class="right nowrap">${can('admin') ? `<button class="btn sm primary" data-appr="${p.batch_id}" data-op="approve">Approve</button> <button class="btn sm danger" data-appr="${p.batch_id}" data-op="reject">Reject</button>` : '<span class="small muted">someone else approves</span>'}</td></tr>`).join('')}
        </tbody></table></div></div>` : ''}
      ${jobsTable(jobs, { showHost: true })}`;
    $$('[data-appr]').forEach((b) => b.addEventListener('click', guard(async () => {
      await api('POST', `/api/approvals/${b.dataset.appr}/${b.dataset.op}`); toast(b.dataset.op === 'approve' ? 'Approved: the jobs are running' : 'Rejected'); draw();
    })));
  };
  await draw();
  every(10000, draw);
}

async function pageBatch(view, batchId) {
  const draw = async () => {
    const jobs = await api('GET', `/api/jobs?batch=${encodeURIComponent(batchId)}`);
    const counts = jobs.reduce((m, j) => ({ ...m, [j.status]: (m[j.status] || 0) + 1 }), {});
    view.innerHTML = `<div class="page-head"><div><h1>${esc(jobs[0]?.name || 'Job results')}</h1>
      <div class="row small" style="margin-top:6px">${Object.entries(counts).map(([k, v]) => badge(`${v} ${k}`, k)).join(' ')}</div></div>
      <a class="btn" href="#/jobs">All jobs</a></div>${jobsTable(jobs, { showHost: true })}`;
    return jobs.some((j) => ['queued', 'running'].includes(j.status));
  };
  await draw();
  every(3000, draw);
}

// ---------------- alerts ----------------
async function pageAlerts(view) {
  view.innerHTML = `<div class="page-head"><h1>Alerts</h1><div class="row">
      <div class="seg">${[['active', 'Active'], ['mine', 'Assigned to me'], ['snoozed', 'Snoozed'], ['resolved', 'Resolved'], ['all', 'All']].map(([k, l]) => `<button class="btn sm" data-alst="${k}">${l}</button>`).join('')}</div>
      <a class="btn sm" href="/api/export/alerts?days=90" title="Alerts of the last 90 days as a spreadsheet (CSV)">Export CSV</a>
      ${can('admin') ? '<a class="btn sm" href="#/settings/email">Routing & email</a>' : ''}</div></div><div id="al-list"></div>`;
  let st = state.alertTab || 'active';
  const draw = async () => {
    $$('[data-alst]').forEach((b) => b.classList.toggle('primary', b.dataset.alst === st));
    $('#al-list').innerHTML = alertsTable(await api('GET', `/api/alerts?status=${st}`));
  };
  $$('[data-alst]').forEach((b) => b.addEventListener('click', guard(async () => { st = state.alertTab = b.dataset.alst; await draw(); })));
  await draw();
  every(20000, draw);
}

// ---------------- software ----------------
async function pageSoftware(view) {
  view.innerHTML = `<div class="page-head"><h1>Software inventory</h1></div>
    <div class="toolbar"><input type="search" id="fs-q" placeholder="Search software across all devices (e.g. chrome, openssl)…" style="max-width:420px"><span class="muted small" id="fs-count"></span></div>
    <div class="card flush"><div class="table-wrap"><table><thead><tr><th>Software</th><th>Version</th><th>Device</th><th>Client</th></tr></thead><tbody id="fs-body"><tr><td colspan="4" class="empty">Type to search</td></tr></tbody></table></div></div>`;
  let t;
  $('#fs-q').addEventListener('input', (e) => {
    clearTimeout(t);
    t = setTimeout(guard(async () => {
      const q = e.target.value.trim();
      if (q.length < 2) { $('#fs-body').innerHTML = '<tr><td colspan="4" class="empty">Type at least 2 characters</td></tr>'; return; }
      const rows = await api('GET', `/api/software?q=${encodeURIComponent(q)}`);
      $('#fs-count').textContent = `${rows.length}${rows.length === 1000 ? '+' : ''} results`;
      $('#fs-body').innerHTML = rows.map((r) => `<tr><td>${esc(r.name)}</td><td class="mono small">${esc(r.version)}</td><td><a href="#/devices/${r.agent_id}/software">${esc(r.hostname)}</a></td><td class="small">${esc(r.client_name || '—')}</td></tr>`).join('')
        || '<tr><td colspan="4" class="empty">No matches</td></tr>';
    }), 250);
  });
  $('#fs-q').focus();
}

/** Settings → Server address: which address each device's agent uses, and how moving them is going. */
async function agentAddresses(box) {
  if (!box) return;
  const r = await api('GET', '/api/settings/agent-addresses');
  if (!$('#agent-addr')) return; // left the page
  const total = r.groups.reduce((n, g) => n + g.devices.length, 0);
  if (!total) { box.innerHTML = ''; return; }
  const moved = r.groups.find((g) => g.current)?.devices.length || 0;
  const head = !r.target ? 'Addresses the devices use'
    : r.move_agents ? `${moved} of ${total} device${total === 1 ? '' : 's'} on <span class="mono">${esc(r.target)}</span>`
      : `${moved} of ${total} device${total === 1 ? '' : 's'} already use this address`;
  const devLine = (d) => `<a href="#/devices/${d.id}">${statusDot({ online: d.online })}${esc(d.hostname)}</a>${d.move_error ? `<div class="small" style="color:var(--warn)" title="${esc(fmtDate(d.move_at))}">Couldn't switch ${fmtAgo(d.move_at)}: ${esc(d.move_error)}</div>` : ''}`;
  box.innerHTML = `<h3>${head}</h3><div class="table-wrap"><table><thead><tr><th>Address</th><th class="right">Devices</th><th>Which</th></tr></thead><tbody>
    ${r.groups.map((g) => {
      const failed = g.devices.filter((d) => d.move_error).length;
      const label = g.origin ? `<span class="mono">${esc(g.origin)}</span>` : '<span class="muted">not reported yet</span>';
      const state = g.current ? badge('current', 'ok') : g.origin.startsWith('http://') ? badge('not encrypted', 'warn') : '';
      const status = !g.current && r.move_agents && r.target && g.origin ? (failed ? badge(`${failed} couldn't switch`, 'bad') : badge('moving', 'info')) : '';
      return `<tr><td class="nowrap">${label} ${state} ${status}</td><td class="right">${g.devices.length}</td>
        <td>${g.devices.length > 12 && g.current ? `<span class="small muted">${g.devices.slice(0, 12).map((d) => esc(d.hostname)).join(', ')} and ${g.devices.length - 12} more</span>`
          : `<div class="small" style="display:flex;flex-direction:column;gap:3px">${g.devices.map(devLine).join('')}</div>`}</td></tr>`;
    }).join('')}</tbody></table></div>
    <div class="small muted" style="margin-top:6px">Devices report their address when they next contact the server, usually within a minute. A device moves within a few minutes of being online, once it has no script running.</div>`;
}

// ---------------- settings ----------------
const SETTINGS_TABS = [['general', 'General'], ['email', 'Email & alerts'], ['security', 'Security & sign-in'], ['fields', 'Custom fields'], ['users', 'Users'], ['audit', 'Audit log'], ['account', 'My account']];
async function pageSettings(view, tab) {
  const admin = can('admin');
  tab = admin ? (SETTINGS_TABS.some(([k]) => k === tab) ? tab : 'general') : 'account';
  const hidden = isAdmin() ? [] : ['users', 'audit'];
  if (hidden.includes(tab)) tab = 'general';
  const tabs = admin ? `<nav class="tabs">${SETTINGS_TABS.filter(([k]) => !hidden.includes(k)).map(([k, l]) => `<a href="#/settings/${k}" class="${k === tab ? 'active' : ''}">${l}</a>`).join('')}</nav>` : '';
  view.innerHTML = `<div class="page-head"><h1>Settings</h1></div>${tabs}<div id="set-tab"></div>`;
  const el = $('#set-tab');
  if (tab === 'account') return settingsAccount(el);
  const cfg = await api('GET', '/api/settings');
  const s = cfg.settings;
  const num = (k, label, hint) => `<div class="field"><label>${label}</label><input name="${k}" type="number" min="0" value="${esc(s[k])}">${hint ? `<div class="small muted">${hint}</div>` : ''}</div>`;
  const txt = (k, label, hint, ph = '', type = 'text') => `<div class="field"><label>${label}</label><input name="${k}" type="${type}" value="${esc(s[k] ?? '')}" placeholder="${esc(ph)}" ${type === 'password' ? 'autocomplete="new-password"' : ''}>${hint ? `<div class="small muted">${hint}</div>` : ''}</div>`;
  const yesno = (k, label, yes, no, hint) => `<div class="field"><label>${label}</label><select name="${k}"><option value="1" ${Number(s[k]) ? 'selected' : ''}>${yes}</option><option value="0" ${Number(s[k]) ? '' : 'selected'}>${no}</option></select>${hint ? `<div class="small muted">${hint}</div>` : ''}</div>`;
  const saveForm = (id, after) => $(`#${id}`)?.addEventListener('submit', guard(async (e) => {
    e.preventDefault();
    await api('PUT', '/api/settings', Object.fromEntries(new FormData(e.target)));
    toast('Settings saved'); after?.();
  }));
  if (tab === 'email') return settingsEmail(el, s, { num, txt, yesno, saveForm });
  if (tab === 'security') return settingsSecurity(el, s, { num, txt, yesno, saveForm });
  if (tab === 'fields') return settingsFields(el, s);
  if (tab === 'users') return settingsUsers(el);
  if (tab === 'audit') return settingsAudit(el);
  el.innerHTML = `<div class="grid cols-2">
    ${admin ? `<form class="card" id="url-form" style="grid-column:1/-1"><h2>Server address</h2>
      <div class="field"><label>Address agents and installers use</label><input name="server_url" type="url" value="${esc(s.server_url || '')}" placeholder="${esc(location.origin)}">
        <div class="small muted">Set this to the address that works from anywhere (e.g. <span class="mono">https://rmm.yourdomain.com</span>) so download links and new installers use it,
        whichever address you opened the console from. Empty = the address in your browser.</div></div>
      <div class="field"><label>Devices installed with another address</label><select name="move_agents" style="width:auto">
        <option value="0" ${s.move_agents ? '' : 'selected'}>Leave them on the address they were installed with</option>
        <option value="1" ${s.move_agents ? 'selected' : ''}>Move them to this address</option></select>
        <div class="small muted">Use this when you switch to HTTPS or a new domain. Each device first checks that the new address reaches this server with a valid certificate, and only then switches.
          If it can't reach it, it stays on its old address and the reason is shown below. Android phones move once their HostPilot Agent app is updated to a build that includes this feature.
          Keep the old address working until every device has moved.</div></div>
      <div class="row"><button class="btn primary">Save address</button></div>
      <div id="agent-addr" style="margin-top:14px"></div></form>` : ''}
    ${admin ? `<form class="card" id="set-form" style="grid-column:1/-1"><h2>Monitoring & alerting</h2>
      <div class="form-grid">${num('cpu_threshold', 'CPU alert %', '3-check average; 0 disables')}${num('mem_threshold', 'Memory alert %')}${num('disk_threshold', 'Disk alert %')}${num('offline_minutes', 'Offline alert after (min)')}</div>
      <div class="form-grid">${num('checkin_seconds', 'Agent check-in (sec)')}${num('inventory_hours', 'Inventory refresh (hours)')}${num('update_scan_hours', 'OS update scan (hours)', '0 disables automatic scans')}${num('metric_retention_days', 'Keep metrics (days)')}${num('job_retention_days', 'Keep job output (days)')}${num('conn_retention_days', 'Keep connection log (days)')}</div>
      <div class="field"><label>Taskbar / tray icon (Windows and Linux desktops)</label><select name="tray_icon" style="width:auto">
        <option value="1" ${s.tray_icon ? 'selected' : ''}>Show the HostPilot status icon to logged-in users</option>
        <option value="0" ${s.tray_icon ? '' : 'selected'}>Hidden (removed from devices on their next check-in)</option></select></div>
      <div class="form-grid">
        <div class="field"><label>Services monitored on all Windows devices</label><input type="text" name="watch_services_windows" value="${esc(s.watch_services_windows)}" placeholder="e.g. Spooler, WinDefend"></div>
        <div class="field"><label>Services monitored on all Linux devices</label><input type="text" name="watch_services_linux" value="${esc(s.watch_services_linux)}" placeholder="e.g. sshd, cron"></div>
        <div class="field"><label>Services monitored on all Macs (launchd labels)</label><input type="text" name="watch_services_macos" value="${esc(s.watch_services_macos)}" placeholder="e.g. com.openssh.sshd"></div></div>
      <div class="small muted" style="margin:-6px 0 12px">Comma separated service names. A critical alert opens when one stops and resolves when it runs again.</div>
      <div class="form-grid">${num('role_scan_hours', 'Role detection (hours)', 'How often server roles are detected; 0 disables')}
        <div class="field"><label>Patch window time zone</label><input name="patch_timezone" type="text" value="${esc(s.patch_timezone)}" placeholder="${esc(Intl.DateTimeFormat().resolvedOptions().timeZone)}">
          <div class="small muted">IANA name, e.g. America/Chicago. Empty = the server's zone.</div></div></div>
      <div class="form-grid">${num('warranty_alert_days', 'Warranty alert (days before)', 'Alert this many days before a warranty ends; 0 disables')}
        <div class="field"><label>Tickets from critical alerts</label><select name="ticket_from_critical"><option value="0" ${s.ticket_from_critical ? '' : 'selected'}>No, only when asked</option><option value="1" ${s.ticket_from_critical ? 'selected' : ''}>Open a ticket for every critical alert</option></select></div>
        <div class="field"><label>End-user support portal</label><select name="portal_enabled"><option value="1" ${s.portal_enabled ? 'selected' : ''}>On (${esc(location.origin)}/portal)</option><option value="0" ${s.portal_enabled ? '' : 'selected'}>Off</option></select>
          <div class="small muted">Give contacts access on the Contacts page.</div></div></div>
      <div class="field"><label>Alert webhook URL</label><input name="webhook_url" type="url" value="${esc(s.webhook_url)}" placeholder="https://hooks.slack.com/… or Discord / Teams / ntfy webhook"></div>
      <div class="row"><button class="btn primary">Save settings</button><button type="button" class="btn" data-action="test-webhook">Send test</button></div>
      <p class="small muted">Current agent versions: Windows <span class="mono">${cfg.agent_versions.windows}</span>, Linux <span class="mono">${cfg.agent_versions.linux}</span>, macOS <span class="mono">${cfg.agent_versions.macos}</span>, pfSense/BusyBox <span class="mono">${cfg.agent_versions.busybox}</span>. Agents self-update when these change.</p></form>` : ''}
  </div>`;
  saveForm('set-form');
  if (admin) {
    const addrs = () => agentAddresses($('#agent-addr')).catch(() => {});
    saveForm('url-form', addrs);
    addrs();
    every(15000, addrs);
  }
}

// ---- Settings → My account: password, email, two-factor sign-in ----
async function settingsAccount(el) {
  const me = await api('GET', '/api/me');
  el.innerHTML = `<div class="grid cols-2">
    <form class="card" id="pw-form"><h2>Change my password</h2>
      <div class="field"><label>Current password</label><input name="current" type="password" autocomplete="current-password" required></div>
      <div class="field"><label>New password (min 10 chars)</label><input name="password" type="password" autocomplete="new-password" minlength="10" required></div>
      <button class="btn primary">Update password</button></form>
    <div class="card"><h2>Two-factor sign-in</h2>
      <p class="small">${me.totp_on ? `${badge('on', 'ok')} You enter a code from your authenticator app after your password.` : `${badge('off', 'warn')} Protect your account with a code from an authenticator app.`}</p>
      ${me.totp_on ? (me.require_2fa ? '<p class="small muted">Required on this server; an admin can reset it for you if you lose your phone.</p>' : '<button class="btn" id="tfa-off">Turn off</button>') : '<button class="btn primary" id="tfa-on">Set up</button>'}</div>
    <form class="card" id="me-form"><h2>Email</h2>
      <div class="field"><label>My email address</label><input name="email" type="email" value="${esc(me.email || '')}" placeholder="you@company.com">
        <div class="small muted">For alert routing, escalations, approval requests and single sign-on.</div></div>
      <button class="btn primary">Save</button></form>
    <div class="card"><h2>What I may do</h2><p class="small">Role: <strong>${esc(me.role)}</strong>${me.scope?.length ? ' · limited to some clients' : ''}</p>
      <ul class="small">${Object.entries(me.can || {}).map(([k, v]) => `<li>${v ? '✓' : '✗'} ${esc({ remote: 'Remote control', terminal: 'Terminal', files: 'File transfer', scripts: 'Run scripts and commands', policies: 'Change policies and monitors' }[k] || k)}</li>`).join('')}</ul></div>
  </div>`;
  $('#pw-form').addEventListener('submit', guard(async (e) => {
    e.preventDefault();
    const f = new FormData(e.target);
    await api('POST', '/api/me/password', { current: f.get('current'), password: f.get('password') });
    e.target.reset(); toast('Password updated');
  }));
  $('#me-form').addEventListener('submit', guard(async (e) => { e.preventDefault(); await api('PUT', '/api/me', { email: new FormData(e.target).get('email') }); toast('Saved'); }));
  $('#tfa-on')?.addEventListener('click', guard(async () => { await renderTwoFactorSetup(); router(); }));
  $('#tfa-off')?.addEventListener('click', guard(async () => {
    const ok = await formModal('Turn off two-factor sign-in', '<div class="field"><label>Your password</label><input name="password" type="password" autocomplete="current-password" required></div>',
      { okLabel: 'Turn off', danger: true, submit: (d) => api('POST', '/api/me/2fa/disable', { password: d.password }) });
    if (ok) { toast('Two-factor sign-in is off'); router(); }
  }));
}

// ---- Settings → Email & alerts: SMTP, who gets which alerts, escalation, weekly report ----
async function settingsEmail(el, s, { num, txt, yesno, saveForm }) {
  const [rules, clients, users] = await Promise.all([api('GET', '/api/notify-rules'), api('GET', '/api/clients'), api('GET', '/api/users')]);
  const clientName = (id) => clients.find((c) => c.id === id)?.name || `#${id}`;
  const desc = (r) => [r.match.clients?.length ? `clients: ${r.match.clients.map(clientName).join(', ')}` : '', r.match.sites?.length ? `sites: ${r.match.sites.join(', ')}` : '',
    r.match.tags?.length ? `tags: ${r.match.tags.join(', ')}` : '', r.match.severities?.length ? r.match.severities.join('/') : '', r.match.types ? `types: ${r.match.types}` : ''].filter(Boolean).join(' · ') || 'every alert';
  el.innerHTML = `<div class="grid cols-2">
    <form class="card" id="smtp-form"><h2>Email (SMTP)</h2>
      <div class="form-grid">${txt('smtp_host', 'SMTP server', '', 'smtp.office365.com')}${num('smtp_port', 'Port', '587 for STARTTLS, 465 for TLS')}
        <div class="field"><label>Security</label><select name="smtp_security">${[['starttls', 'STARTTLS (port 587)'], ['tls', 'TLS (port 465)'], ['none', 'None (internal relay only)']].map(([k, l]) => `<option value="${k}" ${s.smtp_security === k ? 'selected' : ''}>${l}</option>`).join('')}</select></div></div>
      <div class="form-grid">${txt('smtp_user', 'Username', 'Empty = no sign-in')}${txt('smtp_pass', 'Password', '', '', 'password')}${txt('smtp_from', 'From address', '', 'rmm@yourcompany.com')}</div>
      ${yesno('smtp_insecure', 'Certificate check', 'Skip it (self-signed relay)', 'Check the server certificate')}
      <div class="row"><button class="btn primary">Save</button><button type="button" class="btn" id="test-mail">Send test email</button></div></form>
    <form class="card" id="alertmail-form"><h2>Alert email, escalation & report</h2>
      ${txt('alert_email', 'Email every new alert to', 'Comma separated. Routing rules below can send specific alerts elsewhere.', 'helpdesk@yourcompany.com')}
      <div class="form-grid">${num('escalate_minutes', 'Escalate critical alerts after (min)', 'Not acknowledged in this time; 0 = off')}${txt('escalate_email', 'Escalate to', '', 'oncall@yourcompany.com')}</div>
      <div class="form-grid">${txt('report_email', 'Weekly report to', 'Fleet health, alerts, patching, failed jobs and stale devices; empty = off')}
        <div class="field"><label>Sent on</label><select name="report_day">${['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'].map((d, i) => `<option value="${i}" ${Number(s.report_day) === i ? 'selected' : ''}>${d}</option>`).join('')}</select></div>
        ${num('report_hour', 'At (hour, server time)')}</div>
      <div class="row"><button class="btn primary">Save</button><button type="button" class="btn" id="test-webhook-btn" data-action="test-webhook">Test default webhook</button></div></form>
    <div class="card flush" style="grid-column:1/-1"><div class="row" style="justify-content:space-between;padding:12px 14px 0"><h2 style="margin:0">Alert routing rules</h2><button class="btn sm primary" id="rule-new">+ Add rule</button></div>
      <p class="small muted" style="padding:0 14px">Checked top to bottom for every new alert: each matching rule emails, posts to its webhook, assigns or opens a ticket. "Stop" ends the list for that alert. The default webhook (General) and the alert email above always get everything. Recovery notices go to the same places.</p>
      <div class="table-wrap"><table><thead><tr><th>Rule</th><th>Matches</th><th>Then</th><th>Escalation</th><th></th></tr></thead><tbody>
      ${rules.map((r) => `<tr><td><strong>${esc(r.name)}</strong>${r.enabled ? '' : ` ${badge('off', 'muted')}`}</td><td class="small">${esc(desc(r))}</td>
        <td class="small">${[r.email ? `email ${esc(r.email)}` : '', r.webhook ? 'webhook' : '', r.assign_to ? `assign to ${esc(r.assign_to)}` : '', r.ticket ? 'open a ticket' : '', r.stop ? '<strong>stop</strong>' : ''].filter(Boolean).join(' · ') || '—'}</td>
        <td class="small">${r.escalate_minutes ? `after ${r.escalate_minutes} min → ${esc(r.escalate_email || r.email || '')}` : '—'}</td>
        <td class="right nowrap"><button class="btn sm" data-rule-edit="${r.id}">Edit</button> <button class="btn sm danger" data-rule-del="${r.id}">Delete</button></td></tr>`).join('') || '<tr><td colspan="5" class="empty">No rules: alerts go to the default webhook and alert email only</td></tr>'}
      </tbody></table></div></div></div>`;
  saveForm('smtp-form'); saveForm('alertmail-form');
  $('#test-mail').addEventListener('click', guard(async () => {
    const to = await formModal('Send a test email', '<div class="field"><label>To</label><input name="to" type="email" required></div>', { okLabel: 'Send', submit: (d) => api('POST', '/api/settings/test-email', { to: d.to }) });
    if (to) toast('Test email sent');
  }));
  const editRule = async (r = { match: {}, enabled: 1 }) => {
    const sev = r.match.severities || [];
    const ok = await formModal(r.id ? 'Edit routing rule' : 'New routing rule', `
      <div class="field"><label>Name</label><input name="name" value="${esc(r.name || '')}" required></div>
      <h3>When an alert…</h3>
      <div class="field"><label>is for these clients (none ticked = any)</label><div class="checkgrid">${clients.map((c) => `<label class="check"><input type="checkbox" name="clients" data-multi="1" value="${c.id}" ${r.match.clients?.includes(c.id) ? 'checked' : ''}> ${esc(c.name)}</label>`).join('')}</div></div>
      <div class="form-grid"><div class="field"><label>sites (comma separated)</label><input name="sites" value="${esc((r.match.sites || []).join(', '))}"></div>
        <div class="field"><label>device tags (any of)</label><input name="tags" value="${esc((r.match.tags || []).join(', '))}"></div></div>
      <div class="field"><label>severity</label><div class="row">${['critical', 'warning', 'info'].map((x) => `<label class="check"><input type="checkbox" name="severities" data-multi="1" value="${x}" ${sev.includes(x) ? 'checked' : ''}> ${x}</label>`).join('')}</div></div>
      <div class="field"><label>type (comma separated; * at the end matches the start)</label><input name="types" value="${esc(r.match.types || '')}" placeholder="offline, disk, monitor:*, service:*, patch-failed"></div>
      <h3>…then</h3>
      <div class="form-grid"><div class="field"><label>Email to</label><input name="email" value="${esc(r.email || '')}" placeholder="a@x.com, b@x.com"></div>
        <div class="field"><label>Post to webhook</label><input name="webhook" value="${esc(r.webhook || '')}" placeholder="https://…"></div></div>
      <div class="form-grid"><div class="field"><label>Assign to</label><select name="assign_to"><option value="">— nobody —</option>${users.map((u) => `<option ${u.username === r.assign_to ? 'selected' : ''}>${esc(u.username)}</option>`).join('')}</select></div>
        <div class="field"><label>Escalate if not acknowledged after (min, 0 = no)</label><input name="escalate_minutes" type="number" min="0" value="${r.escalate_minutes || 0}"></div>
        <div class="field"><label>Escalate to (empty = the email above)</label><input name="escalate_email" value="${esc(r.escalate_email || '')}"></div></div>
      <label class="check"><input type="checkbox" name="ticket" ${r.ticket ? 'checked' : ''}> Open a ticket</label>
      <label class="check"><input type="checkbox" name="stop" ${r.stop ? 'checked' : ''}> Stop: don't check the rules below for this alert</label>
      <label class="check"><input type="checkbox" name="enabled" ${r.enabled ? 'checked' : ''}> Enabled</label>`, {
      wide: true, submit: (d) => {
        const body = { name: d.name, enabled: d.enabled, email: d.email, webhook: d.webhook, assign_to: d.assign_to, ticket: d.ticket, stop: d.stop,
          escalate_minutes: Number(d.escalate_minutes) || 0, escalate_email: d.escalate_email,
          match: { clients: (d.clients || []).map(Number), sites: d.sites, tags: d.tags, severities: d.severities || [], types: d.types } };
        return r.id ? api('PUT', `/api/notify-rules/${r.id}`, body) : api('POST', '/api/notify-rules', body);
      },
    });
    if (ok) router();
  };
  $('#rule-new').addEventListener('click', guard(() => editRule()));
  $$('[data-rule-edit]').forEach((b) => b.addEventListener('click', guard(() => editRule(rules.find((r) => r.id === Number(b.dataset.ruleEdit))))));
  $$('[data-rule-del]').forEach((b) => b.addEventListener('click', guard(async () => {
    if (!await confirmDialog('Delete this routing rule?', { okLabel: 'Delete', danger: true })) return;
    await api('DELETE', `/api/notify-rules/${b.dataset.ruleDel}`); router();
  })));
}

// ---- Settings → Security & sign-in ----
function settingsSecurity(el, s, { num, txt, yesno, saveForm }) {
  el.innerHTML = `<div class="grid cols-2">
    <form class="card" id="sec-form"><h2>Security</h2>
      ${yesno('require_2fa', 'Two-factor sign-in', 'Required for every user', 'Optional (each user decides)', 'Users without it are asked to set it up at their next sign-in. Single-sign-on users get theirs from the identity provider.')}
      ${yesno('allow_remote', 'Remote control (screen)', 'Allowed', 'Turned off for everyone')}
      ${yesno('allow_terminal', 'Terminal / remote shell', 'Allowed', 'Turned off for everyone')}
      ${yesno('allow_files', 'File transfer & file browser', 'Allowed', 'Turned off for everyone')}
      <div class="form-grid">${num('approval_devices', 'Scripts on more than N devices need approval', 'The job waits until an admin or another tech approves it; 0 = off. Scripts can also always require approval.')}
        ${num('audit_retention_days', 'Keep the audit log (days)', 'At least 30')}</div>
      <button class="btn primary">Save</button></form>
    ${isAdmin() ? `<form class="card" id="sso-form"><h2>Single sign-on (OpenID Connect)</h2>
      <p class="small muted">Microsoft Entra ID, Google Workspace, Okta, Authentik, Keycloak… Register HostPilot as a web app with redirect URI <code>${esc(location.origin)}/sso/callback</code>.</p>
      ${txt('oidc_issuer', 'Issuer URL', 'e.g. https://login.microsoftonline.com/&lt;tenant id&gt;/v2.0', 'https://…')}
      <div class="form-grid">${txt('oidc_client_id', 'Client ID')}${txt('oidc_client_secret', 'Client secret', '', '', 'password')}</div>
      <div class="form-grid">${txt('oidc_label', 'Button text', '', 'Sign in with Microsoft')}
        ${yesno('oidc_auto_create', 'Unknown people', 'Create an account for them', 'Refuse (an admin adds their email to a user first)')}
        <div class="field"><label>Role for new accounts</label><select name="oidc_default_role">${['viewer', 'tech', 'admin'].map((r) => `<option ${s.oidc_default_role === r ? 'selected' : ''}>${r}</option>`).join('')}</select></div></div>
      <button class="btn primary">Save</button></form>` : ''}</div>`;
  saveForm('sec-form'); saveForm('sso-form');
}

// ---- Settings → Custom fields ----
function settingsFields(el, s) {
  let defs = []; try { defs = JSON.parse(s.custom_fields || '[]'); } catch { defs = []; }
  const draw = () => {
    el.innerHTML = `<div class="card"><h2>Custom fields</h2><p class="small muted">Extra fields on every device (for example asset tag, cost centre, location, contract). Edit them on a device's Settings tab; use them in device groups, the device list and the CSV export.</p>
      <table><thead><tr><th>Label</th><th>Key</th><th></th></tr></thead><tbody>${defs.map((f, i) => `<tr><td><input data-cf="${i}" data-k="label" value="${esc(f.label)}"></td><td class="mono small">${esc(f.key || '(from label)')}</td>
        <td class="right"><button class="btn sm danger" data-cf-del="${i}">Remove</button></td></tr>`).join('') || '<tr><td colspan="3" class="empty">No custom fields yet</td></tr>'}</tbody></table>
      <div class="row" style="margin-top:10px"><input id="cf-new" placeholder="New field, e.g. Asset tag" style="max-width:280px"><button class="btn" id="cf-add">Add</button><span class="grow"></span><button class="btn primary" id="cf-save">Save</button></div></div>`;
    $$('[data-cf]').forEach((i) => i.addEventListener('input', () => { defs[Number(i.dataset.cf)].label = i.value; }));
    $$('[data-cf-del]').forEach((b) => b.addEventListener('click', () => { defs.splice(Number(b.dataset.cfDel), 1); draw(); }));
    $('#cf-add').addEventListener('click', () => { const v = $('#cf-new').value.trim(); if (v) { defs.push({ label: v, key: v.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '').replace(/^[^a-z]+/, '') || 'field' }); draw(); } });
    $('#cf-save').addEventListener('click', guard(async () => { const r = await api('PUT', '/api/settings', { custom_fields: JSON.stringify(defs) }); defs = JSON.parse(r.custom_fields || '[]'); toast('Custom fields saved'); draw(); }));
  };
  draw();
}

// ---- Settings → Users: roles, customer scope, per-action permissions, 2FA, disable ----
async function settingsUsers(el) {
  const [users, clients, PERM, devices] = await Promise.all([api('GET', '/api/users'), api('GET', '/api/clients'), api('GET', '/api/permissions'), api('GET', '/api/agents')]);
  const cname = (id) => clients.find((c) => c.id === id)?.name || `#${id}`;
  const sees = (u) => {
    if (u.role === 'admin' || (u.role !== 'tech' && !u.scope?.length && !u.devices?.length)) return 'everything';
    const devs = (u.devices || []).map((id) => devices.find((d) => d.id === id)).filter(Boolean);
    return [...(u.role === 'tech' ? ['devices they added'] : []), ...(u.scope || []).map((id) => esc(cname(id))),
      ...(devs.length > 3 ? [`${devs.length} devices`] : devs.map((d) => `<span class="mono">${esc(d.hostname)}</span>`))].join(', ') || 'nothing';
  };
  el.innerHTML = `<div class="card flush"><div class="row" style="justify-content:space-between;padding:12px 14px 0"><h2 style="margin:0">Users</h2><button class="btn sm primary" id="user-new">+ Add user</button></div>
    <div class="table-wrap"><table><thead><tr><th>User</th><th>Role</th><th>Sees</th><th>Restrictions</th><th>2FA</th><th>Last sign-in</th><th></th></tr></thead><tbody>
    ${users.map((u) => `<tr class="${u.disabled ? 'muted' : ''}"><td><strong>${esc(u.username)}</strong>${u.disabled ? ` ${badge('disabled', 'bad')}` : ''}${u.sso ? ` ${badge('SSO', 'info')}` : ''}<div class="small muted">${esc(u.email || '')}</div></td>
      <td>${esc(u.role)}</td><td class="small">${sees(u)}</td>
      <td class="small">${u.role === 'viewer' ? 'read-only' : u.role === 'admin' ? '—' : Object.keys(u.perms || {}).map((k) => `no ${esc(k)}`).join(', ') || '—'}</td>
      <td>${u.totp_on ? badge('on', 'ok') : badge('off', 'muted')}</td><td class="small">${u.last_login ? fmtAgo(u.last_login) : 'never'}</td>
      <td class="right nowrap"><button class="btn sm" data-user-edit="${u.id}">Edit</button></td></tr>`).join('')}
    </tbody></table></div></div>`;
  const edit = async (u) => {
    const isNew = !u;
    u = u || { role: 'tech', scope: [], devices: [], perms: {} };
    // devices grouped by client, for picking single devices
    const groups = [...clients.map((c) => [c.id, c.name]), [null, 'No client']]
      .map(([id, name]) => [id, name, devices.filter((d) => (d.client_id ?? null) === id)]).filter(([, , list]) => list.length);
    const picked = new Set(u.devices || []);
    const pending = formModal(isNew ? 'Add user' : `User ${u.username}`, `
      <div class="form-grid">${isNew ? '<div class="field"><label>Username</label><input name="username" required></div><div class="field"><label>Password (min 10)</label><input name="password" type="password" minlength="10" autocomplete="new-password" required></div>' : ''}
        <div class="field"><label>Email</label><input name="email" type="email" value="${esc(u.email || '')}"></div>
        <div class="field"><label>Role</label><select name="role">${[['viewer', 'viewer: sees, changes nothing'], ['tech', 'tech: everything except users; sees the devices they added'], ['admin', 'admin: everything']].map(([k, l]) => `<option value="${k}" ${u.role === k ? 'selected' : ''}>${l}</option>`).join('')}</select></div></div>
      <p class="small muted" style="margin:4px 0 8px">What this user sees: the devices of the clients ticked below, plus the single devices ticked under them. Techs also always see the devices they added (installed with their own install token), and nothing ticked means only those. For viewers, nothing ticked = everything. Admins always see everything.</p>
      <div class="field"><label>Whole clients <span class="muted">(all their devices, tickets and contacts, now and later)</span></label><div class="checkgrid">${clients.map((c) => `<label class="check"><input type="checkbox" name="scope" data-multi="1" value="${c.id}" ${u.scope?.includes(c.id) ? 'checked' : ''}> ${esc(c.name)}</label>`).join('') || '<span class="small muted">No clients yet</span>'}</div></div>
      <div class="field"><label>Single devices <span class="muted">(<span id="ud-count">${picked.size}</span> ticked; their tickets too)</span></label>
        <input type="search" id="ud-q" placeholder="Filter devices by name, client or OS…" style="margin-bottom:6px">
        <div id="ud-list" style="max-height:260px;overflow:auto;border:1px solid var(--border);border-radius:6px;padding:4px 10px">${groups.map(([cid, name, list]) => `<div class="ud-group" data-client="${cid ?? ''}">
          <div class="small muted" style="margin:6px 0 2px;font-weight:600">${esc(name)} <span class="ud-covered" hidden>· all included (whole client ticked)</span></div>
          ${list.map((d) => `<label class="check ud-dev" data-text="${esc(`${d.hostname} ${name} ${d.os_name || ''} ${d.platform}`.toLowerCase())}"><input type="checkbox" name="devices" data-multi="1" value="${d.id}" ${picked.has(d.id) ? 'checked' : ''}> ${statusDot(d)}${esc(d.hostname)} <span class="small muted">${esc(d.os_name || d.platform || '')}</span></label>`).join('')}</div>`).join('') || '<span class="small muted">No devices yet</span>'}</div></div>
      <div class="field"><label>Tech may (untick to take away)</label>${Object.entries(PERM).map(([k, l]) => `<label class="check"><input type="checkbox" name="perm_${k}" ${u.perms?.[k] === false ? '' : 'checked'}> ${esc(l)}</label>`).join('')}</div>
      ${isNew ? '' : `<div class="row" style="flex-wrap:wrap;gap:6px;margin-top:8px">
        <button type="button" class="btn sm" data-uact="password">Reset password</button>
        ${u.totp_on ? '<button type="button" class="btn sm" data-uact="reset_2fa">Reset 2FA</button>' : ''}
        <button type="button" class="btn sm" data-uact="sign_out">Sign out everywhere</button>
        ${u.id !== state.user.id ? `<button type="button" class="btn sm ${u.disabled ? '' : 'danger'}" data-uact="${u.disabled ? 'enable' : 'disable'}">${u.disabled ? 'Enable account' : 'Disable account'}</button>
        <button type="button" class="btn sm danger" data-uact="delete">Delete</button>` : ''}</div>`}`, {
      wide: true, okLabel: isNew ? 'Add user' : 'Save', submit: (d) => {
        const perms = Object.fromEntries(Object.keys(PERM).map((k) => [k, !!d[`perm_${k}`]]));
        const body = { email: d.email, role: d.role, scope: (d.scope || []).map(Number), devices: d.devices || [], perms };
        return isNew ? api('POST', '/api/users', { ...body, username: d.username, password: d.password }) : api('PUT', `/api/users/${u.id}`, body);
      },
    });
    // device picker: filter, count, and show which clients already include all their devices
    const dlg = $('#modal-root .modal');
    const syncPicker = () => {
      if (!dlg) return;
      const whole = new Set($$('input[name="scope"]:checked', dlg).map((x) => x.value));
      $$('.ud-group', dlg).forEach((g) => {
        const on = whole.has(g.dataset.client);
        g.querySelector('.ud-covered').hidden = !on;
        g.style.opacity = on ? '0.55' : '';
      });
      const n = $$('input[name="devices"]:checked', dlg).length;
      if ($('#ud-count', dlg)) $('#ud-count', dlg).textContent = n;
    };
    dlg?.addEventListener('change', syncPicker);
    $('#ud-q', dlg)?.addEventListener('input', (e) => {
      const q = e.target.value.trim().toLowerCase();
      $$('.ud-group', dlg).forEach((g) => {
        let any = false;
        $$('.ud-dev', g).forEach((l) => { const show = !q || l.dataset.text.includes(q); l.style.display = show ? '' : 'none'; any = any || show; });
        g.style.display = any ? '' : 'none';
      });
    });
    syncPicker();
    // account actions inside the dialog (this dialog only)
    $('#modal-root .modal')?.addEventListener('click', guard(async (e) => {
      const act = e.target.closest('[data-uact]')?.dataset.uact;
      if (!act) return;
      if (act === 'password') { closeModal(); return ACTIONS['reset-pw']({ dataset: { id: u.id, name: u.username } }); }
      if (act === 'delete') { closeModal(); if (!await confirmDialog(`Delete user ${u.username}? Use "Disable" instead to keep their history readable.`, { okLabel: 'Delete', danger: true })) return; await api('DELETE', `/api/users/${u.id}`); router(); return; }
      const body = { reset_2fa: { reset_2fa: true }, sign_out: { sign_out: true }, disable: { disabled: true }, enable: { disabled: false } }[act];
      await api('PUT', `/api/users/${u.id}`, body);
      closeModal(); toast({ reset_2fa: 'Two-factor sign-in reset: they set it up again at their next sign-in', sign_out: 'Signed out of every session', disable: 'Account disabled and signed out', enable: 'Account enabled' }[act]); router();
    }));
    const r = await pending;
    if (r) { toast(isNew ? 'User added' : 'User saved'); router(); }
  };
  $('#user-new').addEventListener('click', guard(() => edit()));
  $$('[data-user-edit]').forEach((b) => b.addEventListener('click', guard(() => edit(users.find((x) => x.id === Number(b.dataset.userEdit))))));
}

// ---- Settings → Audit log: filter, export ----
async function settingsAudit(el) {
  let q = '', days = '30';
  el.innerHTML = `<div class="toolbar"><input type="search" id="au-q" placeholder="Filter: user, action (e.g. remote., login, job.), detail…">
      <select id="au-days" style="width:auto"><option value="1">Last day</option><option value="7">Last 7 days</option><option value="30" selected>Last 30 days</option><option value="365">Last year</option><option value="0">Everything kept</option></select>
      <span class="grow"></span><a class="btn sm" id="au-csv" href="#">Export CSV</a></div>
    <div class="card flush"><div class="table-wrap" style="max-height:70vh"><table><thead><tr><th>When</th><th>User</th><th>Action</th><th>Detail</th></tr></thead><tbody id="au-body"></tbody></table></div></div>
    <p class="small muted">Sign-ins (and failed ones), remote and terminal sessions, scripts and commands, bulk actions, approvals, policy, monitor, setting and permission changes. Kept as set under Security.</p>`;
  const qs = () => new URLSearchParams({ q, days }).toString();
  const load = async () => {
    const rows = await api('GET', `/api/audit?${qs()}`);
    $('#au-body').innerHTML = rows.map((r) => `<tr><td class="small nowrap">${fmtDate(r.ts)}</td><td>${esc(r.username)}</td><td class="mono small">${esc(r.action)}</td><td class="small">${esc(r.detail)}</td></tr>`).join('')
      || '<tr><td colspan="4" class="empty">Nothing matches</td></tr>';
    $('#au-csv').href = `/api/audit?${qs()}&format=csv`;
  };
  let t = null;
  $('#au-q').addEventListener('input', (e) => { q = e.target.value.trim(); clearTimeout(t); t = setTimeout(guard(load), 300); });
  $('#au-days').addEventListener('change', guard(async (e) => { days = e.target.value; await load(); }));
  $('#au-csv').addEventListener('click', (e) => { e.preventDefault(); location.href = $('#au-csv').href; });
  await load();
}

async function bulkSoftwareModal(ids) {
  const agents = (await api('GET', '/api/agents')).filter((a) => ids.includes(a.id));
  const hasWin = agents.some((a) => a.platform === 'windows');
  const hasLin = agents.some((a) => a.platform === 'linux');
  const m = openModal(`Install software on ${agents.length} device(s)`, `<form id="bs-form">
    ${hasWin ? '<div class="field"><label>Windows: winget ID</label><input type="text" name="win" placeholder="e.g. Google.Chrome, 7zip.7zip, VideoLAN.VLC"><div class="small muted">Find IDs with "Install software…" on a device, or at winget.run</div></div>' : ''}
    ${hasLin ? '<div class="field"><label>Linux: package name</label><input type="text" name="lin" placeholder="e.g. htop"></div>' : ''}</form>`,
  { foot: '<button class="btn" data-action="close-modal">Cancel</button><button class="btn primary" form="bs-form">Install</button>' });
  $('#bs-form', m).addEventListener('submit', guard(async (e) => {
    e.preventDefault();
    const f = e.target.elements;
    const jobs = [];
    const win = f.namedItem('win')?.value.trim();
    const lin = f.namedItem('lin')?.value.trim();
    if (win) jobs.push(api('POST', '/api/tasks', { agent_ids: agents.filter((a) => a.platform === 'windows').map((a) => a.id), task: 'software.install', args: { id: win } }));
    if (lin) jobs.push(api('POST', '/api/tasks', { agent_ids: agents.filter((a) => a.platform === 'linux').map((a) => a.id), task: 'software.install', args: { id: lin } }));
    if (!jobs.length) { toast('Enter a package', 'error'); return; }
    const res = await Promise.all(jobs);
    closeModal();
    toast(`Installing on ${res.reduce((n, r) => n + r.created, 0)} device(s)`);
    location.hash = `#/jobs/batch/${res[0].batch_id}`;
  }));
}

// ---------------- global click actions ----------------
const ACTIONS = {
  'close-modal': () => closeModal(),
  'modal-backdrop': (el, e) => { if (e.target === el) closeModal(); },
  'toggle-menu': () => $('#sidebar').classList.toggle('open'),
  logout: async () => {
    try { window.HostPilotApp?.signedOut(); } catch { /* older app */ }
    await api('POST', '/api/logout'); state.user = null; renderSignedOut();
  },
  'app-settings': () => { try { window.HostPilotApp?.openSettings(); } catch { /* older app */ } },
  copy: (el) => copyText(el.dataset.text),
  'run-selected': () => openRunModal([...state.selected]),
  'run-on': (el) => openRunModal(el.dataset.ids.split(',')),
  'run-script-pick': (el) => pickDevicesModal('Select devices', (ids) => {
    closeModal();
    api('POST', '/api/jobs', { agent_ids: ids, script_id: Number(el.dataset.id) }).then((r) => {
      toast(`Queued on ${r.created} device(s)${r.skipped.length ? `, skipped ${r.skipped.length} incompatible` : ''}`);
      if (r.created) location.hash = `#/jobs/batch/${r.batch_id}`;
    }).catch((e) => toast(e.message, 'error'));
  }),
  wake: async (el) => {
    el.disabled = true;
    try {
      const r = await api('POST', el.dataset.net ? `/api/net-devices/${el.dataset.net}/wake` : `/api/agents/${el.dataset.id}/wake`);
      toast(r.relay
        ? `Wake-up sent via ${r.relay.hostname} (${r.subnet}). A machine that supports Wake-on-LAN usually starts within a minute.`
        : `No online HostPilot device on ${r.subnet} to send it from, so only the server sent it. That only works when the server is on that network.`,
      r.relay ? 'ok' : 'error');
    } finally { el.disabled = false; }
  },
  'open-drive': (el) => {
    if (!state.files) state.files = new Map();
    state.files.set(el.dataset.id, { path: el.dataset.path });
    location.hash = `#/devices/${el.dataset.id}/files`;
  },
  'update-agent': async (el) => {
    const r = await api('POST', `/api/agents/${el.dataset.id}/update-agent`);
    toast('Agent update queued. The device restarts its agent and reconnects within a minute.');
    if (r.jobs?.[0]) openJobModal(r.jobs[0].id);
  },
  'refresh-inv': async (el) => { await api('POST', `/api/agents/${el.dataset.id}/inventory`); toast('Inventory refresh requested'); },
  'cancel-job': async (el) => { await api('POST', `/api/jobs/${el.dataset.id}/cancel`); toast('Job cancelled'); },
  alert: async (el) => { await api('POST', `/api/alerts/${el.dataset.id}/${el.dataset.op}`); updateAlertBadge(); router(); },
  'alert-more': async (el) => {
    const users = await api('GET', '/api/users');
    const act = async (op, body, msg) => { await api('POST', `/api/alerts/${el.dataset.id}/${op}`, body); toast(msg); updateAlertBadge(); router(); };
    popMenu(el, [
      { label: 'Assign to me', icon: '👤', run: () => act('assign', { username: state.user.username }, 'Assigned to you') },
      ...users.filter((u) => u.username !== state.user.username && u.role !== 'viewer').slice(0, 12).map((u) => ({ label: `Assign to ${u.username}`, run: () => act('assign', { username: u.username }, `Assigned to ${u.username}`) })),
      { label: 'Unassign', run: () => act('assign', { username: '' }, 'Unassigned') }, '-',
      ...[[60, '1 hour'], [240, '4 hours'], [1440, '1 day'], [10080, '1 week']].map(([m, l]) => ({ label: `Snooze ${l}`, icon: '💤', run: () => act('snooze', { minutes: m }, `Snoozed for ${l}`) })),
      { label: 'Wake up (unsnooze)', run: () => act('snooze', { minutes: 0 }, 'Back in the active list') },
    ]);
  },
  'uninstall-agent': async (el) => {
    if (!await confirmDialog('Uninstall the agent from this host? It will stop reporting once it processes the request.', { okLabel: 'Uninstall', danger: true })) return;
    await api('DELETE', `/api/agents/${el.dataset.id}?uninstall=1`); toast('Uninstall queued');
  },
  'delete-agent-here': async (el) => {
    if (!await confirmDialog(`Remove the record of ${el.dataset.name} and its history? If its agent is still installed it is locked out.`, { okLabel: 'Remove', danger: true })) return;
    await api('DELETE', `/api/agents/${el.dataset.id}`); toast('Removed'); router();
  },
  'delete-agent': async (el) => {
    if (!await confirmDialog('Remove this device and all its history? If the agent is still installed it will be locked out (use Uninstall first).', { okLabel: 'Remove', danger: true })) return;
    await api('DELETE', `/api/agents/${el.dataset.id}`); location.hash = '#/devices';
  },
  'new-client': () => newClientModal(),
  'edit-client': () => editClientModal(),
  'delete-client': async (el) => {
    if (!await confirmDialog('Delete this client? Its devices stay but become unassigned, and its enrollment tokens are revoked.', { okLabel: 'Delete', danger: true })) return;
    await api('DELETE', `/api/clients/${el.dataset.id}`); location.hash = '#/clients';
  },
  'new-token': async (el) => { await api('POST', `/api/clients/${el.dataset.id}/tokens`, { expires_days: Number($('#tok-days').value) }); router(); },
  'revoke-token': async (el) => {
    if (!await confirmDialog('Revoke this enrollment token? Already-installed agents are not affected.', { okLabel: 'Revoke', danger: true })) return;
    await api('DELETE', `/api/tokens/${el.dataset.token}`); router();
  },
  'delete-script': async (el) => {
    if (!await confirmDialog('Delete this script? Scheduled tasks using it are deleted too.', { okLabel: 'Delete', danger: true })) return;
    await api('DELETE', `/api/scripts/${el.dataset.id}`); location.hash = '#/scripts';
  },
  'edit-schedule': (el) => editScheduleModal(el.dataset.id),
  'run-schedule': async (el) => { await api('POST', `/api/schedules/${el.dataset.id}/run`); toast('Will run within 30 seconds'); },
  'delete-schedule': async (el) => {
    if (!await confirmDialog('Delete this scheduled task?', { okLabel: 'Delete', danger: true })) return;
    await api('DELETE', `/api/schedules/${el.dataset.id}`); router();
  },
  'test-webhook': async () => { await api('POST', '/api/settings/test-webhook'); toast('Test notification sent'); },
  'reset-pw': (el) => {
    const m = openModal(`Reset password for ${el.dataset.name}`, '<form id="rp-form"><div class="field"><label>New password (min 10 chars)</label><input name="password" type="password" minlength="10" autocomplete="new-password" required></div></form>',
      { foot: '<button class="btn" data-action="close-modal">Cancel</button><button class="btn primary" form="rp-form">Reset</button>' });
    $('#rp-form', m).addEventListener('submit', guard(async (e) => {
      e.preventDefault();
      await api('PUT', `/api/users/${el.dataset.id}`, { password: new FormData(e.target).get('password') });
      closeModal(); toast('Password reset; their sessions were signed out');
    }));
  },
  'delete-user': async (el) => {
    if (!await confirmDialog(`Delete user ${el.dataset.name}?`, { okLabel: 'Delete', danger: true })) return;
    await api('DELETE', `/api/users/${el.dataset.id}`); router();
  },
};

document.addEventListener('click', (e) => {
  const act = e.target.closest('[data-action]');
  if (act && ACTIONS[act.dataset.action]) {
    if (act.tagName === 'A' || act.tagName === 'BUTTON') e.preventDefault();
    guard(ACTIONS[act.dataset.action])(act, e);
    return;
  }
  if (e.target.closest('[data-stop], a, button, input, select, textarea, label')) return;
  const job = e.target.closest('[data-job]');
  if (job) { guard(openJobModal)(job.dataset.job); return; }
  const row = e.target.closest('[data-href]');
  if (row) location.hash = row.dataset.href;
});

// Dashboard tiles can preset a device filter
document.addEventListener('click', (e) => {
  const p = e.target.closest('[data-preset]');
  if (p) state.devFilter.status = p.dataset.preset;
}, true);

document.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeModal(); });
window.addEventListener('hashchange', () => { $('#sidebar')?.classList.remove('open'); router(); });

// Phones: tables become stacked cards (see table.rtable in styles.css). Label every cell with its column
// header, so any table rendered anywhere in the app works without per-table markup.
function labelTables(root) {
  for (const table of root.querySelectorAll('table')) {
    const ths = table.tHead ? [...table.tHead.rows[0]?.cells || []] : [];
    if (!ths.length) continue;
    table.classList.add('rtable');
    const names = ths.map((th) => th.textContent.trim());
    for (const tr of table.tBodies[0]?.rows || []) {
      let col = 0;
      for (const td of tr.cells) {
        if (!td.hasAttribute('data-label') && !td.classList.contains('empty')) td.setAttribute('data-label', names[col] || '');
        col += td.colSpan || 1;
      }
    }
  }
}
let labelQueued = false;
new MutationObserver(() => {
  if (labelQueued) return;
  labelQueued = true;
  requestAnimationFrame(() => { labelQueued = false; labelTables(document.body); });
}).observe(document.body, { childList: true, subtree: true });

// ---------------- small dropdown menus ----------------
function popMenu(anchor, items) {
  if (APP_MODE) return actionSheet(null, items); // phones: the same menu as a bottom sheet
  document.querySelector('.popmenu')?.remove();
  const menu = document.createElement('div');
  menu.className = 'popmenu';
  menu.setAttribute('role', 'menu');
  menu.innerHTML = items.map((it, i) => (it === '-' ? '<div class="sep"></div>'
    : it.html ? `<div class="pm-html">${it.html}</div>`
    : `<button type="button" role="menuitem" data-i="${i}" class="${it.danger ? 'danger' : ''}">${it.icon ? `<span class="pm-ic">${it.icon}</span>` : ''}${esc(it.label)}${it.hint ? `<span class="small muted">${esc(it.hint)}</span>` : ''}</button>`)).join('');
  document.body.append(menu);
  const r = anchor.getBoundingClientRect();
  const w = Math.min(menu.offsetWidth || 260, window.innerWidth - 16);
  menu.style.top = `${r.bottom + 6 + window.scrollY}px`;
  menu.style.left = `${Math.max(8, Math.min(r.right - w, window.innerWidth - w - 8))}px`;
  const close = () => { menu.remove(); document.removeEventListener('mousedown', outside, true); document.removeEventListener('keydown', onKey, true); };
  const outside = (e) => { if (!menu.contains(e.target) && e.target !== anchor && !anchor.contains(e.target)) close(); };
  const onKey = (e) => { if (e.key === 'Escape') close(); };
  setTimeout(() => { document.addEventListener('mousedown', outside, true); document.addEventListener('keydown', onKey, true); });
  menu.addEventListener('click', (e) => {
    const b = e.target.closest('button[data-i]');
    if (!b) return;
    close();
    const it = items[Number(b.dataset.i)];
    if (it.href) location.hash = it.href;
    else guard(it.run)();
  });
  menu.querySelector('button')?.focus();
  return menu;
}

// ---------------- favorites ----------------
const favHref = () => (location.hash || '#/').replace(/^#?\/?$/, '#/');
function renderFavs() {
  const box = $('#nav-fav');
  if (!box) return;
  const favs = state.prefs.favorites || [];
  box.innerHTML = favs.length ? `<div class="nav-title">★ Favorites</div><nav class="nav fav">${favs.map((f) => `<a href="${esc(f.href)}">${esc(f.label)}</a>`).join('')}</nav><div class="sep"></div>` : '';
}
function syncFavStar() {
  const b = $('#fav-star');
  if (!b) return;
  const on = (state.prefs.favorites || []).some((f) => f.href === favHref());
  b.textContent = on ? '★' : '☆';
  b.classList.toggle('on', on);
  b.title = on ? 'Remove from Favorites' : 'Add this page to Favorites';
}

// ---------------- notification bell (your commands / scripts finishing) ----------------
let bellTimer = null, bellItems = [], bellToastAfter = Date.now();
const bellKey = () => `hp-bell-${state.user?.username || ''}`;
const bellSeen = () => { try { return Number(localStorage.getItem(bellKey())) || 0; } catch { return 0; } };
function drawBellBadge() {
  const n = bellItems.filter((j) => j.finished_at > bellSeen()).length;
  const b = $('#bell-n');
  if (b) { b.textContent = n > 9 ? '9+' : n; b.classList.toggle('hidden', !n); }
}
function startBell() {
  clearInterval(bellTimer);
  bellToastAfter = Date.now();
  const tick = async () => {
    if (!state.user) return;
    const r = await api('GET', `/api/me/notifications?since=${Date.now() - 86400000}`);
    bellItems = r.items;
    for (const j of [...r.items].reverse()) {
      if (j.finished_at <= bellToastAfter) continue;
      bellToastAfter = j.finished_at;
      toast(`${j.status === 'success' ? '✓' : '✗'} ${j.name} on ${j.hostname}: ${j.status}`, j.status === 'success' ? 'ok' : 'error');
    }
    drawBellBadge();
  };
  tick().catch(() => {});
  bellTimer = setInterval(() => tick().catch(() => {}), 12000);
}

// ---------------- command palette / global search (Ctrl+K) ----------------
const PALETTE_ACTIONS = () => [
  ...(can('tech') ? [
    { label: 'New client', run: () => newClientModal() },
    { label: 'New contact', run: () => contactModal(null) },
    { label: 'New script', run: () => { location.hash = '#/scripts/new'; } },
    { label: 'New policy (configuration baseline)', run: () => { location.hash = '#/policies/new'; } },
    { label: 'Detect server roles on all devices', run: async () => { const r = await api('POST', '/api/roles/detect', {}); toast(`Role detection queued on ${r.created} device(s)`); } },
  ] : []),
  ...(can('admin') ? [{ label: 'New patch policy', run: () => { location.hash = '#/patching/policies/new'; } }] : []),
  { label: 'Executive report', run: () => { location.hash = '#/reports'; } },
  { label: 'Preferences (theme, IDs)', run: () => preferencesModal() },
];
function openPalette() {
  const m = openModal('Search or jump to…', `<input type="search" id="pal-q" placeholder="Device name, ID, IP, serial, user · client · script · contact · page" autocomplete="off" spellcheck="false">
    <div id="pal-res" class="pal-res" role="listbox"></div>`, { foot: '<span class="small muted">↑ ↓ to choose · Enter to open · Esc to close</span>' });
  m.classList.add('palette');
  const deviceId = /^#\/devices\/([^/]+)/.exec(location.hash)?.[1];
  let items = [], active = 0, seq = 0;
  const draw = () => {
    let group = '';
    $('#pal-res', m).innerHTML = items.map((it, i) => {
      const head = it.group !== group ? `<div class="pal-group">${esc(group = it.group)}</div>` : '';
      return `${head}<button type="button" class="pal-item${i === active ? ' active' : ''}" data-i="${i}" role="option">${it.icon || ''}<span class="pal-label">${esc(it.label)}</span>${it.sub ? `<span class="small muted">${esc(it.sub)}</span>` : ''}</button>`;
    }).join('') || '<div class="muted small" style="padding:12px">Nothing found</div>';
    $('.pal-item.active', m)?.scrollIntoView({ block: 'nearest' });
  };
  const build = async (q) => {
    const my = ++seq;
    const ql = q.trim().toLowerCase();
    const pages = NAV.filter(Boolean).filter(([, l]) => !ql || l.toLowerCase().includes(ql)).map(([href, label]) => ({ group: 'Pages', label, run: () => { location.hash = href; } }));
    const acts = PALETTE_ACTIONS().filter((a) => !ql || a.label.toLowerCase().includes(ql)).map((a) => ({ ...a, group: 'Actions' }));
    const favs = (state.prefs.favorites || []).filter((f) => !ql || f.label.toLowerCase().includes(ql)).map((f) => ({ group: 'Favorites', label: f.label, icon: '★ ', run: () => { location.hash = f.href; } }));
    let found = { devices: [], clients: [], scripts: [], contacts: [] };
    if (ql) { try { found = await api('GET', `/api/search?q=${encodeURIComponent(ql)}`); } catch { /* offline */ } }
    if (my !== seq) return;
    items = [
      ...found.devices.map((d) => ({ group: 'Devices', label: d.hostname, sub: [d.client_name, d.ip, d.logged_user, d.online ? 'online' : 'offline'].filter(Boolean).join(' · '), icon: ICONS[d.platform] ? `<span class="os">${ICONS[d.platform]}</span>` : '', run: () => { location.hash = `#/devices/${d.id}`; } })),
      ...found.scripts.map((s) => ({ group: deviceId ? 'Run a script on this device' : 'Scripts', label: s.name, sub: `${s.category} · ${s.shell}`,
        run: () => (deviceId && can('tech') ? openRunModal([deviceId], s.id) : (location.hash = `#/scripts/${s.id}`)) })),
      ...found.clients.map((c) => ({ group: 'Clients', label: c.name, run: () => { location.hash = `#/clients/${c.id}`; } })),
      ...found.contacts.map((c) => ({ group: 'Contacts', label: c.name, sub: [c.email, c.client_name].filter(Boolean).join(' · '), run: () => { location.hash = `#/clients/${c.client_id}`; } })),
      ...favs, ...pages, ...acts,
    ];
    active = 0;
    draw();
  };
  const go = (i) => { const it = items[i]; if (!it) return; closeModal(); guard(it.run)(); };
  const input = $('#pal-q', m);
  let t = null;
  input.addEventListener('input', () => { clearTimeout(t); t = setTimeout(() => build(input.value), 150); });
  input.addEventListener('keydown', (e) => {
    if (e.key === 'ArrowDown') { active = Math.min(items.length - 1, active + 1); draw(); e.preventDefault(); }
    else if (e.key === 'ArrowUp') { active = Math.max(0, active - 1); draw(); e.preventDefault(); }
    else if (e.key === 'Enter') { e.preventDefault(); go(active); }
  });
  $('#pal-res', m).addEventListener('click', (e) => { const b = e.target.closest('[data-i]'); if (b) go(Number(b.dataset.i)); });
  build('');
  input.focus();
}
document.addEventListener('keydown', (e) => {
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k' && state.user) { e.preventDefault(); openPalette(); }
});

// ---------------- preferences ----------------
function preferencesModal() {
  const p = state.prefs;
  const m = openModal('Preferences', `<p class="small muted">These apply to your account only, on every browser you sign in with.</p>
    <div class="field"><label>Theme</label><select id="pf-theme">
      <option value="auto" ${p.theme !== 'light' ? 'selected' : ''}>Dark (default)</option>
      <option value="light" ${p.theme === 'light' ? 'selected' : ''}>Light</option></select></div>
    <label class="check"><input type="checkbox" id="pf-ids" ${p.show_ids ? 'checked' : ''}> Show object IDs (devices, clients, scripts, policies)</label>
    <div class="field" style="margin-top:14px"><label>Favorites</label>${(p.favorites || []).length
      ? `<div class="fav-edit">${p.favorites.map((f, i) => `<div class="row" style="justify-content:space-between"><span>★ ${esc(f.label)} <span class="small muted mono">${esc(f.href)}</span></span><button class="btn sm" data-unfav="${i}">Remove</button></div>`).join('')}</div>`
      : '<div class="small muted">None yet. Click the ☆ next to a page title to pin it to the top of the menu.</div>'}</div>
    <div class="field"><label>Devices list columns</label><button class="btn sm" id="pf-cols">Choose columns…</button></div>`,
  { foot: '<button class="btn" data-action="close-modal">Close</button><button class="btn primary" id="pf-save">Save</button>' });
  $('#pf-cols', m).addEventListener('click', () => columnChooser());
  m.addEventListener('click', guard(async (e) => {
    const u = e.target.closest('[data-unfav]');
    if (!u) return;
    const favorites = p.favorites.filter((_, i) => i !== Number(u.dataset.unfav));
    await savePrefs({ favorites });
    renderFavs(); syncFavStar(); preferencesModal();
  }));
  $('#pf-save', m).addEventListener('click', guard(async () => {
    await savePrefs({ theme: $('#pf-theme', m).value, show_ids: $('#pf-ids', m).checked });
    closeModal(); toast('Preferences saved'); router();
  }));
}

// ---------------- devices list: column chooser ----------------
const upTime = (a) => (a.online && a.boot_time ? fmtDur(Date.now() - a.boot_time) : '');
const DEV_COLS = [
  { id: 'client', label: 'Client', def: true, text: (a) => a.client_name || '', cell: (a) => esc(a.client_name || '—') },
  { id: 'class', label: 'Type', def: true, text: (a) => a.device_class || '', cell: (a) => classBadge(a.device_class) },
  { id: 'os', label: 'OS', def: true, text: (a) => a.os_name || '', cell: (a) => osCell(a) },
  { id: 'ip', label: 'IP', def: true, text: (a) => (a.ip_addrs || []).join(' '), cell: (a) => `<span class="mono small">${esc((a.ip_addrs || [])[0] || '')}</span>` },
  { id: 'user', label: 'User', def: true, text: (a) => a.logged_user || '', cell: (a) => `<span class="small">${esc(a.logged_user || '')}</span>` },
  { id: 'cpu', label: 'CPU', def: true, text: () => '', cell: (a) => (a.online ? meter(a.cpu_pct) : '<span class="muted">—</span>') },
  { id: 'ram', label: 'RAM', def: true, text: () => '', cell: (a) => (a.online ? meter(a.mem_pct) : '<span class="muted">—</span>') },
  { id: 'disk', label: 'Disk', def: true, text: () => '', cell: (a) => meter(a.disk_pct) },
  { id: 'last_seen', label: 'Last seen', def: true, text: (a) => (a.online ? 'online' : 'offline'), cell: (a) => `<span class="nowrap small ${a.online ? '' : 'muted'}">${a.online ? 'Online' : fmtAgo(a.last_seen)}</span>` },
  { id: 'contact', label: 'Contact', text: (a) => a.contact_name || '', cell: (a) => esc(a.contact_name || '') },
  { id: 'roles', label: 'Roles', text: (a) => (a.roles || []).map((r) => r.label).join(' '), cell: (a) => (a.roles || []).map((r) => badge(r.label, 'info')).join(' ') },
  { id: 'public_ip', label: 'Public IP', text: (a) => a.public_ip || '', cell: (a) => `<span class="mono small">${esc(a.public_ip || '')}</span>` },
  { id: 'isp', label: 'Internet provider', text: (a) => ispOf(a), cell: (a) => esc(ispOf(a)) },
  { id: 'manufacturer', label: 'Manufacturer', text: (a) => a.manufacturer || '', cell: (a) => esc(a.manufacturer || '') },
  { id: 'model', label: 'Model', text: (a) => a.model || '', cell: (a) => esc(a.model || '') },
  { id: 'serial', label: 'Serial', text: (a) => a.serial || '', cell: (a) => `<span class="mono small">${esc(a.serial || '')}</span>` },
  { id: 'cpu_model', label: 'Processor', text: (a) => a.cpu_model || '', cell: (a) => `<span class="small">${esc(a.cpu_model || '')}</span>` },
  { id: 'ram_total', label: 'Memory', text: () => '', cell: (a) => (a.ram_total ? fmtBytes(a.ram_total) : '') },
  { id: 'uptime', label: 'Uptime', text: () => '', cell: (a) => `<span class="small nowrap">${upTime(a)}</span>` },
  { id: 'updates', label: 'Pending updates', text: () => '', cell: (a) => (a.updates_checked_at ? `${a.pending_updates || 0}${a.security_updates ? ` ${badge(`${a.security_updates} security`, 'bad')}` : ''}` : '<span class="muted">—</span>') },
  { id: 'reboot', label: 'Reboot', text: (a) => (a.reboot_required ? 'reboot required' : ''), cell: (a) => (a.reboot_required ? badge('required', 'warn') : '') },
  { id: 'agent_version', label: 'Agent', text: (a) => a.agent_version || '', cell: (a) => `<span class="mono small">${esc(a.agent_version || '')}</span>${a.update_pending ? ` ${badge('update', 'info')}` : ''}` },
  { id: 'enrolled', label: 'Enrolled', text: () => '', cell: (a) => `<span class="small nowrap">${a.enrolled_at ? new Date(a.enrolled_at).toLocaleDateString() : ''}</span>` },
  { id: 'id', label: 'Device ID', text: (a) => a.id, cell: (a) => `<span class="mono small">${esc(a.id)}</span>` },
  { id: 'site', label: 'Site', text: (a) => a.site || '', cell: (a) => esc(a.site || '') },
  { id: 'tags', label: 'Tags', text: (a) => (a.tags || []).map((t) => `#${t} ${t}`).join(' '), cell: (a) => (a.tags || []).map((t) => `<span class="badge muted">${esc(t)}</span>`).join(' ') },
  { id: 'load', label: 'Load', text: () => '', cell: (a) => `<span class="mono small">${esc(a.load_avg || '')}</span>` },
  { id: 'custom', label: 'Custom fields', text: (a) => Object.values(a.custom || {}).join(' '), cell: (a) => `<span class="small">${Object.entries(a.custom || {}).map(([k, v]) => `${esc(k)}: ${esc(v)}`).join('<br>')}</span>` },
];
const DEV_COL = new Map(DEV_COLS.map((c) => [c.id, c]));
function deviceColumns() {
  const chosen = (state.prefs.columns || DEV_COLS.filter((c) => c.def).map((c) => c.id)).filter((id) => DEV_COL.has(id));
  if (state.prefs.show_ids && !chosen.includes('id')) chosen.push('id');
  return chosen.map((id) => DEV_COL.get(id));
}
function columnChooser() {
  let cols = (state.prefs.columns || DEV_COLS.filter((c) => c.def).map((c) => c.id)).filter((id) => DEV_COL.has(id));
  const m = openModal('Devices list columns', '<div id="cc-list"></div>', {
    foot: '<button class="btn" id="cc-reset">Reset to default</button><span class="grow"></span><button class="btn" data-action="close-modal">Cancel</button><button class="btn primary" id="cc-save">Save</button>',
  });
  const draw = () => {
    const shown = cols.map((id) => DEV_COL.get(id));
    const hidden = DEV_COLS.filter((c) => !cols.includes(c.id));
    $('#cc-list', m).innerHTML = `<p class="small muted">Hostname is always first. Use the arrows to reorder.</p>
      <div class="cc">${shown.map((c, i) => `<div class="cc-row"><label class="check"><input type="checkbox" checked data-cc="${c.id}"> ${esc(c.label)}</label>
        <span><button class="btn sm" data-up="${i}" ${i ? '' : 'disabled'} aria-label="Move up">▲</button><button class="btn sm" data-down="${i}" ${i < shown.length - 1 ? '' : 'disabled'} aria-label="Move down">▼</button></span></div>`).join('')}
      ${hidden.length ? `<div class="nav-title" style="margin-top:10px">Hidden</div>${hidden.map((c) => `<div class="cc-row"><label class="check"><input type="checkbox" data-cc="${c.id}"> ${esc(c.label)}</label></div>`).join('')}` : ''}</div>`;
  };
  m.addEventListener('change', (e) => {
    const id = e.target.dataset.cc;
    if (!id) return;
    cols = e.target.checked ? [...cols, id] : cols.filter((x) => x !== id);
    draw();
  });
  m.addEventListener('click', guard(async (e) => {
    const up = e.target.closest('[data-up]'), down = e.target.closest('[data-down]');
    if (up || down) {
      const i = Number((up || down).dataset[up ? 'up' : 'down']), j = up ? i - 1 : i + 1;
      [cols[i], cols[j]] = [cols[j], cols[i]];
      draw();
    }
    if (e.target.id === 'cc-reset') { await savePrefs({ columns: null }); closeModal(); router(); }
    if (e.target.id === 'cc-save') { await savePrefs({ columns: cols }); closeModal(); toast('Columns saved'); router(); }
  }));
  draw();
}

// ---------------- contacts ----------------
async function contactModal(c, { clientId = null, onSaved = () => router() } = {}) {
  const clients = await api('GET', '/api/clients');
  const v = c || { client_id: clientId };
  const m = openModal(c ? `Edit ${c.name}` : 'New contact', `<form id="ct-form"><div class="form-grid">
      <div class="field"><label>Name</label><input type="text" name="name" required maxlength="100" value="${esc(v.name || '')}"></div>
      <div class="field"><label>Client</label><select name="client_id" ${c ? 'disabled' : ''}>${clients.map((x) => `<option value="${x.id}" ${String(x.id) === String(v.client_id) ? 'selected' : ''}>${esc(x.name)}</option>`).join('')}</select></div>
      <div class="field"><label>Email</label><input name="email" type="email" maxlength="200" value="${esc(v.email || '')}"></div>
      <div class="field"><label>Phone</label><input type="text" name="phone" maxlength="50" value="${esc(v.phone || '')}"></div>
      <div class="field"><label>Job title</label><input type="text" name="title" maxlength="100" value="${esc(v.title || '')}"></div></div>
      <div class="field"><label>Notes</label><textarea name="notes" maxlength="2000">${esc(v.notes || '')}</textarea></div></form>
      ${portalSection(c)}`,
  { wide: !!c, foot: `${c ? '<button class="btn danger" id="ct-del">Delete</button><span class="grow"></span>' : ''}<button class="btn" data-action="close-modal">Cancel</button><button class="btn primary" form="ct-form">Save</button>` });
  if (!clients.length) { $('#ct-form', m).innerHTML = '<p>Create a client first.</p>'; return; }
  bindPortalSection(m, c, onSaved);
  $('#ct-form', m).addEventListener('submit', guard(async (e) => {
    e.preventDefault();
    const body = Object.fromEntries(new FormData(e.target));
    if (c) await api('PUT', `/api/contacts/${c.id}`, body); else await api('POST', '/api/contacts', body);
    closeModal(); toast('Contact saved'); onSaved();
  }));
  $('#ct-del', m)?.addEventListener('click', guard(async () => {
    if (!await confirmDialog(`Delete ${c.name}? Devices assigned to them are unassigned.`, { okLabel: 'Delete', danger: true })) return;
    await api('DELETE', `/api/contacts/${c.id}`); toast('Contact deleted'); onSaved();
  }));
}
const contactRows = (list, showClient) => list.map((c) => `<tr class="clickable" data-contact="${c.id}"><td><strong>${esc(c.name)}</strong>${c.portal ? ' <span class="badge info" title="Can sign in to the support portal">portal</span>' : ''}${c.title ? `<div class="small muted">${esc(c.title)}</div>` : ''}</td>
  ${showClient ? `<td>${esc(c.client_name || '')}</td>` : ''}<td>${c.email ? `<a href="mailto:${esc(c.email)}" data-stop>${esc(c.email)}</a>` : ''}</td><td>${esc(c.phone || '')}</td>
  <td class="right">${c.devices ?? ''}</td></tr>`).join('');
async function pageContacts(view) {
  const list = await api('GET', '/api/contacts');
  view.innerHTML = `<div class="page-head"><h1>Contacts</h1>${can('tech') ? '<button class="btn primary" data-action="new-contact">+ New contact</button>' : ''}</div>
    <div class="toolbar"><input type="search" id="ct-q" placeholder="Search name, email, phone, client…"></div>
    <div class="card flush"><div class="table-wrap"><table><thead><tr><th>Name</th><th>Client</th><th>Email</th><th>Phone</th><th class="right">Devices</th></tr></thead>
    <tbody id="ct-body"></tbody></table></div></div>
    <p class="small muted">Assign a contact to a device on its Overview tab. It shows up in search, on the device and in reports.</p>`;
  const draw = () => {
    const q = $('#ct-q').value.toLowerCase();
    const rows = list.filter((c) => !q || [c.name, c.email, c.phone, c.client_name, c.title].join(' ').toLowerCase().includes(q));
    $('#ct-body').innerHTML = contactRows(rows, true) || '<tr><td colspan="5" class="empty">No contacts yet</td></tr>';
  };
  $('#ct-q').addEventListener('input', draw);
  view.addEventListener('click', (e) => {
    const r = e.target.closest('[data-contact]');
    if (r && can('tech') && !e.target.closest('[data-stop]')) contactModal(list.find((c) => String(c.id) === r.dataset.contact));
  }, { signal: state.pageAbort.signal });
  draw();
}

// ---------------- role monitoring ----------------
const ROLE_STATE = { ok: ['Healthy', 'ok'], failed: ['Failing', 'bad'], offline: ['Offline', ''], unknown: ['Waiting for data', 'info'] };
async function pageRoles(view) {
  const open = new Set(state.rolesOpen || []);
  const draw = async () => {
    const d = await api('GET', '/api/roles');
    const used = d.packs.filter((p) => p.devices.length);
    const groups = [...new Set(d.packs.map((p) => p.group))];
    view.innerHTML = `<div class="page-head"><div><h1>Role monitoring</h1>
        <div class="small muted">${d.auto_hours ? `Devices are checked for server roles automatically every ${d.auto_hours} h (${d.scanned} of ${d.total} checked)` : 'Automatic role detection is <strong>off</strong>: roles change only when set by hand or with Detect roles now'}${d.manual ? `; ${d.manual} device${d.manual === 1 ? ' has' : 's have'} roles set by hand` : ''}. Each role watches its services and alerts when one stops.
          To correct a device, open it and click <strong>Edit</strong> next to Server roles on its Overview.</div></div>
        <div class="row">${can('admin') ? `<label class="check small" title="Check devices for server roles on a schedule"><input type="checkbox" id="r-auto" ${d.auto_hours ? 'checked' : ''}> Automatic detection</label>` : ''}
          ${can('tech') ? '<button class="btn" data-r="detect">Detect roles now</button>' : ''}${can('admin') ? '<button class="btn" data-r="config">Configure monitoring</button>' : ''}</div></div>
      ${used.length ? '' : `<div class="card" style="margin-bottom:16px">No server roles yet. ${d.auto_hours ? 'Detection runs on Windows and Linux devices on a schedule, or click <strong>Detect roles now</strong>.' : 'Set roles on a device (Overview → Server roles → Edit), or turn automatic detection on.'}</div>`}
      ${groups.map((g) => {
    const packs = d.packs.filter((p) => p.group === g);
    return `<h2 style="margin:18px 0 10px">${esc(g)}</h2><div class="role-grid">${packs.map((p) => `<button type="button" class="role-card ${p.devices.length ? '' : 'empty'} ${open.has(p.id) ? 'open' : ''}" data-pack="${p.id}">
          <div class="row" style="justify-content:space-between"><strong>${p.icon} ${esc(p.label)}</strong>${p.level === 'off' ? badge('off') : p.failed ? badge(`${p.failed} failing`, 'bad') : p.devices.length ? badge(p.success == null ? 'waiting' : `${p.success}% healthy`, p.success === 100 ? 'ok' : 'info') : ''}</div>
          <div class="small muted">${p.devices.length} device${p.devices.length === 1 ? '' : 's'} · alerts: ${esc(d.levels[p.level].split(' (')[0].toLowerCase())}</div>
          <div class="role-bar"><span style="width:${p.ok + p.failed ? (p.ok / (p.ok + p.failed)) * 100 : 0}%"></span></div></button>`).join('')}</div>
        ${packs.filter((p) => open.has(p.id) && p.devices.length).map((p) => `<div class="card flush" style="margin-top:10px"><h2 style="padding:12px 14px 0">${p.icon} ${esc(p.label)} <span class="small muted">${esc(p.desc)}</span></h2>
          <div class="table-wrap"><table><thead><tr><th>Device</th><th>Status</th><th>Monitored services</th></tr></thead><tbody>
          ${p.devices.map((dv) => `<tr class="clickable" data-href="#/devices/${dv.id}"><td>${ICONS[dv.platform] ? `<span class="os">${ICONS[dv.platform]}</span>` : ''}<strong>${esc(dv.hostname)}</strong></td>
            <td>${badge(...ROLE_STATE[dv.state])}</td>
            <td>${dv.monitors.map((mo) => `<span class="svc ${mo.state}" title="${esc(mo.display || mo.name)}: ${esc(mo.status || 'no data yet')}">${esc(mo.name)}</span>`).join(' ')}</td></tr>`).join('')}
          </tbody></table></div></div>`).join('')}`;
  }).join('')}`;
  };
  view.addEventListener('click', guard(async (e) => {
    const card = e.target.closest('[data-pack]');
    if (card) { open.has(card.dataset.pack) ? open.delete(card.dataset.pack) : open.add(card.dataset.pack); state.rolesOpen = [...open]; await draw(); return; }
    const b = e.target.closest('[data-r]');
    if (b?.dataset.r === 'detect') { const r = await api('POST', '/api/roles/detect', {}); toast(`Role detection queued on ${r.created} online device(s). Results appear within a few minutes.`); }
    if (b?.dataset.r === 'config') roleConfigModal(draw);
  }), { signal: state.pageAbort.signal });
  view.addEventListener('change', guard(async (e) => {
    if (e.target.id !== 'r-auto') return;
    const on = e.target.checked;
    if (!on && !await confirmDialog('Turn off automatic role detection? Detected roles stay as they are; they only change when you set them by hand on a device or click Detect roles now.', { okLabel: 'Turn off' })) { e.target.checked = true; return; }
    await api('PUT', '/api/roles/auto', { hours: on ? 24 : 0 });
    toast(on ? 'Automatic role detection is on (every 24 h)' : 'Automatic role detection is off');
    await draw();
  }), { signal: state.pageAbort.signal });
  await draw();
  every(30000, draw);
}
async function roleConfigModal(onSaved) {
  const d = await api('GET', '/api/roles');
  const m = openModal('Configure role monitoring', `<p class="small muted">Pick an alert level per role. <strong>Off</strong> stops watching its services. <strong>Low</strong> opens warning alerts and <strong>High</strong> opens critical alerts when a role service stops.</p>
    <table class="dash"><tbody>${d.packs.map((p) => `<tr><td><strong>${p.icon} ${esc(p.label)}</strong><div class="small muted">${esc(p.desc)}</div></td>
      <td class="right"><select data-level="${p.id}" style="width:auto">${Object.entries(d.levels).map(([k, l]) => `<option value="${k}" ${p.level === k ? 'selected' : ''}>${esc(l)}</option>`).join('')}</select></td></tr>`).join('')}</tbody></table>
    <div class="row" style="margin-top:10px"><span class="small muted">Set all to:</span>${Object.keys(d.levels).map((k) => `<button class="btn sm" data-all="${k}">${k}</button>`).join('')}</div>`,
  { wide: true, foot: '<button class="btn" data-action="close-modal">Cancel</button><button class="btn primary" id="rl-save">Save</button>' });
  m.addEventListener('click', (e) => { const b = e.target.closest('[data-all]'); if (b) $$('[data-level]', m).forEach((s) => { s.value = b.dataset.all; s.classList.add('changed'); }); });
  m.addEventListener('change', (e) => e.target.dataset.level && e.target.classList.add('changed'));
  $('#rl-save', m).addEventListener('click', guard(async () => {
    const levels = Object.fromEntries($$('[data-level]', m).map((s) => [s.dataset.level, s.value]));
    await api('PUT', '/api/roles/levels', { levels });
    closeModal(); toast('Role monitoring saved. Devices pick it up on their next check-in.'); onSaved();
  }));
}

// ---------------- executive report ----------------
async function pageReports(view) {
  const clients = await api('GET', '/api/clients');
  view.innerHTML = `<div class="page-head no-print"><h1>Executive report</h1><div class="row">
      <select id="rp-client" style="width:auto"><option value="">All clients</option>${clients.map((c) => `<option value="${c.id}" ${String(state.reportClient || '') === String(c.id) ? 'selected' : ''}>${esc(c.name)}</option>`).join('')}</select>
      <button class="btn primary" id="rp-print">Print / save as PDF</button></div></div>
    <div id="rp-body" class="report muted">Building report…</div>`;
  const draw = async () => {
    const cid = $('#rp-client').value;
    state.reportClient = cid;
    const r = await api('GET', `/api/reports/executive${cid ? `?client_id=${cid}` : ''}`);
    const kpi = (label, value, cls = '', sub = '') => `<div class="rp-kpi ${cls}"><div class="rp-v">${value}</div><div class="rp-l">${esc(label)}</div>${sub ? `<div class="small muted">${sub}</div>` : ''}</div>`;
    const pctCls = (v) => (v == null ? '' : v >= 90 ? 'ok' : v >= 70 ? 'warn' : 'bad');
    const sev = (o) => ['critical', 'warning', 'info'].map((k) => o[k] ? `${o[k]} ${k}` : '').filter(Boolean).join(' · ') || 'none';
    const cls = Object.entries(r.devices.by_class).map(([k, n]) => `${n} ${(CLASS_INFO[k] || [k])[0].toLowerCase()}${n === 1 ? '' : 's'}`).join(' · ');
    $('#rp-body').className = 'report';
    $('#rp-body').innerHTML = `<div class="rp-head"><div><h1>${r.client ? esc(r.client.name) : 'All clients'}: IT health report</h1>
        <div class="muted">Generated ${fmtDate(r.generated_at)} by HostPilot RMM</div></div><img src="/favicon.svg" alt="" width="44" height="44"></div>
      <div class="rp-kpis">
        ${kpi('Managed devices', r.devices.total, '', cls)}
        ${kpi('Online now', `${r.devices.online}<span class="rp-of">/${r.devices.total}</span>`, r.devices.online === r.devices.total ? 'ok' : 'warn')}
        ${kpi('Patch compliance', r.patching.compliance == null ? '—' : `${r.patching.compliance}%`, pctCls(r.patching.compliance), `${r.patching.scanned} device(s) scanned`)}
        ${kpi('Policy compliance', r.policies.compliance == null ? '—' : `${r.policies.compliance}%`, pctCls(r.policies.compliance), `${r.policies.passed} of ${r.policies.checks} checks passed`)}
        ${kpi('Open alerts', r.alerts.open, r.alerts.open ? 'bad' : 'ok', sev(r.alerts.open_by_severity))}
        ${kpi('Alerts (30 days)', r.alerts.last_30_days, '', sev(r.alerts.by_severity_30))}
      </div>
      <div class="grid cols-2">
        <div class="card"><h3>Patching</h3><dl class="kv"><dt>Pending updates</dt><dd>${r.patching.pending}</dd><dt>Security updates pending</dt><dd>${r.patching.security_pending ? badge(r.patching.security_pending, 'bad') : '0'}</dd>
          <dt>Waiting for a reboot</dt><dd>${r.patching.reboot_required}</dd><dt>Without a patch policy</dt><dd>${r.patching.no_policy}</dd></dl></div>
        <div class="card"><h3>Server roles</h3>${r.roles.length ? `<table class="dash"><tbody>${r.roles.map((x) => `<tr><td>${esc(x.label)}</td><td class="right">${x.devices} device(s)</td><td class="right">${x.failed ? badge(`${x.failed} failing`, 'bad') : badge('healthy', 'ok')}</td></tr>`).join('')}</tbody></table>` : '<div class="muted small">No server roles detected.</div>'}</div>
        <div class="card"><h3>Disks running out of space</h3>${r.disks.length ? `<table class="dash"><tbody>${r.disks.map((x) => `<tr><td>${esc(x.hostname)}</td><td class="mono small">${esc(x.mount)}</td><td class="right">${badge(`${x.pct}% full`, x.pct >= 95 ? 'bad' : 'warn')}</td></tr>`).join('')}</tbody></table>` : '<div class="muted small">All disks have enough free space.</div>'}</div>
        <div class="card"><h3>Devices with the most open alerts</h3>${r.top_alerts.length ? `<table class="dash"><tbody>${r.top_alerts.map((x) => `<tr><td>${esc(x.hostname)}</td><td class="right">${x.open}</td></tr>`).join('')}</tbody></table>` : '<div class="muted small">No open alerts.</div>'}</div>
      </div>
      <div class="card flush" style="margin-top:16px"><h3 style="padding:14px 14px 0">Device inventory</h3><div class="table-wrap"><table><thead><tr><th>Device</th>${r.client ? '' : '<th>Client</th>'}<th>Type</th><th>OS</th><th>Model</th><th>Serial</th><th>User / contact</th><th>Status</th></tr></thead><tbody>
        ${r.inventory.map((x) => `<tr><td><strong>${esc(x.hostname)}</strong></td>${r.client ? '' : `<td>${esc(x.client || '')}</td>`}<td>${esc((CLASS_INFO[x.class] || [x.class])[0])}</td><td class="small">${esc(x.os || '')}</td>
          <td class="small">${esc(x.model)}</td><td class="mono small">${esc(x.serial || '')}</td><td class="small">${esc([x.user, x.contact].filter(Boolean).join(' / '))}</td>
          <td class="small nowrap">${x.online ? 'Online' : `Last seen ${fmtAgo(x.last_seen)}`}</td></tr>`).join('')}</tbody></table></div></div>`;
  };
  $('#rp-client').addEventListener('change', guard(draw));
  $('#rp-print').addEventListener('click', () => window.print());
  await draw();
}

// ---------------- device: history & screenshots ----------------
const HIST_KINDS = [['', 'Everything'], ['events', 'Start-ups, sign-ins, software & patching'], ['jobs', 'Commands & scripts'], ['alerts', 'Alerts'], ['chat', 'Chat'], ['audit', 'Technician actions']];
const HIST_ICON = { startup: '⏻', user: '👤', software: '📦', patch: '🩹', agent: '🛰', os: '🖥', network: '🌐', role: '🏷', job: '▶', alert: '⚠', 'alert-resolved': '✓', chat: '💬', audit: '🛠' };
async function devHistory(el, a) {
  let kind = '';
  const draw = async () => {
    const items = await api('GET', `/api/agents/${a.id}/history${kind ? `?kinds=${kind}` : ''}`);
    let day = '';
    el.innerHTML = `<div class="toolbar"><select id="h-kind" style="width:auto">${HIST_KINDS.map(([k, l]) => `<option value="${k}" ${k === kind ? 'selected' : ''}>${l}</option>`).join('')}</select>
        <input type="search" id="h-q" placeholder="Filter…"><span class="small muted">${items.length} event(s), newest first</span></div>
      <div class="card"><div class="timeline">${items.map((it) => {
    const d = new Date(it.ts).toLocaleDateString(undefined, { weekday: 'short', year: 'numeric', month: 'short', day: 'numeric' });
    const head = d !== day ? `<div class="tl-day">${esc(day = d)}</div>` : '';
    return `${head}<div class="tl-item ${it.kind}${it.severity === 'critical' ? ' crit' : ''}" data-text="${esc(it.text.toLowerCase())}"><span class="tl-time">${new Date(it.ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}</span>
          <span class="tl-ic">${HIST_ICON[it.kind] || '•'}</span><span class="tl-text">${it.job_id ? `<a href="#" data-job="${it.job_id}">${esc(it.text)}</a>` : esc(it.text)}</span></div>`;
  }).join('') || '<div class="muted">No history yet. Events are recorded from now on: start-ups, sign-ins, software changes, patching, commands and alerts.</div>'}</div></div>`;
    $('#h-kind', el).addEventListener('change', guard(async (e) => { kind = e.target.value; await draw(); }));
    $('#h-q', el).addEventListener('input', (e) => { const q = e.target.value.toLowerCase(); $$('.tl-item', el).forEach((i) => i.classList.toggle('hidden', !!q && !i.dataset.text.includes(q))); });
  };
  await draw();
}
async function devScreenshots(el, a) {
  if (!can('tech')) { el.innerHTML = '<div class="card">Screenshots require the tech role.</div>'; return; }
  const draw = async () => {
    const list = await api('GET', `/api/agents/${a.id}/screenshots`);
    const pending = list.some((s) => s.status === 'pending');
    el.innerHTML = `<div class="card" style="margin-bottom:16px"><div class="row" style="justify-content:space-between"><div>
        <strong>Screenshots</strong><div class="small muted">Captures what's on the device's screen in the background; the user isn't notified. The newest 50 are kept.</div></div>
        <button class="btn primary" data-shot ${pending || !a.online ? 'disabled' : ''}>${pending ? 'Taking screenshot…' : '📷 Take screenshot'}</button></div></div>
      <div class="shots">${list.map((s) => `<div class="shot ${s.status}">${s.status === 'ready'
    ? `<a href="/api/screenshots/${s.id}/image" target="_blank" rel="noopener"><img src="/api/screenshots/${s.id}/image" alt="Screenshot ${esc(fmtDate(s.created_at))}" loading="lazy"></a>`
    : `<div class="shot-ph">${s.status === 'pending' ? 'Waiting for the device…' : 'Failed (screen locked, nobody signed in, or device offline)'}</div>`}
        <div class="row" style="justify-content:space-between"><span class="small">${fmtDate(s.created_at)} <span class="muted">· ${esc(s.created_by || '')}</span></span>
          <span class="row">${s.status === 'ready' ? `<a class="btn sm" href="/api/screenshots/${s.id}/image?download=1">Download</a>` : ''}<button class="btn sm" data-del-shot="${s.id}">Delete</button></span></div></div>`).join('')
    || '<div class="muted">No screenshots yet.</div>'}</div>`;
    return pending;
  };
  el.addEventListener('click', guard(async (e) => {
    if (e.target.closest('[data-shot]')) { await api('POST', `/api/agents/${a.id}/screenshot`); toast('Screenshot requested'); await draw(); }
    const d = e.target.closest('[data-del-shot]');
    if (d) { await api('DELETE', `/api/screenshots/${d.dataset.delShot}`); await draw(); }
  }));
  await draw();
  every(3000, async () => { if ($('.shot.pending', el)) await draw(); });
}

/** A device's server roles: detected automatically, or set by hand (detection then leaves the device alone). */
function deviceRolesModal(a) {
  const have = new Set((a.roles || []).map((r) => r.id));
  const m = openModal(`Server roles · ${a.hostname}`, `<form id="dr-form">
      <label class="check" style="margin-bottom:6px"><input type="radio" name="mode" value="auto" ${a.roles_manual ? '' : 'checked'}> <span><strong>Detect automatically</strong>
        <div class="small muted">HostPilot checks the device's services (Role monitoring → automatic detection).</div></span></label>
      <label class="check"><input type="radio" name="mode" value="manual" ${a.roles_manual ? 'checked' : ''}> <span><strong>Set by hand</strong>
        <div class="small muted">Use this when detection gets it wrong. Automatic detection then skips this device.</div></span></label>
      <div id="dr-list" class="grid cols-2" style="margin:12px 0 0 26px;gap:6px">${a.role_choices.map((r) => `<label class="check"><input type="checkbox" name="role" value="${r.id}" ${have.has(r.id) ? 'checked' : ''}> ${esc(r.label)}</label>`).join('')}</div>
    </form>`, { foot: '<button class="btn" data-action="close-modal">Cancel</button><button class="btn primary" form="dr-form">Save</button>' });
  const sync = () => { const manual = $('input[name=mode]:checked', m).value === 'manual'; $$('#dr-list input', m).forEach((c) => { c.disabled = !manual; }); $('#dr-list', m).style.opacity = manual ? 1 : 0.5; };
  m.addEventListener('change', sync);
  sync();
  $('#dr-form', m).addEventListener('submit', guard(async (e) => {
    e.preventDefault();
    const manual = $('input[name=mode]:checked', m).value === 'manual';
    await api('PUT', `/api/agents/${a.id}/roles`, { roles: manual ? $$('#dr-list input:checked', m).map((c) => c.value) : null });
    closeModal();
    toast(manual ? 'Roles saved. Their services are monitored from the next check-in.' : 'Back to automatic detection. The device is checked again within a few minutes.');
    router();
  }));
}

// ---------------- device: contact, roles & patch policy card ----------------
async function devAssignCard(a) {
  const box = $('#ov-assign');
  if (!box) return;
  const [contacts, patch] = await Promise.all([a.client_id ? api('GET', `/api/contacts?client_id=${a.client_id}`) : Promise.resolve([]), api('GET', `/api/agents/${a.id}/patch`)]);
  if (!$('#ov-assign')) return;
  const p = patch.policy;
  const phone = a.platform === 'android'; // no server roles or OS patching on phones
  box.innerHTML = `<h3>${phone ? 'Contact & warranty' : 'Contact, roles & patching'}</h3><dl class="kv">
    <dt>Contact</dt><dd>${can('tech') ? `<select id="ov-contact" style="width:auto;max-width:100%"><option value="">— none —</option>${contacts.map((c) => `<option value="${c.id}" ${c.id === a.contact_id ? 'selected' : ''}>${esc(c.name)}${c.email ? ` (${esc(c.email)})` : ''}</option>`).join('')}</select>
      <button class="btn sm" data-action="new-contact" data-client="${a.client_id || ''}">+ New</button>` : esc(a.contact_name || '—')}
      ${a.contact_email || a.contact_phone ? `<div class="small muted">${[a.contact_email ? `<a href="mailto:${esc(a.contact_email)}">${esc(a.contact_email)}</a>` : '', esc(a.contact_phone || '')].filter(Boolean).join(' · ')}</div>` : ''}</dd>
    ${phone ? '' : `<dt>Server roles</dt><dd>${(a.roles || []).length ? a.roles.map((r) => `<a href="#/roles">${badge(r.label, 'info')}</a>`).join(' ') : `<span class="muted">${a.roles_manual ? 'none (set by hand)' : a.roles_at ? 'none detected' : 'not checked yet'}</span>`}
      ${a.roles_manual && (a.roles || []).length ? ` <span class="small muted">set by hand</span>` : ''}${can('tech') && (a.role_choices || []).length ? ' <button class="btn sm" id="ov-roles">Edit</button>' : ''}</dd>
    <dt>Patch policy</dt><dd>${p ? `<a href="#/patching/policies/${p.id}">${esc(p.name)}</a>${patch.source === 'override' ? ` ${badge('override', 'warn')}` : ''}
      <div class="small muted">${p.window.open ? `Window open until ${esc(p.window.open_until)}` : p.window.next_start ? `Next window ${esc(p.window.next_start)}` : ''}</div>`
    : patch.source === 'override-none' ? `${badge('patching disabled', 'warn')} <span class="small muted">(override)</span>` : '<span class="muted">none</span>'}</dd>`}
    <dt>Warranty</dt><dd>${a.warranty_end ? (() => { const days = Math.round((Date.parse(a.warranty_end) - Date.parse(new Date().toISOString().slice(0, 10))) / 86400000);
      return `${esc(a.warranty_end)} ${days < 0 ? badge('expired', 'bad') : days <= 90 ? badge(`${days} days left`, 'warn') : ''}`; })() : '<span class="muted">unknown</span>'}
      ${a.purchase_date ? `<div class="small muted">purchased ${esc(a.purchase_date)}</div>` : ''}${can('tech') ? ' <button class="btn sm" id="ov-warranty">Edit</button>' : ''}</dd>
  </dl>`;
  $('#ov-warranty')?.addEventListener('click', guard(async () => {
    const w = (await api('GET', '/api/warranty')).find((x) => x.id === a.id);
    warrantyModal(w, () => router());
  }));
  $('#ov-roles')?.addEventListener('click', () => deviceRolesModal(a));
  $('#ov-contact')?.addEventListener('change', guard(async (e) => {
    await api('PUT', `/api/agents/${a.id}`, { contact_id: e.target.value || null });
    toast('Contact assigned');
  }));
}

// ---------------- patch manager ----------------
const DAY_NAMES = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const APPROVAL_BADGE = { approved: ['Approved', 'ok'], denied: ['Denied', 'bad'], pending: ['Needs approval', 'warn'] };
const approvalBadge = (s, by) => { const [l, c] = APPROVAL_BADGE[s] || [s, '']; return `${badge(l, c)}${by ? ` <span class="small muted">${by === 'auto' ? 'automatic' : 'manual'}</span>` : ''}`; };
const windowText = (p) => `${(p.schedule.days || []).length === 7 ? 'Every day' : (p.schedule.days || []).map((d) => DAY_NAMES[d]).join(', ')} ${p.schedule.start}, ${p.schedule.hours} h`;
const REBOOT_TEXT = { never: "Don't reboot", auto: 'Reboot automatically (2 min warning)', notify: 'Warn the user, then reboot' };

async function pagePatching(view, tab = 'dashboard', sub) {
  if (tab === 'policies' && sub) return patchPolicyEdit(view, sub);
  const tabs = [['dashboard', 'Dashboard'], ['devices', 'Devices'], ['approvals', 'Approvals'], ['policies', 'Policies']];
  view.innerHTML = `<div class="page-head"><h1>Patch manager</h1></div>
    <nav class="tabs">${tabs.map(([k, l]) => `<a href="#/patching/${k}" class="${k === tab ? 'active' : ''}">${l}<span class="badge warn hidden" id="pt-${k}"></span></a>`).join('')}</nav><div id="pt-body"></div>`;
  const body = $('#pt-body');
  api('GET', '/api/patch/dashboard').then((d) => { const b = $('#pt-approvals'); if (b && d.awaiting_approval) { b.textContent = d.awaiting_approval; b.classList.remove('hidden'); } }).catch(() => {});
  await ({ dashboard: patchDashboardTab, devices: patchDevicesTab, approvals: patchApprovalsTab, policies: patchPoliciesTab }[tab] || patchDashboardTab)(body);
}

async function patchDashboardTab(el) {
  const d = await api('GET', '/api/patch/dashboard');
  const tile = (label, n, href, warn = true) => `<a class="wcard wkpi ${n && warn ? 'bad' : 'ok'}" href="${href}"><div class="wtitle">${label}</div><div class="wval">${n}</div></a>`;
  el.innerHTML = `<div class="patch-tiles">
      <div class="wcard wkpi ${d.compliance == null ? '' : d.compliance >= 90 ? 'ok' : 'bad'}"><div class="wtitle">Compliance score</div><div class="wval">${d.compliance == null ? '—' : `${d.compliance}%`}</div></div>
      ${tile('Patching now', d.patching_now, '#/patching/devices', false)}
      ${tile('No patch inventory', d.no_inventory, '#/patching/devices')}
      ${tile('Need a reboot', d.reboot_required, '#/patching/devices')}
      ${tile('Using WSUS', d.wsus, '#/patching/devices')}
      ${tile('No patch policy', d.no_policy, '#/patching/policies')}
      ${tile('Updates awaiting approval', d.awaiting_approval, '#/patching/approvals')}
    </div>
    <div class="grid cols-2" style="margin-top:16px">
      <div class="card"><h3>Pending updates by approval</h3>${wDonut([[d.updates.approved, WC.green, 'Approved'], [d.updates.pending, WC.amber, 'Needs approval'], [d.updates.denied, WC.red, 'Denied']], `${d.updates.approved + d.updates.pending + d.updates.denied}`)}
        <div class="small muted">Counted per device. Approved updates are installed in each device's next maintenance window.</div></div>
      <div class="card"><h3>Pending updates by type</h3>${d.by_category.some((c) => c.n)
    ? wHBars(d.by_category.filter((c) => c.n).map((c, i) => [c.n, [WC.red, WC.amber, WC.blue, WC.purple || WC.pink, WC.green, WC.gray][i % 6], c.label]))
    : '<div class="muted">Nothing pending. Every scanned device is up to date.</div>'}</div>
      <div class="card" style="grid-column:1/-1"><h3>Maintenance windows</h3>${d.next_windows.length ? `<table class="dash"><tbody>${d.next_windows.map((w) => `<tr><td><a href="#/patching/policies/${w.id}">${esc(w.name)}</a></td>
        <td>${w.open ? badge(`open until ${w.open_until}`, 'ok') : `next: ${esc(w.next_start || '—')}`}</td><td class="small muted right">${esc(w.tz)}</td></tr>`).join('')}</tbody></table>`
    : `<div class="muted">No patch policies yet. ${can('admin') ? '<a href="#/patching/policies/new">Create one</a> to install approved updates automatically in a maintenance window.' : ''}</div>`}</div>
    </div>`;
}

async function patchDevicesTab(el) {
  const sel = new Set();
  let filter = state.patchFilter || '', reboot = false, rows = [];
  el.innerHTML = `<div class="toolbar"><select id="p-filter"><option value="">All devices</option><option value="pending">Updates pending</option>
      <option value="approved">Approved updates waiting</option><option value="security">Security updates pending</option><option value="reboot">Reboot required</option>
      <option value="stale">No patch inventory (7+ days)</option><option value="nopolicy">No patch policy</option><option value="wsus">Using WSUS</option></select>
      <span class="small muted" id="p-count"></span><span class="grow"></span>
      ${can('tech') ? `<label class="check small" style="margin:0"><input type="checkbox" id="p-reboot"> Reboot if required</label>
        <button class="btn" data-p="scan" disabled>Scan selected</button><button class="btn primary" data-p="install" disabled>Install all updates on selected</button>` : ''}</div>
    <div class="card flush"><div class="table-wrap"><table><thead><tr>${can('tech') ? '<th style="width:32px"><input type="checkbox" id="p-all"></th>' : ''}
      <th>Device</th><th>Client</th><th>Patch policy</th><th class="right">Approved</th><th class="right">Needs approval</th><th class="right">Security</th><th>Reboot</th><th>Last scan</th><th>Status</th></tr></thead>
      <tbody id="p-body"></tbody></table></div></div>
    <p class="small muted">Devices are scanned automatically (interval under Settings). Windows uses Windows Update; Linux uses apt / dnf / yum / zypper; macOS uses softwareupdate.</p>`;
  $('#p-filter', el).value = filter;
  const visible = () => rows.filter((r) => {
    if (filter === 'pending') return r.pending_updates > 0;
    if (filter === 'approved') return r.approved > 0;
    if (filter === 'security') return r.security_updates > 0;
    if (filter === 'reboot') return r.reboot_required;
    if (filter === 'stale') return !r.updates_checked_at || Date.now() - r.updates_checked_at > 7 * 86400000;
    if (filter === 'nopolicy') return !r.policy;
    if (filter === 'wsus') return r.wsus;
    return true;
  });
  const draw = () => {
    const vis = visible();
    $('#p-count', el).textContent = `${vis.length} of ${rows.length}`;
    $('#p-body', el).innerHTML = vis.map((r) => `<tr>${can('tech') ? `<td><input type="checkbox" data-pid="${r.id}" ${sel.has(r.id) ? 'checked' : ''}></td>` : ''}
      <td class="nowrap">${statusDot(r)}<a href="#/devices/${r.id}/updates">${esc(r.hostname)}</a>${r.wsus ? ` ${badge('WSUS', 'warn')}` : ''}</td><td class="small">${esc(r.client_name || '—')}</td>
      <td class="small">${r.policy ? `<a href="#/patching/policies/${r.policy.id}">${esc(r.policy.name)}</a>${r.policy_source === 'override' ? ` ${badge('override', 'warn')}` : ''}` : r.policy_source === 'override-none' ? badge('disabled', 'warn') : '<span class="muted">none</span>'}</td>
      <td class="right">${r.updates_checked_at ? r.approved : '—'}</td><td class="right">${r.pending ? badge(r.pending, 'warn') : (r.updates_checked_at ? '0' : '—')}</td>
      <td class="right">${r.security_updates ? badge(r.security_updates, 'bad') : (r.updates_checked_at ? '0' : '—')}</td>
      <td>${r.reboot_required ? badge('required', 'warn') : ''}</td>
      <td class="small nowrap">${r.updates_checked_at ? fmtAgo(r.updates_checked_at) : 'never'}</td>
      <td>${r.busy ? badge(r.busy === 'updates.install' ? 'installing' : 'scanning', 'running') : r.compliant ? badge('compliant', 'ok') : ''}</td></tr>`).join('')
      || '<tr><td colspan="10" class="empty">No devices match</td></tr>';
    for (const b of $$('[data-p]', el)) b.disabled = !sel.size;
    const all = $('#p-all', el);
    if (all) all.checked = vis.length > 0 && vis.every((r) => sel.has(r.id));
  };
  const load = async () => { rows = await api('GET', '/api/patch/devices'); draw(); };
  $('#p-filter', el).addEventListener('change', (e) => { filter = state.patchFilter = e.target.value; draw(); });
  el.addEventListener('change', (e) => {
    if (e.target.id === 'p-reboot') reboot = e.target.checked;
    if (e.target.dataset.pid) { e.target.checked ? sel.add(e.target.dataset.pid) : sel.delete(e.target.dataset.pid); draw(); }
    if (e.target.id === 'p-all') { for (const r of visible()) e.target.checked ? sel.add(r.id) : sel.delete(r.id); draw(); }
  });
  el.addEventListener('click', guard(async (e) => {
    const b = e.target.closest('[data-p]');
    if (!b) return;
    const install = b.dataset.p === 'install';
    if (install && !await confirmDialog(`Install all pending updates on ${sel.size} device(s)${reboot ? ', rebooting where required' : ''}? This ignores approvals.`, { okLabel: 'Install' })) return;
    const r = await api('POST', '/api/tasks', { agent_ids: [...sel], task: install ? 'updates.install' : 'updates.scan', args: install ? { ids: 'all', reboot } : {} });
    toast(`${install ? 'Installing' : 'Scanning'} on ${r.created} device(s)`);
    sel.clear();
    await load();
  }));
  await load();
  every(10000, load);
}

async function patchApprovalsTab(el) {
  const sel = new Set();
  let rows = [], filter = 'pending', q = '';
  const meta = await api('GET', '/api/patch/meta');
  const catName = Object.fromEntries(meta.categories);
  el.innerHTML = `<div class="toolbar"><select id="ap-filter" style="width:auto"><option value="pending">Needs approval</option><option value="approved">Approved</option><option value="denied">Denied</option><option value="">All pending updates</option></select>
      <select id="ap-cat" style="width:auto"><option value="">All types</option>${meta.categories.map(([k, l]) => `<option value="${k}">${esc(l)}</option>`).join('')}</select>
      <input type="search" id="ap-q" placeholder="Search title or KB…"><span class="small muted" id="ap-count"></span><span class="grow"></span>
      ${can('tech') ? `<button class="btn" data-ap="approved" disabled>Approve</button><button class="btn" data-ap="denied" disabled>Deny</button><button class="btn" data-ap="reset" disabled title="Back to the policy's automatic rules">Reset</button>` : ''}</div>
    <div class="card flush"><div class="table-wrap"><table><thead><tr>${can('tech') ? '<th style="width:32px"><input type="checkbox" id="ap-all"></th>' : ''}<th>Update</th><th>Type</th><th>Platform</th>
      <th class="right">Devices</th><th>Status</th></tr></thead><tbody id="ap-body"></tbody></table></div></div>
    <p class="small muted">A manual decision applies to every device. Updates without one follow the device's patch policy (automatic approve / deny by type); anything else waits here. Approved updates install in the next maintenance window.</p>`;
  const status = (u) => (u.manual ? u.manual : u.pending ? 'pending' : u.approved >= u.denied ? 'approved' : 'denied');
  const visible = () => rows.filter((u) => (!filter || status(u) === filter) && (!$('#ap-cat', el).value || u.category === $('#ap-cat', el).value)
    && (!q || `${u.title} ${u.kb}`.toLowerCase().includes(q)));
  const draw = () => {
    const vis = visible();
    $('#ap-count', el).textContent = `${vis.length} update(s)`;
    $('#ap-body', el).innerHTML = vis.slice(0, 1000).map((u) => `<tr>${can('tech') ? `<td><input type="checkbox" data-key="${esc(u.key)}" ${sel.has(u.key) ? 'checked' : ''}></td>` : ''}
      <td>${esc(u.title)}${u.kb ? ` <span class="small muted mono">${esc(u.kb)}</span>` : ''}${u.severity ? ` ${badge(u.severity, 'bad')}` : ''}</td>
      <td class="small">${esc(catName[u.category] || u.category)}</td><td>${ICONS[u.platform] ? `<span class="os">${ICONS[u.platform]}</span>` : esc(u.platform)}</td>
      <td class="right">${u.devices}</td>
      <td>${u.manual ? approvalBadge(u.manual, 'manual') + (u.decided_by ? ` <span class="small muted">by ${esc(u.decided_by)}</span>` : '')
    : `${u.approved ? badge(`${u.approved} auto-approved`, 'ok') : ''} ${u.denied ? badge(`${u.denied} auto-denied`, 'bad') : ''} ${u.pending ? badge(`${u.pending} need approval`, 'warn') : ''}`}</td></tr>`).join('')
      || '<tr><td colspan="6" class="empty">Nothing here</td></tr>';
    for (const b of $$('[data-ap]', el)) b.disabled = !sel.size;
    const all = $('#ap-all', el);
    if (all) all.checked = vis.length > 0 && vis.every((u) => sel.has(u.key));
  };
  const load = async () => { rows = await api('GET', '/api/patch/approvals'); draw(); };
  $('#ap-filter', el).addEventListener('change', (e) => { filter = e.target.value; sel.clear(); draw(); });
  $('#ap-cat', el).addEventListener('change', draw);
  $('#ap-q', el).addEventListener('input', (e) => { q = e.target.value.toLowerCase(); draw(); });
  el.addEventListener('change', (e) => {
    if (e.target.dataset.key) { e.target.checked ? sel.add(e.target.dataset.key) : sel.delete(e.target.dataset.key); draw(); }
    if (e.target.id === 'ap-all') { for (const u of visible()) e.target.checked ? sel.add(u.key) : sel.delete(u.key); draw(); }
  });
  el.addEventListener('click', guard(async (e) => {
    const b = e.target.closest('[data-ap]');
    if (!b) return;
    const r = await api('POST', '/api/patch/approvals', { keys: [...sel], status: b.dataset.ap });
    toast(`${r.changed} update(s) ${b.dataset.ap === 'reset' ? 'reset to automatic' : b.dataset.ap}`);
    sel.clear();
    await load();
  }));
  await load();
}

async function patchPoliciesTab(el) {
  const [list, clients, meta] = await Promise.all([api('GET', '/api/patch/policies'), api('GET', '/api/clients'), api('GET', '/api/patch/meta')]);
  const catName = Object.fromEntries(meta.categories);
  el.innerHTML = `<div class="row" style="justify-content:space-between;margin-bottom:12px"><p class="small muted" style="margin:0">A device follows the <strong>first</strong> enabled policy in this list that targets it, unless it has its own override (device → Updates tab). Times are in ${esc(meta.timezone)}.</p>
      ${can('admin') ? '<a class="btn primary" href="#/patching/policies/new">+ New patch policy</a>' : ''}</div>
    <div class="card flush"><div class="table-wrap"><table><thead><tr>${can('admin') ? '<th style="width:70px">Order</th>' : ''}<th>Policy</th><th>Applies to</th><th>Maintenance window</th><th>Reboot</th><th>Automatic approval</th><th class="right">Devices</th></tr></thead><tbody>
    ${list.map((p, i) => `<tr class="clickable" data-href="#/patching/policies/${p.id}">${can('admin') ? `<td data-stop><button class="btn sm" data-move="${i}" data-dir="-1" ${i ? '' : 'disabled'} aria-label="Move up">▲</button><button class="btn sm" data-move="${i}" data-dir="1" ${i < list.length - 1 ? '' : 'disabled'} aria-label="Move down">▼</button></td>` : ''}
      <td><strong>${esc(p.name)}</strong> <span class="obj-id">#${p.id}</span>${p.enabled ? '' : ` ${badge('disabled')}`}</td><td class="small">${esc(targetSummary({ ...p.target, platform: p.target.platform }, clients))}</td>
      <td class="small">${esc(windowText(p))}<div class="muted">${p.window.open ? `open until ${esc(p.window.open_until)}` : `next ${esc(p.window.next_start || '—')}`}</div>
        ${[p.options.wake && 'Wake-on-LAN', p.options.restore_point && 'restore point', p.options.daytime && `catch-up after ${p.options.min_uptime} min uptime`].filter(Boolean).map((x) => badge(x, 'info')).join(' ')}</td>
      <td class="small">${esc(REBOOT_TEXT[p.reboot.mode])}${p.reboot.mode === 'notify' ? ` (${p.reboot.delay} min)` : ''}</td>
      <td class="small">${p.approval.auto_approve.length ? `✓ ${p.approval.auto_approve.map((c) => esc(catName[c])).join(', ')}` : ''}${p.approval.auto_deny.length ? `<div>✗ ${p.approval.auto_deny.map((c) => esc(catName[c])).join(', ')}</div>` : ''}${!p.approval.auto_approve.length && !p.approval.auto_deny.length ? '<span class="muted">manual only</span>' : ''}</td>
      <td class="right">${p.devices}</td></tr>`).join('') || `<tr><td colspan="7" class="empty">No patch policies yet</td></tr>`}</tbody></table></div></div>`;
  el.addEventListener('click', guard(async (e) => {
    const b = e.target.closest('[data-move]');
    if (!b) return;
    const ids = list.map((p) => p.id);
    const i = Number(b.dataset.move), j = i + Number(b.dataset.dir);
    [ids[i], ids[j]] = [ids[j], ids[i]];
    await api('POST', '/api/patch/policies/order', { ids });
    router();
  }));
}

async function patchPolicyEdit(view, id) {
  const isNew = id === 'new';
  const [clients, agents, meta, list, gi] = await Promise.all([api('GET', '/api/clients'), api('GET', '/api/agents'), api('GET', '/api/patch/meta'), api('GET', '/api/patch/policies'), api('GET', '/api/groups')]);
  const groups = gi.groups;
  const p = isNew ? { name: '', enabled: true, target: { platform: 'any', clients: [], classes: [], agents: [] }, schedule: { days: [3], start: '03:00', hours: 2 },
    options: { wake: false, restore_point: true, daytime: true, min_uptime: 20 }, reboot: { mode: 'notify', delay: 15 },
    approval: { auto_approve: ['security', 'critical', 'definition'], auto_deny: ['driver', 'feature'] } } : list.find((x) => String(x.id) === String(id));
  if (!p) throw new Error('Patch policy not found');
  const ro = !can('admin');
  const chk = (name, val, label, on) => `<label class="check"><input type="checkbox" name="${name}" value="${val}" ${on ? 'checked' : ''} ${ro ? 'disabled' : ''}> ${label}</label>`;
  const catRadio = (k, l) => {
    const v = p.approval.auto_approve.includes(k) ? 'approve' : p.approval.auto_deny.includes(k) ? 'deny' : 'manual';
    return `<tr><td>${esc(l)}</td>${['approve', 'manual', 'deny'].map((o) => `<td class="center"><input type="radio" name="cat-${k}" value="${o}" ${v === o ? 'checked' : ''} ${ro ? 'disabled' : ''} aria-label="${o} ${esc(l)}"></td>`).join('')}</tr>`;
  };
  view.innerHTML = `<div class="page-head"><div><a href="#/patching/policies" class="small">← Patch policies</a><h1>${isNew ? 'New patch policy' : esc(p.name)}</h1></div>
      ${!isNew && can('admin') ? '<button class="btn danger" id="pp-del">Delete</button>' : ''}</div>
    <form id="pp-form" class="grid cols-2">
      <div class="card"><h2>General</h2>
        <div class="field"><label>Name</label><input type="text" name="name" required maxlength="100" value="${esc(p.name)}" ${ro ? 'disabled' : ''} placeholder="e.g. Workstations – Wednesday night"></div>
        ${chk('enabled', '1', 'Enabled', p.enabled)}
        <h3 style="margin-top:16px">Applies to</h3>
        <div class="field"><label>Platform</label><select name="platform" ${ro ? 'disabled' : ''}>${[['any', 'Any'], ['windows', 'Windows'], ['linux', 'Linux'], ['macos', 'macOS']].map(([k, l]) => `<option value="${k}" ${p.target.platform === k ? 'selected' : ''}>${l}</option>`).join('')}</select></div>
        <div class="field"><label>Device types (none = all)</label><div class="row">${TARGET_CLASSES.map(([k, l]) => chk('classes', k, l, p.target.classes.includes(k))).join('')}</div></div>
        <div class="field"><label>Clients (none = all)</label><div class="check-list">${clients.map((c) => chk('clients', c.id, esc(c.name), p.target.clients.includes(c.id))).join('') || '<span class="muted small">No clients</span>'}</div></div>
        ${targetExtrasHtml(p.target, groups, agents)}
        <details ${p.target.agents.length ? 'open' : ''}><summary class="small">Or pick specific devices (overrides the filters above)</summary>
          <div class="check-list" style="max-height:220px">${agents.map((a) => chk('agents', a.id, `${esc(a.hostname)} <span class="muted small">${esc(a.client_name || '')}</span>`, p.target.agents.includes(a.id))).join('')}</div></details>
      </div>
      <div class="card"><h2>Maintenance window</h2>
        <div class="field"><label>Days</label><div class="row">${DAY_NAMES.map((d, i) => chk('days', i, d, p.schedule.days.includes(i))).join('')}</div></div>
        <div class="form-grid"><div class="field"><label>Start time (${esc(meta.timezone)})</label><input type="time" name="start" value="${esc(p.schedule.start)}" required ${ro ? 'disabled' : ''}></div>
          <div class="field"><label>Length (hours)</label><input type="number" name="hours" min="1" max="12" value="${p.schedule.hours}" ${ro ? 'disabled' : ''}></div></div>
        ${chk('wake', '1', 'Wake sleeping devices with Wake-on-LAN 10 minutes before the window', p.options.wake)}
        ${chk('restore_point', '1', 'Create a Windows restore point before installing (Windows client editions)', p.options.restore_point)}
        ${chk('daytime', '1', 'Catch-up patching: if a device was off during the window, patch it once it has been up for', p.options.daytime)}
        <div class="field" style="margin-left:24px;max-width:200px"><input type="number" name="min_uptime" min="0" max="240" value="${p.options.min_uptime}" ${ro ? 'disabled' : ''} aria-label="Minutes of uptime"><div class="small muted">minutes (gives the user time to get going)</div></div>
        <h3 style="margin-top:16px">Reboot</h3>
        <div class="field"><select name="reboot_mode" ${ro ? 'disabled' : ''}>${Object.entries(REBOOT_TEXT).map(([k, l]) => `<option value="${k}" ${p.reboot.mode === k ? 'selected' : ''}>${l}</option>`).join('')}</select></div>
        <div class="field"><label>Warning time before the reboot (minutes, for "warn the user")</label><input type="number" name="reboot_delay" min="1" max="240" value="${p.reboot.delay}" ${ro ? 'disabled' : ''}></div>
        <div class="small muted">Devices only reboot when an installed update needs it.</div>
      </div>
      <div class="card" style="grid-column:1/-1"><h2>Automatic approval</h2>
        <p class="small muted">New updates of each type are approved or denied automatically. "Manual" types wait under Patch manager → Approvals. A manual decision there always wins.</p>
        <table class="dash" style="max-width:560px"><thead><tr><th>Update type</th><th class="center">Approve</th><th class="center">Manual</th><th class="center">Deny</th></tr></thead>
        <tbody>${meta.categories.map(([k, l]) => catRadio(k, l)).join('')}</tbody></table>
        <div class="field" style="max-width:420px;margin-top:12px"><label>Staged rollout: approve automatically only after an update has been out for (days)</label>
          <input type="number" name="defer_days" min="0" max="90" value="${p.approval.defer_days || 0}" ${ro ? 'disabled' : ''}>
          <div class="small muted">0 = right away. Give a pilot group's policy 0 and everyone else's 7: the pilot devices get updates first, the rest a week later if nothing broke. Policies are matched top to bottom, so put the pilot policy above the broad one.</div></div></div>
      ${ro ? '' : '<div style="grid-column:1/-1"><button class="btn primary">Save patch policy</button></div>'}
    </form>`;
  $('#pp-form').addEventListener('submit', guard(async (e) => {
    e.preventDefault();
    const f = new FormData(e.target);
    const cats = meta.categories.map(([k]) => [k, f.get(`cat-${k}`)]);
    const body = {
      name: f.get('name'), enabled: f.get('enabled') === '1',
      target: { platform: f.get('platform'), classes: f.getAll('classes'), clients: f.getAll('clients').map(Number), agents: f.getAll('agents'), ...readTargetExtras(e.target, groups, agents) },
      schedule: { days: f.getAll('days').map(Number), start: f.get('start'), hours: Number(f.get('hours')) },
      options: { wake: f.get('wake') === '1', restore_point: f.get('restore_point') === '1', daytime: f.get('daytime') === '1', min_uptime: Number(f.get('min_uptime')) },
      reboot: { mode: f.get('reboot_mode'), delay: Number(f.get('reboot_delay')) },
      approval: { auto_approve: cats.filter(([, v]) => v === 'approve').map(([k]) => k), auto_deny: cats.filter(([, v]) => v === 'deny').map(([k]) => k), defer_days: Number(f.get('defer_days')) || 0 },
    };
    const saved = isNew ? await api('POST', '/api/patch/policies', body) : await api('PUT', `/api/patch/policies/${id}`, body);
    toast('Patch policy saved');
    location.hash = isNew ? `#/patching/policies/${saved.id}` : '#/patching/policies';
  }));
  $('#pp-del')?.addEventListener('click', guard(async () => {
    if (!await confirmDialog(`Delete the patch policy "${p.name}"? Devices that used it fall through to the next matching policy.`, { okLabel: 'Delete', danger: true })) return;
    await api('DELETE', `/api/patch/policies/${id}`);
    location.hash = '#/patching/policies';
  }));
}

Object.assign(ACTIONS, {
  'toggle-fav': async () => {
    const href = favHref();
    const favs = state.prefs.favorites || [];
    const on = favs.some((f) => f.href === href);
    // innerText: visible text only (skips hidden object IDs)
    const label = (($('#view h1')?.innerText || $('#page-title')?.innerText || 'Page').replace(/\s+/g, ' ').trim()).slice(0, 80);
    await savePrefs({ favorites: on ? favs.filter((f) => f.href !== href) : [...favs, { href, label }] });
    renderFavs(); syncFavStar();
    toast(on ? 'Removed from Favorites' : `★ ${label} added to Favorites`);
  },
  palette: () => openPalette(),
  'new-menu': (el) => popMenu(el, [
    { label: 'Ticket', icon: '🎫', run: () => newTicketModal() },
    { label: 'Documentation article', icon: '📄', run: () => articleModal(null) },
    { label: 'Password', icon: '🔑', run: () => credentialModal(null) },
    ...(can('admin') ? [{ label: 'Monitor', icon: '📡', href: '#/monitors' }] : []),
    '-',
    { label: 'Client', icon: '🏢', run: () => newClientModal() },
    { label: 'Contact', icon: '👤', run: () => contactModal(null) },
    { label: 'Script', icon: '📜', href: '#/scripts/new' },
    { label: 'Policy (configuration baseline)', icon: '🛡', href: '#/policies/new' },
    ...(can('admin') ? [{ label: 'Patch policy', icon: '🩹', href: '#/patching/policies/new' }] : []),
    { label: 'Network (discovery)', icon: '🌐', href: '#/network' },
  ]),
  bell: (el) => {
    const seen = bellSeen();
    popMenu(el, bellItems.length ? [{ html: '<strong>Your commands & scripts</strong> <span class="small muted">(last 24 h)</span>' }, ...bellItems.slice(0, 15).map((j) => ({
      label: `${j.finished_at > seen ? '● ' : ''}${j.name} — ${j.hostname}`, hint: `${j.status} · ${fmtAgo(j.finished_at)}`, icon: j.status === 'success' ? '✓' : '✗', run: () => openJobModal(j.id),
    }))] : [{ html: '<div class="muted small">Nothing yet. When a command or script you start finishes, it shows up here.</div>' }]);
    try { localStorage.setItem(bellKey(), String(Date.now())); } catch { /* storage blocked */ }
    drawBellBadge();
  },
  'user-menu': (el) => popMenu(el, [
    { html: `<strong>${esc(state.user.username)}</strong> <span class="small muted">${esc(state.user.role)}</span>` },
    { label: 'Preferences', icon: '⚙', run: () => preferencesModal() },
    { label: 'My account, password & two-factor', icon: '🔑', href: '#/settings/account' },
    { label: 'API keys', icon: '🗝', run: () => apiKeysModal() },
    { label: 'API reference', icon: '📘', href: '#/api' },
    { label: 'Technician app for Android', icon: '📱', run: () => phoneAppModal() },
    '-',
    { label: 'Sign out', icon: '⎋', run: () => ACTIONS.logout() },
  ]),
  'new-contact': (el) => contactModal(null, { clientId: el.dataset.client || null }),
  'dev-columns': () => columnChooser(),
});

// ---------------- small markdown renderer (documentation, ticket text) ----------------
/** Escapes first, then turns a safe subset of Markdown into HTML: headings, lists, checklists, quotes, code, bold/italic, links. */
function mdRender(src) {
  const inline = (s) => esc(s)
    .replace(/`([^`]+)`/g, '<code>$1</code>')
    .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
    .replace(/(^|[^*])\*([^*\s][^*]*)\*/g, '$1<em>$2</em>')
    .replace(/\[([^\]]+)\]\(((?:https?:\/\/|mailto:|#\/)[^\s)]+)\)/g, (_, t, u) => `<a href="${u}" ${u.startsWith('#') ? '' : 'target="_blank" rel="noopener"'}>${t}</a>`)
    .replace(/(^|[\s(])(https?:\/\/[^\s<)]+)/g, '$1<a href="$2" target="_blank" rel="noopener">$2</a>');
  const out = [];
  let list = null, para = [], code = null;
  const flush = () => {
    if (para.length) { out.push(`<p>${para.map(inline).join('<br>')}</p>`); para = []; }
    if (list) { out.push(`<${list.tag}>${list.items.join('')}</${list.tag}>`); list = null; }
  };
  for (const line of String(src || '').replace(/\r\n/g, '\n').split('\n')) {
    if (code) { if (/^```/.test(line)) { out.push(`<pre>${esc(code.join('\n'))}</pre>`); code = null; } else code.push(line); continue; }
    if (/^```/.test(line)) { flush(); code = []; continue; }
    let m;
    if ((m = /^(#{1,4})\s+(.*)$/.exec(line))) { flush(); const n = Math.min(4, m[1].length + 1); out.push(`<h${n}>${inline(m[2])}</h${n}>`); continue; }
    if (/^\s*(-{3,}|\*{3,})\s*$/.test(line)) { flush(); out.push('<hr>'); continue; }
    if ((m = /^>\s?(.*)$/.exec(line))) { flush(); out.push(`<blockquote>${inline(m[1])}</blockquote>`); continue; }
    if ((m = /^\s*([-*]|\d+[.)])\s+(.*)$/.exec(line))) {
      if (para.length) flush();
      const tag = /\d/.test(m[1]) ? 'ol' : 'ul';
      if (!list || list.tag !== tag) { flush(); list = { tag, items: [] }; }
      const ck = /^\[( |x)\]\s+(.*)$/i.exec(m[2]);
      list.items.push(ck ? `<li class="ck">${ck[1].trim() ? '☑' : '☐'} ${inline(ck[2])}</li>` : `<li>${inline(m[2])}</li>`);
      continue;
    }
    if (!line.trim()) { flush(); continue; }
    if (list) flush();
    para.push(line);
  }
  if (code) out.push(`<pre>${esc(code.join('\n'))}</pre>`);
  flush();
  return out.join('');
}

// ---------------- ticketing ----------------
const T_STATUS = { new: ['New', 'info'], open: ['Open', 'warn'], pending: ['Waiting on customer', ''], resolved: ['Resolved', 'ok'], closed: ['Closed', ''] };
const T_PRIO = { urgent: ['Urgent', 'bad'], high: ['High', 'warn'], normal: ['Normal', ''], low: ['Low', ''] };
const T_SOURCE = { tech: 'Technician', alert: 'Alert', monitor: 'Monitor', portal: 'Support portal', device: 'From the computer (tray icon)' };
const tStatus = (s) => badge(...(T_STATUS[s] || [s, '']));
const tPrio = (p) => badge(...(T_PRIO[p] || [p, '']));
let ticketMeta = null;
const loadTicketMeta = async () => (ticketMeta = await api('GET', '/api/tickets/meta'));

async function updateTicketBadge() {
  if (!state.user) return;
  const m = await loadTicketMeta();
  const b = $('#nav-tickets');
  if (!b) return;
  const n = m.counts.new;
  b.textContent = n; b.classList.toggle('hidden', !n);
  b.title = `${m.counts.new} new · ${m.counts.unassigned} unassigned · ${m.counts.mine} assigned to you`;
}

function ticketRows(list, { showClient = true } = {}) {
  return list.map((t) => `<tr class="clickable" data-href="#/tickets/${t.id}"><td class="mono small nowrap">#${t.id}</td>
    <td><strong>${esc(t.subject)}</strong><div class="small muted">${[t.hostname ? `🖥 ${esc(t.hostname)}` : '', t.contact_name ? `👤 ${esc(t.contact_name)}` : '', T_SOURCE[t.source] && t.source !== 'tech' ? esc(T_SOURCE[t.source]) : '', t.comments ? `💬 ${t.comments}` : ''].filter(Boolean).join(' · ')}</div></td>
    ${showClient ? `<td class="small">${esc(t.client_name || '—')}</td>` : ''}<td>${tStatus(t.status)}${t.last_customer_reply && t.last_customer_reply >= t.updated_at - 1000 && ['open', 'pending'].includes(t.status) ? ' <span class="badge info">customer replied</span>' : ''}</td>
    <td>${tPrio(t.priority)}</td><td class="small">${esc(t.assignee || '—')}</td><td class="small nowrap" title="${fmtDate(t.updated_at)}">${fmtAgo(t.updated_at)}</td></tr>`).join('');
}
const TICKET_HEAD = (showClient = true) => `<thead><tr><th>#</th><th>Subject</th>${showClient ? '<th>Client</th>' : ''}<th>Status</th><th>Priority</th><th>Assigned</th><th>Updated</th></tr></thead>`;

async function pageTickets(view) {
  const [meta, clients] = await Promise.all([loadTicketMeta(), api('GET', '/api/clients')]);
  const f = state.ticketFilter || (state.ticketFilter = { status: 'active', assignee: '', client_id: '', q: '' });
  view.innerHTML = `<div class="page-head"><div><h1>Tickets</h1><div class="small muted">${meta.counts.active} active · ${meta.counts.new} new · ${meta.counts.unassigned} unassigned · ${meta.counts.mine} assigned to you</div></div>
      ${can('tech') ? '<button class="btn primary" data-action="new-ticket">+ New ticket</button>' : ''}</div>
    <div class="toolbar">
      <select id="tk-status" style="width:auto"><option value="active">Active (new, open, waiting)</option>${meta.statuses.map(([k, l]) => `<option value="${k}">${esc(l)}</option>`).join('')}<option value="all">All</option></select>
      <select id="tk-assignee" style="width:auto"><option value="">Anyone</option><option value="me">Assigned to me</option><option value="-">Unassigned</option>${meta.technicians.map((u) => `<option value="${esc(u)}">${esc(u)}</option>`).join('')}</select>
      <select id="tk-client" style="width:auto"><option value="">All clients</option>${clients.map((c) => `<option value="${c.id}">${esc(c.name)}</option>`).join('')}</select>
      <input type="search" id="tk-q" placeholder="Search subject, #number, device…"></div>
    <div class="card flush"><div class="table-wrap"><table>${TICKET_HEAD()}<tbody id="tk-body"></tbody></table></div></div>
    <p class="small muted">Tickets are opened by technicians, from alerts (Alerts → Ticket), by monitors set to open tickets, and by end users in the <a href="/portal" target="_blank" rel="noopener">support portal</a>.</p>`;
  $('#tk-status').value = f.status; $('#tk-assignee').value = f.assignee; $('#tk-client').value = f.client_id; $('#tk-q').value = f.q;
  const draw = async () => {
    Object.assign(f, { status: $('#tk-status').value, assignee: $('#tk-assignee').value, client_id: $('#tk-client').value, q: $('#tk-q').value.trim() });
    const qs = new URLSearchParams(Object.entries(f).filter(([, v]) => v));
    const list = await api('GET', `/api/tickets?${qs}`);
    if (!$('#tk-body')) return;
    $('#tk-body').innerHTML = ticketRows(list) || '<tr><td colspan="7" class="empty">No tickets</td></tr>';
  };
  let t;
  ['tk-status', 'tk-assignee', 'tk-client'].forEach((id) => $(`#${id}`).addEventListener('change', guard(draw)));
  $('#tk-q').addEventListener('input', () => { clearTimeout(t); t = setTimeout(guard(draw), 250); });
  await draw();
  every(30000, draw);
}

async function newTicketModal({ agentId = null, clientId = null, subject = '' } = {}) {
  const [clients, agents, meta] = await Promise.all([api('GET', '/api/clients'), api('GET', '/api/agents'), ticketMeta ? Promise.resolve(ticketMeta) : loadTicketMeta()]);
  const ag = agentId ? agents.find((a) => a.id === agentId) : null;
  const cid = ag?.client_id || clientId || '';
  const m = openModal('New ticket', `<form id="nt-form">
      <div class="field"><label>Subject</label><input type="text" name="subject" required maxlength="200" value="${esc(subject)}" placeholder="e.g. Outlook keeps asking for the password"></div>
      <div class="form-grid">
        <div class="field"><label>Client</label><select name="client_id" id="nt-client"><option value="">— none —</option>${clients.map((c) => `<option value="${c.id}" ${String(c.id) === String(cid) ? 'selected' : ''}>${esc(c.name)}</option>`).join('')}</select></div>
        <div class="field"><label>Device</label><select name="agent_id" id="nt-agent"></select></div>
        <div class="field"><label>Contact</label><select name="contact_id" id="nt-contact"></select></div>
        <div class="field"><label>Priority</label><select name="priority">${meta.priorities.map(([k, l]) => `<option value="${k}" ${k === 'normal' ? 'selected' : ''}>${esc(l)}</option>`).join('')}</select></div>
        <div class="field"><label>Assign to</label><select name="assignee"><option value="">— nobody —</option>${meta.technicians.map((u) => `<option value="${esc(u)}" ${u === state.user.username ? 'selected' : ''}>${esc(u)}</option>`).join('')}</select></div></div>
      <div class="field"><label>Description</label><textarea name="body" rows="6" maxlength="20000" placeholder="What's wrong, what has been tried, who is affected…"></textarea></div></form>`,
  { wide: true, foot: '<button class="btn" data-action="close-modal">Cancel</button><button class="btn primary" form="nt-form">Create ticket</button>' });
  const fill = async () => {
    const c = $('#nt-client', m).value;
    const devs = agents.filter((a) => !c || String(a.client_id) === c);
    $('#nt-agent', m).innerHTML = `<option value="">— none —</option>${devs.map((a) => `<option value="${a.id}" ${a.id === agentId ? 'selected' : ''}>${esc(a.hostname)}</option>`).join('')}`;
    const contacts = c ? await api('GET', `/api/contacts?client_id=${c}`) : [];
    $('#nt-contact', m).innerHTML = `<option value="">— none —</option>${contacts.map((x) => `<option value="${x.id}" ${ag && x.id === ag.contact_id ? 'selected' : ''}>${esc(x.name)}</option>`).join('')}`;
  };
  $('#nt-client', m).addEventListener('change', guard(fill));
  await fill();
  $('#nt-form', m).addEventListener('submit', guard(async (e) => {
    e.preventDefault();
    const t = await api('POST', '/api/tickets', Object.fromEntries(new FormData(e.target)));
    closeModal(); toast(`Ticket #${t.id} created`); updateTicketBadge().catch(() => {});
    location.hash = `#/tickets/${t.id}`;
  }));
}

async function pageTicket(view, id) {
  const [t, meta] = await Promise.all([api('GET', `/api/tickets/${id}`), loadTicketMeta()]);
  $('#page-title').textContent = `Ticket #${t.id}`;
  const tech = can('tech');
  const sel = (name, opts, cur) => `<select data-tf="${name}" ${tech ? '' : 'disabled'} style="width:100%">${opts.map(([k, l]) => `<option value="${esc(k)}" ${String(k) === String(cur ?? '') ? 'selected' : ''}>${esc(l)}</option>`).join('')}</select>`;
  const msg = (c) => `<div class="tk-msg ${c.author_kind}${c.internal ? ' internal' : ''}">
      <div class="tk-meta"><strong>${esc(c.author || '')}</strong>${c.author_kind === 'contact' ? ' <span class="badge info">customer</span>' : ''}${c.internal && c.author_kind !== 'system' ? ' <span class="badge warn">internal note</span>' : ''}
        <span class="muted small" title="${fmtDate(c.created_at)}">${fmtAgo(c.created_at)}</span></div>
      ${c.author_kind === 'system' ? `<div class="small muted">${esc(c.body)}</div>` : `<div class="md">${mdRender(c.body)}</div>`}</div>`;
  view.innerHTML = `<div class="page-head"><div><div class="small"><a href="#/tickets">← Tickets</a></div>
      <h1>#${t.id} ${esc(t.subject)}</h1><div class="small muted" style="margin-top:4px">${tStatus(t.status)} ${tPrio(t.priority)} · opened ${fmtAgo(t.created_at)} by ${esc(t.created_by || '?')} · ${esc(T_SOURCE[t.source] || t.source)}</div></div>
      <div class="row">${tech && t.status !== 'resolved' && t.status !== 'closed' ? '<button class="btn" data-tk="resolve">✓ Resolve</button>' : ''}${tech && ['resolved', 'closed'].includes(t.status) ? '<button class="btn" data-tk="reopen">Reopen</button>' : ''}
        ${can('admin') ? '<button class="btn danger" data-tk="delete">Delete</button>' : ''}</div></div>
    <div class="tk-layout">
      <div class="card"><div class="tk-thread">${t.thread.map(msg).join('') || '<div class="muted">No messages yet.</div>'}</div>
        ${tech ? `<form id="tk-reply" class="tk-reply"><textarea name="body" rows="4" maxlength="20000" placeholder="Write a reply… (Markdown: **bold**, lists, \`code\`)" required></textarea>
          <div class="row"><label class="check"><input type="checkbox" name="internal"> Internal note (the customer doesn't see it)</label><span class="grow"></span>
            <select name="status" style="width:auto"><option value="">Keep status</option><option value="pending">…and wait on customer</option><option value="resolved">…and resolve</option></select>
            <button class="btn primary">Send</button></div></form>` : ''}</div>
      <div class="card"><h3>Details</h3>
        <div class="field"><label>Status</label>${sel('status', meta.statuses, t.status)}</div>
        <div class="field"><label>Priority</label>${sel('priority', meta.priorities, t.priority)}</div>
        <div class="field"><label>Assigned to</label>${sel('assignee', [['', '— nobody —'], ...meta.technicians.map((u) => [u, u])], t.assignee)}</div>
        <dl class="kv">
          <dt>Client</dt><dd>${t.client_id ? `<a href="#/clients/${t.client_id}">${esc(t.client_name)}</a>` : '—'}</dd>
          <dt>Device</dt><dd>${t.agent_id ? `<a href="#/devices/${t.agent_id}">${esc(t.hostname || t.agent_id)}</a>` : '—'}</dd>
          <dt>Contact</dt><dd>${t.contact_name ? `${esc(t.contact_name)}${t.contact_email ? `<div class="small"><a href="mailto:${esc(t.contact_email)}?subject=${encodeURIComponent(`[Ticket #${t.id}] ${t.subject}`)}">${esc(t.contact_email)}</a></div>` : ''}` : '—'}</dd>
          ${t.alert_id ? `<dt>Alert</dt><dd><a href="#/alerts">Alert ${t.alert_id}</a></dd>` : ''}
          ${t.monitor_id ? `<dt>Monitor</dt><dd><a href="#/monitors">Monitor ${t.monitor_id}</a></dd>` : ''}
          <dt>Updated</dt><dd>${fmtDate(t.updated_at)}</dd>${t.resolved_at ? `<dt>Resolved</dt><dd>${fmtDate(t.resolved_at)}</dd>` : ''}
        </dl>
        ${t.agent_id && tech ? `<div class="row" style="margin-top:12px"><a class="btn sm" href="#/devices/${t.agent_id}">Open device</a><a class="btn sm" href="#/devices/${t.agent_id}/history">History</a><a class="btn sm" href="#/devices/${t.agent_id}/docs">Docs & passwords</a></div>` : ''}</div>
    </div>`;
  const thread = $('.tk-thread', view);
  thread.scrollTop = thread.scrollHeight;
  view.addEventListener('change', guard(async (e) => {
    const k = e.target.dataset.tf;
    if (!k) return;
    await api('PUT', `/api/tickets/${t.id}`, { [k]: e.target.value || null });
    toast('Ticket updated'); updateTicketBadge().catch(() => {}); router();
  }), { signal: state.pageAbort.signal });
  view.addEventListener('click', guard(async (e) => {
    const op = e.target.closest('[data-tk]')?.dataset.tk;
    if (op === 'resolve' || op === 'reopen') { await api('PUT', `/api/tickets/${t.id}`, { status: op === 'resolve' ? 'resolved' : 'open' }); updateTicketBadge().catch(() => {}); router(); }
    if (op === 'delete' && await confirmDialog(`Delete ticket #${t.id} and its whole conversation? This can't be undone.`, { okLabel: 'Delete', danger: true })) {
      await api('DELETE', `/api/tickets/${t.id}`); toast('Ticket deleted'); location.hash = '#/tickets';
    }
  }), { signal: state.pageAbort.signal });
  $('#tk-reply')?.addEventListener('submit', guard(async (e) => {
    e.preventDefault();
    const f = new FormData(e.target);
    await api('POST', `/api/tickets/${t.id}/comments`, { body: f.get('body'), internal: !!f.get('internal'), status: f.get('status') || undefined });
    toast(f.get('internal') ? 'Note added' : 'Reply sent'); router();
  }));
}

async function devTickets(el, a) {
  const list = await api('GET', `/api/tickets?status=all&agent_id=${encodeURIComponent(a.id)}`);
  el.innerHTML = `<div class="row" style="justify-content:space-between;margin-bottom:12px"><span class="small muted">${list.length} ticket(s) for this device</span>
      ${can('tech') ? `<button class="btn primary" data-action="new-ticket" data-agent="${a.id}">+ New ticket</button>` : ''}</div>
    <div class="card flush"><div class="table-wrap"><table>${TICKET_HEAD(false)}<tbody>${ticketRows(list, { showClient: false }) || '<tr><td colspan="6" class="empty">No tickets for this device</td></tr>'}</tbody></table></div></div>`;
}

// ---------------- custom monitors & auto-remediation ----------------
const MON_STATE = { fail: ['Failing', 'bad'], ok: ['OK', 'ok'], pending: ['Pending', 'warn'], waiting: ['Waiting for data', 'info'] };
function monitorSummary(m, types) {
  const t = types[m.type];
  const p = m.params;
  const bits = {
    cpu: `above ${p.threshold}% for ${p.minutes} min`, memory: `above ${p.threshold}% for ${p.minutes} min`, disk: `${p.mount || 'any drive'} above ${p.threshold}%`,
    offline: `offline > ${p.minutes} min`, uptime: `up > ${p.days} days`, reboot_pending: `pending > ${p.hours} h`, service: p.name, process: `${p.name}, every ${p.interval} min`,
    port: `${p.host}:${p.port}, every ${p.interval} min`, event_log: `${p.log} IDs ${p.ids} in ${p.minutes} min`, software_missing: `"${p.name}"`, software_present: `"${p.name}"`,
    script: `every ${p.interval} min`,
  }[m.type] || '';
  return `${esc(t?.label || m.type)}${bits ? `: <span class="mono small">${esc(bits)}</span>` : ''}`;
}
function monTargetSummary(t, clients) {
  if (t.agents?.length) return `${t.agents.length} selected device(s)`;
  const parts = [t.platform && t.platform !== 'any' ? PLATFORM_NAME[t.platform] : 'All platforms'];
  if (t.classes?.length) parts.push(t.classes.map((c) => (CLASS_INFO[c] || [c])[0].toLowerCase() + 's').join(', '));
  if (t.clients?.length) parts.push(t.clients.map((id) => clients.find((c) => c.id === id)?.name || `#${id}`).join(', '));
  return parts.join(' · ');
}

async function pageMonitors(view) {
  const open = new Set(state.monOpen || []);
  const clients = await api('GET', '/api/clients');
  const draw = async () => {
    const d = await api('GET', '/api/monitors');
    if (!view.isConnected) return;
    const failing = d.monitors.reduce((n, m) => n + m.failing, 0);
    view.innerHTML = `<div class="page-head"><div><h1>Monitors</h1>
        <div class="small muted">Conditions checked on groups of devices. When one fails HostPilot raises an alert, can open a ticket and can fix it automatically (restart the service or run a script).</div></div>
        ${can('admin') ? '<button class="btn primary" data-mon="new">+ New monitor</button>' : ''}</div>
      <div class="tiles"><div class="tile"><div class="l">Monitors</div><div class="v">${d.monitors.length}</div></div>
        <div class="tile ${failing ? 'bad' : 'ok'}"><div class="l">Failing checks</div><div class="v">${failing}</div></div>
        <div class="tile"><div class="l">With auto-fix</div><div class="v">${d.monitors.filter((m) => m.actions.restart_service || m.actions.fix_script_id).length}</div></div>
        <div class="tile"><div class="l">Open a ticket on failure</div><div class="v">${d.monitors.filter((m) => m.actions.ticket).length}</div></div></div>
      ${d.monitors.length ? '' : `<div class="card" style="margin-bottom:16px"><h2>Start with a ready-made monitor</h2><div class="tpl-grid">${d.templates.map((t, i) => `<div class="tpl">
          <strong>${esc(t.name)}</strong><div class="small muted">${monitorSummary(t, d.types)}${t.actions.restart_service ? ' · auto-restart' : ''}${t.actions.ticket ? ' · opens a ticket' : ''}</div>
          ${can('admin') ? `<button class="btn sm" data-tpl="${i}">Add</button>` : ''}</div>`).join('')}</div></div>`}
      ${d.monitors.map((m) => `<div class="card mon-card ${m.enabled ? '' : 'disabled'}" style="margin-bottom:12px">
        <div class="row" style="justify-content:space-between">
          <button type="button" class="linkish" data-open="${m.id}"><strong>${open.has(m.id) ? '▾' : '▸'} ${esc(m.name)}</strong> <span class="obj-id">#${m.id}</span></button>
          <div class="row">${m.enabled ? '' : badge('disabled')}${badge(m.severity)}${m.failing ? badge(`${m.failing} failing`, 'bad') : m.ok ? badge(`${m.ok} OK`, 'ok') : badge('waiting', 'info')}
            ${can('tech') && m.enabled && d.types[m.type]?.device ? `<button class="btn sm" data-mon="check" data-id="${m.id}">Check now</button>` : ''}
            ${can('admin') ? `<button class="btn sm" data-mon="edit" data-id="${m.id}">Edit</button>` : ''}</div></div>
        <div class="small" style="margin-top:6px">${monitorSummary(m, d.types)}</div>
        <div class="small muted">${esc(monTargetSummary(m.target, clients))} · ${m.targets} device(s)${m.actions.restart_service ? ' · 🔧 restarts the service' : ''}${m.actions.fix_script_id ? ' · 🔧 runs a fix script' : ''}${m.actions.ticket ? ' · 🎫 opens a ticket' : ''}</div>
        ${open.has(m.id) ? `<div class="table-wrap" style="margin-top:10px"><table><thead><tr><th>Device</th><th>State</th><th>Detail</th><th>Checked</th></tr></thead><tbody>
          ${m.devices.map((dv) => `<tr class="clickable" data-href="#/devices/${dv.id}"><td>${ICONS[dv.platform] ? `<span class="os">${ICONS[dv.platform]}</span>` : ''}<strong>${esc(dv.hostname)}</strong></td>
            <td class="nowrap">${badge(...(MON_STATE[dv.state] || [dv.state, '']))}${dv.remediations ? ` <span class="small muted" title="Automatic fixes run in this incident">🔧×${dv.remediations}</span>` : ''}</td>
            <td class="small">${esc(dv.detail)}</td><td class="small nowrap">${dv.checked_at ? fmtAgo(dv.checked_at) : '—'}</td></tr>`).join('') || '<tr><td colspan="4" class="empty">No devices match the targets</td></tr>'}
          </tbody></table></div>` : ''}</div>`).join('')}`;
    return d;
  };
  let data = await draw();
  view.addEventListener('click', guard(async (e) => {
    const o = e.target.closest('[data-open]');
    if (o) { const id = Number(o.dataset.open); open.has(id) ? open.delete(id) : open.add(id); state.monOpen = [...open]; data = await draw(); return; }
    const tpl = e.target.closest('[data-tpl]');
    if (tpl) { await api('POST', '/api/monitors', data.templates[Number(tpl.dataset.tpl)]); toast('Monitor added'); data = await draw(); return; }
    const b = e.target.closest('[data-mon]');
    if (!b) return;
    if (b.dataset.mon === 'new') monitorModal(null, data, async () => { data = await draw(); });
    if (b.dataset.mon === 'edit') monitorModal(data.monitors.find((m) => m.id === Number(b.dataset.id)), data, async () => { data = await draw(); });
    if (b.dataset.mon === 'check') { await api('POST', `/api/monitors/${b.dataset.id}/check`); toast('Checks run on online devices within a minute'); }
  }), { signal: state.pageAbort.signal });
  every(30000, async () => { data = await draw(); });
}

async function monitorModal(mon, d, onSaved) {
  const [clients, scripts, agents, gi] = await Promise.all([api('GET', '/api/clients'), api('GET', '/api/scripts'), api('GET', '/api/agents'), api('GET', '/api/groups')]);
  const devGroups = gi.groups;
  const v = mon || { name: '', type: 'service', enabled: true, severity: 'warning', target: { platform: 'any', clients: [], classes: [], agents: [] }, params: {}, actions: { max_fixes: 3 } };
  const groups = [...new Set(Object.values(d.types).map((t) => t.group))];
  const m = openModal(mon ? `Edit monitor: ${mon.name}` : 'New monitor', `<form id="mon-form">
      <div class="form-grid"><div class="field"><label>Name</label><input type="text" name="name" required maxlength="100" value="${esc(v.name)}" placeholder="e.g. SQL Server stopped"></div>
        <div class="field"><label>Condition</label><select name="type" id="mon-type">${groups.map((g) => `<optgroup label="${esc(g)}">${Object.entries(d.types).filter(([, t]) => t.group === g).map(([k, t]) => `<option value="${k}" ${k === v.type ? 'selected' : ''}>${esc(t.label)}</option>`).join('')}</optgroup>`).join('')}</select></div></div>
      <div class="form-grid" id="mon-params"></div>
      <h3 style="margin-top:8px">Devices</h3>
      <div class="form-grid"><div class="field"><label>Platform</label><select name="platform">${[['any', 'All platforms'], ['windows', 'Windows'], ['linux', 'Linux'], ['macos', 'macOS'], ['android', 'Android'], ['pfsense', 'pfSense / OPNsense'], ['busybox', 'BusyBox / OpenWrt']].map(([k, l]) => `<option value="${k}" ${k === (v.target.platform || 'any') ? 'selected' : ''}>${l}</option>`).join('')}</select></div>
        <div class="field"><label>Device types (none = all)</label><div class="row">${Object.entries(CLASS_INFO).map(([k, [l]]) => `<label class="check"><input type="checkbox" name="cls-${k}" ${(v.target.classes || []).includes(k) ? 'checked' : ''}> ${esc(l)}</label>`).join('')}</div></div></div>
      <div class="field"><label>Clients (none = all)</label><div class="check-list">${clients.map((c) => `<label class="check"><input type="checkbox" name="cl-${c.id}" ${(v.target.clients || []).includes(c.id) ? 'checked' : ''}> ${esc(c.name)}</label>`).join('') || '<span class="muted small">No clients</span>'}</div></div>
      ${targetExtrasHtml(v.target, devGroups, agents)}
      <details ${v.target.agents?.length ? 'open' : ''}><summary class="small">Or pick specific devices (overrides the filters above)</summary><div class="check-list">${agents.map((a) => `<label class="check"><input type="checkbox" name="ag-${a.id}" ${(v.target.agents || []).includes(a.id) ? 'checked' : ''}> ${esc(a.hostname)}</label>`).join('')}</div></details>
      <h3 style="margin-top:14px">When it fails</h3>
      <div class="form-grid"><div class="field"><label>Alert severity</label><select name="severity">${d.severities.map((s) => `<option ${s === v.severity ? 'selected' : ''}>${s}</option>`).join('')}</select></div>
        <div class="field"><label>Automatic fix: run a script</label><select name="fix_script_id"><option value="">— none —</option>${scripts.map((s) => `<option value="${s.id}" ${s.id === v.actions.fix_script_id ? 'selected' : ''}>${esc(s.name)} (${esc(s.shell)})</option>`).join('')}</select></div>
        <div class="field"><label>Max. automatic fixes per day</label><input type="number" name="max_fixes" min="1" max="20" value="${v.actions.max_fixes || 3}"></div></div>
      <label class="check" id="mon-fix-wrap"><input type="checkbox" name="restart_service" ${v.actions.restart_service ? 'checked' : ''}> <span id="mon-fix-label"></span></label>
      <label class="check"><input type="checkbox" name="ticket" ${v.actions.ticket ? 'checked' : ''}> Open a ticket too</label>
      <label class="check"><input type="checkbox" name="enabled" ${v.enabled ? 'checked' : ''}> Enabled</label>
      <p class="small muted">The alert resolves by itself when the condition is OK again. A fix runs once per failure, then again after 30 minutes if it's still failing, up to the daily limit.</p></form>`,
  { wide: true, foot: `${mon ? '<button class="btn danger" id="mon-del">Delete</button><span class="grow"></span>' : ''}<button class="btn" data-action="close-modal">Cancel</button><button class="btn primary" form="mon-form">Save</button>` });
  const drawParams = () => {
    const type = $('#mon-type', m).value, def = d.types[type];
    const cur = type === v.type ? v.params : {};
    $('#mon-params', m).innerHTML = def.p.map(([k, label, kind, dflt]) => `<div class="field"><label>${esc(label)}</label>${kind === 'script'
      ? `<select name="p-${k}">${scripts.map((s) => `<option value="${s.id}" ${s.id === cur[k] ? 'selected' : ''}>${esc(s.name)}</option>`).join('')}</select>`
      : `<input name="p-${k}" type="${kind === 'num' ? 'number' : 'text'}" ${kind === 'num' ? 'min="0" step="any"' : ''} value="${esc(cur[k] ?? dflt ?? '')}">`}</div>`).join('')
      + (def.platforms ? `<div class="field"><label>&nbsp;</label><div class="small muted">${def.platforms.map((p) => PLATFORM_NAME[p]).join(', ')} only</div></div>` : '');
    $('#mon-fix-wrap', m).classList.toggle('hidden', !def.fix);
    $('#mon-fix-label', m).textContent = def.fix || '';
  };
  $('#mon-type', m).addEventListener('change', drawParams);
  drawParams();
  $('#mon-form', m).addEventListener('submit', guard(async (e) => {
    e.preventDefault();
    const f = new FormData(e.target);
    const type = f.get('type');
    const body = {
      name: f.get('name'), type, severity: f.get('severity'), enabled: !!f.get('enabled'),
      target: {
        platform: f.get('platform'), classes: Object.keys(CLASS_INFO).filter((k) => f.get(`cls-${k}`)),
        clients: clients.filter((c) => f.get(`cl-${c.id}`)).map((c) => c.id), agents: agents.filter((a) => f.get(`ag-${a.id}`)).map((a) => a.id),
        ...readTargetExtras(e.target, devGroups, agents),
      },
      params: Object.fromEntries(d.types[type].p.map(([k]) => [k, f.get(`p-${k}`)])),
      actions: { fix_script_id: f.get('fix_script_id') || null, restart_service: !!f.get('restart_service'), ticket: !!f.get('ticket'), max_fixes: f.get('max_fixes') },
    };
    if (mon) await api('PUT', `/api/monitors/${mon.id}`, body); else await api('POST', '/api/monitors', body);
    closeModal(); toast('Monitor saved'); onSaved();
  }));
  $('#mon-del', m)?.addEventListener('click', guard(async () => {
    if (!await confirmDialog(`Delete the monitor "${mon.name}"? Its open alerts are resolved.`, { okLabel: 'Delete', danger: true })) return;
    await api('DELETE', `/api/monitors/${mon.id}`); toast('Monitor deleted'); onSaved();
  }));
}

// ---------------- IT documentation & password vault ----------------
async function pageDocs(view, tab = 'articles') {
  if (tab === 'article') return; // handled by pageDocArticle
  const clients = await api('GET', '/api/clients');
  const cid = state.docsClient || '';
  const tabs = [['articles', 'Articles'], ...(can('tech') ? [['passwords', 'Passwords']] : [])];
  view.innerHTML = `<div class="page-head"><div><h1>Documentation</h1><div class="small muted">Procedures, network notes and passwords per client, linked to devices.</div></div>
      <div class="row"><select id="dc-client" style="width:auto"><option value="">All clients</option><option value="global">General (no client)</option>${clients.map((c) => `<option value="${c.id}" ${String(c.id) === String(cid) ? 'selected' : ''}>${esc(c.name)}</option>`).join('')}</select>
      ${can('tech') ? `<button class="btn primary" data-action="${tab === 'passwords' ? 'new-credential' : 'new-article'}">${tab === 'passwords' ? '+ New password' : '+ New article'}</button>` : ''}</div></div>
    <nav class="tabs">${tabs.map(([k, l]) => `<a href="#/docs/${k}" class="${k === tab ? 'active' : ''}">${l}</a>`).join('')}</nav>
    <div class="toolbar"><input type="search" id="dc-q" placeholder="${tab === 'passwords' ? 'Search name, username, URL, device…' : 'Search titles and text…'}"></div><div id="dc-body"></div>`;
  $('#dc-client').value = cid;
  const draw = async () => {
    state.docsClient = $('#dc-client').value;
    const c = state.docsClient;
    const q = $('#dc-q').value.toLowerCase();
    if (tab === 'passwords') {
      const list = (await api('GET', `/api/credentials${c && c !== 'global' ? `?client_id=${c}` : ''}`)).filter((x) => c !== 'global');
      $('#dc-body').innerHTML = credTable(list.filter((x) => !q || [x.name, x.username, x.url, x.hostname, x.client_name, x.notes].join(' ').toLowerCase().includes(q)), { showClient: !c });
      return;
    }
    const list = await api('GET', `/api/docs${c ? `?client_id=${c}` : ''}`);
    const rows = list.filter((d) => !q || `${d.title} ${d.body} ${d.category}`.toLowerCase().includes(q));
    const cats = [...new Set(rows.map((d) => d.category || 'General'))];
    $('#dc-body').innerHTML = rows.length ? cats.map((cat) => `<h2 style="margin:16px 0 8px">${esc(cat)}</h2><div class="card flush"><div class="table-wrap"><table><tbody>
        ${rows.filter((d) => (d.category || 'General') === cat).map((d) => `<tr class="clickable" data-href="#/docs/article/${d.id}"><td><strong>📄 ${esc(d.title)}</strong>
          <div class="small muted">${esc(d.body.replace(/[#*`>\[\]()_-]/g, ' ').replace(/\s+/g, ' ').slice(0, 140))}</div></td>
          <td class="small">${esc(d.client_name || 'General')}</td><td class="small nowrap">${d.agent_ids.length ? `🖥 ${d.agent_ids.length}` : ''}</td>
          <td class="small nowrap muted">${fmtAgo(d.updated_at)} · ${esc(d.updated_by || '')}</td></tr>`).join('')}</tbody></table></div></div>`).join('')
      : `<div class="card empty-card">${q ? 'Nothing matches.' : 'No articles yet. Write down how things are set up: the network, the backup, onboarding steps, vendor contacts…'}</div>`;
  };
  $('#dc-client').addEventListener('change', guard(draw));
  let t;
  $('#dc-q').addEventListener('input', () => { clearTimeout(t); t = setTimeout(guard(draw), 200); });
  bindCredActions(view, draw);
  await draw();
}

function credTable(list, { showClient = true, showDevice = true } = {}) {
  return `<div class="card flush"><div class="table-wrap"><table><thead><tr><th>Name</th>${showClient ? '<th>Client</th>' : ''}${showDevice ? '<th>Device</th>' : ''}<th>Username</th><th>Password</th><th>Updated</th><th></th></tr></thead><tbody>
    ${list.map((c) => `<tr><td><strong>🔑 ${esc(c.name)}</strong>${c.url ? `<div class="small">${/^https?:\/\//i.test(c.url) ? `<a href="${esc(c.url)}" target="_blank" rel="noopener">${esc(c.url)}</a>` : `<span class="mono">${esc(c.url)}</span>`}</div>` : ''}${c.notes ? `<div class="small muted">${esc(c.notes.slice(0, 120))}</div>` : ''}</td>
      ${showClient ? `<td class="small">${esc(c.client_name || '')}</td>` : ''}${showDevice ? `<td class="small">${c.agent_id ? `<a href="#/devices/${c.agent_id}/docs">${esc(c.hostname || '')}</a>` : '—'}</td>` : ''}
      <td class="mono small">${c.username ? `${esc(c.username)} <button class="btn xs" data-copy-text="${esc(c.username)}" title="Copy username">⧉</button>` : ''}</td>
      <td class="mono small nowrap">${c.has_secret ? `<span data-secret="${c.id}">••••••••</span> <button class="btn xs" data-reveal="${c.id}" title="Show (logged in the audit log)">👁</button><button class="btn xs" data-copy-secret="${c.id}" title="Copy password">⧉</button>` : '<span class="muted">—</span>'}</td>
      <td class="small nowrap muted">${fmtAgo(c.updated_at)}</td><td class="right"><button class="btn sm" data-edit-cred="${c.id}">Edit</button></td></tr>`).join('')
      || '<tr><td colspan="7" class="empty">No passwords stored</td></tr>'}</tbody></table></div></div>
    <p class="small muted">Passwords are encrypted on the server (AES-256-GCM). Showing or copying one is recorded in the audit log.</p>`;
}
function bindCredActions(root, redraw) {
  let cache = [];
  root.addEventListener('click', guard(async (e) => {
    const r = e.target.closest('[data-reveal]');
    if (r) {
      const { secret } = await api('POST', `/api/credentials/${r.dataset.reveal}/reveal`);
      const span = $(`[data-secret="${r.dataset.reveal}"]`, root);
      span.textContent = secret;
      setTimeout(() => { if (span.isConnected) span.textContent = '••••••••'; }, 30000);
      return;
    }
    const cp = e.target.closest('[data-copy-secret]');
    if (cp) { const { secret } = await api('POST', `/api/credentials/${cp.dataset.copySecret}/reveal`); await copyText(secret); return; }
    const ct = e.target.closest('[data-copy-text]');
    if (ct) { await copyText(ct.dataset.copyText); return; }
    const ed = e.target.closest('[data-edit-cred]');
    if (ed) {
      cache = await api('GET', '/api/credentials');
      credentialModal(cache.find((x) => String(x.id) === ed.dataset.editCred), { onSaved: redraw });
    }
  }), { signal: state.pageAbort.signal });
}

async function credentialModal(c, { clientId = null, agentId = null, onSaved = () => router() } = {}) {
  const [clients, agents] = await Promise.all([api('GET', '/api/clients'), api('GET', '/api/agents')]);
  const v = c || { client_id: clientId || agents.find((a) => a.id === agentId)?.client_id || state.docsClient || '', agent_id: agentId };
  const m = openModal(c ? `Edit ${c.name}` : 'New password', `<form id="cr-form" autocomplete="off"><div class="form-grid">
      <div class="field"><label>Name</label><input type="text" name="name" required maxlength="150" value="${esc(v.name || '')}" placeholder="e.g. Firewall admin, Microsoft 365 global admin"></div>
      <div class="field"><label>Client</label><select name="client_id" id="cr-client">${clients.map((x) => `<option value="${x.id}" ${String(x.id) === String(v.client_id) ? 'selected' : ''}>${esc(x.name)}</option>`).join('')}</select></div>
      <div class="field"><label>Device (optional)</label><select name="agent_id" id="cr-agent"></select></div>
      <div class="field"><label>Username</label><input type="text" name="username" maxlength="200" value="${esc(v.username || '')}" autocomplete="off"></div>
      <div class="field"><label>Password</label><input type="password" name="secret" maxlength="5000" autocomplete="new-password" placeholder="${c?.has_secret ? 'Leave empty to keep the saved one' : ''}">
        <div class="row small"><label class="check"><input type="checkbox" id="cr-show"> show</label><button type="button" class="btn xs" id="cr-gen">Generate</button></div></div>
      <div class="field"><label>URL / address</label><input type="text" name="url" maxlength="500" value="${esc(v.url || '')}" placeholder="https://192.168.1.1 or rdp://server01"></div></div>
      <div class="field"><label>Notes</label><textarea name="notes" maxlength="5000">${esc(v.notes || '')}</textarea></div></form>`,
  { foot: `${c ? '<button class="btn danger" id="cr-del">Delete</button><span class="grow"></span>' : ''}<button class="btn" data-action="close-modal">Cancel</button><button class="btn primary" form="cr-form">Save</button>` });
  if (!clients.length) { $('#cr-form', m).innerHTML = '<p>Create a client first.</p>'; return; }
  const fill = () => {
    const cl = $('#cr-client', m).value;
    $('#cr-agent', m).innerHTML = `<option value="">— none —</option>${agents.filter((a) => String(a.client_id) === cl).map((a) => `<option value="${a.id}" ${a.id === v.agent_id ? 'selected' : ''}>${esc(a.hostname)}</option>`).join('')}`;
  };
  $('#cr-client', m).addEventListener('change', fill);
  fill();
  $('#cr-show', m).addEventListener('change', (e) => { m.querySelector('[name=secret]').type = e.target.checked ? 'text' : 'password'; });
  $('#cr-gen', m).addEventListener('click', () => {
    const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789!@#$%*-_=+';
    const r = crypto.getRandomValues(new Uint32Array(20));
    const inp = m.querySelector('[name=secret]');
    inp.value = [...r].map((n) => chars[n % chars.length]).join(''); inp.type = 'text'; $('#cr-show', m).checked = true;
  });
  $('#cr-form', m).addEventListener('submit', guard(async (e) => {
    e.preventDefault();
    const body = Object.fromEntries(new FormData(e.target));
    if (c && !body.secret) delete body.secret;
    if (c) await api('PUT', `/api/credentials/${c.id}`, body); else await api('POST', '/api/credentials', body);
    closeModal(); toast('Password saved'); onSaved();
  }));
  $('#cr-del', m)?.addEventListener('click', guard(async () => {
    if (!await confirmDialog(`Delete the password "${c.name}"? It can't be recovered.`, { okLabel: 'Delete', danger: true })) return;
    await api('DELETE', `/api/credentials/${c.id}`); closeModal(); toast('Password deleted'); onSaved();
  }));
}

async function pageDocArticle(view, id) {
  const d = await api('GET', `/api/docs/${id}`);
  $('#page-title').textContent = d.title;
  view.innerHTML = `<div class="page-head"><div><div class="small"><a href="#/docs/articles">← Documentation</a></div><h1>${esc(d.title)}</h1>
      <div class="small muted" style="margin-top:4px">${esc(d.client_name || 'General')}${d.category ? ` · ${esc(d.category)}` : ''} · updated ${fmtAgo(d.updated_at)} by ${esc(d.updated_by || '?')}</div></div>
      <div class="row"><button class="btn" id="da-print">Print</button>${can('tech') ? '<button class="btn primary" id="da-edit">Edit</button>' : ''}</div></div>
    <div class="grid doc-layout"><div class="card md doc-body">${mdRender(d.body) || '<p class="muted">Empty article.</p>'}</div>
      ${d.devices.length ? `<div class="card"><h3>Related devices</h3><table class="dash"><tbody>${d.devices.map((a) => `<tr class="clickable" data-href="#/devices/${a.id}"><td>${ICONS[a.platform] ? `<span class="os">${ICONS[a.platform]}</span>` : ''}${esc(a.hostname)}</td></tr>`).join('')}</tbody></table></div>` : ''}</div>`;
  $('#da-print').addEventListener('click', () => window.print());
  $('#da-edit')?.addEventListener('click', () => articleModal(d));
}

async function articleModal(d, { clientId = null, agentId = null } = {}) {
  const [clients, agents] = await Promise.all([api('GET', '/api/clients'), api('GET', '/api/agents')]);
  const v = d || { client_id: clientId || agents.find((a) => a.id === agentId)?.client_id || (state.docsClient && state.docsClient !== 'global' ? state.docsClient : ''), agent_ids: agentId ? [agentId] : [], body: '', category: '' };
  const m = openModal(d ? `Edit ${d.title}` : 'New article', `<form id="ar-form"><div class="form-grid">
      <div class="field"><label>Title</label><input type="text" name="title" required maxlength="200" value="${esc(v.title || '')}" placeholder="e.g. Network layout, Backup procedure"></div>
      <div class="field"><label>Client</label><select name="client_id" id="ar-client"><option value="">General (all clients)</option>${clients.map((x) => `<option value="${x.id}" ${String(x.id) === String(v.client_id ?? '') ? 'selected' : ''}>${esc(x.name)}</option>`).join('')}</select></div>
      <div class="field"><label>Category</label><input type="text" name="category" maxlength="60" value="${esc(v.category || '')}" placeholder="e.g. Network, Procedures, Vendors" list="ar-cats"><datalist id="ar-cats">${['Network', 'Procedures', 'Onboarding', 'Backup', 'Vendors', 'Licenses', 'Servers'].map((x) => `<option value="${x}">`).join('')}</datalist></div></div>
      <div class="field"><div class="row" style="justify-content:space-between"><label>Text <span class="small muted">(Markdown: # heading, **bold**, - list, - [ ] checklist, \`code\`, [link](https://…))</span></label>
        <button type="button" class="btn xs" id="ar-prev">Preview</button></div>
        <textarea name="body" rows="16" class="mono" maxlength="200000">${esc(v.body || '')}</textarea><div class="card md hidden" id="ar-preview" style="max-height:420px;overflow:auto"></div></div>
      <details ${v.agent_ids.length ? 'open' : ''}><summary class="small">Related devices (${v.agent_ids.length})</summary><div class="check-list" id="ar-agents"></div></details></form>`,
  { wide: true, foot: `${d ? '<button class="btn danger" id="ar-del">Delete</button><span class="grow"></span>' : ''}<button class="btn" data-action="close-modal">Cancel</button><button class="btn primary" form="ar-form">Save</button>` });
  const chosen = new Set(v.agent_ids);
  const fill = () => {
    $$('#ar-agents input', m).forEach((i) => (i.checked ? chosen.add(i.value) : chosen.delete(i.value)));
    const cl = $('#ar-client', m).value;
    $('#ar-agents', m).innerHTML = agents.filter((a) => !cl || String(a.client_id) === cl || chosen.has(a.id)).map((a) => `<label class="check"><input type="checkbox" value="${a.id}" ${chosen.has(a.id) ? 'checked' : ''}> ${esc(a.hostname)}</label>`).join('') || '<span class="muted small">No devices</span>';
  };
  $('#ar-client', m).addEventListener('change', fill);
  fill();
  $('#ar-prev', m).addEventListener('click', () => {
    const p = $('#ar-preview', m), ta = m.querySelector('[name=body]');
    const show = p.classList.contains('hidden');
    p.innerHTML = mdRender(ta.value) || '<p class="muted">Nothing yet.</p>';
    p.classList.toggle('hidden', !show); ta.classList.toggle('hidden', show);
    $('#ar-prev', m).textContent = show ? 'Edit' : 'Preview';
  });
  $('#ar-form', m).addEventListener('submit', guard(async (e) => {
    e.preventDefault();
    $$('#ar-agents input', m).forEach((i) => (i.checked ? chosen.add(i.value) : chosen.delete(i.value)));
    const body = { ...Object.fromEntries(new FormData(e.target)), agent_ids: [...chosen] };
    const saved = d ? await api('PUT', `/api/docs/${d.id}`, body) : await api('POST', '/api/docs', body);
    closeModal(); toast('Article saved');
    if (location.hash === `#/docs/article/${saved.id}`) router(); else location.hash = `#/docs/article/${saved.id}`;
  }));
  $('#ar-del', m)?.addEventListener('click', guard(async () => {
    if (!await confirmDialog(`Delete the article "${d.title}"?`, { okLabel: 'Delete', danger: true })) return;
    await api('DELETE', `/api/docs/${d.id}`); closeModal(); toast('Article deleted'); location.hash = '#/docs/articles';
  }));
}

async function devDocs(el, a) {
  const [docs, creds] = await Promise.all([api('GET', `/api/docs?agent_id=${encodeURIComponent(a.id)}`), can('tech') ? api('GET', `/api/credentials?agent_id=${encodeURIComponent(a.id)}`) : Promise.resolve(null)]);
  el.innerHTML = `<div class="card flush" style="margin-bottom:16px"><div class="row" style="justify-content:space-between;padding:14px 16px 0"><h2 style="margin:0">Articles</h2>
      ${can('tech') ? `<button class="btn sm" data-action="new-article" data-agent="${a.id}">+ New article</button>` : ''}</div>
    <div class="table-wrap" style="margin-top:8px"><table><tbody>${docs.map((d) => `<tr class="clickable" data-href="#/docs/article/${d.id}"><td><strong>📄 ${esc(d.title)}</strong> <span class="small muted">${esc(d.category || '')}</span></td>
      <td class="small muted">${d.agent_ids.includes(a.id) ? 'linked to this device' : `all ${esc(d.client_name || '')} devices`}</td><td class="small nowrap muted">${fmtAgo(d.updated_at)}</td></tr>`).join('')
      || '<tr><td class="empty">No articles for this device or its client</td></tr>'}</tbody></table></div></div>
    ${creds ? `<div class="row" style="justify-content:space-between;margin-bottom:8px"><h2 style="margin:0">Passwords</h2><button class="btn sm" data-action="new-credential" data-agent="${a.id}">+ New password</button></div>
      ${credTable(creds, { showClient: false, showDevice: false })}` : ''}`;
  if (creds) bindCredActions(el, () => devDocs(el, a));
}

// ---------------- warranty ----------------
const W_STATUS = { expired: ['Expired', 'bad'], expiring: ['Ends soon', 'warn'], active: ['Covered', 'ok'], unknown: ['Unknown', ''] };
async function pageWarranty(view) {
  let list = await api('GET', '/api/warranty');
  let filter = state.warrantyFilter || '';
  const draw = () => {
    const n = (s) => list.filter((d) => d.status === s).length;
    const q = ($('#wr-q')?.value || '').toLowerCase();
    const rows = list.filter((d) => (!filter || d.status === filter) && (!q || [d.hostname, d.client_name, d.manufacturer, d.model, d.serial].join(' ').toLowerCase().includes(q)));
    $('#wr-tiles').innerHTML = [['', 'All devices', list.length, ''], ['expired', 'Expired', n('expired'), 'bad'], ['expiring', 'Ending within 90 days', n('expiring'), 'warn'], ['active', 'Covered', n('active'), 'ok'], ['unknown', 'No warranty date', n('unknown'), '']]
      .map(([k, l, v, c]) => `<button type="button" class="tile ${c} ${filter === k ? 'sel' : ''}" data-wf="${k}"><div class="l">${l}</div><div class="v">${v}</div></button>`).join('');
    $('#wr-body').innerHTML = rows.map((d) => `<tr><td><a href="#/devices/${d.id}"><strong>${esc(d.hostname)}</strong></a><div class="small muted">${esc(d.client_name || '')}</div></td>
      <td class="small">${esc([d.manufacturer, d.model].filter(Boolean).join(' ') || '—')}</td><td class="mono small">${esc(d.serial || '')}</td>
      <td class="small nowrap">${esc(d.purchase_date || '—')}${d.age_years != null ? `<div class="muted">${d.age_years} yr old</div>` : ''}</td>
      <td class="small nowrap">${esc(d.warranty_end || '—')}${d.days_left != null ? `<div class="muted">${d.days_left < 0 ? `${-d.days_left} days ago` : `${d.days_left} days left`}</div>` : ''}</td>
      <td>${badge(...W_STATUS[d.status])}${d.warranty_note ? `<div class="small muted">${esc(d.warranty_note)}</div>` : ''}</td>
      <td class="right nowrap">${d.lookup_url ? `<a class="btn sm" href="${esc(d.lookup_url)}" target="_blank" rel="noopener" title="The manufacturer's warranty page for this serial number">Look up ↗</a> ` : ''}${can('tech') ? `<button class="btn sm" data-wedit="${d.id}">Edit</button>` : ''}</td></tr>`).join('')
      || '<tr><td colspan="7" class="empty">No devices</td></tr>';
  };
  view.innerHTML = `<div class="page-head"><div><h1>Warranty</h1><div class="small muted">Track purchase dates and warranty end dates. HostPilot raises an alert ${'<a href="#/settings">'}before a warranty ends</a>.</div></div>
      <div class="row">${can('tech') ? '<label class="btn">Import CSV<input type="file" id="wr-file" accept=".csv,text/csv" hidden></label>' : ''}<button class="btn" id="wr-export">Export CSV</button></div></div>
    <div class="tiles" id="wr-tiles"></div>
    <div class="toolbar"><input type="search" id="wr-q" placeholder="Search device, model, serial, client…"></div>
    <div class="card flush"><div class="table-wrap"><table><thead><tr><th>Device</th><th>Model</th><th>Serial</th><th>Purchased</th><th>Warranty ends</th><th>Status</th><th></th></tr></thead><tbody id="wr-body"></tbody></table></div></div>
    <p class="small muted">CSV import: a header row with <span class="mono">serial</span> (or <span class="mono">hostname</span>), <span class="mono">warranty_end</span>, and optionally <span class="mono">purchase_date</span> and <span class="mono">note</span>. Most vendors' warranty portals export this.</p>`;
  $('#wr-q').addEventListener('input', draw);
  view.addEventListener('click', guard(async (e) => {
    const t = e.target.closest('[data-wf]');
    if (t) { filter = state.warrantyFilter = t.dataset.wf; draw(); return; }
    const ed = e.target.closest('[data-wedit]');
    if (ed) warrantyModal(list.find((d) => d.id === ed.dataset.wedit), async () => { list = await api('GET', '/api/warranty'); draw(); });
  }), { signal: state.pageAbort.signal });
  $('#wr-export').addEventListener('click', () => {
    const cols = ['hostname', 'client_name', 'manufacturer', 'model', 'serial', 'purchase_date', 'warranty_end', 'status', 'warranty_note'];
    const q = (v) => `"${String(v ?? '').replace(/"/g, '""')}"`;
    const csv = [cols.join(','), ...list.map((d) => cols.map((c) => q(d[c])).join(','))].join('\r\n');
    const aEl = document.createElement('a');
    aEl.href = URL.createObjectURL(new Blob([csv], { type: 'text/csv' })); aEl.download = 'hostpilot-warranty.csv'; aEl.click();
    setTimeout(() => URL.revokeObjectURL(aEl.href), 5000);
  });
  $('#wr-file')?.addEventListener('change', guard(async (e) => {
    const file = e.target.files[0];
    if (!file) return;
    const rows = parseCsv(await file.text());
    e.target.value = '';
    if (!rows.length) { toast('No rows found. The first line must be a header (serial, warranty_end…)', 'error'); return; }
    const r = await api('POST', '/api/warranty/import', { rows });
    toast(`Updated ${r.updated} device(s)${r.unmatched_count ? `; ${r.unmatched_count} row(s) didn't match a device` : ''}`, r.unmatched_count ? 'error' : 'ok');
    list = await api('GET', '/api/warranty'); draw();
  }));
  draw();
}
/** CSV with a header row -> [{header: value}], headers lower-cased with spaces as _ ("Warranty End" -> warranty_end). */
function parseCsv(text) {
  const rows = [];
  let row = [], cur = '', q = false;
  const src = String(text).replace(/^﻿/, '');
  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    if (q) { if (ch === '"' && src[i + 1] === '"') { cur += '"'; i++; } else if (ch === '"') q = false; else cur += ch; continue; }
    if (ch === '"') q = true;
    else if (ch === ',' || ch === ';' || ch === '\t') { row.push(cur); cur = ''; }
    else if (ch === '\n' || ch === '\r') { if (ch === '\r' && src[i + 1] === '\n') i++; row.push(cur); rows.push(row); row = []; cur = ''; }
    else cur += ch;
  }
  if (cur || row.length) { row.push(cur); rows.push(row); }
  const [head, ...data] = rows.filter((r) => r.some((c) => c.trim()));
  if (!head) return [];
  const alias = { service_tag: 'serial', serial_number: 'serial', serialnumber: 'serial', device: 'hostname', computer: 'hostname', name: 'hostname', end_date: 'warranty_end', warranty_end_date: 'warranty_end', expiration: 'warranty_end', expires: 'warranty_end', ship_date: 'purchase_date', purchased: 'purchase_date', start_date: 'purchase_date' };
  const keys = head.map((h) => { const k = h.trim().toLowerCase().replace(/[\s-]+/g, '_'); return alias[k] || k; });
  return data.map((r) => Object.fromEntries(keys.map((k, i) => [k, (r[i] || '').trim()])));
}
function warrantyModal(d, onSaved) {
  const m = openModal(`Warranty: ${d.hostname}`, `<form id="wy-form"><p class="small muted">${esc([d.manufacturer, d.model].filter(Boolean).join(' '))}${d.serial ? ` · serial <span class="mono">${esc(d.serial)}</span>` : ''}
      ${d.lookup_url ? ` · <a href="${esc(d.lookup_url)}" target="_blank" rel="noopener">check on the vendor's site ↗</a>` : ''}</p>
      <div class="form-grid"><div class="field"><label>Purchase date</label><input type="date" name="purchase_date" value="${esc(d.purchase_date || '')}"></div>
      <div class="field"><label>Warranty ends</label><input type="date" name="warranty_end" value="${esc(d.warranty_end || '')}"></div></div>
      <div class="field"><label>Note</label><input type="text" name="warranty_note" maxlength="300" value="${esc(d.warranty_note || '')}" placeholder="e.g. 3-year ProSupport, next business day"></div></form>`,
  { foot: '<button class="btn" data-action="close-modal">Cancel</button><button class="btn primary" form="wy-form">Save</button>' });
  $('#wy-form', m).addEventListener('submit', guard(async (e) => {
    e.preventDefault();
    await api('PUT', `/api/agents/${d.id}`, Object.fromEntries(new FormData(e.target)));
    closeModal(); toast('Warranty saved'); onSaved();
  }));
}

// ---------------- API keys ----------------
async function apiKeysModal() {
  const draw = async (created) => {
    const keys = await api('GET', '/api/me/api-keys');
    const roles = ['viewer', 'tech', 'admin'].filter((r) => can(r));
    const m = openModal('API keys', `${created ? `<div class="card" style="border-color:var(--ok);margin-bottom:14px"><strong>Copy your new key now.</strong> It isn't shown again.
        <div class="row" style="margin-top:8px"><code class="mono" style="word-break:break-all">${esc(created.token)}</code><button class="btn sm" data-copy-text="${esc(created.token)}">Copy</button></div></div>` : ''}
      <p class="small muted">Use a key from scripts and other tools: <span class="mono">Authorization: Bearer hpk_…</span>. A key acts as you, limited to the role you pick. Example:</p>
      <pre class="small">curl -H "Authorization: Bearer hpk_…" ${esc(location.origin)}/api/agents</pre>
      <table><thead><tr><th>Name</th><th>Role</th><th>Created</th><th>Last used</th><th>Expires</th><th></th></tr></thead><tbody>
        ${keys.map((k) => `<tr><td><strong>${esc(k.name)}</strong> <span class="mono small muted">${esc(k.prefix)}…</span></td><td>${esc(k.role)}</td><td class="small">${fmtAgo(k.created_at)}</td>
          <td class="small">${k.last_used ? fmtAgo(k.last_used) : 'never'}</td><td class="small">${k.expires_at ? new Date(k.expires_at).toLocaleDateString() : 'never'}</td>
          <td class="right"><button class="btn sm danger" data-del-key="${k.id}">Revoke</button></td></tr>`).join('') || '<tr><td colspan="6" class="empty">No keys yet</td></tr>'}</tbody></table>
      <form id="ak-form" style="margin-top:14px"><div class="form-grid"><div class="field"><label>Name</label><input type="text" name="name" required maxlength="80" placeholder="e.g. PSA integration"></div>
        <div class="field"><label>Role</label><select name="role">${roles.map((r) => `<option ${r === 'viewer' ? 'selected' : ''}>${r}</option>`).join('')}</select></div>
        <div class="field"><label>Expires after (days)</label><input type="number" name="expires_days" min="0" max="3650" value="365"><div class="small muted">0 = never</div></div></div>
        <button class="btn primary">Create key</button></form>`, { wide: true });
    $('#ak-form', m).addEventListener('submit', guard(async (e) => {
      e.preventDefault();
      const k = await api('POST', '/api/me/api-keys', Object.fromEntries(new FormData(e.target)));
      await draw(k);
    }));
    m.addEventListener('click', guard(async (e) => {
      const c = e.target.closest('[data-copy-text]');
      if (c) await copyText(c.dataset.copyText);
      const d = e.target.closest('[data-del-key]');
      if (d) { await api('DELETE', `/api/me/api-keys/${d.dataset.delKey}`); toast('Key revoked'); await draw(); }
    }));
  };
  await draw();
}

// ---------------- support portal access (contact modal) ----------------
function portalSection(c) {
  if (!c) return '<p class="small muted">Save the contact first to give them access to the support portal.</p>';
  return `<div class="card" style="margin-top:6px"><h3>Support portal</h3>
    <p class="small muted">${c.portal ? `${badge('enabled', 'ok')} ${esc(c.name)} signs in at <a href="/portal" target="_blank" rel="noopener">${esc(location.origin)}/portal</a> with ${esc(c.email)}${c.portal_login ? ` · last sign-in ${fmtAgo(c.portal_login)}` : ''}.`
    : 'Let this person sign in to see their devices, open tickets and follow up on them.'}</p>
    <div class="form-grid"><div class="field"><label>${c.portal ? 'New password (optional)' : 'Password'}</label><input type="text" id="pt-pw" minlength="10" autocomplete="off" placeholder="at least 10 characters"></div>
      <div class="field"><label>&nbsp;</label><label class="check"><input type="checkbox" id="pt-all" ${c.portal_all ? 'checked' : ''}> Sees every device and ticket of the company</label></div></div>
    <div class="row"><button type="button" class="btn" id="pt-gen">Generate password</button><button type="button" class="btn primary" id="pt-save">${c.portal ? 'Update access' : 'Give portal access'}</button>
      ${c.portal ? '<button type="button" class="btn danger" id="pt-off">Remove access</button>' : ''}</div></div>`;
}
function bindPortalSection(m, c, onSaved) {
  if (!c) return;
  $('#pt-gen', m)?.addEventListener('click', () => {
    const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnpqrstuvwxyz23456789';
    $('#pt-pw', m).value = [...crypto.getRandomValues(new Uint32Array(14))].map((n) => chars[n % chars.length]).join('');
  });
  $('#pt-save', m)?.addEventListener('click', guard(async () => {
    const pw = $('#pt-pw', m).value;
    await api('PUT', `/api/contacts/${c.id}/portal`, { enabled: true, password: pw || undefined, all: $('#pt-all', m).checked });
    if (pw) await copyText(`${location.origin}/portal\nEmail: ${c.email}\nPassword: ${pw}`);
    closeModal(); toast(pw ? 'Portal access saved. Sign-in details copied to the clipboard.' : 'Portal access saved'); onSaved();
  }));
  $('#pt-off', m)?.addEventListener('click', guard(async () => {
    await api('PUT', `/api/contacts/${c.id}/portal`, { enabled: false });
    closeModal(); toast('Portal access removed'); onSaved();
  }));
}

Object.assign(ACTIONS, {
  'new-ticket': (el) => newTicketModal({ agentId: el.dataset.agent || null, clientId: el.dataset.client || null }),
  'alert-ticket': async (el) => {
    const t = await api('POST', `/api/tickets/from-alert/${el.dataset.id}`);
    toast(`Ticket #${t.id}`); location.hash = `#/tickets/${t.id}`;
  },
  'new-article': (el) => articleModal(null, { agentId: el.dataset.agent || null }),
  'new-credential': (el) => credentialModal(null, { agentId: el.dataset.agent || null, onSaved: () => router() }),
  'api-keys': () => apiKeysModal(),
  reboot: async (el) => rebootModal(await api('GET', `/api/agents/${el.dataset.id}`)),
  shutdown: async (el) => rebootModal(await api('GET', `/api/agents/${el.dataset.id}`), 'shutdown'),
  'android-cmd': async (el) => androidCommand(await api('GET', `/api/agents/${el.dataset.id}`), el.dataset.cmd),
  'device-cmd': async (el) => androidCommand(await api('GET', `/api/agents/${el.dataset.id}`), el.dataset.cmd),
});

// ---------------- technician app ----------------
function phoneAppModal() {
  const url = `${location.origin}/agent/hostpilot-app.apk`;
  openModal('Technician app for Android', `<p>The HostPilot console as an Android app (Android 8 or newer), with notifications for new alerts and chat messages.</p>
    <ol class="small" style="padding-left:18px;line-height:1.6">
      <li>On the phone, open <span class="mono">${esc(url)}</span> (use <strong>Copy link</strong> and send it to yourself).</li>
      <li>Open the downloaded <strong>HostPilot.apk</strong>. Android asks you to allow installing apps from your browser the first time.</li>
      <li>Open HostPilot and enter this server's address: <span class="mono">${esc(location.origin)}</span>.</li></ol>
    <p class="small muted">This is the app for technicians. To manage a phone, install the HostPilot <em>Agent</em> from a client's page instead.</p>`,
  { foot: `<button class="btn" data-action="copy" data-text="${esc(url)}">Copy link</button><a class="btn primary" href="/agent/hostpilot-app.apk">⬇ Download HostPilot.apk</a>` });
}

// ---------------- reboot / shut down ----------------
function rebootModal(a, mode = 'restart') {
  const off = mode === 'shutdown';
  const verb = off ? 'shut down' : 'restart';
  const who = a.logged_user ? `${esc(a.logged_user)} is signed in` : 'Nobody appears to be signed in';
  const m = openModal(`${off ? 'Shut down' : 'Reboot'} ${a.hostname}`, `<form id="rb-form">
      <p class="small muted">${who}${a.reboot_required && !off ? ` · ${badge('restart required by updates', 'warn')}` : ''}${a.roles?.length ? ` · server roles: ${a.roles.map((r) => esc(r.label)).join(', ')}` : ''}</p>
      <div class="field"><label class="check"><input type="radio" name="when" value="now" ${a.logged_user ? '' : 'checked'}> ${off ? 'Shut down' : 'Restart'} now</label>
        <label class="check"><input type="radio" name="when" value="later" ${a.logged_user ? 'checked' : ''}> Warn the user and ${verb} in
          <input type="number" name="delay" min="1" max="1440" value="5" style="width:80px"> minutes</label></div>
      <div class="field"><label>Message to the user (optional)</label><input type="text" name="message" maxlength="200" placeholder="e.g. ${off ? 'Shutting down for the weekend' : 'Restarting to finish IT maintenance'}. Please save your work."></div>
      <p class="small muted">Unsaved work in open programs can be lost. ${a.platform === 'windows' ? 'Windows shows the message and a countdown.' : 'Linux and macOS send the message to logged-in terminals.'}
        ${off ? '<br><strong>The device goes offline.</strong> To turn it back on remotely, use <strong>⏻ Power on</strong> (needs Wake-on-LAN enabled in its BIOS and network adapter).' : ''}</p></form>`,
  { foot: `<button class="btn" id="rb-cancel" title="Stop a restart or shutdown that was scheduled earlier">Cancel scheduled ${verb}</button><span class="grow"></span><button class="btn" data-action="close-modal">Close</button><button class="btn danger solid" form="rb-form">${off ? 'Shut down' : 'Reboot'}</button>` });
  $('#rb-form', m).addEventListener('submit', guard(async (e) => {
    e.preventDefault();
    const f = new FormData(e.target);
    const delay = f.get('when') === 'now' ? 0 : Number(f.get('delay'));
    if (f.get('when') === 'later' && !(delay >= 1 && delay <= 1440)) { toast('Enter 1 to 1440 minutes', 'error'); return; }
    $('button[form=rb-form]', m).disabled = true;
    try {
      const j = await deviceTask(a.id, 'power.reboot', { mode, delay, message: f.get('message') || '' });
      closeModal();
      toast(cleanErr(j.stdout) || (delay ? `${off ? 'Shutdown' : 'Restart'} scheduled in ${delay} min` : off ? 'Shutting down now' : 'Restarting now'));
    } finally { const b = $('button[form=rb-form]', m); if (b) b.disabled = false; }
  }));
  $('#rb-cancel', m).addEventListener('click', guard(async () => {
    const j = await deviceTask(a.id, 'power.cancel', {});
    closeModal(); toast(cleanErr(j.stdout) || 'Scheduled restart / shutdown cancelled');
  }));
}

// ================= mobile app mode (Android technician app, or ?app=1) =================
// A phone-style shell around the same pages: top app bar, bottom tabs, card lists, bottom sheets for menus and
// dialogs, pull to refresh. Only active when APP_MODE is set (see the top of this file).
const haptic = () => { try { window.HostPilotApp?.haptic?.(); } catch { /* older app */ } };
const mi = (d, w = 22) => `<svg viewBox="0 0 24 24" width="${w}" height="${w}" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${d}</svg>`;
const MI = {
  home: '<path d="M3 10.5 12 3l9 7.5"/><path d="M5 9.5V20h5v-6h4v6h5V9.5"/>',
  devices: '<rect x="3" y="4" width="18" height="12" rx="2"/><path d="M8 20h8M12 16v4"/>',
  alerts: '<path d="M10.3 3.9 1.8 18a2 2 0 0 0 1.7 3h17a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0z"/><path d="M12 9v4M12 17h.01"/>',
  tickets: '<path d="M3 7a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2v2.5a2.5 2.5 0 0 0 0 5V17a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-2.5a2.5 2.5 0 0 0 0-5z"/><path d="M14 5v2M14 11v2M14 17v2"/>',
  more: '<circle cx="5" cy="12" r="1.4"/><circle cx="12" cy="12" r="1.4"/><circle cx="19" cy="12" r="1.4"/>',
  grid: '<rect x="3" y="3" width="7" height="7" rx="1.5"/><rect x="14" y="3" width="7" height="7" rx="1.5"/><rect x="3" y="14" width="7" height="7" rx="1.5"/><rect x="14" y="14" width="7" height="7" rx="1.5"/>',
  back: '<path d="M19 12H5M11 18l-6-6 6-6"/>',
  search: '<circle cx="11" cy="11" r="7"/><path d="m20 20-3.5-3.5"/>',
  bell: '<path d="M6 8a6 6 0 0 1 12 0c0 7 3 9 3 9H3s3-2 3-9"/><path d="M10.3 21a1.9 1.9 0 0 0 3.4 0"/>',
  chevron: '<path d="m9 6 6 6-6 6"/>',
  clients: '<path d="M3 21h18M5 21V7l7-4 7 4v14"/><path d="M9 10h.01M15 10h.01M9 14h.01M15 14h.01M10 21v-3h4v3"/>',
  contacts: '<circle cx="12" cy="8" r="4"/><path d="M4 21a8 8 0 0 1 16 0"/>',
  messages: '<path d="M21 12a8 8 0 0 1-11.6 7.1L3 21l1.9-6.4A8 8 0 1 1 21 12z"/>',
  patching: '<path d="M12 3 4 6v6c0 5 3.4 8.5 8 9.5 4.6-1 8-4.5 8-9.5V6z"/><path d="m9 12 2 2 4-4"/>',
  monitors: '<path d="M3 12h4l3-8 4 16 3-8h4"/>',
  roles: '<path d="M20.6 13.4 13.4 20.6a2 2 0 0 1-2.8 0L3 13V3h10l7.6 7.6a2 2 0 0 1 0 2.8z"/><circle cx="7.5" cy="7.5" r="1.5"/>',
  policies: '<path d="M9 3h6l1 2h3v16H5V5h3z"/><path d="m9 13 2 2 4-4"/>',
  scripts: '<path d="m8 9-4 3 4 3M16 9l4 3-4 3M14 5l-4 14"/>',
  automation: '<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>',
  jobs: '<path d="M8 6h13M8 12h13M8 18h13M3 6h.01M3 12h.01M3 18h.01"/>',
  software: '<path d="m21 8-9-5-9 5v8l9 5 9-5z"/><path d="m3 8 9 5 9-5M12 13v8"/>',
  network: '<rect x="9" y="2" width="6" height="5" rx="1"/><rect x="2" y="17" width="6" height="5" rx="1"/><rect x="16" y="17" width="6" height="5" rx="1"/><path d="M12 7v5M5 17v-2.5h14V17"/>',
  docs: '<path d="M4 19.5A2.5 2.5 0 0 1 6.5 17H20V3H6.5A2.5 2.5 0 0 0 4 5.5z"/><path d="M4 19.5A2.5 2.5 0 0 0 6.5 22H20v-5"/>',
  warranty: '<circle cx="12" cy="9" r="6"/><path d="m8.5 14-1.5 8 5-3 5 3-1.5-8"/>',
  reports: '<path d="M4 20V10M10 20V4M16 20v-7M22 20H2"/>',
  settings: '<circle cx="12" cy="12" r="3"/><path d="M12 2v3M12 19v3M4.9 4.9l2.1 2.1M17 17l2.1 2.1M2 12h3M19 12h3M4.9 19.1 7 17M17 7l2.1-2.1"/>',
  notify: '<path d="M6 8a6 6 0 0 1 12 0c0 7 3 9 3 9H3s3-2 3-9"/><path d="M10.3 21a1.9 1.9 0 0 0 3.4 0"/><circle cx="18" cy="5" r="3" fill="currentColor" stroke="none"/>',
  prefs: '<path d="M4 21v-7M4 10V3M12 21v-9M12 8V3M20 21v-5M20 12V3M1 14h6M9 8h6M17 16h6"/>',
  key: '<circle cx="7.5" cy="15.5" r="4.5"/><path d="m10.7 12.3 9.8-9.8M17 6l3 3M14 9l2 2"/>',
  plus: '<path d="M12 5v14M5 12h14"/>',
  logout: '<path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4M16 17l5-5-5-5M21 12H9"/>',
  desktop: '<rect x="2" y="3" width="20" height="14" rx="2"/><path d="M8 21h8M12 17v4"/>',
  remote: '<rect x="2" y="3" width="20" height="14" rx="2"/><path d="M8 21h8M12 17v4M10 7l5 3-5 3z"/>',
  terminal: '<rect x="2" y="4" width="20" height="16" rx="2"/><path d="m6 9 3 3-3 3M12 15h6"/>',
  power: '<path d="M12 2v10M18.4 6.6a9 9 0 1 1-12.8 0"/>',
  reboot: '<path d="M21 12a9 9 0 1 1-3-6.7L21 8"/><path d="M21 3v5h-5"/>',
  message: '<path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/>',
  play: '<path d="m6 4 14 8-14 8z"/>',
  refresh: '<path d="M3 12a9 9 0 0 1 15-6.7L21 8M21 3v5h-5M21 12a9 9 0 0 1-15 6.7L3 16M3 21v-5h5"/>',
  watch: '<rect x="6" y="6" width="12" height="12" rx="3"/><path d="M9 6l1-4h4l1 4M9 18l1 4h4l1-4M12 10v2l1.5 1"/>',
  lock: '<rect x="4" y="11" width="16" height="10" rx="2"/><path d="M8 11V7a4 4 0 0 1 8 0v4"/>',
  unlock: '<rect x="4" y="11" width="16" height="10" rx="2"/><path d="M8 11V7a4 4 0 0 1 7.8-1.3"/>',
  ring: '<path d="M11 5 6 9H2v6h4l5 4zM15.5 8.5a5 5 0 0 1 0 7M19 5a10 10 0 0 1 0 14"/>',
  locate: '<path d="M12 22s7-6.2 7-12a7 7 0 0 0-14 0c0 5.8 7 12 7 12z"/><circle cx="12" cy="10" r="2.5"/>',
  check: '<path d="m5 12 5 5 9-10"/>',
  eye: '<path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7S2 12 2 12z"/><circle cx="12" cy="12" r="3"/>',
  snooze: '<path d="M21 12.8A9 9 0 1 1 11.2 3a7 7 0 0 0 9.8 9.8z"/>',
  user: '<circle cx="12" cy="8" r="4"/><path d="M4 21a8 8 0 0 1 16 0"/>',
  server: '<rect x="4" y="3" width="16" height="7" rx="1.5"/><rect x="4" y="14" width="16" height="7" rx="1.5"/><path d="M8 6.5h.01M8 17.5h.01"/>',
  x: '<path d="M18 6 6 18M6 6l12 12"/>',
  online: '<path d="M5 12.5a10 10 0 0 1 14 0M8.5 15.5a5 5 0 0 1 7 0"/><circle cx="12" cy="18.5" r="1"/><path d="M2 9.3a14.5 14.5 0 0 1 20 0"/>',
  offline: '<path d="M2 2l20 20M8.5 15.5a5 5 0 0 1 7 0M5 12.5a10 10 0 0 1 4-2.4M19 12.5a10 10 0 0 0-2-1.6"/><circle cx="12" cy="18.5" r="1"/>',
  approve: '<path d="M9 11l3 3L22 4"/><path d="M21 12v7a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11"/>',
};

const M_TABS = [['#/', 'Home', 'home'], ['#/devices', 'Devices', 'devices'], ['#/alerts', 'Alerts', 'alerts', 'nav-alerts'], ['#/tickets', 'Tickets', 'tickets', 'nav-tickets'], ['#/more', 'More', 'grid']];
const M_ROOTS = new Set(M_TABS.map(([h]) => h));
const MORE_GROUPS = [
  ['Manage', [['#/clients', 'Clients', 'clients'], ['#/contacts', 'Contacts', 'contacts'], ['#/messages', 'Messages', 'messages', 'nav-chat']]],
  ['Operations', [['#/patching', 'Patch manager', 'patching'], ['#/monitors', 'Monitors', 'monitors'], ['#/roles', 'Role monitoring', 'roles'], ['#/policies', 'Policies', 'policies'],
    ['#/scripts', 'Scripts', 'scripts'], ['#/automation', 'Automation', 'automation'], ['#/jobs', 'Job history', 'jobs'], ['#/software', 'Software', 'software'], ['#/network', 'Network', 'network']]],
  ['Knowledge & reports', [['#/docs', 'Documentation', 'docs'], ['#/warranty', 'Warranty', 'warranty'], ['#/reports', 'Reports', 'reports'], ['#/settings', 'Settings', 'settings']]],
];
if (APP_MODE) ROUTES.unshift([/^#\/more$/, pageMore, 'More']);
const MOBILE_PAGES = new Map([[pageDashboard, pageMobileHome], [pageDevices, pageMobileDevices], [pageAlerts, pageMobileAlerts], [pageTickets, pageMobileTickets]]);
const MOBILE_TITLES = new Map([[pageDashboard, 'Home']]);

function renderAppShell() {
  $('#root').innerHTML = `<div class="mapp">
    <header class="m-appbar">
      <button type="button" class="m-icon-btn m-back hidden" data-action="m-back" aria-label="Back">${mi(MI.back)}</button>
      <span class="m-brand"><img src="/favicon.svg" alt=""></span>
      <h1 id="page-title" class="m-title"></h1>
      <button type="button" class="m-icon-btn" data-action="palette" aria-label="Search">${mi(MI.search)}</button>
      <button type="button" class="m-icon-btn bell" data-action="bell" aria-label="Notifications">${mi(MI.bell)}<span class="badge bad hidden" id="bell-n"></span></button>
    </header>
    <div class="m-ptr" id="m-ptr" aria-hidden="true">${mi(MI.refresh, 20)}</div>
    <main id="view" class="m-view"></main>
    <nav class="m-tabbar" aria-label="Main">${M_TABS.map(([h, l, icon, badgeId]) => `<a href="${h}" class="m-tab" data-tab="${h}">${mi(MI[icon], 24)}<span class="m-tab-l">${l}</span>${badgeId ? `<span class="m-tab-badge hidden" id="${badgeId}"></span>` : ''}</a>`).join('')}</nav>
  </div>`;
  $('.m-tabbar').addEventListener('click', (e) => {
    const t = e.target.closest('[data-tab]');
    if (!t) return;
    haptic();
    // tapping the tab you are on scrolls back to the top, like native apps
    if (t.classList.contains('active') && M_ROOTS.has(location.hash || '#/')) { e.preventDefault(); window.scrollTo({ top: 0, behavior: 'smooth' }); }
  });
  updateAlertBadge();
  setInterval(guard(updateAlertBadge), 30000);
  guard(updateTicketBadge)();
  setInterval(guard(updateTicketBadge), 60000);
  startBell();
  initPullToRefresh();
  try { window.HostPilotApp?.signedIn(state.user.username); } catch { /* older app */ }
}

/** Called by router() in app mode: active bottom tab, back arrow, and no sheet left over from the last page. */
function appChrome(hash) {
  closeSheet(true);
  state.mRedraw = null;
  // a new page starts at the top (the desktop has a scrolling sidebar layout; here the whole document scrolls)
  if (hash !== state.mLastHash) window.scrollTo(0, 0);
  state.mLastHash = hash;
  const h =hash === '' || hash === '#' ? '#/' : hash;
  let tab = h === '#/' ? '#/' : M_TABS.slice(1).find(([t]) => h === t || h.startsWith(`${t}/`))?.[0];
  if (!tab && MORE_GROUPS.some(([, items]) => items.some(([t]) => h === t || h.startsWith(`${t}/`)))) tab = '#/more';
  $$('.m-tab').forEach((a) => a.classList.toggle('active', a.dataset.tab === tab));
  $('.m-back')?.classList.toggle('hidden', M_ROOTS.has(h));
}

// ---- bottom sheets ----
function actionSheet(title, items) {
  closeSheet(true);
  const wrap = document.createElement('div');
  wrap.className = 'm-sheet-wrap';
  wrap.innerHTML = `<div class="m-sheet-scrim"></div><div class="m-sheet" role="dialog" aria-modal="true"><div class="m-grab"></div>
    ${title ? `<div class="m-sheet-title">${esc(title)}</div>` : ''}
    <div class="m-sheet-list">${items.map((it, i) => (it === '-' ? '<div class="m-sheet-sep"></div>'
    : it.html ? `<div class="m-sheet-html">${it.html}</div>`
    : `<button type="button" class="m-sheet-item${it.danger ? ' danger' : ''}" data-i="${i}" ${it.disabled ? 'disabled' : ''}>${it.icon ? `<span class="m-sheet-ic">${it.icon}</span>` : '<span class="m-sheet-ic"></span>'}<span class="m-sheet-l">${esc(it.label)}${it.hint ? `<span class="small muted">${esc(it.hint)}</span>` : ''}</span></button>`)).join('')}</div>
    <button type="button" class="m-sheet-cancel">Cancel</button></div>`;
  document.body.append(wrap);
  const sheet = $('.m-sheet', wrap);
  requestAnimationFrame(() => requestAnimationFrame(() => wrap.classList.add('open')));
  wrap.addEventListener('click', (e) => {
    if (e.target.classList.contains('m-sheet-scrim') || e.target.closest('.m-sheet-cancel')) { closeSheet(); return; }
    const b = e.target.closest('button[data-i]');
    if (!b || b.disabled) return;
    const it = items[Number(b.dataset.i)];
    haptic();
    closeSheet();
    if (it.href) location.hash = it.href;
    else guard(it.run)();
  });
  sheetDrag(sheet, () => closeSheet());
  return wrap;
}
function closeSheet(now = false) {
  const open = $$('.m-sheet-wrap');
  if (now) { open.forEach((w) => w.remove()); return open.length > 0; }
  const w = open.find((x) => !x.classList.contains('closing'));
  if (!w) return false;
  const s = $('.m-sheet', w);
  if (s) s.style.transform = '';
  w.classList.remove('open'); w.classList.add('closing');
  setTimeout(() => w.remove(), 240);
  return true;
}
/** Drag a sheet down by its handle / title bar to close it. */
function sheetDrag(sheet, onClose) {
  let y0 = null, dy = 0;
  sheet.addEventListener('touchstart', (e) => {
    if (e.touches.length !== 1 || !e.target.closest('.m-grab, .m-sheet-title, .modal-head')) return;
    if (e.target.closest('button, a, input, select')) return;
    y0 = e.touches[0].clientY; dy = 0; sheet.style.transition = 'none';
  }, { passive: true });
  sheet.addEventListener('touchmove', (e) => {
    if (y0 == null) return;
    dy = Math.max(0, e.touches[0].clientY - y0);
    sheet.style.transform = `translateY(${dy}px)`;
  }, { passive: true });
  const end = () => {
    if (y0 == null) return;
    y0 = null; sheet.style.transition = '';
    if (dy > 90) onClose(); else sheet.style.transform = '';
  };
  sheet.addEventListener('touchend', end);
  sheet.addEventListener('touchcancel', end);
}
/** openModal() in app mode: the dialog becomes a bottom sheet with a drag handle. */
function mobileSheetify(m) {
  if (!m) return;
  m.insertAdjacentHTML('afterbegin', '<div class="m-grab"></div>');
  sheetDrag(m, () => closeModal());
}

// the Android app calls this on the hardware Back button: true = handled here, false = it goes back in history
window.hpAppBack = () => {
  if (closeSheet()) return true;
  if ($('#modal-root')?.children.length) { closeModal(); return true; }
  const pm = $('.popmenu');
  if (pm) { pm.remove(); return true; }
  return false;
};
if (APP_MODE) document.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeSheet(); });

// ---- pull to refresh ----
const PTR_PAGES = /^#\/(?:devices(?:\/[^/]+(?:\/(?:overview|alerts|software|history|jobs|tickets|updates|hardware|users))?)?|alerts|tickets|clients(?:\/\d+)?|contacts|jobs|monitors|software|network|patching|roles|policies|scripts|automation|warranty|docs|more)?$/;
let ptrReady = false;
function initPullToRefresh() {
  if (ptrReady) return;
  ptrReady = true;
  let y0 = null, d = 0, busy = false;
  const ind = () => $('#m-ptr');
  const reset = () => { const p = ind(); if (p) { p.className = 'm-ptr'; p.style.transform = ''; } };
  const top = () => (document.scrollingElement || document.documentElement).scrollTop;
  document.addEventListener('touchstart', (e) => {
    y0 = null;
    if (busy || e.touches.length !== 1 || top() > 0 || !state.user || !PTR_PAGES.test(location.hash || '#/')) return;
    if ($('#modal-root')?.children.length || $('.m-sheet-wrap')) return;
    if (e.target.closest('input, textarea, select, [contenteditable], .osm, .tabs, .m-chips, .chatlog, .m-tabbar')) return;
    y0 = e.touches[0].clientY; d = 0;
  }, { passive: true });
  document.addEventListener('touchmove', (e) => {
    if (y0 == null) return;
    const dy = e.touches[0].clientY - y0;
    const p = ind();
    if (!p) return;
    if (dy <= 0 || top() > 0) { d = 0; reset(); return; }
    d = Math.min(110, dy * 0.5);
    p.classList.add('show');
    p.classList.toggle('ready', d >= 64);
    p.style.transform = `translateY(${d}px) rotate(${d * 3}deg)`;
  }, { passive: true });
  const end = async () => {
    if (y0 == null) return;
    y0 = null;
    const p = ind();
    if (!p || d < 64) { reset(); return; }
    busy = true; haptic();
    p.classList.add('spin'); p.style.transform = 'translateY(64px)';
    try { await (state.mRedraw ? guard(state.mRedraw)() : router()); }
    finally { busy = false; setTimeout(reset, 150); }
  };
  document.addEventListener('touchend', end);
  document.addEventListener('touchcancel', () => { y0 = null; reset(); });
}

// ---- small pieces ----
const mTone = (sev) => (sev === 'critical' ? 'bad' : sev === 'warning' ? 'warn' : 'info');
const mBar = (label, v) => `<div class="m-bar"><span class="m-bar-l">${label}</span><span class="m-bar-n">${v == null ? '—' : `${Math.round(v)}%`}</span>
  <span class="m-bar-t"><i class="${v >= 90 ? 'bad' : v >= 75 ? 'warn' : ''}" style="width:${v == null ? 0 : Math.max(0, Math.min(100, v))}%"></i></span></div>`;
const mRow = ({ href = '', job = '', tone = 'info', icon, title, sub = '', end = '' }) => `<${href ? `a href="${esc(href)}"` : `div${job ? ` data-job="${esc(job)}"` : ''}`} class="m-row">
  <span class="m-row-ic ${tone}">${mi(icon, 20)}</span><span class="m-row-main"><span class="m-row-t">${title}</span>${sub ? `<span class="m-row-s">${sub}</span>` : ''}</span>
  ${end ? `<span class="m-row-end">${end}</span>` : ''}</${href ? 'a' : 'div'}>`;
const mChips = (chips, cur) => chips.map(([k, l, n]) => `<button type="button" class="m-chipbtn${k === cur ? ' on' : ''}" data-chip="${esc(k)}">${esc(l)}${n != null ? `<span class="m-chip-n">${n}</span>` : ''}</button>`).join('');
const isServerish = (a) => ['linux', 'pfsense', 'busybox'].includes(a.platform) || /server/i.test(a.os_name || '') || a.device_class === 'server';

/** Renders the first 60 items, then 60 more whenever the end of the list scrolls into view. */
function mRenderList(box, items, render, empty) {
  const shown = Math.max(60, Number(box.dataset.shown) || 60);
  box.innerHTML = items.length
    ? items.slice(0, shown).map(render).join('') + (items.length > shown ? `<button type="button" class="m-loadmore" data-more>Show more (${items.length - shown} left)</button>` : '')
    : `<div class="m-empty">${empty}</div>`;
  const more = $('[data-more]', box);
  if (!more) return;
  let done = false, io = null;
  const go = () => { if (done) return; done = true; io?.disconnect(); box.dataset.shown = String(shown + 60); mRenderList(box, items, render, empty); };
  more.addEventListener('click', go);
  if ('IntersectionObserver' in window) {
    io = new IntersectionObserver((es) => { if (es.some((x) => x.isIntersecting)) go(); }, { rootMargin: '600px 0px' });
    io.observe(more);
    state.pageAbort?.signal.addEventListener('abort', () => io.disconnect(), { once: true });
  }
}

// ---- Home ----
async function pageMobileHome(view) {
  const nav = state.pageAbort;
  const load = async () => {
    const [d, agents, alerts, meta, approvals] = await Promise.all([
      api('GET', '/api/dashboard'), api('GET', '/api/agents'), api('GET', '/api/alerts?status=active'),
      loadTicketMeta().catch(() => null), can('tech') ? api('GET', '/api/approvals').catch(() => null) : Promise.resolve(null)]);
    if (nav !== state.pageAbort) return;
    const t = d.totals, h = new Date().getHours();
    const crit = alerts.filter((a) => a.severity === 'critical');
    const warn = alerts.length - crit.length;
    const offServers = agents.filter((a) => !a.online && !a.maintenance && isServerish(a)).sort((x, y) => (y.last_seen || 0) - (x.last_seen || 0));
    const tile = (tone, icon, value, label, sub, href, preset = '') => `<a class="m-tile ${tone}" href="${href}" ${preset}><span class="m-tile-ic">${mi(icon, 20)}</span>
      <span class="m-tile-v">${value}</span><span class="m-tile-l">${label}</span>${sub ? `<span class="m-tile-s">${sub}</span>` : ''}</a>`;
    const attention = [
      ...crit.slice(0, 5).map((a) => mRow({ href: `#/devices/${a.agent_id}/alerts`, tone: 'bad', icon: MI.alerts, title: esc(a.hostname), sub: esc(a.message), end: esc(fmtAgo(a.created_at)) })),
      ...offServers.slice(0, 5).map((a) => mRow({ href: `#/devices/${a.id}`, tone: 'muted', icon: MI.server, title: esc(a.hostname), sub: `Server offline${a.client_name ? ` · ${esc(a.client_name)}` : ''}`, end: esc(fmtAgo(a.last_seen)) })),
      ...(d.failed_jobs || []).map((j) => mRow({ job: j.id, tone: 'warn', icon: MI.x, title: esc(j.name), sub: `${esc(j.hostname)} · ${esc(j.status)}`, end: esc(fmtAgo(j.created_at)) })),
    ];
    view.innerHTML = `<div class="m-hello"><h2>${h < 12 ? 'Good morning' : h < 18 ? 'Good afternoon' : 'Good evening'}, ${esc(state.user.username)}</h2>
        <div class="small muted">${esc(new Date().toLocaleDateString(undefined, { weekday: 'long', day: 'numeric', month: 'long' }))} · ${plural(t.devices, 'device')}</div></div>
      ${t.devices === 0 ? `<div class="m-card"><strong>Get started</strong><p class="small muted" style="margin:6px 0 0">Create a client under More → Clients, then run its installer on your computers. They appear here within a minute.</p></div>` : ''}
      <div class="m-tiles">
        ${tile('ok', MI.online, t.online, 'Online', `of ${t.devices} devices`, '#/devices', 'data-mdf="online"')}
        ${tile(t.offline ? 'bad' : 'muted', MI.offline, t.offline, 'Offline', t.maintenance ? `${t.maintenance} in maintenance` : '', '#/devices', 'data-mdf="offline"')}
        ${tile(crit.length ? 'bad' : alerts.length ? 'warn' : 'ok', MI.alerts, alerts.length, 'Open alerts', `<b class="bad-text">${crit.length}</b> critical · ${warn} other`, '#/alerts', 'data-maf="open"')}
        ${meta ? tile(meta.counts.mine ? 'info' : 'muted', MI.tickets, meta.counts.mine, 'My tickets', `${meta.counts.new} new · ${meta.counts.unassigned} unassigned`, '#/tickets', 'data-mtf="mine"') : ''}
        ${approvals ? tile(approvals.length ? 'warn' : 'muted', MI.approve, approvals.length, 'Waiting approval', 'scripts to approve', '#/jobs') : ''}
        ${tile((d.failed_jobs || []).length ? 'warn' : 'muted', MI.jobs, (d.jobs_24h.failed || 0) + (d.jobs_24h.timeout || 0) + (d.jobs_24h.lost || 0), 'Failed jobs', 'last 24 hours', '#/jobs')}
      </div>
      <div class="m-sec"><h3>Needs attention</h3></div>
      <div class="m-group">${attention.join('') || `<div class="m-allclear"><span class="m-row-ic ok">${mi(MI.check, 20)}</span><div><strong>All clear</strong><div class="small muted">No critical alerts, offline servers or failed jobs.</div></div></div>`}</div>
      <div class="m-sec"><h3>Recent alerts</h3><a href="#/alerts" class="small">See all</a></div>
      <div class="m-group">${d.recent_alerts.slice(0, 6).map((a) => mRow({ href: `#/devices/${a.agent_id}/alerts`, tone: mTone(a.severity), icon: MI.alerts, title: esc(a.hostname), sub: esc(a.message), end: esc(fmtAgo(a.created_at)) })).join('')
        || `<div class="m-allclear"><span class="m-row-ic ok">${mi(MI.check, 20)}</span><div><strong>No active alerts</strong></div></div>`}</div>
      <div class="small muted m-updated">Updated ${new Date(d.generated_at).toLocaleTimeString()}</div>`;
  };
  view.addEventListener('click', (e) => {
    const p = e.target.closest('[data-mdf],[data-maf],[data-mtf]');
    if (!p) return;
    if (p.dataset.mdf) state.mDev = { ...(state.mDev || { q: '' }), chip: p.dataset.mdf };
    if (p.dataset.maf) state.mAl = { chip: p.dataset.maf };
    if (p.dataset.mtf) state.mTk = { ...(state.mTk || { q: '' }), chip: p.dataset.mtf };
  }, { signal: state.pageAbort.signal });
  await load();
  state.mRedraw = load;
  every(30000, load);
}

// ---- Devices ----
async function pageMobileDevices(view) {
  const f = state.mDev || (state.mDev = { q: '', chip: 'all' });
  view.innerHTML = `<div class="m-sticky"><label class="m-search">${mi(MI.search, 18)}<input type="search" id="md-q" placeholder="Search name, IP, user, serial…" value="${esc(f.q)}" autocomplete="off" spellcheck="false"></label>
      <div class="m-chips" id="md-chips"></div></div>
    <div class="m-count small muted" id="md-count"></div>
    <div class="m-list" id="md-list"><div class="m-empty">Loading…</div></div>`;
  let agents = [];
  const list = $('#md-list');
  const match = (a) => {
    const c = f.chip;
    if (c === 'online' && !a.online) return false;
    if (c === 'offline' && a.online) return false;
    if (c === 'alerts' && !a.open_alerts) return false;
    if (c.startsWith('p:') && a.platform !== c.slice(2)) return false;
    const q = f.q.trim().toLowerCase();
    if (q) {
      const hay = [a.hostname, a.id, ...DEV_COLS.map((x) => x.text(a)), a.maintenance ? 'maintenance' : '', a.open_alerts ? 'alerts' : ''].join(' ').toLowerCase();
      if (!q.split(/\s+/).every((w) => hay.includes(w))) return false;
    }
    return true;
  };
  const card = (a) => `<a class="m-card m-dev" href="#/devices/${esc(a.id)}">
    <div class="m-dev-top">${statusDot(a)}<span class="m-dev-host">${esc(a.hostname)}</span>${a.open_alerts ? `<span class="m-pill bad">${mi(MI.alerts, 13)}${a.open_alerts}</span>` : ''}${a.maintenance ? '<span class="m-pill warn">maint.</span>' : ''}</div>
    <div class="m-dev-sub"><span class="os">${ICONS[a.platform] || ''}${esc(a.os_name || PLATFORM_NAME[a.platform] || a.platform || '')}</span>${a.client_name ? `<span class="muted"> · ${esc(a.client_name)}</span>` : ''}</div>
    ${a.online ? `<div class="m-bars">${mBar('CPU', a.cpu_pct)}${mBar('Memory', a.mem_pct)}${mBar('Disk', a.disk_pct)}</div>`
    : `<div class="m-dev-off small muted">Offline · last seen ${esc(fmtAgo(a.last_seen))}</div>`}</a>`;
  const draw = () => {
    const plats = [...new Set(agents.map((a) => a.platform))].filter((p) => PLATFORM_NAME[p]);
    const n = (fn) => agents.filter(fn).length;
    const chips = [['all', 'All', agents.length], ['online', 'Online', n((a) => a.online)], ['offline', 'Offline', n((a) => !a.online)], ['alerts', 'With alerts', n((a) => a.open_alerts)],
      ...plats.map((p) => [`p:${p}`, PLATFORM_NAME[p], n((a) => a.platform === p)])];
    if (!chips.some(([k]) => k === f.chip)) f.chip = 'all';
    $('#md-chips').innerHTML = mChips(chips, f.chip);
    const items = agents.filter(match);
    $('#md-count').textContent = `${items.length} of ${plural(agents.length, 'device')}`;
    mRenderList(list, items, card, agents.length ? 'No devices match' : 'No devices yet. Add a client under More → Clients and install the agent.');
  };
  const nav = state.pageAbort;
  const load = async () => { const r = await api('GET', '/api/agents'); if (nav !== state.pageAbort) return; agents = r; draw(); };
  $('#md-q').addEventListener('input', (e) => { f.q = e.target.value; delete list.dataset.shown; draw(); });
  $('#md-chips').addEventListener('click', (e) => {
    const c = e.target.closest('[data-chip]');
    if (!c || c.dataset.chip === f.chip) return;
    haptic(); f.chip = c.dataset.chip; delete list.dataset.shown; draw();
    window.scrollTo({ top: 0 });
  });
  await load();
  state.mRedraw = load;
  every(30000, load);
}

// ---- Alerts ----
const M_ALERT_CHIPS = [['open', 'Open', 'active'], ['mine', 'Mine', 'mine'], ['critical', 'Critical', 'active'], ['snoozed', 'Snoozed', 'snoozed'], ['resolved', 'Resolved', 'resolved']];
async function pageMobileAlerts(view) {
  const f = state.mAl || (state.mAl = { chip: 'open' });
  view.innerHTML = `<div class="m-sticky"><div class="m-chips" id="ma-chips">${mChips(M_ALERT_CHIPS.map(([k, l]) => [k, l]), f.chip)}</div></div>
    <div class="m-list" id="ma-list"><div class="m-empty">Loading…</div></div>`;
  const list = $('#ma-list');
  const nav = state.pageAbort;
  const card = (al) => {
    const tone = mTone(al.severity);
    const meta = [esc(al.type), al.client_name ? esc(al.client_name) : '', al.status !== 'open' ? badge(al.status) : '', al.assigned_to ? `${mi(MI.user, 12)} ${esc(al.assigned_to)}` : '',
      al.snooze_until > Date.now() ? `snoozed until ${esc(fmtDate(al.snooze_until))}` : '', al.resolved_at ? `resolved ${esc(fmtAgo(al.resolved_at))}` : ''].filter(Boolean).join(' · ');
    return `<div class="m-card m-alert ${tone}" data-href="#/devices/${esc(al.agent_id)}/alerts">
      <div class="m-alert-top"><span class="m-sev">${esc(al.severity)}</span><strong class="m-alert-host">${esc(al.hostname)}</strong><span class="m-alert-time">${esc(fmtAgo(al.created_at))}</span></div>
      <div class="m-alert-msg">${esc(al.message)}</div>${meta ? `<div class="m-alert-meta">${meta}</div>` : ''}
      ${can('tech') ? `<button type="button" class="m-card-more" data-action="m-alert" data-id="${al.id}" aria-label="Alert actions">${mi(MI.more)}</button>` : ''}</div>`;
  };
  const draw = async () => {
    const st = (M_ALERT_CHIPS.find(([k]) => k === f.chip) || M_ALERT_CHIPS[0])[2];
    let items = await api('GET', `/api/alerts?status=${st}`);
    if (nav !== state.pageAbort) return;
    if (f.chip === 'critical') items = items.filter((a) => a.severity === 'critical');
    state.mAlerts = new Map(items.map((a) => [String(a.id), a]));
    mRenderList(list, items, card, f.chip === 'resolved' ? 'No resolved alerts' : `${mi(MI.check, 28)}<div>No alerts here</div>`);
  };
  $('#ma-chips').addEventListener('click', guard(async (e) => {
    const c = e.target.closest('[data-chip]');
    if (!c || c.dataset.chip === f.chip) return;
    haptic(); f.chip = c.dataset.chip;
    $$('[data-chip]', $('#ma-chips')).forEach((b) => b.classList.toggle('on', b === c));
    delete list.dataset.shown;
    await draw();
  }));
  await draw();
  state.mRedraw = draw;
  every(20000, draw);
}

// ---- Tickets ----
const M_TICKET_CHIPS = [['mine', 'Mine', { status: 'active', assignee: 'me' }], ['open', 'Open', { status: 'active' }], ['unassigned', 'Unassigned', { status: 'active', assignee: '-' }], ['all', 'All', { status: 'all' }]];
async function pageMobileTickets(view) {
  const f = state.mTk || (state.mTk = { chip: 'mine', q: '' });
  view.innerHTML = `<div class="m-sticky"><label class="m-search">${mi(MI.search, 18)}<input type="search" id="mt-q" placeholder="Search subject, #number, device…" value="${esc(f.q || '')}" autocomplete="off"></label>
      <div class="m-chips" id="mt-chips">${mChips(M_TICKET_CHIPS.map(([k, l]) => [k, l]), f.chip)}</div></div>
    <div class="m-list" id="mt-list"><div class="m-empty">Loading…</div></div>
    ${can('tech') ? `<button type="button" class="m-fab" data-action="new-ticket" aria-label="New ticket">${mi(MI.plus, 26)}</button>` : ''}`;
  const list = $('#mt-list');
  const nav = state.pageAbort;
  const card = (t) => `<a class="m-card m-ticket" href="#/tickets/${Number(t.id)}">
    <div class="m-tk-top"><span class="mono small muted">#${Number(t.id)}</span><span class="small muted">${esc(fmtAgo(t.updated_at))}</span></div>
    <div class="m-tk-subj">${esc(t.subject)}</div>
    <div class="m-tk-sub">${[t.client_name ? esc(t.client_name) : '', t.hostname ? esc(t.hostname) : '', t.contact_name ? esc(t.contact_name) : ''].filter(Boolean).join(' · ') || '&nbsp;'}</div>
    <div class="m-tk-chips">${tStatus(t.status)}${tPrio(t.priority)}${t.last_customer_reply && t.last_customer_reply >= t.updated_at - 1000 && ['open', 'pending'].includes(t.status) ? '<span class="badge info">customer replied</span>' : ''}
      <span class="m-tk-who">${t.assignee ? `${mi(MI.user, 13)} ${esc(t.assignee)}` : 'Unassigned'}</span>${t.comments ? `<span class="m-tk-who">${mi(MI.message, 13)} ${Number(t.comments)}</span>` : ''}</div></a>`;
  const draw = async () => {
    const preset = (M_TICKET_CHIPS.find(([k]) => k === f.chip) || M_TICKET_CHIPS[0])[2];
    const qs = new URLSearchParams(Object.entries({ ...preset, q: (f.q || '').trim() }).filter(([, v]) => v));
    const items = await api('GET', `/api/tickets?${qs}`);
    if (nav !== state.pageAbort) return;
    mRenderList(list, items, card, f.chip === 'mine' ? 'Nothing assigned to you. Nice.' : 'No tickets');
  };
  let tmr;
  $('#mt-q').addEventListener('input', (e) => { f.q = e.target.value; clearTimeout(tmr); tmr = setTimeout(() => { delete list.dataset.shown; guard(draw)(); }, 250); });
  $('#mt-chips').addEventListener('click', guard(async (e) => {
    const c = e.target.closest('[data-chip]');
    if (!c || c.dataset.chip === f.chip) return;
    haptic(); f.chip = c.dataset.chip;
    $$('[data-chip]', $('#mt-chips')).forEach((b) => b.classList.toggle('on', b === c));
    delete list.dataset.shown;
    await draw();
  }));
  await draw();
  state.mRedraw = draw;
  every(30000, draw);
}

// ---- More ----
async function pageMore(view) {
  const row = ([href, label, icon, badgeId]) => `<a class="m-li" href="${href}"><span class="m-li-ic">${mi(MI[icon], 20)}</span><span class="m-li-l">${esc(label)}</span>
    ${badgeId ? `<span class="m-tab-badge hidden" id="${badgeId}"></span>` : ''}<span class="m-li-chev">${mi(MI.chevron, 18)}</span></a>`;
  const btn = (action, label, icon, cls = '') => `<button type="button" class="m-li ${cls}" data-action="${action}"><span class="m-li-ic">${mi(MI[icon], 20)}</span><span class="m-li-l">${esc(label)}</span><span class="m-li-chev">${mi(MI.chevron, 18)}</span></button>`;
  const u = state.user;
  view.innerHTML = `<div class="m-profile"><div class="m-avatar">${esc((u.username || '?').slice(0, 1))}</div>
      <div class="m-profile-t"><div class="m-profile-n">${esc(u.username)}</div><div class="small muted">${esc(u.role)}${u.limited ? ' · limited to some clients' : ''}</div></div></div>
    ${MORE_GROUPS.map(([g, items]) => {
    const vis = items.filter(([h]) => !hiddenForMe(h));
    return vis.length ? `<div class="m-group-t">${esc(g)}</div><div class="m-group">${vis.map(row).join('')}</div>` : '';
  }).join('')}
    <div class="m-group-t">App</div><div class="m-group">
      ${can('tech') ? btn('new-menu', 'Create new…', 'plus') : ''}
      ${btn('m-notify', 'Notification settings', 'notify')}
      ${btn('m-prefs', 'Theme & preferences', 'prefs')}
      ${row(['#/settings/account', 'My account & two-factor', 'key'])}
      ${window.HostPilotApp ? '' : btn('m-desktop', 'Switch to desktop view', 'desktop')}
    </div>
    <div class="m-group" style="margin-top:18px">${btn('logout', 'Sign out', 'logout', 'danger')}</div>
    <div class="m-updated small muted">HostPilot RMM · ${esc(location.host)}</div>`;
  if (can('tech')) updateChatBadge();
}

// ---- device page header ----
const M_DEV_ICON = { wake: 'power', reboot: 'reboot', shutdown: 'power', 'run-on': 'play', 'refresh-inv': 'refresh', message: 'message', unlock: 'unlock', ring: 'ring', locate: 'locate', lock: 'lock', watch: 'watch' };
/** Device page in app mode: a compact header card, and the header's many buttons in one "Actions" bottom sheet. */
function mobileDeviceHead(view, a) {
  const head = $('.page-head', view);
  if (!head) return;
  $('#page-title').textContent = a.hostname;
  const src = $$('.row > a.btn, .row > button.btn', head);
  const st = a.maintenance ? ['Maintenance', 'warn'] : a.online ? ['Online', 'ok'] : ['Offline', 'bad'];
  const card = document.createElement('div');
  card.className = 'm-devhead';
  card.innerHTML = `<div class="m-devhead-top"><span class="m-os-ic">${ICONS[a.platform] || mi(MI.devices)}</span>
      <div class="m-devhead-name"><div class="m-devhead-host">${esc(a.hostname)}</div><div class="small muted">${esc(a.os_name || PLATFORM_NAME[a.platform] || a.platform || '')}</div></div>
      <span class="m-chip ${st[1]}">${st[0]}</span></div>
    <div class="m-devhead-meta">
      <div><span class="muted">Client</span>${a.client_name ? `<a href="#/clients/${Number(a.client_id)}">${esc(a.client_name)}</a>` : 'No client'}</div>
      <div><span class="muted">Type</span><span>${classBadge(a.device_class)}</span></div>
      <div><span class="muted">Last seen</span>${a.online ? 'Now' : esc(fmtAgo(a.last_seen))}</div>
      ${a.logged_user ? `<div><span class="muted">Signed in</span>${esc(a.logged_user)}</div>` : `<div><span class="muted">IP</span>${esc((a.ip_addrs || [])[0] || '—')}</div>`}
    </div>${a.privacy_mode ? `<div class="small" style="margin-bottom:10px">${privacyBadge(a).replace(/^ · /, '')}</div>` : ''}
    ${src.length ? `<button type="button" class="btn primary m-actions-btn">${mi(MI.more, 20)} Actions</button>` : ''}`;
  const keep = document.createElement('div');
  keep.hidden = true;
  keep.append(...src); // kept in the page so their data-action handlers run exactly as on the desktop
  card.append(keep);
  head.replaceWith(card);
  $('.m-actions-btn', card)?.addEventListener('click', () => actionSheet(a.hostname, src.map((b) => {
    const href = b.getAttribute('href') || '';
    const key = ['android-cmd', 'device-cmd'].includes(b.dataset.action) ? b.dataset.cmd : b.dataset.action || (href.includes('remote.html') ? 'remote' : href.includes('terminal') ? 'terminal' : 'play');
    return { label: b.textContent.replace(/^[^\p{L}\p{N}]+/u, '').trim(), icon: mi(MI[M_DEV_ICON[key] || key] || MI.play, 20), disabled: b.disabled, hint: b.disabled ? b.title : '', run: () => b.click() };
  })));
  const tabs = $('.tabs', view), act = $('.tabs a.active', view);
  if (tabs && act) tabs.scrollLeft = act.offsetLeft - tabs.clientWidth / 2 + act.offsetWidth / 2;
}

Object.assign(ACTIONS, {
  'm-back': () => { haptic(); if (history.length > 1) history.back(); else location.hash = '#/'; },
  'm-prefs': () => preferencesModal(),
  'm-desktop': () => { try { localStorage.removeItem('hp-app-mode'); } catch { /* storage blocked */ } location.href = `${location.pathname}?app=0${location.hash}`; },
  'm-notify': () => {
    const app = window.HostPilotApp;
    if (!app) { toast('Notification settings are in the HostPilot Android app', 'error'); return; }
    try { if (app.notificationSettings) app.notificationSettings(); else app.openSettings(); } catch { /* older app */ }
  },
  'm-alert': (el) => {
    const al = state.mAlerts?.get(el.dataset.id);
    if (!al) return;
    const act = async (op, body, msg) => { await api('POST', `/api/alerts/${al.id}/${op}`, body); toast(msg); updateAlertBadge().catch(() => {}); await (state.mRedraw || router)(); };
    const snoozed = al.snooze_until > Date.now();
    actionSheet(`${al.hostname}: ${al.message}`.slice(0, 120), [
      ...(al.status === 'open' ? [{ label: 'Acknowledge', icon: mi(MI.eye, 20), run: () => act('ack', undefined, 'Acknowledged') }] : []),
      ...(al.status !== 'resolved' ? [{ label: 'Resolve', icon: mi(MI.check, 20), run: () => act('resolve', undefined, 'Resolved') }] : []),
      ...(al.status !== 'resolved' ? [[60, '1 hour'], [240, '4 hours'], [1440, '1 day'], [10080, '1 week']].map(([m, l]) => ({ label: `Snooze ${l}`, icon: mi(MI.snooze, 20), run: () => act('snooze', { minutes: m }, `Snoozed for ${l}`) })) : []),
      ...(snoozed ? [{ label: 'Wake up (unsnooze)', icon: mi(MI.bell, 20), run: () => act('snooze', { minutes: 0 }, 'Back in the active list') }] : []),
      ...(al.status !== 'resolved' ? [al.assigned_to === state.user.username
        ? { label: 'Unassign', icon: mi(MI.user, 20), run: () => act('assign', { username: '' }, 'Unassigned') }
        : { label: 'Assign to me', icon: mi(MI.user, 20), run: () => act('assign', { username: state.user.username }, 'Assigned to you') }] : []),
      '-',
      { label: 'Open a ticket', icon: mi(MI.tickets, 20), run: async () => { const t = await api('POST', `/api/tickets/from-alert/${al.id}`); toast(`Ticket #${t.id}`); location.hash = `#/tickets/${t.id}`; } },
      { label: 'Open device', icon: mi(MI.devices, 20), href: `#/devices/${al.agent_id}` },
    ]);
  },
});

// ---------------- boot ----------------
(async () => {
  try { await startApp(); } catch { if (!state.user) renderLogin(); }
})();

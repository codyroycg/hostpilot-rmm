// Role-based monitoring: devices report the server roles they run (domain controller, SQL, IIS, Docker…);
// each role brings a monitor pack of services that are watched continuously and alert when they stop.
import { all, get, run, getSettings, saveSettings } from './db.js';
import { agentScopeSql } from './security.js';
import { deviceEvent } from './history.js';

/** id → pack. `group` drives the dashboard sections. Services are the candidates; a device watches the ones it has. */
export const PACKS = {
  domain_controller: { label: 'Domain controller', group: 'Core services', icon: '🏛', desc: 'Active Directory: NTDS, Netlogon, Kerberos KDC, DFS Replication, time service, AD Web Services (Samba AD on Linux).' },
  dns_server: { label: 'DNS server', group: 'Core services', icon: '🧭', desc: 'Windows DNS Server, BIND, PowerDNS.' },
  dhcp_server: { label: 'DHCP server', group: 'Core services', icon: '📡', desc: 'Windows DHCP Server, ISC DHCP, Kea.' },
  file_server: { label: 'File server', group: 'Core services', icon: '🗂', desc: 'Windows Server with shared folders (Server service), Samba, NFS.' },
  print_server: { label: 'Print server', group: 'Core services', icon: '🖨', desc: 'Windows Server sharing printers (Print Spooler).' },
  hyperv: { label: 'Hyper-V host', group: 'Virtualization', icon: '🖥', desc: 'Hyper-V Virtual Machine Management and Host Compute Service.' },
  kvm: { label: 'KVM / libvirt host', group: 'Virtualization', icon: '🖥', desc: 'libvirtd.' },
  docker: { label: 'Container host', group: 'Virtualization', icon: '📦', desc: 'Docker and containerd.' },
  sql_server: { label: 'Microsoft SQL Server', group: 'Databases', icon: '🗄', desc: 'SQL Server instances and their SQL Agents.' },
  mysql: { label: 'MySQL / MariaDB', group: 'Databases', icon: '🗄', desc: 'mysqld / mariadb.' },
  postgresql: { label: 'PostgreSQL', group: 'Databases', icon: '🗄', desc: 'PostgreSQL server.' },
  exchange: { label: 'Exchange server', group: 'Messaging', icon: '✉', desc: 'Information Store, Transport, Front End Transport, Service Host.' },
  mail_server: { label: 'Mail server', group: 'Messaging', icon: '✉', desc: 'Postfix, Exim, Dovecot.' },
  iis: { label: 'IIS web server', group: 'Web & proxy', icon: '🌐', desc: 'World Wide Web Publishing Service and Windows Process Activation.' },
  web_server: { label: 'Web server', group: 'Web & proxy', icon: '🌐', desc: 'nginx, Apache, Caddy.' },
  backup: { label: 'Backup server', group: 'Backup', icon: '💾', desc: 'Veeam Backup & Replication and Veeam Agent services.' },
};
export const LEVELS = { off: 'Off (not monitored)', low: 'Low (warning alerts)', high: 'High (critical alerts)' };

export function packLevels() {
  let saved = {};
  try { saved = JSON.parse(getSettings().role_packs || '{}'); } catch { saved = {}; }
  return Object.fromEntries(Object.keys(PACKS).map((id) => [id, LEVELS[saved[id]] ? saved[id] : 'high']));
}
export function savePackLevels(levels) {
  const cur = packLevels();
  for (const [id, lvl] of Object.entries(levels || {})) if (PACKS[id] && LEVELS[lvl]) cur[id] = lvl;
  saveSettings({ role_packs: JSON.stringify(cur) });
  return cur;
}

export const agentRoles = (a) => { try { return a.roles ? JSON.parse(a.roles) : []; } catch { return []; } };

/** Candidate services per role and platform, for roles set by hand ('*' = wildcard). */
const ROLE_SERVICES = {
  domain_controller: { windows: ['NTDS', 'Netlogon', 'Kdc', 'DFSR', 'W32Time', 'ADWS'], linux: ['samba-ad-dc'] },
  dns_server: { windows: ['DNS'], linux: ['named', 'bind9', 'pdns'] },
  dhcp_server: { windows: ['DHCPServer'], linux: ['isc-dhcp-server', 'dhcpd', 'kea-dhcp4-server'] },
  file_server: { windows: ['LanmanServer'], linux: ['smbd', 'nfs-server'] },
  print_server: { windows: ['Spooler'], linux: ['cups'] },
  hyperv: { windows: ['vmms', 'vmcompute'] },
  kvm: { linux: ['libvirtd'] },
  docker: { windows: ['docker', 'com.docker.service'], linux: ['docker', 'containerd'] },
  sql_server: { windows: ['MSSQLSERVER', 'MSSQL$*', 'SQLSERVERAGENT', 'SQLAgent$*'] },
  mysql: { windows: ['MySQL*', 'MariaDB*'], linux: ['mysql', 'mysqld', 'mariadb'] },
  postgresql: { windows: ['postgresql*'], linux: ['postgresql', 'postgresql@*'] },
  exchange: { windows: ['MSExchangeIS', 'MSExchangeTransport', 'MSExchangeFrontEndTransport', 'MSExchangeServiceHost'] },
  mail_server: { linux: ['postfix', 'exim4', 'exim', 'dovecot'] },
  iis: { windows: ['W3SVC', 'WAS'] },
  web_server: { windows: ['nginx', 'Apache*', 'caddy'], linux: ['nginx', 'apache2', 'httpd', 'caddy'] },
  backup: { windows: ['Veeam*'], linux: ['veeamservice'] },
};
/** Roles that can be set on a platform (for the "set roles by hand" dialog). */
export const rolesFor = (platform) => Object.keys(PACKS).filter((id) => ROLE_SERVICES[id]?.[platform]?.length);

/** A role set by hand: the candidate services the device has (from its service list), or all exact names if unknown. */
function manualRole(a, id) {
  const cands = ROLE_SERVICES[id]?.[a.platform] || [];
  let have = [];
  try { have = JSON.parse(a.services || '[]').map((s) => s.name); } catch { /* none */ }
  const match = (pat, name) => (pat.endsWith('*') ? name.toLowerCase().startsWith(pat.slice(0, -1).toLowerCase()) : name.toLowerCase() === pat.toLowerCase());
  let services = have.filter((n) => cands.some((p) => match(p, n)));
  if (!services.length) services = cands.filter((p) => !p.includes('*'));
  return { id, services: [...new Set(services)].slice(0, 20), manual: true };
}

/** Sets a device's roles by hand (ids), or back to automatic detection (null). */
export function setManualRoles(agentId, ids) {
  const a = get('SELECT id, platform, roles, services FROM agents WHERE id=?', agentId);
  if (!a) return null;
  if (ids == null) {
    // back to automatic: detect again soon (roles_at NULL = due), keep the current roles until then
    run('UPDATE agents SET roles_manual=NULL, roles_at=NULL WHERE id=?', a.id);
    deviceEvent(a.id, 'role', 'Server roles: back to automatic detection');
    return agentRoles(a);
  }
  const allowed = new Set(rolesFor(a.platform));
  const want = [...new Set(ids.map(String))].filter((id) => allowed.has(id));
  const roles = want.map((id) => manualRole(a, id));
  run('UPDATE agents SET roles_manual=?, roles=?, roles_at=? WHERE id=?', JSON.stringify(want), JSON.stringify(roles), Date.now(), a.id);
  deviceEvent(a.id, 'role', `Server roles set by hand: ${want.map((id) => PACKS[id].label).join(', ') || 'none'}`);
  return roles;
}

/** service name (lower case) → 'low' | 'high' for the role packs that are switched on for this device. */
export function roleServices(a) {
  const levels = packLevels();
  const out = new Map();
  for (const r of agentRoles(a)) {
    const lvl = levels[r.id];
    if (!lvl || lvl === 'off') continue;
    for (const s of r.services || []) {
      const k = s.toLowerCase();
      if (out.get(k) !== 'high') out.set(k, lvl);
    }
  }
  return out;
}

/** Stores the output of a roles.detect job: lines "ROLE\t<id>\t<svc,svc,…>". */
export function ingestRoles(job) {
  if (job.status !== 'success') return;
  // roles set by hand win over detection (a detection queued before the change may still report)
  if (get('SELECT roles_manual FROM agents WHERE id=?', job.agent_id)?.roles_manual != null) return;
  const roles = [];
  for (const line of String(job.stdout || '').split(/\r?\n/)) {
    const f = line.split('\t');
    if (f[0] !== 'ROLE' || !PACKS[f[1]]) continue;
    const services = (f[2] || '').split(',').map((s) => s.trim()).filter((s) => /^[\w.@:+$-]{1,100}$/.test(s)).slice(0, 20);
    if (services.length && !roles.some((r) => r.id === f[1])) roles.push({ id: f[1], services });
  }
  const prev = agentRoles(get('SELECT roles FROM agents WHERE id=?', job.agent_id) || {});
  const before = new Set(prev.map((r) => r.id)), after = new Set(roles.map((r) => r.id));
  for (const r of roles) if (!before.has(r.id)) deviceEvent(job.agent_id, 'role', `Role detected: ${PACKS[r.id].label}`);
  for (const r of prev) if (!after.has(r.id)) deviceEvent(job.agent_id, 'role', `Role no longer detected: ${PACKS[r.id]?.label || r.id}`);
  run('UPDATE agents SET roles=?, roles_at=? WHERE id=?', JSON.stringify(roles), Date.now(), job.agent_id);
}

/** Dashboard: per pack, the devices with that role and the state of each monitored service. */
export function roleDashboard(isOnline) {
  const levels = packLevels();
  const packs = Object.entries(PACKS).map(([id, p]) => ({ id, ...p, level: levels[id], devices: [], ok: 0, failed: 0, offline: 0, unknown: 0 }));
  const byId = new Map(packs.map((p) => [p.id, p]));
  for (const a of all(`SELECT id, hostname, platform, client_id, last_seen, roles, services, roles_at FROM agents a WHERE ${agentScopeSql('a')}`)) {
    const svc = new Map((() => { try { return JSON.parse(a.services || '[]'); } catch { return []; } })().map((s) => [s.name.toLowerCase(), s]));
    const online = isOnline(a);
    for (const r of agentRoles(a)) {
      const p = byId.get(r.id);
      if (!p) continue;
      const monitors = r.services.map((name) => {
        const s = svc.get(name.toLowerCase());
        const state = !online ? 'offline' : p.level === 'off' ? 'off' : !s ? 'unknown' : s.status === 'running' ? 'ok' : 'failed';
        return { name, display: s?.display || '', status: s?.status || null, state };
      });
      const failed = monitors.filter((m) => m.state === 'failed').length;
      p.devices.push({ id: a.id, hostname: a.hostname, platform: a.platform, online, monitors, state: !online ? 'offline' : failed ? 'failed' : monitors.every((m) => m.state === 'ok') ? 'ok' : 'unknown' });
      for (const m of monitors) p[m.state === 'off' ? 'unknown' : m.state]++;
    }
  }
  for (const p of packs) {
    const total = p.ok + p.failed;
    p.success = total ? Math.round((p.ok / total) * 100) : null;
    p.devices.sort((x, y) => (x.state === 'failed' ? -1 : 0) - (y.state === 'failed' ? -1 : 0) || x.hostname.localeCompare(y.hostname));
  }
  const s = getSettings();
  return { packs, levels: LEVELS, auto_hours: Number(s.role_scan_hours) || 0, manual: get(`SELECT COUNT(*) AS n FROM agents a WHERE roles_manual IS NOT NULL AND ${agentScopeSql('a')}`).n, scanned: get(`SELECT COUNT(*) AS n FROM agents a WHERE roles_at IS NOT NULL AND ${agentScopeSql('a')}`).n, total: get(`SELECT COUNT(*) AS n FROM agents a WHERE ${agentScopeSql('a')}`).n };
}

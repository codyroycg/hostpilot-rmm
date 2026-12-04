// Dynamic device groups (saved filters): a device belongs when its attributes match the group's conditions, so new
// devices join by themselves. Groups can be targets for scripts, schedules, monitors, policies and patch policies.
import { all, get } from './db.js';
import { HttpError, onlineWindow } from './util.js';
import { isPolling } from './jobs.js';

export const FIELDS = {
  client: 'Client', site: 'Site', tag: 'Tag', platform: 'Platform', class: 'Device type', os: 'Operating system', hostname: 'Hostname',
  model: 'Model', manufacturer: 'Manufacturer', ip: 'IP address', user: 'Signed-in user', online: 'Online', software: 'Installed software', custom: 'Custom field',
};
export const OPS = { is: 'is', not: 'is not', contains: 'contains', starts: 'starts with', missing: 'is empty' };

const parse = (v, d) => { try { return v ? JSON.parse(v) : d; } catch { return d; } };

export function cleanRules(r) {
  const conds = (Array.isArray(r?.conditions) ? r.conditions : []).slice(0, 20).map((c) => ({
    field: FIELDS[c.field] ? c.field : null, op: OPS[c.op] ? c.op : 'is', key: String(c.key || '').slice(0, 31), value: String(c.value ?? '').trim().slice(0, 200),
  })).filter((c) => c.field && (c.op === 'missing' || c.value !== '' || c.field === 'online'));
  if (!conds.length) throw new HttpError(400, 'Add at least one condition');
  return { match: r?.match === 'any' ? 'any' : 'all', conditions: conds };
}

function values(a, c) {
  switch (c.field) {
    case 'client': return [String(a.client_id ?? ''), String(a.client_name || '')];
    case 'site': return [a.site || ''];
    case 'tag': return parse(a.tags, []);
    case 'platform': return [a.platform || ''];
    case 'class': return [a.device_class || ''];
    case 'os': return [`${a.os_name || ''} ${a.os_version || ''}`.trim()];
    case 'hostname': return [a.hostname || ''];
    case 'model': return [a.model || ''];
    case 'manufacturer': return [a.manufacturer || ''];
    case 'ip': return [...parse(a.ip_addrs, []), a.public_ip || ''];
    case 'user': return String(a.logged_user || '').split(',');
    case 'online': return [isPolling(a.id) || (a.last_seen && Date.now() - a.last_seen < onlineWindow(a)) ? 'yes' : 'no'];
    case 'software': return all('SELECT name FROM software WHERE agent_id=?', a.id).map((s) => s.name);
    case 'custom': return [parse(a.custom, {})[c.key] ?? ''];
    default: return [];
  }
}
function test(a, c) {
  const vals = values(a, c).map((v) => String(v).toLowerCase());
  const want = c.field === 'online' ? (/^(yes|true|1|online)$/i.test(c.value) ? 'yes' : 'no') : c.value.toLowerCase();
  switch (c.op) {
    case 'missing': return !vals.some((v) => v.trim());
    case 'not': return !vals.includes(want);
    case 'contains': return vals.some((v) => v.includes(want));
    case 'starts': return vals.some((v) => v.startsWith(want));
    default: return vals.includes(want);
  }
}
export function matchesRules(a, rules) {
  const r = typeof rules === 'string' ? parse(rules, null) : rules;
  if (!r?.conditions?.length) return false;
  return r.match === 'any' ? r.conditions.some((c) => test(a, c)) : r.conditions.every((c) => test(a, c));
}

const AGENT_SQL = 'SELECT a.*, c.name AS client_name FROM agents a LEFT JOIN clients c ON c.id=a.client_id';
export function groupMembers(groupId) {
  const g = get('SELECT * FROM device_groups WHERE id=?', Number(groupId));
  if (!g) return [];
  return all(AGENT_SQL).filter((a) => matchesRules(a, g.rules));
}
/** Is this device in any of these groups? (target.groups of monitors, policies, patch policies) */
export function inGroups(agentOrId, groupIds) {
  if (!groupIds?.length) return true;
  const a = typeof agentOrId === 'object' && agentOrId.tags !== undefined && agentOrId.client_name !== undefined
    ? agentOrId : get(`${AGENT_SQL} WHERE a.id=?`, typeof agentOrId === 'object' ? agentOrId.id : agentOrId);
  if (!a) return false;
  return groupIds.some((id) => { const g = get('SELECT rules FROM device_groups WHERE id=?', Number(id)); return g && matchesRules(a, g.rules); });
}
export const listGroups = () => all('SELECT * FROM device_groups ORDER BY name COLLATE NOCASE').map((g) => ({ ...g, rules: parse(g.rules, {}) }));

// ---------- fleet hygiene: stale, duplicate and outdated devices ----------
const GENERIC_SERIAL = /^(|0+|none|n\/a|default string|to be filled by o\.e\.m\.?|system serial number|123456789|chassis serial number|not specified|vmware-.*|parallels-.*)$/i;
export function deviceHealth(agents, { staleDays = 30, versions = {} } = {}) {
  const t = Date.now();
  const stale = agents.filter((a) => a.last_seen && t - a.last_seen > staleDays * 86400000)
    .map((a) => ({ id: a.id, hostname: a.hostname, client_name: a.client_name, last_seen: a.last_seen, platform: a.platform }));
  const groups = new Map();
  const add = (key, why, a) => { if (!groups.has(key)) groups.set(key, { why, devices: [] }); const g = groups.get(key); if (!g.devices.some((x) => x.id === a.id)) g.devices.push(a); };
  for (const a of agents) {
    const brief = { id: a.id, hostname: a.hostname, client_name: a.client_name, last_seen: a.last_seen, enrolled_at: a.enrolled_at, platform: a.platform, serial: a.serial };
    if (a.serial && !GENERIC_SERIAL.test(String(a.serial).trim())) add(`s:${String(a.serial).trim().toLowerCase()}`, `Same serial number ${a.serial}`, brief);
    for (const i of parse(a.net_ifaces, [])) {
      const mac = String(i.mac || '').toLowerCase();
      if (mac && !/^(00:){5}00$/.test(mac) && (i.kind === 'ethernet' || i.kind === 'wifi')) add(`m:${mac}`, `Same network adapter ${mac}`, brief);
    }
    if (a.hostname) add(`h:${a.client_id ?? 0}:${a.hostname.toLowerCase()}`, `Same name "${a.hostname}"${a.client_name ? ` in ${a.client_name}` : ''}`, brief);
  }
  const seen = new Set();
  const duplicates = [...groups.values()].filter((g) => g.devices.length > 1).filter((g) => {
    const k = g.devices.map((d) => d.id).sort().join(',');
    if (seen.has(k)) return false;
    seen.add(k); return true;
  }).map((g) => ({ ...g, devices: g.devices.sort((x, y) => (y.last_seen || 0) - (x.last_seen || 0)) }));
  const outdated = agents.filter((a) => a.agent_version && versions[a.platform] && a.agent_version !== versions[a.platform] && t - (a.last_seen || 0) < 7 * 86400000)
    .map((a) => ({ id: a.id, hostname: a.hostname, client_name: a.client_name, agent_version: a.agent_version, platform: a.platform, last_seen: a.last_seen }));
  const noInventory = agents.filter((a) => !a.inventory_at).map((a) => ({ id: a.id, hostname: a.hostname, client_name: a.client_name, last_seen: a.last_seen }));
  return { stale, duplicates, outdated, no_inventory: noInventory, stale_days: staleDays };
}

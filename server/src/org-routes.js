// Device groups (saved filters), tags in bulk, fleet hygiene (stale / duplicate / outdated devices) and CSV exports.
import { route, listRoutes } from './router.js';
import { all, get, run, audit } from './db.js';
import { HttpError, clampInt, onlineWindow } from './util.js';
import { need, loadAgent, sendCsv, cleanTags, customFieldDefs } from './api-routes.js';
import { scopeSql, inScope, requirePerm } from './security.js';
import { FIELDS, OPS, cleanRules, matchesRules, listGroups, deviceHealth } from './groups.js';
import { AGENT_VERSIONS } from './agent-routes.js';
import { isPolling } from './jobs.js';

const AGENTS = (extra = '') => all(`SELECT a.*, c.name AS client_name FROM agents a LEFT JOIN clients c ON c.id=a.client_id WHERE ${scopeSql('a.client_id')} ${extra} ORDER BY a.hostname COLLATE NOCASE`);
const json = (v, d) => { try { return v ? JSON.parse(v) : d; } catch { return d; } };
const iso = (t) => (t ? new Date(t).toISOString() : '');
const online = (a) => isPolling(a.id) || (a.last_seen && Date.now() - a.last_seen < onlineWindow(a));

// ---------- groups ----------
route('GET', '/api/groups', (ctx) => {
  need(ctx);
  const agents = AGENTS();
  return { fields: FIELDS, ops: OPS, custom_fields: customFieldDefs(),
    groups: listGroups().map((g) => ({ ...g, count: agents.filter((a) => matchesRules(a, g.rules)).length })) };
});
route('POST', '/api/groups/preview', (ctx) => {
  need(ctx);
  const rules = cleanRules(ctx.body.rules);
  const list = AGENTS().filter((a) => matchesRules(a, rules));
  return { count: list.length, devices: list.slice(0, 200).map((a) => ({ id: a.id, hostname: a.hostname, client_name: a.client_name, platform: a.platform })) };
});
route('GET', '/api/groups/:id/devices', (ctx) => {
  need(ctx);
  const g = get('SELECT * FROM device_groups WHERE id=?', Number(ctx.params.id));
  if (!g) throw new HttpError(404, 'Group not found');
  return AGENTS().filter((a) => matchesRules(a, g.rules)).map((a) => ({ id: a.id, hostname: a.hostname, client_name: a.client_name, platform: a.platform, online: !!online(a) }));
});
function saveGroup(ctx, id) {
  const u = need(ctx, 'tech');
  requirePerm(u, 'policies');
  const name = String(ctx.body.name || '').trim().slice(0, 80);
  if (!name) throw new HttpError(400, 'Name is required');
  const rules = JSON.stringify(cleanRules(ctx.body.rules));
  const clash = get('SELECT id FROM device_groups WHERE name=? AND id!=?', name, Number(id) || 0);
  if (clash) throw new HttpError(409, 'A group with that name exists');
  if (id) {
    if (!run('UPDATE device_groups SET name=?, rules=? WHERE id=?', name, rules, Number(id)).changes) throw new HttpError(404, 'Group not found');
  } else id = Number(run('INSERT INTO device_groups(name, rules, created_by, created_at) VALUES(?,?,?,?)', name, rules, u.username, Date.now()).lastInsertRowid);
  audit(u.username, `group.${ctx.params.id ? 'update' : 'create'}`, name);
  return { id };
}
route('POST', '/api/groups', (ctx) => saveGroup(ctx));
route('PUT', '/api/groups/:id', (ctx) => saveGroup(ctx, ctx.params.id));
route('DELETE', '/api/groups/:id', (ctx) => {
  const u = need(ctx, 'tech');
  requirePerm(u, 'policies');
  const g = get('SELECT name FROM device_groups WHERE id=?', Number(ctx.params.id));
  if (!g) throw new HttpError(404, 'Group not found');
  run('DELETE FROM device_groups WHERE id=?', Number(ctx.params.id));
  audit(u.username, 'group.delete', g.name);
  return { ok: true };
});

// ---------- tags / site in bulk ----------
route('POST', '/api/agents/bulk-edit', (ctx) => {
  const u = need(ctx, 'tech');
  const ids = (Array.isArray(ctx.body.agent_ids) ? ctx.body.agent_ids : []).map(String).slice(0, 5000);
  const add = cleanTags(ctx.body.add_tags), remove = cleanTags(ctx.body.remove_tags).map((t) => t.toLowerCase());
  let n = 0;
  for (const id of ids) {
    const a = get('SELECT id, client_id, tags FROM agents WHERE id=?', id);
    if (!a || !inScope(a.client_id)) continue;
    let tags = json(a.tags, []).filter((t) => !remove.includes(t.toLowerCase()));
    for (const t of add) if (!tags.some((x) => x.toLowerCase() === t.toLowerCase())) tags.push(t);
    run('UPDATE agents SET tags=? WHERE id=?', JSON.stringify(tags.slice(0, 30)), a.id);
    if (ctx.body.site !== undefined) run('UPDATE agents SET site=? WHERE id=?', String(ctx.body.site || '').trim().slice(0, 100) || null, a.id);
    n++;
  }
  audit(u.username, 'device.bulk-edit', `${n} device(s)${add.length ? ` +${add.join(',')}` : ''}${remove.length ? ` -${remove.join(',')}` : ''}${ctx.body.site !== undefined ? ` site=${ctx.body.site}` : ''}`);
  return { updated: n };
});
route('GET', '/api/tags', (ctx) => {
  need(ctx);
  const count = new Map();
  for (const a of AGENTS()) for (const t of json(a.tags, [])) count.set(t, (count.get(t) || 0) + 1);
  const sites = all(`SELECT site, COUNT(*) AS n FROM agents a WHERE site IS NOT NULL AND site != '' AND ${scopeSql('a.client_id')} GROUP BY site ORDER BY site COLLATE NOCASE`);
  return { tags: [...count].map(([tag, n]) => ({ tag, n })).sort((x, y) => x.tag.localeCompare(y.tag)), sites };
});

// ---------- fleet hygiene ----------
route('GET', '/api/devices/health', (ctx) => {
  need(ctx);
  return deviceHealth(AGENTS(), { staleDays: clampInt(ctx.query.get('stale_days'), 1, 3650, 30), versions: AGENT_VERSIONS });
});

// ---------- API reference: every console endpoint (agent, portal and device-side endpoints left out) ----------
route('GET', '/api/reference', (ctx) => {
  need(ctx);
  return listRoutes().filter((r) => r.path.startsWith('/api/') && !/^\/api\/(agent|portal|transfer|term|chat\/device|screenshot-upload|live|netmon|mobile|login)\b/.test(r.path))
    .sort((x, y) => x.path.localeCompare(y.path) || x.method.localeCompare(y.method));
});

// ---------- CSV exports (what the user may see) ----------
route('GET', '/api/export/:kind', (ctx) => {
  need(ctx);
  const day = new Date().toISOString().slice(0, 10);
  const kind = ctx.params.kind;
  if (kind === 'devices') {
    const defs = customFieldDefs();
    const rows = AGENTS().map((a) => {
      const disks = json(a.disks, []), ifs = json(a.net_ifaces, []), custom = json(a.custom, {});
      return [a.hostname, a.id, a.client_name || '', a.site || '', json(a.tags, []).join('; '), a.platform, a.device_class || '', a.os_name, a.os_version, a.arch,
        a.manufacturer, a.model, a.serial, a.cpu_model, a.cpu_cores, a.ram_total ? Math.round(a.ram_total / 1048576) : '',
        disks.map((d) => `${d.mount} ${Math.round(d.total / 1e9)}GB (${Math.round(d.free / 1e9)}GB free)`).join('; '),
        json(a.ip_addrs, []).join('; '), a.public_ip, ifs.filter((i) => i.mac).map((i) => `${i.name}=${i.mac}`).join('; '),
        a.logged_user, online(a) ? 'online' : 'offline', iso(a.last_seen), iso(a.boot_time), iso(a.enrolled_at), a.agent_version,
        a.pending_updates ?? '', a.reboot_required ? 'yes' : '', a.warranty_end || '', ...defs.map((f) => custom[f.key] || '')];
    });
    return sendCsv(ctx.res, `hostpilot-devices-${day}.csv`, ['hostname', 'device_id', 'client', 'site', 'tags', 'platform', 'type', 'os', 'os_version', 'arch',
      'manufacturer', 'model', 'serial', 'cpu', 'cores', 'ram_mb', 'disks', 'ip_addresses', 'public_ip', 'mac_addresses', 'signed_in_user', 'status',
      'last_seen', 'booted', 'enrolled', 'agent_version', 'pending_updates', 'restart_needed', 'warranty_end', ...defs.map((f) => f.label)], rows);
  }
  if (kind === 'software') {
    const rows = all(`SELECT a.hostname, c.name AS client, s.name, s.version, s.publisher, s.size, s.installed_at, s.location FROM software s JOIN agents a ON a.id=s.agent_id LEFT JOIN clients c ON c.id=a.client_id
                      WHERE ${scopeSql('a.client_id')} ORDER BY a.hostname, s.name`);
    return sendCsv(ctx.res, `hostpilot-software-${day}.csv`, ['hostname', 'client', 'software', 'version', 'publisher', 'size_mb', 'installed', 'location'],
      rows.map((r) => [r.hostname, r.client, r.name, r.version, r.publisher, r.size ? (r.size / 1048576).toFixed(1) : '', r.installed_at ? new Date(r.installed_at).toISOString().slice(0, 10) : '', r.location]));
  }
  if (kind === 'alerts') {
    const days = clampInt(ctx.query.get('days'), 1, 3650, 90);
    const rows = all(`SELECT al.*, a.hostname, c.name AS client FROM alerts al JOIN agents a ON a.id=al.agent_id LEFT JOIN clients c ON c.id=a.client_id
                      WHERE al.created_at > ? AND ${scopeSql('a.client_id')} ORDER BY al.created_at DESC`, Date.now() - days * 86400000);
    return sendCsv(ctx.res, `hostpilot-alerts-${day}.csv`, ['opened', 'resolved', 'hostname', 'client', 'type', 'severity', 'status', 'message', 'assigned_to', 'acknowledged_by', 'resolved_by'],
      rows.map((r) => [iso(r.created_at), iso(r.resolved_at), r.hostname, r.client, r.type, r.severity, r.status, r.message, r.assigned_to, r.ack_by, r.resolved_by]));
  }
  if (kind === 'jobs') {
    const days = clampInt(ctx.query.get('days'), 1, 3650, 30);
    const rows = all(`SELECT j.*, a.hostname FROM jobs j JOIN agents a ON a.id=j.agent_id WHERE j.created_at > ? AND ${scopeSql('a.client_id')} ORDER BY j.created_at DESC LIMIT 100000`, Date.now() - days * 86400000);
    return sendCsv(ctx.res, `hostpilot-jobs-${day}.csv`, ['created', 'finished', 'hostname', 'job', 'status', 'exit_code', 'by', 'approved_by', 'output (last line)'],
      rows.map((r) => [iso(r.created_at), iso(r.finished_at), r.hostname, r.name, r.status, r.exit_code, r.created_by, r.approved_by, String(r.stdout || r.stderr || '').trim().split('\n').pop()]));
  }
  if (kind === 'patches') {
    const rows = all(`SELECT a.hostname, c.name AS client, u.kb, u.title, u.severity, u.category FROM updates u JOIN agents a ON a.id=u.agent_id LEFT JOIN clients c ON c.id=a.client_id
                      WHERE ${scopeSql('a.client_id')} ORDER BY a.hostname`);
    return sendCsv(ctx.res, `hostpilot-missing-updates-${day}.csv`, ['hostname', 'client', 'kb', 'update', 'severity', 'category'], rows.map((r) => [r.hostname, r.client, r.kb, r.title, r.severity, r.category]));
  }
  if (kind === 'history') {
    const a = loadAgent(String(ctx.query.get('agent') || ''));
    const rows = all('SELECT ts, kind, text FROM device_events WHERE agent_id=? ORDER BY ts DESC', a.id);
    return sendCsv(ctx.res, `hostpilot-history-${a.hostname}-${day}.csv`, ['time', 'kind', 'event'], rows.map((r) => [iso(r.ts), r.kind, r.text]));
  }
  throw new HttpError(404, 'Unknown export');
});

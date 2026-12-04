import { all, get, run, getSettings } from './db.js';
import { notify, notifyUrl } from './notify.js';
import { createTicket } from './tickets.js';
import { mailQuietly, parseAddresses } from './mailer.js';
import { isPolling } from './jobs.js';
import { onlineWindow } from './util.js';

const json = (v, d) => { try { return v ? JSON.parse(v) : d; } catch { return d; } };
const inMaintenance = (a) => !!a.maintenance && (!a.maintenance_until || a.maintenance_until > Date.now());
const isUp = (a) => isPolling(a.id) || (a.last_seen && Date.now() - a.last_seen < onlineWindow(a));

// ---------- routing rules ----------
// match: { clients:[ids], sites:[names], tags:[names], severities:[...], types:"offline, disk, monitor:*" } — empty = any
export function ruleMatches(rule, agent, alert) {
  const m = json(rule.match, {});
  if (m.clients?.length && !m.clients.includes(agent.client_id)) return false;
  if (m.sites?.length && !m.sites.some((s) => String(s).toLowerCase() === String(agent.site || '').toLowerCase())) return false;
  if (m.tags?.length) { const t = json(agent.tags, []).map((x) => String(x).toLowerCase()); if (!m.tags.some((x) => t.includes(String(x).toLowerCase()))) return false; }
  if (m.severities?.length && !m.severities.includes(alert.severity)) return false;
  const types = String(m.types || '').split(/[\s,]+/).filter(Boolean);
  if (types.length && !types.some((p) => (p.endsWith('*') ? alert.type.startsWith(p.slice(0, -1)) : alert.type === p))) return false;
  return true;
}
const rulesFor = (agent, alert) => {
  const out = [];
  for (const r of all('SELECT * FROM notify_rules WHERE enabled=1 ORDER BY position, id')) {
    if (!ruleMatches(r, agent, alert)) continue;
    out.push(r);
    if (r.stop) break;
  }
  return out;
};
function deliver(agent, alert, text, rules, { subject } = {}) {
  const s = getSettings();
  const emails = new Set(parseAddresses(s.alert_email));
  for (const r of rules) {
    for (const e of parseAddresses(r.email)) emails.add(e);
    if (r.webhook) notifyUrl(r.webhook, text, { alert });
  }
  if (emails.size) mailQuietly({ to: [...emails], subject: subject || text, text: `${text}\n\nDevice: ${agent.hostname}\nAlert: ${alert.type} (${alert.severity || ''})\n${alert.message || ''}\n\n— HostPilot` });
  notify(text, { alert });
}

/** Opens (or refreshes) an alert. Returns { id, created } or null when suppressed (maintenance, or the device it depends on is down). */
export function openAlert(agent, type, severity, message, { ticket = false, monitorId = null } = {}) {
  if (inMaintenance(agent)) return null;
  // dependency: a device behind a router/host that is itself offline doesn't raise its own offline alert
  if (type === 'offline' && agent.parent_id) {
    const p = get('SELECT * FROM agents WHERE id=?', agent.parent_id);
    if (p && !isUp(p)) return null;
  }
  const existing = get("SELECT id FROM alerts WHERE agent_id=? AND type=? AND status IN ('open','ack')", agent.id, type);
  const t = Date.now();
  if (existing) {
    run('UPDATE alerts SET message=?, severity=?, updated_at=? WHERE id=?', message, severity, t, existing.id);
    return { id: existing.id, created: false };
  }
  const full = agent.site === undefined || agent.tags === undefined ? (get('SELECT * FROM agents WHERE id=?', agent.id) || agent) : agent;
  const r = run('INSERT INTO alerts(agent_id, type, severity, message, status, created_at, updated_at, client_id) VALUES(?,?,?,?,?,?,?,?)',
    agent.id, type, severity, message, 'open', t, t, full.client_id ?? null);
  const id = Number(r.lastInsertRowid);
  const alert = { id, agent_id: agent.id, hostname: agent.hostname, type, severity, message, state: 'open' };
  const rules = rulesFor(full, alert);
  const assignee = rules.find((x) => x.assign_to)?.assign_to;
  if (assignee) run('UPDATE alerts SET assigned_to=? WHERE id=?', assignee, id);
  deliver(full, alert, `[${severity.toUpperCase()}] ${agent.hostname}: ${message}`, rules);
  if (ticket || rules.some((x) => x.ticket) || (severity === 'critical' && getSettings().ticket_from_critical)) {
    try {
      createTicket({
        subject: `${agent.hostname}: ${message}`.slice(0, 200), body: `Opened automatically from a ${severity} alert.\n\n${message}`,
        agent_id: agent.id, client_id: full.client_id ?? null, priority: severity === 'critical' ? 'high' : 'normal',
        source: monitorId ? 'monitor' : 'alert', alert_id: id, monitor_id: monitorId, created_by: 'HostPilot', assignee: assignee || undefined,
      });
    } catch (e) { console.error('[ticket]', e); }
  }
  return { id, created: true };
}

export function resolveAlert(agent, type, note, by = null) {
  const open = get("SELECT * FROM alerts WHERE agent_id=? AND type=? AND status IN ('open','ack')", agent.id, type);
  if (!open) return;
  const t = Date.now();
  run("UPDATE alerts SET status='resolved', resolved_at=?, updated_at=?, resolved_by=? WHERE id=?", t, t, by || 'auto', open.id);
  const full = get('SELECT * FROM agents WHERE id=?', agent.id) || agent;
  const alert = { id: open.id, agent_id: agent.id, hostname: agent.hostname, type, severity: open.severity, message: note, state: 'resolved' };
  // recovery notice goes to the same places as the alert did
  deliver(full, alert, `[RESOLVED] ${agent.hostname}: ${note}`, rulesFor(full, alert));
  // tickets opened from this alert get a note (they stay open for the technician to close)
  for (const tk of all("SELECT id FROM tickets WHERE alert_id=? AND status NOT IN ('resolved','closed')", open.id)) {
    run("INSERT INTO ticket_comments(ticket_id, author, author_kind, body, internal, created_at) VALUES(?,?,?,?,1,?)", tk.id, 'HostPilot', 'system', `The alert cleared: ${note}`, t);
    run('UPDATE tickets SET updated_at=? WHERE id=?', t, tk.id);
  }
}

/** Every minute: end expired maintenance; escalate alerts nobody acknowledged in time. */
export function alertHousekeeping() {
  const t = Date.now();
  run('UPDATE agents SET maintenance=0, maintenance_until=NULL WHERE maintenance=1 AND maintenance_until IS NOT NULL AND maintenance_until <= ?', t);
  const s = getSettings();
  const rules = all('SELECT * FROM notify_rules WHERE enabled=1 AND escalate_minutes > 0 ORDER BY position, id');
  if (!s.escalate_minutes && !rules.length) return;
  for (const al of all(`SELECT al.*, a.hostname, a.client_id AS a_client, a.site, a.tags FROM alerts al JOIN agents a ON a.id=al.agent_id
                        WHERE al.status='open' AND al.escalated_at IS NULL AND (al.snooze_until IS NULL OR al.snooze_until < ?)`, t)) {
    const agent = { id: al.agent_id, hostname: al.hostname, client_id: al.a_client, site: al.site, tags: al.tags };
    const age = (t - al.created_at) / 60000;
    const targets = new Set();
    if (s.escalate_minutes && al.severity === 'critical' && age >= s.escalate_minutes) parseAddresses(s.escalate_email).forEach((e) => targets.add(e));
    for (const r of rules) if (age >= r.escalate_minutes && ruleMatches(r, agent, al)) parseAddresses(r.escalate_email || r.email).forEach((e) => targets.add(e));
    if (!targets.size && !(s.escalate_minutes && al.severity === 'critical' && age >= s.escalate_minutes)) continue;
    run('UPDATE alerts SET escalated_at=? WHERE id=?', t, al.id);
    const text = `[ESCALATED] ${al.hostname}: ${al.message} — not acknowledged for ${Math.round(age)} minutes${al.assigned_to ? ` (assigned to ${al.assigned_to})` : ''}`;
    if (targets.size) mailQuietly({ to: [...targets], subject: text, text: `${text}\n\nAcknowledge it in HostPilot to stop further escalation.\n\n— HostPilot` });
    notify(text, { alert: { id: al.id, agent_id: al.agent_id, hostname: al.hostname, type: al.type, severity: al.severity, state: 'escalated' } });
  }
}

// Evaluate resource thresholds right after a check-in.
export function evaluateThresholds(agent, disks) {
  const s = getSettings();
  const recent = get(`SELECT AVG(cpu) AS cpu, AVG(mem) AS mem, COUNT(*) AS n FROM
    (SELECT cpu, mem FROM metrics WHERE agent_id=? ORDER BY ts DESC LIMIT 3)`, agent.id);
  if (recent && recent.n >= 3) {
    for (const [type, val, th] of [['cpu', recent.cpu, s.cpu_threshold], ['memory', recent.mem, s.mem_threshold]]) {
      if (!th || val == null) continue; // no readings (Android can't report CPU use)
      if (val >= th) openAlert(agent, type, 'warning', `${type === 'cpu' ? 'CPU' : 'Memory'} usage sustained at ${val.toFixed(0)}% (threshold ${th}%)`);
      else if (val < th - 5) resolveAlert(agent, type, `${type} usage back to ${val.toFixed(0)}%`);
    }
  }
  if (s.disk_threshold && Array.isArray(disks)) {
    const full = disks.filter((d) => d.total > 0 && ((d.total - d.free) / d.total) * 100 >= s.disk_threshold);
    if (full.length) {
      const list = full.map((d) => `${d.mount} ${(((d.total - d.free) / d.total) * 100).toFixed(0)}%`).join(', ');
      openAlert(agent, 'disk', full.some((d) => d.free / d.total < 0.03) ? 'critical' : 'warning', `Low disk space: ${list}`);
    } else {
      resolveAlert(agent, 'disk', 'disk usage back under threshold');
    }
  }
}

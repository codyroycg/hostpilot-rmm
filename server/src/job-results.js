// Post-processing when a job finishes: scrub secrets, store parsed task results, wake waiting API calls.
import { get, run, tx } from './db.js';
import { notifyJobDone } from './jobs.js';
import { ingestScan } from './netmap.js';
import { ingestPolicyResult } from './policies.js';
import { ingestRoles } from './roles.js';
import { ingestMonitorCheck } from './monitors.js';
import { openAlert, resolveAlert } from './alerts.js';

function parseUpdates(agentId, stdout) {
  const updates = [];
  let reboot = null;
  for (const line of String(stdout || '').split(/\r?\n/)) {
    const f = line.split('\t');
    if (f[0] === 'U' && f.length >= 7) {
      updates.push({ uid: f[1], kb: f[2], severity: f[3], category: f[4], size: Number(f[5]) || 0, title: f.slice(6).join(' ') });
    } else if (f[0] === 'R') {
      reboot = f[1] === '1' ? 1 : 0;
    } else if (f[0] === 'W') {
      run('UPDATE agents SET wsus=? WHERE id=?', f[1] === '1' ? 1 : 0, agentId);
    }
  }
  if (reboot === null) return; // scan didn't complete
  const isSecurity = (u) => /critical|important|security/i.test(`${u.severity} ${u.category}`);
  tx(() => {
    run('DELETE FROM updates WHERE agent_id=?', agentId);
    for (const u of updates) {
      run('INSERT INTO updates(agent_id, uid, kb, title, severity, category, size) VALUES(?,?,?,?,?,?,?)',
        agentId, u.uid, u.kb, u.title, u.severity, u.category, u.size);
      // when the fleet first saw this update: patch policies can wait N days after that (staged rollout)
      run('INSERT OR IGNORE INTO update_seen(uid, first_seen) VALUES(?,?)', u.uid, Date.now());
    }
    run('UPDATE agents SET updates_checked_at=?, pending_updates=?, security_updates=?, reboot_required=? WHERE id=?',
      Date.now(), updates.length, updates.filter(isSecurity).length, reboot, agentId);
  });
}

export function onJobFinished(jobId) {
  const j = get('SELECT id, agent_id, task, status, stdout, stderr, display_body FROM jobs WHERE id=?', jobId);
  if (!j) return;
  // job history keeps the readable copy (passwords masked) instead of the executed script
  if (j.display_body != null) run('UPDATE jobs SET body=display_body, display_body=NULL WHERE id=?', j.id);
  if (j.task === 'updates.scan' || j.task === 'updates.install') parseUpdates(j.agent_id, j.stdout);
  if (/^software\.(install|uninstall|reinstall)$/.test(j.task || '')) run('UPDATE agents SET want_inventory=1 WHERE id=?', j.agent_id);
  if (j.task === 'updates.install') {
    run('UPDATE agents SET want_inventory=1 WHERE id=?', j.agent_id);
    // a failed patch run raises an alert; the next successful one clears it
    const a = get('SELECT * FROM agents WHERE id=?', j.agent_id);
    if (a) {
      if (j.status === 'success') resolveAlert(a, 'patch-failed', 'updates installed successfully');
      else if (['failed', 'timeout', 'lost'].includes(j.status)) {
        const why = String(j.stderr || j.stdout || '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean).pop() || j.status;
        openAlert(a, 'patch-failed', 'warning', `Installing updates ${j.status === 'timeout' ? 'timed out' : 'failed'}: ${why.slice(0, 200)}`);
      }
    }
  }
  if (j.task === 'updates.uninstall' && j.status === 'success') run('UPDATE agents SET want_inventory=1, updates_checked_at=NULL WHERE id=?', j.agent_id);
  if (j.task === 'net.scan') { try { ingestScan(j); } catch (e) { console.error('[netscan]', e); } }
  if (j.task === 'policy.run') { try { ingestPolicyResult(j); } catch (e) { console.error('[policy]', e); } }
  if (j.task === 'roles.detect') { try { ingestRoles(j); } catch (e) { console.error('[roles]', e); } }
  if (j.task === 'monitor.check') { try { ingestMonitorCheck({ ...j, exit_code: get('SELECT exit_code FROM jobs WHERE id=?', j.id)?.exit_code }); } catch (e) { console.error('[monitor]', e); } }
  if (j.task === 'screenshot.take' && j.status !== 'success') {
    // the device couldn't capture (locked screen, nobody signed in…): fail the waiting request right away
    const url = /screenshot-upload\/([a-f0-9]+)/.exec(String(j.display_body || ''))?.[1];
    if (url) run("UPDATE screenshots SET status='failed', token=NULL WHERE id=? AND status='pending'", url);
  }
  notifyJobDone(j.id);
}

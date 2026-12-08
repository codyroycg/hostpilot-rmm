// "Send file…": upload a file from this computer and have the device save it.
// Used by the remote control viewer (Windows, Android), the terminal window (Linux, macOS, Windows shells)
// and the Run command tab of pfSense / BusyBox appliances (they have no live session).
// The file is uploaded to the server once (/api/files/stage), then the device gets a job that downloads it
// into the folder (/api/files/send). Android phones always save to their Download folder.

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
let meP = null;
const me = () => (meP ||= fetch('/api/me').then((r) => (r.ok ? r.json() : {})).catch(() => ({})));

/**
 * @param {object} o
 * @param {string} o.agentId
 * @param {string} o.platform        windows | linux | macos | pfsense | busybox | android
 * @param {Element} o.mount          where the "Send file…" button goes (a toolbar row)
 * @param {Element} [o.panelHost]    where the panel goes (default: document.body)
 * @param {() => boolean} [o.isConnected]  the button is disabled while this is false
 * @param {boolean} [o.dropOnWindow] dropping a file anywhere on the page sends it
 * @param {string} [o.buttonClass]
 * @param {boolean} [o.allowed]     skip the /api/me permission lookup (the console already knows)
 * @param {() => void} [o.onClose]   e.g. give the keyboard focus back to the remote screen
 */
export function attachSendFile(o) {
  const isConnected = o.isConnected || (() => true);
  const phone = o.platform === 'android';
  const win = o.platform === 'windows';
  const folderKey = `hp-send-folder-${o.platform}`; // remembered per platform (a Linux path is no use on a Mac)
  const defaultFolder = win ? 'C:\\Users\\Public\\Desktop' : '/tmp';
  let allowed = false, sending = false;

  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = o.buttonClass || 'btn sm';
  btn.textContent = 'Send file…';
  btn.classList.add('hidden');
  o.mount.appendChild(btn);

  const panel = document.createElement('div');
  panel.className = 'rtype hidden sendfile-panel';
  panel.innerHTML = `
    <strong>Send a file to the device</strong>
    <div class="field" style="margin-top:10px"><label>File (up to 4 GB)</label><input type="file" data-f="file"></div>
    ${phone ? '<p class="small muted">The phone saves it in its Download folder and shows a "File received from IT" notification.</p>'
      : `<div class="field"><label>Save in this folder (created if it doesn't exist)</label><input type="text" data-f="folder" spellcheck="false" placeholder="${esc(defaultFolder)}"></div>`}
    <p class="small muted" style="margin:0">A file with the same name is replaced.${o.dropOnWindow ? ' Tip: you can also drop a file onto this window.' : ''}</p>
    <div class="small" data-f="status" style="margin-top:8px;word-break:break-word"></div>
    <div class="row" style="justify-content:flex-end;margin-top:8px">
      <button type="button" class="btn sm" data-f="close">Close</button>
      <button type="button" class="btn sm primary" data-f="send">Send</button>
    </div>`;
  (o.panelHost || document.body).appendChild(panel);
  const q = (k) => panel.querySelector(`[data-f="${k}"]`);
  const setStatus = (text, cls = '') => { q('status').textContent = text; q('status').className = `small ${cls}`; };

  function refresh() {
    btn.classList.toggle('hidden', !allowed);
    const on = isConnected();
    btn.disabled = !on;
    btn.title = on ? 'Send a file from this computer to the device' : 'Available once connected';
    if (!on && !sending) panel.classList.add('hidden');
  }
  function open(file) {
    if (!allowed || !isConnected()) return;
    if (!phone && !q('folder').value) {
      let saved = '';
      try { saved = localStorage.getItem(folderKey) || ''; } catch { /* storage unavailable */ }
      q('folder').value = saved || defaultFolder;
    }
    if (file) { const dt = new DataTransfer(); dt.items.add(file); q('file').files = dt.files; }
    if (!sending) setStatus('');
    panel.classList.remove('hidden');
  }
  function close() { panel.classList.add('hidden'); if (o.onClose) o.onClose(); }

  function upload(file) {
    return new Promise((resolve, reject) => {
      const x = new XMLHttpRequest();
      x.open('POST', `/api/files/stage?name=${encodeURIComponent(file.name)}`);
      x.setRequestHeader('X-HostPilot', '1');
      x.setRequestHeader('Content-Type', 'application/octet-stream');
      x.upload.onprogress = (e) => { if (e.lengthComputable) setStatus(`Uploading ${file.name}… ${Math.round((e.loaded * 100) / e.total)}%`); };
      x.onload = () => {
        let d = {};
        try { d = JSON.parse(x.responseText); } catch { /* not json */ }
        if (x.status < 300) resolve(d); else reject(new Error(d.error || x.statusText));
      };
      x.onerror = () => reject(new Error('Upload failed'));
      x.send(file);
    });
  }

  async function send() {
    const file = q('file').files[0];
    if (!file) { setStatus('Pick a file first.', 'error-text'); return; }
    if (sending) return;
    const folder = phone ? '' : (q('folder').value.trim() || defaultFolder);
    sending = true; q('send').disabled = true;
    try {
      const st = await upload(file);
      setStatus(`Sending ${file.name} to the device…`);
      const body = { stage_id: st.stage_id, agent_ids: [o.agentId], create_folder: true };
      if (win) body.windows_folder = folder; else if (!phone) body.posix_folder = folder;
      const r = await fetch('/api/files/send', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
      const d = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(d.error || `Request failed (${r.status})`);
      if (!d.created) throw new Error('This device can\'t receive files.');
      if (!phone) { try { localStorage.setItem(folderKey, folder); } catch { /* storage unavailable */ } }
      const where = phone ? 'the phone\'s Download folder' : folder;
      for (let i = 0; i < 4800; i++) { // follow the device's download job (up to 2 hours)
        await new Promise((res) => setTimeout(res, 1500));
        const [j] = await fetch(`/api/jobs?batch=${encodeURIComponent(d.batch_id)}`).then((x) => x.json()).catch(() => []);
        if (!j) continue;
        if (j.status === 'queued') setStatus(`Waiting for the device to pick up ${file.name}…`);
        else if (j.status === 'running') setStatus(`The device is downloading ${file.name}…`);
        else if (j.status === 'success') { setStatus(`✓ ${file.name} saved in ${where}.`, 'ok-text'); q('file').value = ''; return; }
        else {
          const jd = await fetch(`/api/jobs/${j.id}`).then((x) => x.json()).catch(() => ({}));
          const why = String(jd.stderr || jd.stdout || '').trim().split('\n').pop();
          throw new Error(`The device couldn't save the file${why ? `: ${why}` : ` (${j.status})`}.`);
        }
      }
      setStatus('Still waiting for the device. Check Job history later.');
    } catch (e) {
      setStatus(e.message, 'error-text');
    } finally {
      sending = false; q('send').disabled = false;
    }
  }

  btn.addEventListener('click', () => (panel.classList.contains('hidden') ? open() : close()));
  q('close').addEventListener('click', close);
  q('send').addEventListener('click', send);

  if (o.dropOnWindow) {
    const drop = document.createElement('div');
    drop.className = 'rdrop hidden';
    drop.textContent = 'Drop the file to send it to the device';
    document.body.appendChild(drop);
    let depth = 0;
    const hasFiles = (e) => [...(e.dataTransfer?.types || [])].includes('Files');
    window.addEventListener('dragenter', (e) => { if (!hasFiles(e) || !allowed || !isConnected()) return; e.preventDefault(); depth++; drop.classList.remove('hidden'); });
    window.addEventListener('dragover', (e) => { if (hasFiles(e)) e.preventDefault(); });
    window.addEventListener('dragleave', () => { if (--depth <= 0) { depth = 0; drop.classList.add('hidden'); } });
    window.addEventListener('drop', (e) => {
      if (!hasFiles(e)) return;
      e.preventDefault(); depth = 0; drop.classList.add('hidden');
      const f = e.dataTransfer.files[0];
      if (f && allowed && isConnected() && !sending) { open(f); send(); }
    });
  }

  if (typeof o.allowed === 'boolean') allowed = o.allowed;
  else me().then((u) => { allowed = !!u.role && u.role !== 'viewer' && u.can?.files !== false; refresh(); });
  refresh();
  return { refresh, open };
}

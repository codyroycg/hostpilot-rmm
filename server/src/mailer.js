// Minimal SMTP client (no dependencies): STARTTLS or implicit TLS, AUTH PLAIN/LOGIN, plain-text mail.
// Settings: smtp_host, smtp_port, smtp_security ('starttls' | 'tls' | 'none'), smtp_user, smtp_pass, smtp_from.
import net from 'node:net';
import tls from 'node:tls';
import os from 'node:os';
import { getSettings } from './db.js';

const b64 = (s) => Buffer.from(String(s), 'utf8').toString('base64');
const EMAIL = /^[^\s@<>",;]+@[^\s@<>",;]+\.[^\s@<>",;]+$/;
export const parseAddresses = (s) => String(s || '').split(/[\s,;]+/).map((x) => x.trim()).filter((x) => EMAIL.test(x)).slice(0, 50);
export const mailConfigured = () => { const s = getSettings(); return !!(s.smtp_host && s.smtp_from); };

/** Reads SMTP replies line by line; resolves each complete (possibly multi-line) reply as { code, text }. */
function replies(sock) {
  let buf = '', lines = [], waiting = null, failed = null;
  const queue = [];
  const deliver = () => { while (waiting && queue.length) { const w = waiting; waiting = null; w.resolve(queue.shift()); } if (waiting && failed) { const w = waiting; waiting = null; w.reject(failed); } };
  const onData = (d) => {
    buf += d.toString('utf8');
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i).replace(/\r$/, ''); buf = buf.slice(i + 1);
      lines.push(line);
      if (/^\d{3} /.test(line) || /^\d{3}$/.test(line)) { queue.push({ code: Number(line.slice(0, 3)), text: lines.join('\n') }); lines = []; }
    }
    deliver();
  };
  const onErr = (e) => { failed = e; deliver(); };
  return {
    attach(s) { s.on('data', onData); s.on('error', onErr); s.on('close', () => onErr(new Error('connection closed'))); },
    detach(s) { s.removeListener('data', onData); },
    next() { return new Promise((resolve, reject) => { waiting = { resolve, reject }; deliver(); }); },
  };
}

/** Sends a plain-text mail. Throws with the server's answer on failure. */
export async function sendMail({ to, subject, text }) {
  const s = getSettings();
  const rcpts = Array.isArray(to) ? to : parseAddresses(to);
  if (!s.smtp_host || !s.smtp_from) throw new Error('Email is not set up (Settings → Email)');
  if (!rcpts.length) throw new Error('No valid recipient');
  const port = Number(s.smtp_port) || (s.smtp_security === 'tls' ? 465 : 587);
  const timeout = 20000;
  let sock = s.smtp_security === 'tls'
    ? tls.connect({ host: s.smtp_host, port, servername: s.smtp_host, rejectUnauthorized: s.smtp_insecure !== 1 })
    : net.connect({ host: s.smtp_host, port });
  sock.setTimeout(timeout, () => sock.destroy(new Error('SMTP timeout')));
  let r = replies(sock); r.attach(sock);
  const cmd = async (line, ok = [250]) => {
    if (line != null) sock.write(`${line}\r\n`);
    const res = await r.next();
    if (!ok.includes(res.code)) throw new Error(`SMTP: ${line ? `${line.split(' ')[0]} → ` : ''}${res.text}`);
    return res;
  };
  try {
    await cmd(null, [220]);
    const me = os.hostname().replace(/[^\w.-]/g, '') || 'hostpilot';
    let ehlo = await cmd(`EHLO ${me}`);
    if (s.smtp_security !== 'tls' && s.smtp_security !== 'none') {
      if (!/STARTTLS/i.test(ehlo.text)) throw new Error('SMTP: the server does not offer STARTTLS (choose another security setting)');
      await cmd('STARTTLS', [220]);
      r.detach(sock);
      sock = tls.connect({ socket: sock, servername: s.smtp_host, rejectUnauthorized: s.smtp_insecure !== 1 });
      sock.setTimeout(timeout, () => sock.destroy(new Error('SMTP timeout')));
      await new Promise((res, rej) => { sock.once('secureConnect', res); sock.once('error', rej); });
      r = replies(sock); r.attach(sock);
      ehlo = await cmd(`EHLO ${me}`);
    }
    if (s.smtp_user) {
      if (/AUTH[ =][^\n]*PLAIN/i.test(ehlo.text)) await cmd(`AUTH PLAIN ${b64(`\0${s.smtp_user}\0${s.smtp_pass || ''}`)}`, [235]);
      else { await cmd('AUTH LOGIN', [334]); await cmd(b64(s.smtp_user), [334]); await cmd(b64(s.smtp_pass || ''), [235]); }
    }
    const from = parseAddresses(s.smtp_from)[0] || s.smtp_from;
    await cmd(`MAIL FROM:<${from}>`);
    for (const rc of rcpts) await cmd(`RCPT TO:<${rc}>`, [250, 251]);
    await cmd('DATA', [354]);
    const enc = (h) => (/^[\x20-\x7e]*$/.test(h) ? h : `=?UTF-8?B?${b64(h)}?=`);
    const body = String(text).replace(/\r?\n/g, '\r\n').replace(/^\./gm, '..');
    const msg = [`From: HostPilot <${from}>`, `To: ${rcpts.join(', ')}`, `Subject: ${enc(String(subject).replace(/[\r\n]+/g, ' ').slice(0, 200))}`,
      `Date: ${new Date().toUTCString()}`, `Message-ID: <${Date.now()}.${Math.random().toString(36).slice(2)}@${me}>`,
      'MIME-Version: 1.0', 'Content-Type: text/plain; charset=utf-8', 'Content-Transfer-Encoding: 8bit', '', body].join('\r\n');
    sock.write(`${msg}\r\n.\r\n`);
    await cmd(null);
    sock.write('QUIT\r\n');
  } finally {
    setTimeout(() => sock.destroy(), 500).unref?.();
  }
}

/** Fire-and-forget variant for alerts: logs instead of throwing. */
export function mailQuietly(msg) {
  if (!mailConfigured()) return;
  sendMail(msg).catch((e) => console.warn('[email]', e.message));
}

import crypto from 'node:crypto';

export class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

export const now = () => Date.now();
export const randHex = (bytes = 16) => crypto.randomBytes(bytes).toString('hex');
export const uuid = () => crypto.randomUUID();
export const sha256 = (s) => crypto.createHash('sha256').update(s).digest('hex');

export function safeEqualHex(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  return crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));
}

export function hashPassword(pw) {
  const salt = crypto.randomBytes(16);
  const h = crypto.scryptSync(pw, salt, 64);
  return `scrypt$${salt.toString('hex')}$${h.toString('hex')}`;
}

export function verifyPassword(pw, stored) {
  const [kind, salt, hash] = String(stored).split('$');
  if (kind !== 'scrypt' || !salt || !hash) return false;
  const calc = crypto.scryptSync(String(pw), Buffer.from(salt, 'hex'), 64);
  const want = Buffer.from(hash, 'hex');
  return want.length === calc.length && crypto.timingSafeEqual(calc, want);
}

// shell -> platforms that can run it
export const SHELLS = {
  powershell: ['windows'],
  cmd: ['windows'],
  bash: ['linux', 'macos'],
  sh: ['linux', 'macos', 'pfsense', 'busybox'],
  zsh: ['macos', 'linux'],
  python: ['windows', 'linux', 'macos'],
};
// pfsense: pfSense / OPNsense (FreeBSD); busybox: BusyBox-based Linux (OpenWrt, embedded). Both run the POSIX sh agent.
export const PLATFORMS = ['windows', 'linux', 'macos', 'android', 'pfsense', 'busybox'];
export const APPLIANCE_PLATFORMS = ['pfsense', 'busybox'];

/** true for an address reachable on the internet (not private, CGNAT, loopback, link-local or multicast) */
export function isPublicIp(ip) {
  ip = String(ip || '').trim();
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(ip)) {
    const [a, b] = ip.split('.').map(Number);
    if ([a, b].some((x) => x > 255)) return false;
    return !(a === 0 || a === 10 || a === 127 || a >= 224 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31)
      || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127));
  }
  if (/^[0-9a-f:]+$/i.test(ip) && ip.includes(':')) return /^[23]/i.test(ip); // global unicast 2000::/3
  return false;
}

/** How long after its last check-in a device still counts as online. Phones doze and check in less often while asleep. */
export const onlineWindow = (a) => (a && a.platform === 'android' ? 20 : 3) * 60 * 1000;

export function shellSupported(shell, platform) {
  return (SHELLS[shell] || []).includes(platform);
}

export function truncate(s, max = 1024 * 1024) {
  if (s == null) return '';
  s = String(s);
  return s.length > max ? '[... output truncated ...]\n' + s.slice(s.length - max) : s;
}

export function clampInt(v, min, max, dflt) {
  const n = parseInt(v, 10);
  if (!Number.isFinite(n)) return dflt;
  return Math.min(max, Math.max(min, n));
}

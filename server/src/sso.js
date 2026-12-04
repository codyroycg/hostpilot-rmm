// Single sign-on with OpenID Connect (Microsoft Entra ID, Google Workspace, Okta, Authentik, Keycloak…):
// authorization-code flow with PKCE; the ID token's signature is checked against the provider's published keys.
// Settings: oidc_issuer, oidc_client_id, oidc_client_secret, oidc_label, oidc_auto_create, oidc_default_role.
// Users are matched by their linked subject, else by email; with auto-create on, unknown people get an account.
import crypto from 'node:crypto';
import { route, publicUrl, clientIp } from './router.js';
import { get, run, getSettings, audit } from './db.js';
import { HttpError, randHex, hashPassword } from './util.js';
import { startSession } from './api-routes.js';

const pending = new Map();      // state -> { verifier, nonce, expires }
let discovery = { issuer: '', at: 0, doc: null, jwks: null, jwksAt: 0 };
const b64url = (buf) => Buffer.from(buf).toString('base64').replace(/=+$/, '').replace(/\+/g, '-').replace(/\//g, '_');
const fromB64url = (s) => Buffer.from(String(s).replace(/-/g, '+').replace(/_/g, '/'), 'base64');
export const ssoEnabled = () => { const s = getSettings(); return !!(s.oidc_issuer && s.oidc_client_id); };

async function config() {
  const s = getSettings();
  const issuer = String(s.oidc_issuer).replace(/\/+$/, '');
  if (discovery.doc && discovery.issuer === issuer && Date.now() - discovery.at < 3600_000) return discovery.doc;
  const r = await fetch(`${issuer}/.well-known/openid-configuration`, { signal: AbortSignal.timeout(10000) });
  if (!r.ok) throw new Error(`discovery failed (${r.status})`);
  const doc = await r.json();
  discovery = { issuer, at: Date.now(), doc, jwks: null, jwksAt: 0 };
  return doc;
}
async function keyFor(kid, force = false) {
  const doc = await config();
  if (!discovery.jwks || force || Date.now() - discovery.jwksAt > 3600_000) {
    const r = await fetch(doc.jwks_uri, { signal: AbortSignal.timeout(10000) });
    if (!r.ok) throw new Error('could not load the signing keys');
    discovery.jwks = (await r.json()).keys || []; discovery.jwksAt = Date.now();
  }
  const k = discovery.jwks.find((x) => !kid || x.kid === kid);
  if (!k && !force) return keyFor(kid, true);   // the provider rotated its keys
  if (!k) throw new Error('unknown signing key');
  return crypto.createPublicKey({ key: k, format: 'jwk' });
}

/** Verifies an ID token (RS256/384/512 or ES256/384) and returns its claims. */
export async function verifyIdToken(token, { nonce } = {}) {
  const [h, p, sig] = String(token).split('.');
  if (!sig) throw new Error('malformed token');
  const head = JSON.parse(fromB64url(h)), claims = JSON.parse(fromB64url(p));
  const alg = { RS256: 'sha256', RS384: 'sha384', RS512: 'sha512', ES256: 'sha256', ES384: 'sha384' }[head.alg];
  if (!alg) throw new Error(`unsupported signature ${head.alg}`);
  const key = await keyFor(head.kid);
  const ok = crypto.verify(alg, Buffer.from(`${h}.${p}`), head.alg.startsWith('ES') ? { key, dsaEncoding: 'ieee-p1363' } : key, fromB64url(sig));
  if (!ok) throw new Error('bad signature');
  const s = getSettings(), now = Date.now() / 1000;
  if (String(claims.iss).replace(/\/+$/, '') !== String(s.oidc_issuer).replace(/\/+$/, '')) throw new Error('wrong issuer');
  const aud = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
  if (!aud.includes(s.oidc_client_id)) throw new Error('token is for another application');
  if (!claims.exp || claims.exp < now - 60) throw new Error('token expired');
  if (claims.nbf && claims.nbf > now + 60) throw new Error('token not valid yet');
  if (nonce && claims.nonce !== nonce) throw new Error('nonce mismatch');
  return claims;
}

const fail = (ctx, msg) => { ctx.res.writeHead(302, { Location: `/#/login?sso_error=${encodeURIComponent(msg)}` }); ctx.res.end(); };

route('GET', '/api/sso/config', () => { const s = getSettings(); return { enabled: ssoEnabled(), label: s.oidc_label || 'Single sign-on' }; });

route('GET', '/sso/login', async (ctx) => {
  if (!ssoEnabled()) throw new HttpError(404, 'Single sign-on is not set up');
  let doc;
  try { doc = await config(); } catch (e) { return fail(ctx, `Single sign-on is unavailable: ${e.message}`); }
  const state = randHex(16), nonce = randHex(16), verifier = b64url(crypto.randomBytes(32));
  for (const [k, v] of pending) if (v.expires < Date.now()) pending.delete(k);
  pending.set(state, { verifier, nonce, expires: Date.now() + 10 * 60000 });
  const u = new URL(doc.authorization_endpoint);
  u.search = new URLSearchParams({ response_type: 'code', client_id: getSettings().oidc_client_id, redirect_uri: `${publicUrl(ctx.req)}/sso/callback`,
    scope: 'openid email profile', state, nonce, code_challenge: b64url(crypto.createHash('sha256').update(verifier).digest()), code_challenge_method: 'S256' }).toString();
  ctx.res.writeHead(302, { Location: u.toString() });
  ctx.res.end();
});

route('GET', '/sso/callback', async (ctx) => {
  const q = ctx.query;
  if (q.get('error')) return fail(ctx, `${q.get('error')}: ${q.get('error_description') || ''}`.trim());
  const p = pending.get(String(q.get('state') || ''));
  pending.delete(String(q.get('state') || ''));
  if (!p || p.expires < Date.now()) return fail(ctx, 'The sign-in took too long or was started elsewhere. Try again.');
  const s = getSettings();
  let claims;
  try {
    const doc = await config();
    const r = await fetch(doc.token_endpoint, {
      method: 'POST', signal: AbortSignal.timeout(15000),
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
      body: new URLSearchParams({ grant_type: 'authorization_code', code: String(q.get('code') || ''), redirect_uri: `${publicUrl(ctx.req)}/sso/callback`,
        client_id: s.oidc_client_id, client_secret: s.oidc_client_secret || '', code_verifier: p.verifier }).toString(),
    });
    const tok = await r.json().catch(() => ({}));
    if (!r.ok || !tok.id_token) throw new Error(tok.error_description || tok.error || `token request failed (${r.status})`);
    claims = await verifyIdToken(tok.id_token, { nonce: p.nonce });
  } catch (e) {
    audit('?', 'login.sso-failed', `${clientIp(ctx.req)} ${e.message}`);
    return fail(ctx, `Single sign-on failed: ${e.message}`);
  }
  const email = String(claims.email || claims.preferred_username || claims.upn || '').toLowerCase();
  let user = get('SELECT * FROM users WHERE sso_subject=?', `${claims.iss}|${claims.sub}`)
    || (email ? get('SELECT * FROM users WHERE lower(email)=? OR lower(username)=?', email, email) : null);
  if (!user && s.oidc_auto_create && email) {
    const name = email.replace(/[^\w.@-]/g, '').slice(0, 64);
    const role = ['viewer', 'tech', 'admin'].includes(s.oidc_default_role) ? s.oidc_default_role : 'viewer';
    run('INSERT INTO users(username, password_hash, role, created_at, email) VALUES(?,?,?,?,?)', name, hashPassword(randHex(32)), role, Date.now(), email);
    user = get('SELECT * FROM users WHERE username=?', name);
    audit('sso', 'user.create', `${name} (${role}) on first single sign-on`);
  }
  if (!user) { audit(email || '?', 'login.sso-unknown', clientIp(ctx.req)); return fail(ctx, `${email || 'This account'} has no HostPilot account. Ask an admin to add your email to a user.`); }
  if (user.disabled) return fail(ctx, 'This account is disabled');
  if (!user.sso_subject) run('UPDATE users SET sso_subject=? WHERE id=?', `${claims.iss}|${claims.sub}`, user.id);
  if (email && !user.email) run('UPDATE users SET email=? WHERE id=?', email, user.id);
  startSession(ctx, user, 'SSO');   // the identity provider did the second factor
  ctx.res.writeHead(302, { Location: '/' });
  ctx.res.end();
});

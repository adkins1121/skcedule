// "Continue with Google" / "Continue with Apple" for editors. Not accounts: the provider only
// proves an email address, and editing unlocks when it is the calendar's confirmed address
// (the one saved in Manage). Each provider stays off until its keys are set.
//
//   GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET
//   APPLE_CLIENT_ID (the Services ID), APPLE_TEAM_ID, APPLE_KEY_ID, APPLE_PRIVATE_KEY (the .p8 key, PEM)
//
// Redirect URIs to register: <origin>/auth/google/callback and <origin>/auth/apple/callback.
import { HttpError, bytesToB64url, b64urlToBytes, randomToken, sha256Hex } from './util.js';
import { limitAction } from './auth.js';
import { issueSignInToken, mailEnabled } from './mail.js';

const STATE_TTL_MS = 10 * 60 * 1000;
const RESULT_TTL_MS = 2 * 60 * 1000;
const KEY_RE = /^[A-Za-z0-9_-]{20,40}$/;

const PROVIDERS = {
  google: {
    name: 'Google',
    authorize: 'https://accounts.google.com/o/oauth2/v2/auth',
    token: 'https://oauth2.googleapis.com/token',
    issuers: ['https://accounts.google.com', 'accounts.google.com'],
    enabled: (env) => !!(env.GOOGLE_CLIENT_ID && env.GOOGLE_CLIENT_SECRET),
    clientId: (env) => env.GOOGLE_CLIENT_ID,
    clientSecret: async (env) => env.GOOGLE_CLIENT_SECRET,
    extraParams: { prompt: 'select_account' },
  },
  apple: {
    name: 'Apple',
    authorize: 'https://appleid.apple.com/auth/authorize',
    token: 'https://appleid.apple.com/auth/token',
    issuers: ['https://appleid.apple.com'],
    enabled: (env) => !!(env.APPLE_CLIENT_ID && env.APPLE_TEAM_ID && env.APPLE_KEY_ID && env.APPLE_PRIVATE_KEY),
    clientId: (env) => env.APPLE_CLIENT_ID,
    clientSecret: (env, nowMs) => appleClientSecret(env, nowMs),
    // Apple returns to the callback with a form POST whenever the email scope is asked for.
    extraParams: { response_mode: 'form_post' },
  },
};

export function socialProviders(env) {
  return Object.keys(PROVIDERS).filter((p) => PROVIDERS[p].enabled(env));
}

export function isSocialPath(path) {
  return /^\/auth\/(google|apple)\/(start|callback)$/.test(path);
}

const redirect = (location) => new Response(null, {
  status: 303,
  headers: { location, 'cache-control': 'no-store', 'referrer-policy': 'no-referrer' },
});

// Back to the calendar page, with the outcome in the fragment (never sent to the server).
const backTo = (origin, key, fragment) => redirect(`${origin}/c/${key}#${fragment}`);

export async function handleSocial(request, env, url, method, nowMs, ip) {
  const [, , provider, step] = url.pathname.split('/');
  const p = PROVIDERS[provider];
  if (!p || !p.enabled(env) || !mailEnabled(env)) return new Response('Not found.', { status: 404 });
  const db = env.DB;

  if (step === 'start' && method === 'GET') {
    const key = url.searchParams.get('key') || '';
    if (!KEY_RE.test(key)) throw new HttpError(404, 'This calendar link isn’t valid.');
    const cal = await db.prepare('SELECT id FROM calendars WHERE view_key = ?').bind(key).first();
    if (!cal) throw new HttpError(404, 'This calendar link isn’t valid.');
    await limitAction(db, `social:${ip}`, 20, 3600000, nowMs, 'Too many sign-in attempts from this connection. Try again in an hour.');
    const state = randomToken(24);
    const verifier = randomToken(32);
    const nonce = randomToken(16);
    await db.batch([
      db.prepare('DELETE FROM social_logins WHERE expires_at <= ?').bind(nowMs),
      db.prepare('INSERT INTO social_logins (state_hash, provider, cal_id, verifier, nonce, expires_at) VALUES (?, ?, ?, ?, ?, ?)')
        .bind(await sha256Hex('social:' + state), provider, cal.id, verifier, nonce, nowMs + STATE_TTL_MS),
    ]);
    const challenge = bytesToB64url(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier))));
    const auth = new URL(p.authorize);
    const params = {
      client_id: p.clientId(env),
      redirect_uri: `${url.origin}/auth/${provider}/callback`,
      response_type: 'code',
      scope: 'openid email',
      state,
      nonce,
      code_challenge: challenge,
      code_challenge_method: 'S256',
      ...p.extraParams,
    };
    for (const [k, v] of Object.entries(params)) auth.searchParams.set(k, v);
    return redirect(auth.toString());
  }

  if (step === 'callback' && (method === 'GET' || method === 'POST')) {
    const params = method === 'POST' ? new URLSearchParams(await request.text()) : url.searchParams;
    const state = params.get('state') || '';
    const row = state.length >= 16
      ? await db.prepare('SELECT s.*, c.view_key FROM social_logins s JOIN calendars c ON c.id = s.cal_id WHERE s.state_hash = ?')
        .bind(await sha256Hex('social:' + state)).first()
      : null;
    if (!row || row.provider !== provider || row.expires_at <= nowMs) {
      return redirect(`${url.origin}/?signin-error=expired`);
    }
    await db.prepare('DELETE FROM social_logins WHERE state_hash = ?').bind(row.state_hash).run();
    const key = row.view_key;
    if (params.get('error') || !params.get('code')) return backTo(url.origin, key, 'signin-error=cancelled');

    let email;
    try {
      email = await exchangeForEmail(p, env, url.origin, provider, params.get('code'), row, nowMs);
    } catch (err) {
      console.error(`${p.name} sign-in failed`, err && err.message);
      return backTo(url.origin, key, 'signin-error=failed');
    }
    const saved = await db.prepare("SELECT email FROM link_emails WHERE cal_id = ? AND status = 'active'").bind(row.cal_id).first();
    if (!saved || saved.email !== email) return backTo(url.origin, key, 'signin-error=nomatch');
    const { token } = await issueSignInToken(db, { id: row.cal_id }, saved.email, nowMs, RESULT_TTL_MS);
    return backTo(url.origin, key, `signin=${token}`);
  }

  return new Response('Not found.', { status: 404 });
}

// Swaps the code for an ID token and returns its verified email, lowercased.
// The ID token comes straight from the provider's token endpoint over TLS, which OpenID Connect
// accepts as proof of origin; its audience, issuer, expiry and nonce are still checked.
async function exchangeForEmail(p, env, origin, provider, code, row, nowMs) {
  const fetchImpl = env.fetchImpl || fetch;
  const res = await fetchImpl(p.token, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
    body: new URLSearchParams({
      grant_type: 'authorization_code',
      code,
      redirect_uri: `${origin}/auth/${provider}/callback`,
      client_id: p.clientId(env),
      client_secret: await p.clientSecret(env, nowMs),
      code_verifier: row.verifier,
    }).toString(),
  });
  if (!res.ok) throw new Error(`token endpoint answered ${res.status}`);
  const { id_token: idToken } = await res.json();
  const claims = decodeJwtPayload(idToken);
  const aud = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
  if (!p.issuers.includes(claims.iss)) throw new Error('wrong issuer');
  if (!aud.includes(p.clientId(env))) throw new Error('wrong audience');
  if (!(claims.exp * 1000 > nowMs - 60000)) throw new Error('expired ID token');
  if (claims.nonce !== row.nonce) throw new Error('nonce mismatch');
  if (!(claims.email_verified === true || claims.email_verified === 'true')) throw new Error('email not verified');
  if (typeof claims.email !== 'string' || !claims.email.includes('@')) throw new Error('no email');
  return claims.email.trim().toLowerCase();
}

export function decodeJwtPayload(jwt) {
  const parts = String(jwt || '').split('.');
  if (parts.length !== 3) throw new Error('malformed ID token');
  return JSON.parse(new TextDecoder().decode(b64urlToBytes(parts[1])));
}

// Apple's client secret is a short-lived JWT signed (ES256) with the app's private key.
export async function appleClientSecret(env, nowMs) {
  const pem = String(env.APPLE_PRIVATE_KEY).replace(/\\n/g, '\n');
  const der = b64urlToBytes(pem.replace(/-----[^-]+-----/g, '').replace(/\s+/g, '').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, ''));
  const key = await crypto.subtle.importKey('pkcs8', der, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']);
  const enc = (obj) => bytesToB64url(new TextEncoder().encode(JSON.stringify(obj)));
  const iat = Math.floor(nowMs / 1000);
  const input = `${enc({ alg: 'ES256', kid: env.APPLE_KEY_ID })}.${enc({
    iss: env.APPLE_TEAM_ID, iat, exp: iat + 300, aud: 'https://appleid.apple.com', sub: env.APPLE_CLIENT_ID,
  })}`;
  const sig = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, key, new TextEncoder().encode(input));
  return `${input}.${bytesToB64url(new Uint8Array(sig))}`;
}

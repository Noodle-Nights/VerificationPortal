'use strict';

const crypto = require('node:crypto');
const path = require('node:path');
const session = require('express-session');

const STATE_TTL = 5 * 60_000;
const STAFF_TTL = 30 * 60_000;
const MAX_SESSIONS = 2_000;
const snowflake = value => typeof value === 'string' && /^\d{15,21}$/.test(value);

// One process owns both sessions and documents. Never extend a session on read.
// express-session handles signing, cookie parsing and ID generation/rotation.
class SessionStore extends session.Store {
  constructor(onEnd) {
    super();
    this.entries = new Map();
    this.onEnd = onEnd;
  }

  active(id) {
    const entry = this.entries.get(id);
    if (!entry) return false;
    if (entry.expiresAt > Date.now()) return true;
    this.destroy(id);
    return false;
  }

  get(id, callback) {
    callback(null, this.active(id) ? JSON.parse(this.entries.get(id).data) : null);
  }

  set(id, value, callback) {
    if (!this.entries.has(id) && this.entries.size >= MAX_SESSIONS) {
      return callback(new Error('Session store full'));
    }
    this.entries.set(id, { expiresAt: value.expiresAt, data: JSON.stringify(value) });
    callback(null);
  }

  destroy(id, callback) {
    const entry = this.entries.get(id);
    if (this.entries.delete(id)) {
      const { token } = JSON.parse(entry.data);
      if (token) this.onEnd(id, token);
    }
    callback?.(null);
  }

  prune() {
    for (const id of this.entries.keys()) this.active(id);
  }

  close() {
    for (const id of this.entries.keys()) this.destroy(id);
  }
}

function configureAuth(app, { env, discordFetch, documents, authLimiter, staffLimiter, checkRequest, parseJson }) {
  const production = env.NODE_ENV === 'production';
  const clientId = env.DISCORD_CLIENT_ID;
  const secret = env.DISCORD_CLIENT_SECRET;
  const guild = env.DISCORD_GUILD_ID;
  const role = env.DISCORD_REQUIRED_ROLE_ID;
  const redirect = URL.canParse(env.DISCORD_REDIRECT_URI) && new URL(env.DISCORD_REDIRECT_URI);
  const configured = snowflake(clientId) && secret?.trim() && snowflake(guild) && snowflake(role)
    && guild !== role && redirect?.pathname === '/auth/discord/callback'
    && !redirect.username && !redirect.password && !redirect.search && !redirect.hash
    && (production ? redirect.protocol === 'https:' : redirect.protocol === 'http:'
        && ['localhost', '127.0.0.1'].includes(redirect.hostname));

  if (production && (!configured || !env.SESSION_SECRET || env.SESSION_SECRET.trim().length < 32)) {
    throw new Error('Production requires valid Discord IDs, credentials, HTTPS callback and a random SESSION_SECRET of at least 32 characters.');
  }

  const cookieName = production ? '__Host-sid' : 'sid';
  const cookie = { httpOnly: true, secure: production, sameSite: 'lax', path: '/' };
  const request = (url, options) => discordFetch(url, {
    ...options, redirect: 'error', signal: AbortSignal.timeout(5000),
  });
  const postToken = (suffix, fields) => request('https://discord.com/api/oauth2/token' + suffix, {
    method: 'POST',
    body: new URLSearchParams({ client_id: clientId, client_secret: secret, ...fields }),
  });
  const getDiscord = (endpoint, token) => request('https://discord.com/api/users/@me' + endpoint, {
    headers: { Authorization: 'Bearer ' + token },
  });

  async function revoke(token) {
    try {
      const response = await postToken('/revoke', { token, token_type_hint: 'access_token' });
      await response.body?.cancel();
      if (!response.ok) console.warn('Discord token revocation failed');
    } catch {
      console.warn('Discord token revocation unavailable');
    }
  }

  const store = new SessionStore((id, token) => {
    documents.abandon(id);
    void revoke(token);
  });
  app.use(['/staff', '/auth/discord', '/api/staff'], session({
    name: cookieName,
    secret: env.SESSION_SECRET || crypto.randomBytes(32).toString('hex'),
    store, resave: false, saveUninitialized: false, cookie,
  }));

  async function membershipError(token, userId) {
    const response = await getDiscord('/guilds/' + guild + '/member', token);
    if (response.status === 404) return 'not_in_guild';
    if (response.status === 401 || response.status === 403) return 'access_denied';
    if (!response.ok) return 'member_fetch_failed';
    const member = await response.json();
    if (member?.user !== undefined && member.user?.id !== userId) return 'access_denied';
    if (member?.pending || !Array.isArray(member?.roles) || !member.roles.includes(role)) {
      return 'missing_role';
    }
    return null;
  }

  const loggedIn = req => req.session?.isStaff === true && snowflake(req.session.discord?.id)
    && typeof req.session.token === 'string' && !!req.session.token && store.active(req.sessionID);
  function unauthorised(req, res) {
    if (req.route?.path === '/staff') return res.redirect('/staff/login');
    return res.status(401).json({ error: 'Please sign in via Discord.', code: 'UNAUTHENTICATED' });
  }
  function requireSession(req, res, next) {
    if (!loggedIn(req)) return unauthorised(req, res);
    next();
  }

  // Recheck on every protected request, including the actual image delivery.
  // Logout/expiry may race the network call. Recheck the local session afterwards.
  async function requireMembership(req, res, next) {
    if (!loggedIn(req)) return unauthorised(req, res);
    let error;
    try {
      error = await membershipError(req.session.token, req.session.discord.id);
    } catch {
      error = 'member_fetch_failed';
    }
    if (error === 'member_fetch_failed') {
      return res.status(503).json({ error: 'Discord membership check unavailable. Please retry.' });
    }
    if (error || !loggedIn(req)) {
      req.session.destroy(() => {});
      res.clearCookie(cookieName, cookie);
      return unauthorised(req, res);
    }
    if (!res.destroyed) next();
  }

  app.get('/staff/login', (req, res) => {
    if (loggedIn(req)) return res.redirect('/staff');
    res.sendFile(path.join(__dirname, 'views', 'staff-login.html'));
  });
  app.get('/staff', requireSession, staffLimiter, requireMembership, (_, res) => {
    res.sendFile(path.join(__dirname, 'views', 'staff.html'));
  });

  app.get('/auth/discord', authLimiter, (req, res) => {
    if (!configured) return res.redirect('/staff/login?error=not_configured');
    if (loggedIn(req)) return res.redirect('/staff');
    if (store.entries.size >= MAX_SESSIONS) return res.sendStatus(503);

    req.session.regenerate(err => {
      if (err) return res.redirect('/staff/login?error=session_error');
      const state = crypto.randomBytes(32).toString('hex');
      const verifier = crypto.randomBytes(32).toString('base64url');
      req.session.oauth = { state, verifier };
      req.session.expiresAt = Date.now() + STATE_TTL;
      req.session.cookie.maxAge = STATE_TTL;
      const params = new URLSearchParams({
        client_id: clientId, redirect_uri: redirect.href, response_type: 'code',
        scope: 'identify guilds.members.read', state, code_challenge_method: 'S256',
        code_challenge: crypto.createHash('sha256').update(verifier).digest('base64url'),
      });
      res.redirect('https://discord.com/oauth2/authorize?' + params);
    });
  });

  app.get('/auth/discord/callback', authLimiter, async (req, res) => {
    const { state, code, error, iss } = req.query;
    const oauth = req.session.oauth;
    const fail = reason => res.redirect('/staff/login?error=' + reason);
    if (!configured || !oauth || !store.active(req.sessionID)) return fail('invalid_state');

    // Consume this browser's pre-login session before any network I/O.
    // The store deletes synchronously so racing callbacks cannot both proceed.
    const regenerationError = await new Promise(resolve => req.session.regenerate(resolve));
    if (regenerationError) return fail('session_error');
    if (state !== oauth.state || (iss !== undefined && iss !== 'https://discord.com')) {
      return fail('invalid_state');
    }
    if (error !== undefined) return fail('access_denied');
    if (typeof code !== 'string' || !code || code.length > 256) return fail('invalid_code');

    let token;
    try {
      const exchange = await postToken('', {
        grant_type: 'authorization_code', code, redirect_uri: redirect.href, code_verifier: oauth.verifier,
      });
      if (!exchange.ok) return fail('token_failed');
      const result = await exchange.json();
      if (typeof result.access_token !== 'string' || !result.access_token) return fail('token_missing');
      token = result.access_token;
      if (!Number.isSafeInteger(result.expires_in) || result.expires_in <= 0 ||
          typeof result.token_type !== 'string' || result.token_type.toLowerCase() !== 'bearer') {
        return fail('token_failed');
      }
      const lifetime = Math.min(STAFF_TTL, result.expires_in * 1000);
      const expiresAt = Date.now() + lifetime;
      const identity = await getDiscord('', token);
      if (!identity.ok) return fail('user_fetch_failed');
      const user = await identity.json();
      if (!snowflake(user?.id) || user.bot || user.system) return fail('user_fetch_failed');
      const reason = await membershipError(token, user.id);
      if (reason) return fail(reason);
      if (res.destroyed || Date.now() >= expiresAt) return fail('session_error');

      req.session.discord = {
        id: user.id,
        username: String(user.global_name || user.username || 'Unknown').slice(0, 64),
        avatar: typeof user.avatar === 'string' && /^(a_)?[0-9a-f]{32}$/.test(user.avatar) ? user.avatar : null,
      };
      req.session.isStaff = true;
      req.session.token = token;
      req.session.expiresAt = expiresAt;
      req.session.cookie.maxAge = expiresAt - Date.now();
      const saveError = await new Promise(resolve => req.session.save(resolve));
      if (saveError) {
        req.session.destroy(() => {});
        return fail('session_error');
      }
      token = null; // Only the session store retains the access token for role checks.
      res.redirect('/staff');
    } catch {
      return fail('internal_error');
    } finally {
      if (token) void revoke(token);
    }
  });

  // Logout must work even when Discord is unavailable.
  app.post('/auth/discord/logout', requireSession, checkRequest, (req, res) => {
    req.session.destroy(() => {
      res.clearCookie(cookieName, cookie);
      res.json({ success: true });
    });
  });

  // Protect the whole namespace, including routes registered by server.js.
  app.use('/api/staff', requireSession, checkRequest, staffLimiter, parseJson, requireMembership);
  app.get('/api/staff/me', (req, res) => {
    res.json({ user: req.session.discord });
  });
  app.get('/api/staff/avatar', async (req, res) => {
    const { id, avatar } = req.session.discord;
    if (!avatar) return res.sendStatus(404);
    try {
      const response = await request('https://cdn.discordapp.com/avatars/' + id + '/' + avatar + '.png?size=64');
      if (!response.ok || response.headers.get('content-type') !== 'image/png'
          || !(Number(response.headers.get('content-length')) <= 262144)) return res.sendStatus(502);
      const chunks = [];
      let size = 0;
      for await (const chunk of response.body) {
        size += chunk.length;
        if (size > 262144) return res.sendStatus(502);
        chunks.push(chunk);
      }
      const buffer = Buffer.concat(chunks);
      if (!buffer.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))) return res.sendStatus(502);
      if (!loggedIn(req)) return unauthorised(req, res);
      res.type('png').send(buffer);
    } catch {
      res.sendStatus(502);
    }
  });

  return store;
}

module.exports = configureAuth;

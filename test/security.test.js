'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { once } = require('node:events');
const http = require('node:http');
const crypto = require('node:crypto');
const sharp = require('sharp');
const createApp = require('../server');

const env = {
  NODE_ENV: 'test',
  DISCORD_CLIENT_ID: '123456789012345678',
  DISCORD_CLIENT_SECRET: 'fake-client',
  DISCORD_GUILD_ID: '223456789012345678',
  DISCORD_REQUIRED_ROLE_ID: '323456789012345678',
  DISCORD_REDIRECT_URI: 'http://127.0.0.1:3000/auth/discord/callback',
  SESSION_SECRET: crypto.randomBytes(32).toString('hex'),
};
const userId = '423456789012345678';
const portal = { 'X-Portal-Request': '1' };
const json = { ...portal, 'Content-Type': 'application/json' };

// Node's fetch sets Host from the URL. Simulate the local proxy with node:http.
async function proxyGet(base, path, host, protocol = 'https') {
  const headers = { host, 'x-forwarded-proto': protocol, 'x-forwarded-for': '192.0.2.10' };
  const [response] = await once(http.get(base + path, { headers }), 'response');
  response.resume();
  return response;
}

async function fixture(t, config = env) {
  const discord = { id: userId, roles: [env.DISCORD_REQUIRED_ROLE_ID], revoked: [], exchanges: 0 };
  const app = createApp(config, async (url, opts) => {
    assert.equal(opts.redirect, 'error');
    if (url.endsWith('/token')) {
      discord.exchanges++;
      discord.verifier = opts.body.get('code_verifier');
      return Response.json({ access_token: 'test-token', token_type: 'Bearer', expires_in: 3600, ...discord.token });
    }
    if (url.endsWith('/revoke')) {
      discord.revoked.push(opts.body.get('token'));
      return new Response(null, { status: 204 });
    }
    assert.equal(opts.headers.Authorization, 'Bearer test-token');
    if (url.endsWith('/@me')) return Response.json({ id: discord.id, username: 'Test' });
    assert.ok(url.endsWith('/guilds/' + env.DISCORD_GUILD_ID + '/member'));
    if (discord.wait) await discord.wait();
    if (discord.failure) throw new Error('offline');
    if (discord.status) return new Response(null, { status: discord.status });
    return Response.json({ user: { id: discord.memberId ?? discord.id }, roles: discord.roles, pending: discord.pending });
  });
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => {
    app.emit('shutdown');
    server.close();
    server.closeAllConnections();
  });
  const base = 'http://127.0.0.1:' + server.address().port;
  const request = (path, cookie, options = {}) => fetch(base + path, {
    redirect: 'manual', ...options, headers: { ...(cookie && { cookie }), ...options.headers },
  });
  const post = (path, cookie, hash, extra = {}) => request(path, cookie, {
    method: 'POST', headers: { ...json, ...extra }, body: JSON.stringify({ hash }),
  });
  const cookieOf = response => response.headers.get('set-cookie')?.split(';')[0];
  const begin = async () => {
    const start = await request('/auth/discord');
    const params = new URL(start.headers.get('location')).searchParams;
    const state = params.get('state');
    assert.equal(params.get('code_challenge_method'), 'S256');
    return {
      pre: cookieOf(start), challenge: params.get('code_challenge'),
      callback: '/auth/discord/callback?code=abc&state=' + state,
    };
  };
  const login = async () => {
    const { pre, callback, challenge } = await begin();
    const response = await request(callback, pre);
    assert.equal(response.headers.get('location'), '/staff');
    assert.equal(crypto.createHash('sha256').update(discord.verifier).digest('base64url'), challenge);
    const cookie = cookieOf(response);
    assert.ok(cookie && cookie !== pre);
    return cookie;
  };

  const upload = async (data, type = 'image/png', extraField = false) => {
    const form = new FormData();
    const pixels = { width: 10, height: 10, channels: 3, background: '#aabbcc' };
    const bytes = data || await sharp({ create: pixels }).png().toBuffer();
    form.set('idImage', new Blob([bytes], { type }), 'test.png');
    if (extraField) form.set('text', 'extra');
    return request('/api/upload', null, { method: 'POST', headers: portal, body: form });
  };
  const submit = async () => {
    const response = await upload();
    assert.equal(response.status, 201);
    return (await response.json()).hash;
  };
  return { base, request, post, begin, login, discord, upload, submit };
}

test('anonymous access is limited to the public portal, login and code-based status', async t => {
  const { request, post, submit, discord } = await fixture(t);
  const hash = await submit();
  for (const path of ['/', '/staff/login', '/js/staff-login.js', '/api/build']) {
    assert.equal((await request(path)).status, 200);
  }
  for (const path of ['/staff.html', '/views/staff.html', '/.env', '/setup.cast', '/server.js', '/api/status/' + hash]) {
    assert.equal((await request(path)).status, 404);
  }
  for (const cookie of [null, 'sid=unsigned', 'sid=s%3Ainvalid.signature']) {
    assert.equal((await request('/staff', cookie)).headers.get('location'), '/staff/login');
    for (const path of ['me', 'avatar', 'image/' + hash, 'future-route']) {
      assert.equal((await request('/api/staff/' + path, cookie)).status, 401);
    }
    for (const path of ['/api/staff/lookup', '/api/staff/image', '/api/staff/done', '/auth/discord/logout']) {
      assert.equal((await post(path, cookie, hash)).status, 401);
    }
  }
  const status = await post('/api/status', null, hash);
  assert.match(status.headers.get('cache-control'), /no-store/);
  assert.deepEqual(Object.keys(await status.json()).sort(), ['expiresAt', 'status']);
  assert.equal(discord.exchanges, 0);
});

test('OAuth state is session-bound, expires, and cannot be replayed concurrently', async t => {
  const { request, begin, discord } = await fixture(t);
  const { pre, callback } = await begin();
  assert.equal((await request(callback)).headers.get('location'), '/staff/login?error=invalid_state');
  const results = await Promise.all([request(callback, pre), request(callback, pre)]);
  assert.deepEqual(results.map(r => r.headers.get('location')).sort(), ['/staff', '/staff/login?error=invalid_state']);
  assert.equal((await request('/api/staff/me', pre)).status, 401);
  const denied = await begin();
  await request(denied.callback + '&error=access_denied', denied.pre);
  assert.match((await request(denied.callback, denied.pre)).headers.get('location'), /invalid_state/);
  const expired = await begin();
  const now = Date.now();
  t.mock.method(Date, 'now', () => now + 300000);
  assert.match((await request(expired.callback, expired.pre)).headers.get('location'), /invalid_state/);
  assert.equal(discord.exchanges, 1);
});

test('invalid identities, mismatched members, pending members and missing roles never log in', async t => {
  const { request, begin, discord } = await fixture(t);
  for (const settings of [{ id: null }, { id: [userId] }, { memberId: '623456789012345678' },
    { pending: true }, { roles: [] }, { status: 404 }, { failure: true }]) {
    Object.assign(discord, { id: userId, memberId: null, pending: false, roles: [env.DISCORD_REQUIRED_ROLE_ID],
      status: 0, failure: false }, settings);
    const { pre, callback } = await begin();
    assert.match((await request(callback, pre)).headers.get('location'), /^\/staff\/login\?error=/);
    assert.equal((await request('/api/staff/me', pre)).status, 401);
  }
  assert.equal(discord.revoked.length, 7);
});

test('invalid issuer, ambiguous callbacks and malformed token responses fail closed', async t => {
  const { request, begin, discord } = await fixture(t);
  for (const suffix of ['&iss=https://invalid.example', '&state=other', '&code=other']) {
    const { pre, callback } = await begin();
    assert.match((await request(callback + suffix, pre)).headers.get('location'), /^\/staff\/login\?error=/);
  }
  assert.equal(discord.exchanges, 0);
  for (const token of [{ token_type: ['Bearer'] }, { expires_in: 0 }, { access_token: '' }]) {
    discord.token = token;
    const { pre, callback } = await begin();
    const response = await request(callback, pre);
    assert.match(response.headers.get('location'), /error=token_/);
    assert.equal((await request('/api/staff/me', pre)).status, 401);
  }
  assert.equal(discord.revoked.length, 2);
});

test('production requires HTTPS, correct host, configured credentials and a host-only secure cookie', async t => {
  const warn = t.mock.method(console, 'warn', () => {});
  const production = { ...env, NODE_ENV: 'production' };
  assert.throws(() => createApp(production), /Production requires/);
  production.DISCORD_REDIRECT_URI = 'https://127.0.0.1/auth/discord/callback';
  assert.throws(() => createApp({ ...production, SESSION_SECRET: 'short' }), /Production requires/);
  const { base, request } = await fixture(t, production);
  assert.equal((await request('/auth/discord')).status, 400);
  assert.match(warn.mock.calls[0].arguments[0], /X-Forwarded-Proto/);
  const response = await proxyGet(base, '/auth/discord', '127.0.0.1');
  assert.equal(response.statusCode, 302);
  const [cookie] = response.headers['set-cookie'];
  assert.match(cookie, /^__Host-sid=.+Path=\/;.*HttpOnly; Secure; SameSite=Lax/);
  assert.doesNotMatch(cookie, /Domain=/i);
});

test('a configured HTTPS callback applies production protections even on older service units', async t => {
  const warn = t.mock.method(console, 'warn', () => {});
  const host = 'verify.noodlenights.com';
  const config = { ...env, DISCORD_REDIRECT_URI: 'https://' + host + '/auth/discord/callback' };
  for (const NODE_ENV of [undefined, 'development', 'production']) {
    const { base } = await fixture(t, { ...config, NODE_ENV });
    const landing = await proxyGet(base, '/', host);
    assert.equal(landing.statusCode, 200);
    assert.match(landing.headers['content-security-policy'], /upgrade-insecure-requests/);
    assert.equal((await proxyGet(base, '/', 'VERIFY.noodlenights.com:443')).statusCode, 200);
    assert.equal((await proxyGet(base, '/', host, 'http')).statusCode, 400);
    assert.equal((await proxyGet(base, '/', host + ':8080')).statusCode, 400);
    assert.equal((await proxyGet(base, '/', 'other.invalid')).statusCode, 400);
    assert.equal((await proxyGet(base, '/staff', host)).headers.location, '/staff/login');
    assert.equal((await proxyGet(base, '/api/staff/me', host)).statusCode, 401);
    const login = await proxyGet(base, '/auth/discord', host);
    assert.match(login.headers['set-cookie'][0], /^__Host-sid=.+HttpOnly; Secure; SameSite=Lax/);
  }
  // Two distinct rejection reasons per instance, without logging request data.
  assert.equal(warn.mock.callCount(), 6);
  assert.doesNotMatch(warn.mock.calls.map(call => call.arguments[0]).join(' '), /other\.invalid|:8080/);
  assert.throws(() => createApp({ ...config, SESSION_SECRET: '' }), /Production requires/);
});

test('forwarding headers alone cannot turn a local instance into a public portal', async t => {
  const warn = t.mock.method(console, 'warn', () => {});
  const { base, request } = await fixture(t);
  assert.equal((await request('/')).status, 200);
  assert.equal((await proxyGet(base, '/', 'verify.noodlenights.com')).statusCode, 400);
  assert.match(warn.mock.calls[0].arguments[0], /Development mode/);
});

test('sensitive POSTs reject cross-origin requests, missing headers and malformed input', async t => {
  const { request, post, login, submit } = await fixture(t);
  const sid = await login();
  const hash = await submit();
  for (const headers of [{ Origin: 'https://other.invalid' }, { 'Sec-Fetch-Site': 'same-site' }, { 'X-Portal-Request': '' }]) {
    for (const path of ['/api/upload', '/api/status', '/auth/discord/logout', '/api/staff/lookup', '/api/staff/done', '/api/staff/image']) {
      assert.equal((await post(path, sid, hash, headers)).status, 403);
    }
  }
  for (const invalid of [null, 42, [hash], {}, 'wrong']) {
    assert.equal((await post('/api/staff/lookup', sid, invalid)).status, 400);
  }
  const broken = await request('/api/staff/lookup', sid, { method: 'POST', headers: json, body: '{"hash":"private' });
  assert.equal(broken.status, 400);
  assert.doesNotMatch(await broken.text(), /private/);
  assert.equal((await post('/api/staff/lookup', sid, 'a'.repeat(2048))).status, 413);
  assert.equal((await post('/api/staff/lookup', sid, hash)).status, 200);
});

test('only the claiming session can consume an image once or complete the review', async t => {
  const { request, post, login, submit, discord } = await fixture(t);
  const hash = await submit();
  const sid = await login();
  const page = await request('/staff', sid);
  assert.equal(page.status, 200);
  assert.match(page.headers.get('cache-control'), /no-store/);
  assert.match(page.headers.get('content-security-policy'), /frame-ancestors 'none'/);
  assert.doesNotMatch(await (await request('/api/staff/me', sid)).text(), /test-token/);
  assert.equal((await post('/api/staff/image', sid, hash)).status, 404);
  assert.equal((await post('/api/staff/lookup', sid, hash.toUpperCase())).status, 200);
  assert.equal((await post('/api/staff/done', sid, hash)).status, 409);
  const sameUser = await login();
  discord.id = '523456789012345678';
  const other = await login();
  for (const [cookie, id] of [[sameUser, userId], [other, discord.id]]) {
    discord.id = id;
    assert.equal((await post('/api/staff/lookup', cookie, hash)).status, 409);
    assert.equal((await post('/api/staff/image', cookie, hash)).status, 403);
    assert.equal((await post('/api/staff/done', cookie, hash)).status, 403);
  }
  discord.id = userId;
  const responses = await Promise.all([post('/api/staff/image', sid, hash), post('/api/staff/image', sid, hash)]);
  assert.deepEqual(responses.map(r => r.status).sort(), [200, 410]);
  const image = responses.find(r => r.ok);
  assert.match(image.headers.get('cache-control'), /no-store/);
  assert.equal(image.headers.get('content-type'), 'image/jpeg');
  const info = await sharp(Buffer.from(await image.arrayBuffer())).metadata();
  assert.equal(info.width, 10);
  assert.equal(info.exif, undefined);
  assert.equal((await post('/api/staff/done', sid, hash)).status, 200);
  assert.equal((await post('/api/staff/image', sid, hash)).status, 404);
  assert.equal((await (await post('/api/status', null, hash)).json()).status, 'reviewed');
  const now = Date.now();
  t.mock.method(Date, 'now', () => now + 3600000);
  assert.equal((await post('/api/status', null, hash)).status, 404);
});

test('provider failures deny access and role loss invalidates a claim and session', async t => {
  const { request, post, login, submit, discord } = await fixture(t);
  const sid = await login();
  const hash = await submit();
  assert.equal((await post('/api/staff/lookup', sid, hash)).status, 200);
  discord.failure = true;
  assert.equal((await post('/api/staff/image', sid, hash)).status, 503);
  discord.failure = false;
  discord.roles = [];
  assert.equal((await post('/api/staff/image', sid, hash)).status, 401);
  discord.roles = [env.DISCORD_REQUIRED_ROLE_ID];
  assert.equal((await request('/api/staff/me', sid)).status, 401);
  assert.equal((await post('/api/status', null, hash)).status, 404);
  assert.deepEqual(discord.revoked, ['test-token']);
});

test('review receives a re-encoded image without the original metadata or trailing bytes', async t => {
  const { login, post, upload } = await fixture(t);
  const sid = await login();
  const original = await sharp({ create: { width: 15, height: 20, channels: 3, background: 'blue' } })
    .withExif({ IFD0: { Artist: 'test-private-metadata' } }).jpeg().toBuffer();
  assert.ok((await sharp(original).metadata()).exif);
  const response = await upload(Buffer.concat([original, Buffer.from('test-private-tail')]), 'image/jpeg');
  assert.equal(response.status, 201);
  const { hash } = await response.json();
  await post('/api/staff/lookup', sid, hash);
  const image = await post('/api/staff/image', sid, hash);
  assert.equal(image.status, 200);
  const output = Buffer.from(await image.arrayBuffer());
  assert.equal((await sharp(output).metadata()).exif, undefined);
  assert.ok(!output.includes('test-private-'));
});

test('invalidated staff page redirects and logout still works during an outage', async t => {
  const { login, request, post, discord } = await fixture(t);
  const sid = await login();
  discord.status = 404;
  assert.equal((await request('/staff', sid)).headers.get('location'), '/staff/login');
  discord.status = 0;
  const next = await login();
  discord.failure = true;
  const result = await post('/auth/discord/logout', next);
  assert.equal(result.status, 200);
  assert.match(result.headers.get('set-cookie'), /^sid=;/);
  assert.equal((await request('/api/staff/me', next)).status, 401);
  assert.equal(discord.revoked.length, 2);
});

test('logout invalidates an in-flight role check before image delivery', async t => {
  const { post, login, submit, discord } = await fixture(t);
  const sid = await login();
  const hash = await submit();
  await post('/api/staff/lookup', sid, hash);
  const started = Promise.withResolvers();
  const resume = Promise.withResolvers();
  discord.wait = () => { started.resolve(); return resume.promise; };
  const image = post('/api/staff/image', sid, hash);
  await started.promise;
  assert.equal((await post('/auth/discord/logout', sid)).status, 200);
  resume.resolve();
  assert.equal((await image).status, 401);
  assert.equal((await post('/api/status', null, hash)).status, 404);
});

test('access stops at exact document and session deadlines without waiting for cleanup', async t => {
  const { request, post, login, submit } = await fixture(t);
  const start = Date.now();
  let time = start;
  t.mock.method(Date, 'now', () => time);
  const sid = await login();
  const hash = await submit();
  const unclaimed = await submit();
  const old = await submit();
  await post('/api/staff/lookup', sid, hash);
  time += 15 * 60000;
  assert.equal((await post('/api/staff/image', sid, hash)).status, 404);
  assert.equal((await post('/api/staff/done', sid, hash)).status, 404);
  assert.equal((await request('/api/staff/me', sid)).status, 200);
  time += 15 * 60000;
  assert.equal((await request('/api/staff/me', sid)).status, 401);
  time = start + 24 * 3600000 - 1000;
  const fresh = await login();
  const claim = await post('/api/staff/lookup', fresh, old);
  assert.equal((await claim.json()).viewExpiresAt, time + 1000);
  time += 1000;
  assert.equal((await post('/api/staff/image', fresh, old)).status, 404);
  assert.equal((await post('/api/staff/lookup', fresh, unclaimed)).status, 404);
  assert.equal((await post('/api/status', null, unclaimed)).status, 404);
});

test('rejects fake images, excess fields, oversized bodies and throttles the public upload route', async t => {
  const { upload, request } = await fixture(t);
  assert.equal((await upload(Buffer.from('89504e470d0a1a0a', 'hex'))).status, 415);
  assert.equal((await upload(null, 'image/jpeg')).status, 415);
  assert.equal((await upload(null, 'image/png', true)).status, 400);
  assert.equal((await upload(Buffer.alloc(10 * 1024 * 1024 + 1))).status, 413);
  const bad = await request('/api/upload', null, { method: 'POST', headers: { ...portal, 'Content-Type': 'multipart/form-data' }, body: 'bad' });
  assert.equal(bad.status, 400);
  assert.equal((await upload()).status, 429);
});

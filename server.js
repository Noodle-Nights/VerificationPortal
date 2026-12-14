'use strict';

const express = require('express');
const helmet = require('helmet');
const { rateLimit } = require('express-rate-limit');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const configureAuth = require('./auth');
const createDocuments = require('./documents');

function buildId() {
  try {
    return execFileSync('git', ['rev-parse', '--short', 'HEAD'], {
      cwd: __dirname, timeout: 2000, stdio: ['ignore', 'pipe', 'ignore'],
    }).toString().trim();
  } catch {
    return 'unknown';
  }
}

function limiter(minutes, limit) {
  return rateLimit({
    windowMs: minutes * 60_000, limit, standardHeaders: true, legacyHeaders: false,
    message: { error: 'Too many requests. Please try again later.' },
  });
}

// No cross-origin clients or CORS. A custom header on POST requests also
// protects browsers that omit Origin and Fetch Metadata.
function checkRequest(req, res, next) {
  if (req.method !== 'POST') return next();
  const origin = req.app.get('portalOrigin') || 'http://' + req.get('Host')?.toLowerCase();
  if (req.get('X-Portal-Request') !== '1'
      || (req.get('Sec-Fetch-Site') && req.get('Sec-Fetch-Site') !== 'same-origin')
      || (req.get('Origin') && req.get('Origin') !== origin)) {
    return res.status(403).json({ error: 'Only same-origin portal requests are accepted.' });
  }
  next();
}

function createApp(env = process.env, discordFetch = fetch) {
  const app = express();
  const redirect = URL.canParse(env.DISCORD_REDIRECT_URI) ? new URL(env.DISCORD_REDIRECT_URI) : null;
  // Older service units take NODE_ENV from .env. An HTTPS callback must always
  // enable the entire production policy, including secure cookies and validation.
  // Only trusted startup configuration decides the mode.
  const production = env.NODE_ENV?.trim().toLowerCase() === 'production' || redirect?.protocol === 'https:';
  const gitHash = buildId();
  const documents = createDocuments();
  const parseJson = express.json({ limit: '1kb', inflate: false });

  app.set('query parser', 'simple');
  app.disable('etag');
  if (production) {
    app.set('env', 'production');
    app.set('trust proxy', 'loopback');
    app.set('portalOrigin', redirect?.origin);
  }

  app.use(helmet({
    contentSecurityPolicy: {
      directives: {
        defaultSrc: ["'none'"], baseUri: ["'none'"], formAction: ["'self'"],
        imgSrc: ["'self'", 'blob:'], scriptSrc: ["'self'"], styleSrc: ["'self'"],
        objectSrc: ["'none'"], frameSrc: ["'none'"], frameAncestors: ["'none'"],
        connectSrc: ["'self'"], upgradeInsecureRequests: production ? [] : null,
      },
    },
    frameguard: { action: 'deny' },
    crossOriginEmbedderPolicy: true,
    strictTransportSecurity: production,
  }));

  // Log each configuration problem once without recording URLs, codes or raw headers.
  const reported = new Set();
  function rejectRequest(res, reason) {
    if (!reported.has(reason)) {
      reported.add(reason);
      console.warn('Portal returned HTTP 400. ' + reason);
    }
    return res.sendStatus(400);
  }
  app.use((req, res, next) => {
    res.set('Cache-Control', 'private, no-store');
    const host = req.get('Host')?.toLowerCase();
    if (production) {
      if (!req.secure) return rejectRequest(res, 'Expected HTTPS from the local proxy. Check X-Forwarded-Proto.');
      if (host !== redirect.host && (redirect.port || host !== redirect.host + ':443')) {
        return rejectRequest(res, 'The proxy Host must match DISCORD_REDIRECT_URI.');
      }
    } else if (!/^(localhost|127\.0\.0\.1)(:\d+)?$/.test(host)) {
      return rejectRequest(res, 'Development mode accepts local hosts only. Check NODE_ENV and DISCORD_REDIRECT_URI.');
    }
    next();
  });

  // Only serve the landing page and its assets publicly. Never expose views/.
  app.get(['/', '/index.html'], (_, res) => res.sendFile(path.join(__dirname, 'public/index.html')));
  for (const dir of ['js', 'css']) {
    app.use('/' + dir, express.static(path.join(__dirname, 'public', dir), { index: false, redirect: false }));
  }
  app.get('/api/build', limiter(1, 30), (_, res) => {
    res.json({ year: new Date().getFullYear(), gitHash });
  });

  app.post('/api/upload', checkRequest, limiter(15, 5), documents.upload);
  // Keep verification codes out of request URLs, histories and proxy logs.
  app.post('/api/status', checkRequest, limiter(5, 40), parseJson, documents.readHash, documents.status);

  const sessions = configureAuth(app, {
    env, redirect, production, discordFetch, documents, authLimiter: limiter(15, 25), staffLimiter: limiter(5, 30),
    checkRequest, parseJson,
  });
  const sweep = setInterval(sessions.prune, 30_000).unref();
  app.once('shutdown', () => {
    clearInterval(sweep);
    sessions.close();
    documents.clear();
  });

  app.post('/api/staff/lookup', documents.readHash, documents.lookup);
  app.post('/api/staff/image', documents.readHash, documents.requireOwner, documents.image);
  app.post('/api/staff/done', documents.readHash, documents.requireOwner, documents.done);

  app.use((_, res) => res.sendStatus(404));
  app.use((err, _req, res, next) => {
    if (res.headersSent) return next(err);
    // Parser messages can contain submitted data. Never reflect or log them.
    const status = [400, 413, 415].includes(err.status) ? err.status : 500;
    if (status === 500) console.error('Internal request error');
    res.status(status).json({ error: status === 500 ? 'Internal server error.' : 'Invalid request body.' });
  });
  return app;
}

if (require.main === module) {
  require('dotenv').config();
  const port = Number(process.env.PORT || 3000);
  const app = createApp();
  if (app.get('portalOrigin') && process.env.NODE_ENV !== 'production') {
    console.warn('HTTPS callback enabled production protections. Set NODE_ENV=production in the service environment.');
  }
  const server = app.listen(port, '127.0.0.1', () => {
    console.log('Verification portal listening on 127.0.0.1:' + port);
  });
  server.requestTimeout = 60_000;
  server.headersTimeout = 15_000;
  server.setTimeout(60_000);
  function shutdown() {
    server.close(() => app.emit('shutdown'));
    setTimeout(() => server.closeAllConnections(), 5000).unref();
  }
  process.once('SIGTERM', shutdown);
  process.once('SIGINT', shutdown);
}

module.exports = createApp;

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
  if (req.get('X-Portal-Request') !== '1'
      || (req.get('Sec-Fetch-Site') && req.get('Sec-Fetch-Site') !== 'same-origin')
      || (req.get('Origin') && req.get('Origin') !== req.protocol + '://' + req.get('Host'))) {
    return res.status(403).json({ error: 'Only same-origin portal requests are accepted.' });
  }
  next();
}

function createApp(env = process.env, discordFetch = fetch) {
  const app = express();
  const production = env.NODE_ENV === 'production';
  const gitHash = buildId();
  const documents = createDocuments();
  const parseJson = express.json({ limit: '1kb', inflate: false });

  app.set('query parser', 'simple');
  app.disable('etag');
  if (production) app.set('trust proxy', 'loopback');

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

  const productionHost = production && URL.canParse(env.DISCORD_REDIRECT_URI)
    ? new URL(env.DISCORD_REDIRECT_URI).host : null;
  app.use((req, res, next) => {
    res.set('Cache-Control', 'private, no-store');
    if (production) {
      if (!req.secure || req.get('Host') !== productionHost) return res.sendStatus(400);
    } else if (!/^(localhost|127\.0\.0\.1)(:\d+)?$/i.test(req.get('Host'))) {
      return res.sendStatus(400);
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
    env, discordFetch, documents, authLimiter: limiter(15, 25), staffLimiter: limiter(5, 30),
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

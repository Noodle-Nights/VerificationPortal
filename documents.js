'use strict';

const crypto = require('node:crypto');
const multer = require('multer');
const sharp = require('sharp');

const HOUR = 3_600_000;
const MAX_FILE = 10 * 1024 * 1024;
const MAX_BYTES = 512 * 1024 * 1024;
const MAX_DOCUMENTS = 500;
const MAX_UPLOADS = 4;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const signatures = new Map([
  ['image/jpeg', Buffer.from('ffd8ff', 'hex')],
  ['image/png', Buffer.from('89504e470d0a1a0a', 'hex')],
]);

sharp.cache(false);
const storage = multer.memoryStorage();
storage._removeFile = (_, file, done) => {
  file.buffer?.fill(0);
  delete file.buffer;
  done(null);
};
const parseUpload = multer({
  storage,
  limits: { fileSize: MAX_FILE, files: 1, parts: 1, fields: 0, fieldNameSize: 32 },
  fileFilter(_, file, done) {
    if (!signatures.has(file.mimetype)) return done(new Error('INVALID_TYPE'));
    done(null, true);
  },
}).single('idImage');

async function normalise({ buffer, mimetype }) {
  const magic = signatures.get(mimetype);
  if (!buffer.subarray(0, magic.length).equals(magic)) return null;

  // Decode only the expected formats. Strip metadata, including GPS coordinates,
  // and serve a fresh, bounded image instead of the original file.
  const image = sharp(buffer, { limitInputPixels: 50_000_000, failOn: 'warning' });
  const info = await image.metadata();
  if ('image/' + info.format !== mimetype || info.pages > 1 || Math.max(info.width, info.height) > 16000) return null;
  return image.autoOrient().resize(4096, 4096, { fit: 'inside', withoutEnlargement: true })
    .flatten({ background: 'white' }).jpeg({ quality: 92 }).timeout({ seconds: 10 }).toBuffer();
}

function readHash(req, res, next) {
  const hash = req.body?.hash;
  if (typeof hash !== 'string' || !UUID.test(hash.trim().toLowerCase())) {
    return res.status(400).json({ error: 'Invalid UUID format.' });
  }
  req.hash = hash.trim().toLowerCase();
  next();
}

function createDocuments() {
  const entries = new Map();
  let activeUploads = 0;
  let storedBytes = 0;

  function wipe(buffer) {
    storedBytes -= buffer.length;
    buffer.fill(0);
  }

  function remove(hash) {
    const entry = entries.get(hash);
    if (!entry) return;
    clearTimeout(entry.timer);
    if (entry.buffer) wipe(entry.buffer);
    entries.delete(hash);
  }

  function schedule(hash, entry) {
    clearTimeout(entry.timer);
    entry.timer = setTimeout(() => remove(hash), Math.max(0, entry.expiresAt - Date.now())).unref();
    entries.set(hash, entry);
  }

  function get(hash) {
    const entry = entries.get(hash);
    if (entry && entry.expiresAt <= Date.now()) {
      remove(hash);
      return undefined;
    }
    return entry;
  }

  function abandon(sessionId) {
    for (const [hash, entry] of entries) {
      if (entry.sessionId === sessionId) remove(hash);
    }
  }

  function clear() {
    for (const hash of entries.keys()) remove(hash);
  }

  async function upload(req, res, next) {
    if (!req.is('multipart/form-data')) return res.status(400).json({ error: 'Expected one image.' });
    if (Number(req.get('Content-Length')) > MAX_FILE + 65536) {
      return res.status(413).json({ error: 'Upload too large. Maximum file size is 10 MB.' });
    }
    // Reserve room before reading any file. Count pending and claimed images,
    // outstanding transfers, and concurrent upload reservations against the budget.
    if (activeUploads >= MAX_UPLOADS || entries.size + activeUploads >= MAX_DOCUMENTS
        || storedBytes + (activeUploads + 1) * MAX_FILE > MAX_BYTES) {
      return res.status(503).json({ error: 'Service at capacity. Please try again later.' });
    }
    activeUploads++;
    try {
      const error = await new Promise(resolve => parseUpload(req, res, resolve));
      if (error?.code === 'LIMIT_FILE_SIZE') return res.status(413).json({ error: 'Maximum file size is 10 MB.' });
      if (error?.message === 'INVALID_TYPE') return res.status(415).json({ error: 'Only JPEG and PNG are supported.' });
      if (error || !req.file) return res.status(400).json({ error: 'Expected one image and no extra fields.' });

      const buffer = await normalise(req.file).catch(() => null);
      if (!buffer) return res.status(415).json({ error: 'Please upload a valid JPEG or PNG of at most 50 megapixels.' });
      if (res.destroyed || buffer.length > MAX_FILE) {
        buffer.fill(0);
        if (!res.destroyed) res.status(413).json({ error: 'Image too large after processing. Please resize it.' });
        return;
      }

      let hash;
      do { hash = crypto.randomUUID(); } while (entries.has(hash));
      const expiresAt = Date.now() + 24 * HOUR;
      storedBytes += buffer.length;
      schedule(hash, { status: 'pending', buffer, expiresAt });
      res.status(201).json({ hash, expiresAt, expiresInHours: 24 });
    } catch (error) {
      next(error);
    } finally {
      req.file?.buffer?.fill(0);
      activeUploads--;
    }
  }

  function status(req, res) {
    const entry = get(req.hash);
    if (!entry) return res.status(404).json({ status: 'not_found' });
    // Never serialise an entire entry, which can include a buffer and a session ID.
    res.json({
      status: entry.status,
      expiresAt: entry.status === 'reviewed' ? undefined : entry.expiresAt,
      reviewedAt: entry.reviewedAt,
    });
  }

  function lookup(req, res) {
    const entry = get(req.hash);
    if (!entry) return res.status(404).json({ error: 'Code not found or expired.', code: 'NOT_FOUND' });
    if (entry.status === 'reviewed') return res.status(410).json({ error: 'Already reviewed.', code: 'ALREADY_REVIEWED' });
    if (entry.status !== 'pending') return res.status(409).json({ error: 'Document already claimed.', code: 'ALREADY_CLAIMED' });

    entry.status = 'reviewing';
    entry.sessionId = req.sessionID;
    entry.staffId = req.session.discord.id;
    entry.expiresAt = Math.min(entry.expiresAt, Date.now() + 15 * 60_000, req.session.expiresAt);
    schedule(req.hash, entry);
    res.json({ success: true, mimeType: 'image/jpeg', viewExpiresAt: entry.expiresAt, serverTime: Date.now() });
  }

  function requireOwner(req, res, next) {
    const entry = get(req.hash);
    if (entry?.status !== 'reviewing') return res.status(404).json({ error: 'Document missing or expired.' });
    if (entry.sessionId !== req.sessionID || entry.staffId !== req.session.discord.id) {
      return res.status(403).json({ error: 'This document belongs to another staff session.' });
    }
    req.claim = entry;
    next();
  }

  function image(req, res) {
    const buffer = req.claim.buffer;
    if (!buffer) return res.status(410).json({ error: 'Document already opened.' });

    // Consume synchronously before writing, including for simultaneous requests.
    // Keep only review metadata. Wait for the socket to finish or abort before wiping.
    delete req.claim.buffer;
    res.once('close', () => wipe(buffer));
    res.set({ 'Content-Type': 'image/jpeg', 'Content-Disposition': 'inline' });
    res.send(buffer);
  }

  function done(req, res) {
    if (req.claim.buffer) return res.status(409).json({ error: 'Open the document before marking it reviewed.' });
    const reviewedAt = Date.now();
    remove(req.hash);
    schedule(req.hash, { status: 'reviewed', reviewedAt, expiresAt: reviewedAt + HOUR });
    res.json({ success: true });
  }

  return { abandon, clear, upload, readHash, status, lookup, requireOwner, image, done };
}

module.exports = createDocuments;

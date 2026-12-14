'use strict';

const byId = id => document.getElementById(id);
const lookup = byId('lookupState');
const warning = byId('warningState');
const viewer = byId('viewerState');
const done = byId('doneState');
const lookupForm = byId('lookupForm');
const hashInput = byId('hashLookupInput');
const viewButton = byId('confirmViewBtn');
const container = byId('docContainer');
const doneButton = byId('doneBtn');
const logout = byId('logoutBtn');
const channel = 'BroadcastChannel' in window ? new BroadcastChannel('portal-session') : null;

let currentHash;
let deadline;
let timer;
let confirmTimer;
let imageUrl;

function panel(target) {
  for (const card of [lookup, warning, viewer, done]) card.hidden = card !== target;
}

function clearImage() {
  container.replaceChildren();
  if (imageUrl) URL.revokeObjectURL(imageUrl);
  imageUrl = null;
}

function resetConfirmation() {
  clearTimeout(confirmTimer);
  confirmTimer = null;
  doneButton.textContent = 'Mark as Done — Close Document';
  doneButton.classList.remove('btn-done-confirm');
  byId('doneConfirmHint').hidden = true;
}

function clearReview() {
  clearInterval(timer);
  resetConfirmation();
  clearImage();
  currentHash = null;
  hashInput.value = '';
}

function showLookup(message = '') {
  clearReview();
  byId('lookupError').textContent = message;
  byId('lookupError').hidden = !message;
  panel(lookup);
}

function signedOut() {
  clearReview();
  panel(null);
  location.replace('/staff/login');
}

if (channel) channel.onmessage = signedOut;
window.addEventListener('pagehide', () => {
  clearReview();
  panel(null);
  byId('staffUser').replaceChildren();
});
window.addEventListener('pageshow', event => { if (event.persisted) location.reload(); });
document.addEventListener('visibilitychange', () => { if (currentHash) tick(); });

async function post(url, hash) {
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'X-Portal-Request': '1', 'Content-Type': 'application/json' },
    body: JSON.stringify({ hash }),
    signal: AbortSignal.timeout(30000),
  });
  if (response.status === 401) signedOut();
  return response;
}

(async function init() {
  try {
    const response = await fetch('/api/staff/me');
    if (response.status === 401) return signedOut();
    if (!response.ok) throw new Error();
    const { user } = await response.json();
    const profile = byId('staffUser');
    if (user.avatar) {
      const img = document.createElement('img');
      img.alt = '';
      img.className = 'staff-avatar';
      img.width = img.height = 32;
      img.onerror = () => img.remove();
      img.src = '/api/staff/avatar';
      profile.append(img);
    }
    const badge = document.createElement('span');
    badge.className = 'staff-badge';
    badge.textContent = 'Staff';
    profile.append(user.username, badge);
    byId('navUser').hidden = false;
    showLookup();
  } catch {
    byId('navUser').hidden = false;
    showLookup('Cannot verify your session. Refresh the page to retry.');
    lookupForm.hidden = true;
  }
}());

logout.addEventListener('click', async () => {
  logout.disabled = true;
  clearReview();
  panel(null);
  try {
    const response = await post('/auth/discord/logout');
    if (!response.ok && response.status !== 401) throw new Error();
    channel?.postMessage('logout');
    signedOut();
  } catch {
    logout.disabled = false;
    showLookup('Sign out failed. Retry before leaving this device.');
  }
});

lookupForm.addEventListener('submit', async event => {
  event.preventDefault();
  const hash = hashInput.value.trim().toLowerCase();
  const button = lookupForm.querySelector('button');
  if (!hash || button.disabled) return;
  button.disabled = true;
  const started = Date.now();
  try {
    const response = await post('/api/staff/lookup', hash);
    const data = await response.json();
    if (logout.disabled) return;
    if (!response.ok) return showLookup(data.error || 'Lookup failed.');
    hashInput.value = '';
    currentHash = hash;
    // Use the server's remaining lifetime, counting request latency against it.
    deadline = started + data.viewExpiresAt - data.serverTime;
    viewButton.disabled = false;
    viewButton.textContent = 'I Understand — View Document';
    panel(warning);
    timer = setInterval(tick, 1000);
    tick();
  } catch {
    showLookup('Lookup failed. The code may already have been claimed.');
  } finally {
    button.disabled = false;
  }
});

byId('cancelWarningBtn').addEventListener('click', () => showLookup());

viewButton.addEventListener('click', async () => {
  const hash = currentHash;
  if (!hash || viewButton.disabled) return;
  viewButton.disabled = true;
  viewButton.textContent = 'Loading…';
  try {
    const response = await post('/api/staff/image', hash);
    if (hash !== currentHash) return;
    if (response.status === 503 || response.status === 429) {
      viewButton.disabled = false;
      viewButton.textContent = 'Temporarily unavailable — Retry';
      return;
    }
    if (!response.ok) throw new Error();
    const blob = await response.blob();
    if (hash !== currentHash || !tick()) return;
    const image = new Image();
    image.className = 'doc-img';
    image.alt = 'Identity document';
    imageUrl = URL.createObjectURL(blob);
    image.src = imageUrl;
    await image.decode();
    if (hash !== currentHash || !tick()) return;
    container.replaceChildren(image);
    doneButton.disabled = false;
    panel(viewer);
  } catch {
    if (hash === currentHash) showLookup('Unable to open the image. Ask the user for a new upload if needed.');
  }
});

function tick() {
  const remaining = deadline - Date.now();
  if (!(remaining > 0)) {
    showLookup('The viewing window expired. No review was confirmed.');
    return false;
  }
  const seconds = Math.ceil(remaining / 1000);
  byId('timerDisplay').textContent = [Math.floor(seconds / 60), seconds % 60]
    .map(n => String(n).padStart(2, '0')).join(':');
  byId('timerBlock').className = 'timer-block' + (seconds < 120 ? ' timer-danger' : seconds < 300 ? ' timer-warn' : '');
  return true;
}

doneButton.addEventListener('click', async () => {
  if (!currentHash || doneButton.disabled) return;
  if (!confirmTimer) {
    doneButton.textContent = 'Click again to confirm';
    doneButton.classList.add('btn-done-confirm');
    byId('doneConfirmHint').hidden = false;
    confirmTimer = setTimeout(resetConfirmation, 3000);
    return;
  }

  const hash = currentHash;
  resetConfirmation();
  doneButton.disabled = true;
  clearImage();
  try {
    const response = await post('/api/staff/done', hash);
    if (hash !== currentHash) return;
    if (!response.ok) throw new Error();
    clearReview();
    panel(done);
  } catch {
    if (hash === currentHash) {
      container.textContent = 'Image closed. Could not confirm completion with the server. Retry before the timer expires.';
      doneButton.disabled = false;
    }
  }
});

byId('reviewAnotherBtn').addEventListener('click', () => showLookup());

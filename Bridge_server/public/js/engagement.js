// ── js/engagement.js — "Start session — engagement info" popup, shown
// before EVERY session/tab opens (3270/5250, SSH, FTP, Telnet alike), not
// once per browser session. A tester moving between hosts during one real
// engagement needs each tab's own captures routed to that tab's own named
// folder, not all of them pooling into whichever engagement ID happened to
// get typed into the first tab. Either "Start session" or "Skip" POSTs to
// /api/engagement, which always writes an audit record (see
// features/engagement-audit.js for why this isn't optional or gated on the
// RoE Scope Guard). The engagement ID the server hands back (sanitized,
// never the raw client value) is passed to THIS call's own onResolved
// callback — see profiles.js/ssh.js/ftp.js/telnet.js's *OpenSession
// functions, which store it on that one session's own state.sessions
// entry (session.engagementId), not into a single shared global. capture.js
// reads it back off whichever session is actually showing in the pane
// being captured.
import { state } from './state.js';

let _onResolved = null;
// Pre-fills the next popup with whatever was last typed — pure convenience
// for a tester opening several tabs in a row against the same real
// engagement. This does NOT skip the popup or the authorization checkbox:
// every session still gets its own popup, its own explicit "Start
// session"/"Skip" click, and its own audit record.
let _lastEngagement = { id: '', date: '', name: '' };

function _status(msg, isError) {
  const el = document.getElementById('engagementStatus');
  if (!el) return;
  el.textContent = msg || '';
  el.style.color = isError ? 'var(--t-red)' : '#7fd47f';
}

export function showEngagementPopup(onResolved) {
  _onResolved = onResolved;
  const modal = document.getElementById('engagementModal');
  if (!modal) { onResolved?.(state.engagementId); return; } // markup missing — never block connecting over a UI bug
  document.getElementById('engagementId').value = _lastEngagement.id;
  document.getElementById('engagementDate').value = _lastEngagement.date || new Date().toISOString().slice(0, 10);
  document.getElementById('engagementName').value = _lastEngagement.name;
  document.getElementById('engagementAuthorized').checked = false;
  _updateAcceptEnabled();
  _status('');
  modal.classList.remove('hidden');
}

export function toggleEngagementAuthorized() {
  _updateAcceptEnabled();
}

function _updateAcceptEnabled() {
  const checked = document.getElementById('engagementAuthorized')?.checked;
  const btn = document.getElementById('engagementAcceptBtn');
  if (btn) btn.disabled = !checked;
}

async function _submit(skipped) {
  const engagementId = document.getElementById('engagementId').value;
  const date          = document.getElementById('engagementDate').value;
  const name           = document.getElementById('engagementName').value;
  const authorized     = document.getElementById('engagementAuthorized').checked;

  if (!skipped && !authorized) return; // Start session stays disabled until checked; defensive no-op

  _status(skipped ? 'Logging skip…' : 'Logging…');
  try {
    const res = await fetch('/api/engagement', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ engagementId, date, name, authorized, skipped }),
    });
    const data = await res.json();
    if (!data.ok) { _status(`Could not log: ${data.error || 'unknown error'}`, true); return; }

    _lastEngagement = { id: engagementId, date, name };
    document.getElementById('engagementModal').classList.add('hidden');
    const cb = _onResolved;
    _onResolved = null;
    cb?.(data.folder);
  } catch (err) {
    _status(`Could not log: ${err.message}`, true);
  }
}

export function acceptEngagement() { _submit(false); }
export function skipEngagement()   { _submit(true); }

Object.assign(window, { showEngagementPopup, toggleEngagementAuthorized, acceptEngagement, skipEngagement });

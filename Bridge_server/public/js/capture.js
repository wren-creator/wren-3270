// ── js/capture.js — the camera buttons flanking each terminal pane. Takes
// whatever is currently visible inside the pane wrapper (#splitPaneLeft /
// #splitPaneRight — 3270/5250, SSH, or FTP, whichever is displayed) with
// html2canvas (public/vendor/html2canvas.esm.js, vendored — see
// public/fonts/ for the same self-hosted-instead-of-CDN precedent), then
// POSTs the PNG to /api/captures, which writes it to
// captures/<engagementId>/ and logs the write. engagement.js now gates
// EVERY session/tab open (not once per browser session), and stores the
// resolved folder id on that one session's own state.sessions entry
// (session.engagementId) — so each pane's capture has to look up whichever
// session is actually showing there and use THAT session's own id, not a
// single shared one, or every tab's screenshots would still pool into
// whoever happened to open first.
import html2canvas from '../vendor/html2canvas.esm.js';
import { state } from './state.js';

// Only one of these four is ever non-null for the left pane (activating a
// session of one type clears the other three — see tabs.js/ssh.js/ftp.js/
// telnet.js's own activate functions). The right/split pane is 3270-only
// today (state.splitSid), so it needs no such lookup.
function _activeSidForPane(pane) {
  if (pane === 'right') return state.splitSid;
  return state.activeSession ?? state.activeSshSession ?? state.activeFtpSession ?? state.activeTelnetSession ?? null;
}

function _engagementIdForPane(pane) {
  const sid = _activeSidForPane(pane);
  const session = sid != null ? state.sessions.get(sid) : null;
  return session?.engagementId || state.engagementId;
}

function _toast(msg, isError) {
  const toast = document.createElement('div');
  toast.style.cssText = `position:fixed;bottom:16px;right:16px;background:${isError ? '#2a1414' : '#0d170d'};border:1px solid ${isError ? '#3a1010' : '#1e3a1e'};border-radius:4px;padding:8px 14px;font-size:11px;color:${isError ? 'var(--t-red)' : '#7fd47f'};z-index:99999;font-family:'IBM Plex Mono',monospace;max-width:60vw;box-shadow:0 4px 20px rgba(0,0,0,0.6)`;
  toast.textContent = msg;
  document.body.appendChild(toast);
  setTimeout(() => toast.remove(), 6000);
}

// Single entry point for the topbar camera button: captures the left pane,
// and the right one too if split mode has it on screen, so there is one
// button to reach instead of a separate one per pane.
export async function captureVisiblePanes() {
  await captureScreenshot('splitPaneLeft');
  const paneR = document.getElementById('splitPaneRight');
  if (paneR && getComputedStyle(paneR).display !== 'none') {
    await captureScreenshot('splitPaneRight');
  }
}

export async function captureScreenshot(paneId) {
  const el = document.getElementById(paneId);
  if (!el) return;
  const pane = paneId === 'splitPaneRight' ? 'right' : 'left';

  try {
    const canvas = await html2canvas(el, { backgroundColor: '#000000', logging: false });
    const dataUrl = canvas.toDataURL('image/png');
    const res = await fetch('/api/captures', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ engagementId: _engagementIdForPane(pane), pane, dataUrl }),
    });
    const data = await res.json();
    if (!data.ok) { _toast(`Capture failed: ${data.error || 'unknown error'}`, true); return; }
    _toast(`Saved — captures/${data.folder}/${data.file}`);
  } catch (err) {
    _toast(`Capture failed: ${err.message}`, true);
  }
}

Object.assign(window, { captureScreenshot, captureVisiblePanes });

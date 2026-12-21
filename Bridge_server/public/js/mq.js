import { state } from './state.js';
import { saveAs, exportFindingsJson } from './utils.js';
import { _parseMqChannels, _parseMqChlauthChannels, _mqPatchCurrencyNote } from './mq-parse.js';

// ── MQ security tools (new -- no prior tool existed) ───────────────────────
// Six tools against the mock MQ subsystem added to mock-lpar.js, modeled
// directly on this file's own db2.js sibling: mock server data/command
// handling, a pure client-side evaluator, CSV/JSON export, same shape as
// every other tool in this fleet. MQSC command syntax and attribute names
// are real and documented (see mock-lpar.js's MQ block for the IBM source
// citations and the caveats on what's a mock stand-in vs. confirmed). Tool
// 6 is a plain HTTP probe (features/mq-traffic-tap.js + routes/mq-traffic.js),
// not a terminal-session tool — same request/response shape as the SSH
// Access Audit and SMAPI Exposure Check.
//
// Detection/audit only, same posture as every other tool in this repo — no
// exploitation technique or weaponized payload. FOR AUTHORIZED USE ONLY.

// ── Screen hook (same pattern as db2.js) ───────────────────────────────────
let _screenCb = null;

export function mqOnScreen(msg) {
  if (_screenCb) {
    const cb = _screenCb;
    _screenCb = null;
    cb(msg);
  }
}

function _waitScreen(ms = 8000) {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => { _screenCb = null; reject(new Error('timeout')); }, ms);
    _screenCb = msg => { clearTimeout(t); resolve(msg); };
  });
}

function _screenText(msg) {
  if (!msg || !msg.rows) return '';
  return msg.rows.map(r => r.map(c => c.char || ' ').join('')).join('\n');
}

function _send(obj) {
  const s = state.sessions.get(state.activeSession);
  if (!s || s.ws.readyState !== WebSocket.OPEN) throw new Error('No active session');
  s.ws.send(JSON.stringify(obj));
}

function _isReady(txt) {
  return /^\s*READY\s*$/m.test(txt);
}

function _fillInput(text) {
  const scr = state.liveScreen;
  if (!scr || !scr.fields || !scr.fields.length) {
    _send({ type: 'fillField', row: state.cursorRow || 0, col: state.cursorCol || 0, text });
    return;
  }
  const cols = scr.cols || 80;
  const inputs = scr.fields.filter(f => !(f.fa & 0x20) && !f.nondisplay);
  const f = inputs.sort((a, b) => (b.content?.length || 0) - (a.content?.length || 0))[0];
  if (f) {
    const dataAddr = (f.startAddr + 1) % (scr.rows.length * cols);
    _send({ type: 'fillField', row: Math.floor(dataAddr / cols), col: dataAddr % cols, text });
    return;
  }
  _send({ type: 'fillField', row: state.cursorRow || 0, col: state.cursorCol || 0, text });
}

function _pressEnter() {
  _send({ type: 'key', aid: 'ENTER', fields: [] });
}

async function _collectTsoOutput(timeoutMs = 6000) {
  let allText = '';
  for (let attempt = 0; attempt < 12; attempt++) {
    let screen;
    try { screen = await _waitScreen(timeoutMs); } catch { break; }
    const txt = _screenText(screen);
    allText += '\n' + txt;
    if (_isReady(txt) || /\*\*\*END\*\*\*/.test(txt)) break;
    if (/\*\*\*MORE\*\*\*/.test(txt)) _pressEnter();
  }
  return allText;
}

const RISK_C = { CRITICAL: '#e06060', HIGH: '#e0a060', MEDIUM: '#cccc60', OK: '#3a9a6a', INFO: '#446688' };

// ── Tool 1: MQ Subsystem Scanner ───────────────────────────────────────────
// Tries "/cpf DISPLAY QMGR" for each candidate command prefix — classifies
// ACCESSIBLE / NOT_FOUND, then follows up with "/cpf DISPLAY SECURITY" the
// same way db2.js's Subsystem Scanner follows DSN SYSTEM with -DISPLAY DDF.
const _DEFAULT_CPFS = 'MQP1\nMQT1\nMQ01\nMQ02';

let _mqScanRunning = false;
let _mqScanResults = [];  // { cpf, status, secsw, cmdlevel, patch, ts }

export function mqLoadDefaults() {
  const el = document.getElementById('mqWordlist');
  if (el) el.value = _DEFAULT_CPFS;
  _mqScanStatus(`Loaded ${_DEFAULT_CPFS.split('\n').length} default command prefixes`);
}

function _mqScanStatus(msg) {
  const el = document.getElementById('mqScanStatus');
  if (el) el.textContent = msg;
}

export async function startMqScan() {
  if (_mqScanRunning) return;
  if (!_isReady(state.liveScreenText || '')) { _mqScanStatus('Navigate to a TSO READY prompt first'); return; }

  const raw = (document.getElementById('mqWordlist') || {}).value || '';
  const cpfs = raw.split('\n').map(s => s.trim().toUpperCase()).filter(s => s && !s.startsWith('#'));
  if (!cpfs.length) { _mqScanStatus('Add command prefixes to the wordlist'); return; }

  _mqScanRunning = true;
  _mqScanResults = [];
  _renderMqScanResults();
  document.getElementById('mqScanStartBtn').style.display = 'none';
  document.getElementById('mqScanStopBtn').style.display  = '';
  _mqScanStatus(`Scanning ${cpfs.length} command prefix(es)...`);

  for (let i = 0; i < cpfs.length; i++) {
    if (!_mqScanRunning) break;
    const cpf = cpfs[i];
    _mqScanStatus(`[${i + 1}/${cpfs.length}] Trying /${cpf} DISPLAY QMGR`);
    try {
      _fillInput(`/${cpf} DISPLAY QMGR`);
      await new Promise(r => setTimeout(r, 120));
      _pressEnter();
      const txt = await _collectTsoOutput(6000);

      let status = 'ERROR', secsw = null, cmdlevel = null, patch = null;
      if (/QMNAME\(/.test(txt)) {
        status = 'ACCESSIBLE';
        const lM = txt.match(/CMDLEVEL\(([\d.]+)\)/i);
        if (lM) { cmdlevel = lM[1]; patch = _mqPatchCurrencyNote(cmdlevel); }
        try {
          _fillInput(`/${cpf} DISPLAY SECURITY`);
          await new Promise(r => setTimeout(r, 120));
          _pressEnter();
          const secTxt = await _collectTsoOutput(6000);
          const m = secTxt.match(/SECSW\((\w+)\)/i);
          if (m) secsw = m[1].toUpperCase();
        } catch { /* DISPLAY SECURITY not accepted here — skip */ }
      } else if (/COMMAND PREFIX NOT RECOGNIZED/i.test(txt)) {
        status = 'NOT_FOUND';
      }

      _mqScanResults.push({ cpf, status, secsw, cmdlevel, patch, ts: new Date().toISOString() });
      _renderMqScanResults();
      if (i < cpfs.length - 1) await new Promise(r => setTimeout(r, 400));
    } catch (err) {
      _mqScanResults.push({ cpf, status: 'ERR', secsw: null, cmdlevel: null, patch: null, ts: new Date().toISOString() });
      _renderMqScanResults();
      _mqScanStatus('Error: ' + err.message);
      break;
    }
  }

  _mqScanRunning = false;
  document.getElementById('mqScanStartBtn').style.display = '';
  document.getElementById('mqScanStopBtn').style.display  = 'none';
  const found = _mqScanResults.filter(r => r.status === 'ACCESSIBLE').length;
  _mqScanStatus(`Done — ${found} accessible of ${_mqScanResults.length} scanned`);
}

export function stopMqScan() {
  _mqScanRunning = false;
  _screenCb = null;
  _mqScanStatus('Stopped');
  document.getElementById('mqScanStartBtn').style.display = '';
  document.getElementById('mqScanStopBtn').style.display  = 'none';
}

function _renderMqScanResults() {
  const el = document.getElementById('mqScanResults');
  if (!el) return;
  if (!_mqScanResults.length) { el.innerHTML = ''; return; }
  const C = { ACCESSIBLE: '#3a9a6a', NOT_FOUND: '#555', ERROR: '#e0a060', ERR: '#e0a060' };
  const esc = s => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;');
  el.innerHTML = _mqScanResults.map(r => {
    const secswCell = r.secsw
      ? (r.secsw === 'OFF'
          ? `<span style="color:#e06060;font-weight:700">SECSW=OFF</span>`
          : `<span style="color:#3a9a6a">SECSW=${esc(r.secsw)}</span>`)
      : '—';
    const patchCell = r.patch
      ? `<span style="color:${RISK_C[r.patch.risk] || '#aaa'}">CMDLEVEL(${esc(r.cmdlevel)})</span>`
      : '';
    const patchNote = r.patch ? `<div style="color:#888;padding-left:66px">${esc(r.patch.note)}</div>` : '';
    return `<div style="padding:2px 0;border-bottom:1px solid #111;font-size:9px;font-family:'IBM Plex Mono',monospace">` +
      `<div style="display:flex;align-items:baseline;gap:6px">` +
      `<span style="color:${C[r.status] || '#777'};min-width:60px;font-weight:700">${esc(r.status)}</span>` +
      `<span style="color:#8acce8;min-width:56px">${esc(r.cpf)}</span>` +
      `<span>${secswCell}</span><span>${patchCell}</span></div>${patchNote}</div>`;
  }).join('');
}

// ── Tool 2: Channel Authentication (CHLAUTH) Audit ─────────────────────────
// "/cpf DISPLAY CHANNEL(*)" + "/cpf DISPLAY CHLAUTH(*)" — flags a
// SYSTEM.DEF.*/SYSTEM.AUTO.* channel left enabled with no CHLAUTH record at
// all (on a real queue manager that ships blocked by default) and any
// client-facing channel with a blank MCAUSER and no BLOCKUSER rule covering
// it.
let _chlauthRunning = false;
let _chlauthResults = [];  // { channel, chltype, mcauser, hasChlauth, risk, detail, ts }

function _mqChlauthStatus(msg) {
  const el = document.getElementById('mqChlauthStatus');
  if (el) el.textContent = msg;
}

export async function startMqChlauthAudit() {
  if (_chlauthRunning) return;
  const cpf = ((document.getElementById('mqChlauthCpf') || {}).value || '').trim().toUpperCase();
  if (!cpf) { _mqChlauthStatus('Enter a command prefix (e.g. MQP1)'); return; }
  if (!_isReady(state.liveScreenText || '')) { _mqChlauthStatus('Navigate to a TSO READY prompt first'); return; }

  _chlauthRunning = true;
  _chlauthResults = [];
  _renderChlauthResults();
  document.getElementById('mqChlauthStartBtn').style.display = 'none';
  document.getElementById('mqChlauthStopBtn').style.display  = '';
  _mqChlauthStatus(`Running /${cpf} DISPLAY CHANNEL(*)...`);

  try {
    _fillInput(`/${cpf} DISPLAY CHANNEL(*)`);
    await new Promise(r => setTimeout(r, 120));
    _pressEnter();
    const chanTxt = await _collectTsoOutput(6000);
    const channels = _parseMqChannels(chanTxt);

    _mqChlauthStatus(`Running /${cpf} DISPLAY CHLAUTH(*)...`);
    _fillInput(`/${cpf} DISPLAY CHLAUTH(*)`);
    await new Promise(r => setTimeout(r, 120));
    _pressEnter();
    const chlauthTxt = await _collectTsoOutput(6000);
    const covered = _parseMqChlauthChannels(chlauthTxt);

    const ts = new Date().toISOString();
    for (const c of channels) {
      const hasChlauth = covered.has(c.channel);
      const isDefault = /^SYSTEM\.(DEF|AUTO)\./i.test(c.channel);
      let risk, detail;
      if (isDefault && !hasChlauth) {
        risk = 'CRITICAL';
        detail = `Default channel ${c.channel} has no CHLAUTH record — ships blocked on a real queue manager; something removed that protection`;
      } else if (!c.mcauser && !hasChlauth) {
        risk = 'HIGH';
        detail = `Blank MCAUSER with no CHLAUTH rule covering it — inbound connections run under the channel initiator's own authority`;
      } else if (!hasChlauth) {
        risk = 'MEDIUM';
        detail = 'No CHLAUTH record covers this channel';
      } else {
        risk = 'OK';
        detail = `CHLAUTH record present${c.mcauser ? `, MCAUSER(${c.mcauser})` : ''}`;
      }
      _chlauthResults.push({ channel: c.channel, chltype: c.chltype, mcauser: c.mcauser, hasChlauth, risk, detail, ts });
    }
    _renderChlauthResults();
    const crit = _chlauthResults.filter(r => r.risk === 'CRITICAL').length;
    const high = _chlauthResults.filter(r => r.risk === 'HIGH').length;
    _mqChlauthStatus(`Done — ${_chlauthResults.length} channel(s), ${crit} CRITICAL, ${high} HIGH`);
  } catch (err) {
    _mqChlauthStatus('Error: ' + err.message);
  }

  _chlauthRunning = false;
  document.getElementById('mqChlauthStartBtn').style.display = '';
  document.getElementById('mqChlauthStopBtn').style.display  = 'none';
}

export function stopMqChlauthAudit() {
  _chlauthRunning = false;
  _screenCb = null;
  _mqChlauthStatus('Stopped');
  document.getElementById('mqChlauthStartBtn').style.display = '';
  document.getElementById('mqChlauthStopBtn').style.display  = 'none';
}

function _renderChlauthResults() {
  const el = document.getElementById('mqChlauthResults');
  if (!el) return;
  if (!_chlauthResults.length) { el.innerHTML = ''; return; }
  const esc = s => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;');
  el.innerHTML = _chlauthResults.map(r =>
    `<div style="padding:3px 0;border-bottom:1px solid #111;font-size:9px;font-family:'IBM Plex Mono',monospace">` +
    `<div style="display:flex;align-items:baseline;gap:6px">` +
    `<span style="color:${RISK_C[r.risk] || '#aaa'};font-weight:700;min-width:60px">${esc(r.risk)}</span>` +
    `<span style="color:#8acce8;min-width:140px">${esc(r.channel)}</span>` +
    `<span style="color:#666">${esc(r.chltype)}</span>` +
    `</div><div style="color:#888;padding-left:66px">${esc(r.detail)}</div></div>`
  ).join('');
}

// ── Tool 3: RACF-MQ Authority Scan ─────────────────────────────────────────
// SEARCH CLASS(MQADMIN|MQQUEUE|MQCONN), then RLIST every profile found —
// the MQ analog of db2.js's RACF-DB2 Authority Scan and Permission Probe,
// merged into one pass. Flags PUBLIC or other overly broad access.
const _MQ_CLASSES = [
  { cls: 'MQADMIN', label: 'Administrative commands' },
  { cls: 'MQQUEUE', label: 'Queue access' },
  { cls: 'MQCONN',  label: 'Connection/subsystem access' },
];

let _mqAuthRunning = false;
let _mqAuthResults = [];  // { cls, profile, permits, risk, detail, ts }

function _mqAuthStatus(msg) {
  const el = document.getElementById('mqAuthStatus');
  if (el) el.textContent = msg;
}

function _parseRacfPermits(txt) {
  const permits = [];
  for (const line of txt.split('\n')) {
    const m = line.trim().match(/^([A-Z0-9@#$()*.]{1,20})\s+(READ|UPDATE|ALTER|CONTROL|NONE)\s+\d/i);
    if (m) permits.push({ id: m[1], access: m[2].toUpperCase() });
  }
  return permits;
}

export async function startMqAuthScan() {
  if (_mqAuthRunning) return;
  if (!_isReady(state.liveScreenText || '')) { _mqAuthStatus('Navigate to a TSO READY prompt first'); return; }

  _mqAuthRunning = true;
  _mqAuthResults = [];
  _renderMqAuthResults();
  document.getElementById('mqAuthStartBtn').style.display = 'none';
  document.getElementById('mqAuthStopBtn').style.display  = '';

  for (const { cls, label } of _MQ_CLASSES) {
    if (!_mqAuthRunning) break;
    _mqAuthStatus(`Scanning ${cls} — ${label}...`);
    try {
      _fillInput(`SEARCH CLASS(${cls})`);
      await new Promise(r => setTimeout(r, 120));
      _pressEnter();
      const searchTxt = await _collectTsoOutput(6000);

      const profiles = [];
      for (const raw of searchTxt.split('\n')) {
        const line = raw.trim();
        if (!line || /^(READY|IKJ|ICH|IRR|\*\*\*|NO ENTRIES)/.test(line)) continue;
        if (/^[A-Z0-9@#$%*_.]{1,60}(\s+\(G\))?$/.test(line)) profiles.push(line.replace(/\s+\(G\)$/, ''));
      }

      for (const profile of profiles) {
        if (!_mqAuthRunning) break;
        _fillInput(`RLIST ${cls} ${profile} ALL`);
        await new Promise(r => setTimeout(r, 120));
        _pressEnter();
        const rlistTxt = await _collectTsoOutput(6000);
        const permits = _parseRacfPermits(rlistTxt);
        const pub = permits.find(p => p.id === 'PUBLIC');
        const ts = new Date().toISOString();
        let risk, detail;
        if (pub && pub.access !== 'NONE') {
          risk = 'CRITICAL';
          detail = `PUBLIC holds ${pub.access} on ${profile}`;
        } else if (permits.length) {
          risk = 'OK';
          detail = `${permits.length} permit(s), no PUBLIC access`;
        } else {
          risk = 'MEDIUM';
          detail = 'Profile exists but no permits found';
        }
        _mqAuthResults.push({ cls, profile, permits, risk, detail, ts });
        _renderMqAuthResults();
        await new Promise(r => setTimeout(r, 250));
      }
    } catch (err) {
      _mqAuthStatus(`Error on ${cls}: ${err.message}`);
    }
  }

  _mqAuthRunning = false;
  document.getElementById('mqAuthStartBtn').style.display = '';
  document.getElementById('mqAuthStopBtn').style.display  = 'none';
  const critical = _mqAuthResults.filter(r => r.risk === 'CRITICAL').length;
  _mqAuthStatus(`Done — ${_mqAuthResults.length} profile(s), ${critical} CRITICAL`);
}

export function stopMqAuthScan() {
  _mqAuthRunning = false;
  _screenCb = null;
  _mqAuthStatus('Stopped');
  document.getElementById('mqAuthStartBtn').style.display = '';
  document.getElementById('mqAuthStopBtn').style.display  = 'none';
}

const _CLS_COLOR = { MQADMIN: '#e0a060', MQQUEUE: '#8acce8', MQCONN: '#c0a0e0' };

function _renderMqAuthResults() {
  const el = document.getElementById('mqAuthResults');
  if (!el) return;
  if (!_mqAuthResults.length) { el.innerHTML = ''; return; }
  const esc = s => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;');
  el.innerHTML = _mqAuthResults.map(r =>
    `<div style="padding:3px 0;border-bottom:1px solid #111;font-size:9px;font-family:'IBM Plex Mono',monospace">` +
    `<div style="display:flex;align-items:baseline;gap:6px">` +
    `<span style="color:${RISK_C[r.risk] || '#aaa'};font-weight:700;min-width:60px">${esc(r.risk)}</span>` +
    `<span style="color:${_CLS_COLOR[r.cls] || '#aaa'};min-width:64px">${esc(r.cls)}</span>` +
    `<span style="color:#8acce8">${esc(r.profile)}</span>` +
    `</div><div style="color:#888;padding-left:66px">${esc(r.detail)}</div></div>`
  ).join('');
}

// ── Tool 4: Channel TLS/Cipher Exposure Audit ──────────────────────────────
// "/cpf DISPLAY CHANNEL(*)" — flags a blank SSLCIPH, hardest on channel
// types that cross an LPAR or network boundary (sender/receiver, cluster).
// Added 2026-12-21: also flags COMPMSG (message compression, a real,
// documented channel attribute) enabled alongside a blank cipher as its
// own CRITICAL case — decompressing unauthenticated, unencrypted channel
// data is exactly the surface class two pre-auth MQ RCEs published this
// year targeted (CVE-2026-10747, CVE-2026-10027 — both IBM bulletins list
// only Multiplatform editions as affected; z/OS applicability was not
// confirmed either way via public search). This doesn't claim a specific
// queue manager IS vulnerable to either CVE — only that compression plus
// no TLS is worth confirming against this site's actual patch level.
const _CROSS_BOUNDARY_TYPES = new Set(['SDR', 'RCVR', 'CLUSSDR', 'CLUSRCVR']);

let _tlsRunning = false;
let _tlsResults = [];  // { channel, chltype, sslciph, compmsg, risk, detail, ts }

function _mqTlsStatus(msg) {
  const el = document.getElementById('mqTlsStatus');
  if (el) el.textContent = msg;
}

export async function startMqTlsAudit() {
  if (_tlsRunning) return;
  const cpf = ((document.getElementById('mqTlsCpf') || {}).value || '').trim().toUpperCase();
  if (!cpf) { _mqTlsStatus('Enter a command prefix (e.g. MQP1)'); return; }
  if (!_isReady(state.liveScreenText || '')) { _mqTlsStatus('Navigate to a TSO READY prompt first'); return; }

  _tlsRunning = true;
  _tlsResults = [];
  _renderTlsResults();
  document.getElementById('mqTlsStartBtn').style.display = 'none';
  document.getElementById('mqTlsStopBtn').style.display  = '';
  _mqTlsStatus(`Running /${cpf} DISPLAY CHANNEL(*)...`);

  try {
    _fillInput(`/${cpf} DISPLAY CHANNEL(*)`);
    await new Promise(r => setTimeout(r, 120));
    _pressEnter();
    const txt = await _collectTsoOutput(6000);
    const channels = _parseMqChannels(txt);
    const ts = new Date().toISOString();

    for (const c of channels) {
      const crossesBoundary = _CROSS_BOUNDARY_TYPES.has(c.chltype);
      const compressed = !!(c.compmsg && c.compmsg !== 'NONE');
      let risk, detail;
      if (!c.sslciph && crossesBoundary) {
        risk = 'CRITICAL';
        detail = `${c.chltype} channel crosses a queue-manager/network boundary with no TLS cipher negotiated — traffic on the wire is in the clear`;
        if (compressed) detail += `, and COMPMSG(${c.compmsg}) is enabled — confirm this queue manager's patch level (see Tool 1)`;
      } else if (!c.sslciph && compressed) {
        risk = 'CRITICAL';
        detail = `No TLS cipher negotiated, and COMPMSG(${c.compmsg}) is enabled — decompressing unauthenticated, unencrypted channel data is the surface class recent pre-auth MQ RCEs have targeted; confirm this queue manager's patch level (see Tool 1)`;
      } else if (!c.sslciph) {
        risk = 'HIGH';
        detail = `${c.chltype} channel has no TLS cipher negotiated`;
      } else {
        risk = 'OK';
        detail = compressed ? `SSLCIPH(${c.sslciph}), COMPMSG(${c.compmsg})` : `SSLCIPH(${c.sslciph})`;
      }
      _tlsResults.push({ channel: c.channel, chltype: c.chltype, sslciph: c.sslciph, compmsg: c.compmsg, risk, detail, ts });
    }
    _renderTlsResults();
    const crit = _tlsResults.filter(r => r.risk === 'CRITICAL').length;
    _mqTlsStatus(`Done — ${_tlsResults.length} channel(s), ${crit} CRITICAL`);
  } catch (err) {
    _mqTlsStatus('Error: ' + err.message);
  }

  _tlsRunning = false;
  document.getElementById('mqTlsStartBtn').style.display = '';
  document.getElementById('mqTlsStopBtn').style.display  = 'none';
}

export function stopMqTlsAudit() {
  _tlsRunning = false;
  _screenCb = null;
  _mqTlsStatus('Stopped');
  document.getElementById('mqTlsStartBtn').style.display = '';
  document.getElementById('mqTlsStopBtn').style.display  = 'none';
}

function _renderTlsResults() {
  const el = document.getElementById('mqTlsResults');
  if (!el) return;
  if (!_tlsResults.length) { el.innerHTML = ''; return; }
  const esc = s => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;');
  el.innerHTML = _tlsResults.map(r =>
    `<div style="padding:3px 0;border-bottom:1px solid #111;font-size:9px;font-family:'IBM Plex Mono',monospace">` +
    `<div style="display:flex;align-items:baseline;gap:6px">` +
    `<span style="color:${RISK_C[r.risk] || '#aaa'};font-weight:700;min-width:60px">${esc(r.risk)}</span>` +
    `<span style="color:#8acce8;min-width:140px">${esc(r.channel)}</span>` +
    `<span style="color:#666">${esc(r.chltype)}</span>` +
    `</div><div style="color:#888;padding-left:66px">${esc(r.detail)}</div></div>`
  ).join('');
}

// ── Tool 5: Default/System Queue Exposure Audit ────────────────────────────
// "/cpf DISPLAY QLOCAL(SYSTEM.*)" to enumerate SYSTEM.* queues, then
// RLIST MQQUEUE cpf.queuename ALL for each to check whether RACF protects
// it at all and whether PUBLIC can reach it — the dead-letter queue in
// particular routinely ends up holding whatever a misrouted message
// carried.
let _sysqRunning = false;
let _sysqResults = [];  // { queue, usage, get, put, racfStatus, risk, detail, ts }

function _mqSysqStatus(msg) {
  const el = document.getElementById('mqSysqStatus');
  if (el) el.textContent = msg;
}

function _parseMqQueues(txt) {
  const queues = [];
  const lines = txt.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const m = lines[i].match(/QUEUE\(([\w$#@.]+)\)/);
    if (!m) continue;
    const next = lines[i + 1] || '';
    const uM = next.match(/USAGE\((\w+)\)/);
    const gM = next.match(/GET\((\w+)\)/);
    const pM = next.match(/PUT\((\w+)\)/);
    queues.push({ queue: m[1], usage: uM ? uM[1] : '', get: gM ? gM[1] : '', put: pM ? pM[1] : '' });
  }
  return queues;
}

export async function startMqSysqAudit() {
  if (_sysqRunning) return;
  const cpf = ((document.getElementById('mqSysqCpf') || {}).value || '').trim().toUpperCase();
  if (!cpf) { _mqSysqStatus('Enter a command prefix (e.g. MQP1)'); return; }
  if (!_isReady(state.liveScreenText || '')) { _mqSysqStatus('Navigate to a TSO READY prompt first'); return; }

  _sysqRunning = true;
  _sysqResults = [];
  _renderSysqResults();
  document.getElementById('mqSysqStartBtn').style.display = 'none';
  document.getElementById('mqSysqStopBtn').style.display  = '';
  _mqSysqStatus(`Running /${cpf} DISPLAY QLOCAL(SYSTEM.*)...`);

  try {
    _fillInput(`/${cpf} DISPLAY QLOCAL(SYSTEM.*)`);
    await new Promise(r => setTimeout(r, 120));
    _pressEnter();
    const qTxt = await _collectTsoOutput(6000);
    const queues = _parseMqQueues(qTxt);
    const ts = new Date().toISOString();

    for (const q of queues) {
      if (!_sysqRunning) break;
      const profile = `${cpf}.${q.queue}`;
      _mqSysqStatus(`Checking RACF profile for ${q.queue}...`);
      _fillInput(`RLIST MQQUEUE ${profile} ALL`);
      await new Promise(r => setTimeout(r, 120));
      _pressEnter();
      const rlistTxt = await _collectTsoOutput(6000);

      let racfStatus, risk, detail;
      if (/NOT FOUND/i.test(rlistTxt)) {
        racfStatus = 'NO_PROFILE';
        risk = 'HIGH';
        detail = `No RACF MQQUEUE profile protects ${profile} — default/implicit access rules apply`;
      } else {
        const permits = _parseRacfPermits(rlistTxt);
        const pub = permits.find(p => p.id === 'PUBLIC');
        if (pub && pub.access !== 'NONE') {
          racfStatus = 'PUBLIC_ACCESS';
          risk = 'CRITICAL';
          detail = `PUBLIC holds ${pub.access} on ${profile} — whatever lands here (including undeliverable messages) is PUBLIC-readable`;
        } else {
          racfStatus = 'PROTECTED';
          risk = 'OK';
          detail = `RACF profile present, no PUBLIC access`;
        }
      }
      _sysqResults.push({ queue: q.queue, usage: q.usage, get: q.get, put: q.put, racfStatus, risk, detail, ts });
      _renderSysqResults();
      await new Promise(r => setTimeout(r, 250));
    }
    const crit = _sysqResults.filter(r => r.risk === 'CRITICAL').length;
    const high = _sysqResults.filter(r => r.risk === 'HIGH').length;
    _mqSysqStatus(`Done — ${_sysqResults.length} queue(s), ${crit} CRITICAL, ${high} HIGH`);
  } catch (err) {
    _mqSysqStatus('Error: ' + err.message);
  }

  _sysqRunning = false;
  document.getElementById('mqSysqStartBtn').style.display = '';
  document.getElementById('mqSysqStopBtn').style.display  = 'none';
}

export function stopMqSysqAudit() {
  _sysqRunning = false;
  _screenCb = null;
  _mqSysqStatus('Stopped');
  document.getElementById('mqSysqStartBtn').style.display = '';
  document.getElementById('mqSysqStopBtn').style.display  = 'none';
}

function _renderSysqResults() {
  const el = document.getElementById('mqSysqResults');
  if (!el) return;
  if (!_sysqResults.length) { el.innerHTML = ''; return; }
  const esc = s => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;');
  el.innerHTML = _sysqResults.map(r =>
    `<div style="padding:3px 0;border-bottom:1px solid #111;font-size:9px;font-family:'IBM Plex Mono',monospace">` +
    `<div style="display:flex;align-items:baseline;gap:6px">` +
    `<span style="color:${RISK_C[r.risk] || '#aaa'};font-weight:700;min-width:60px">${esc(r.risk)}</span>` +
    `<span style="color:#8acce8;min-width:160px">${esc(r.queue)}</span>` +
    `<span style="color:#666">GET(${esc(r.get)}) PUT(${esc(r.put)})</span>` +
    `</div><div style="color:#888;padding-left:66px">${esc(r.detail)}</div></div>`
  ).join('');
}

// ── Tool 6: Cross-LPAR Channel Traffic Tap ─────────────────────────────────
// Opens a real TCP connection between the two mock queue managers'
// channel listener ports (features/mq-traffic-tap.js, via
// POST /api/mq-traffic/start) and runs a passive heuristic over the
// captured bytes — printable-ASCII runs, and a check for a TLS record
// header. NOT a verified MQI/MCA protocol decode: no public wire-format
// spec exists to verify one against (same caveat as mock-lpar.js's MQ
// block). This is a real capture over a real socket, just not a claim
// about what a genuine MQ channel's bytes look like beyond this mock.
let _tapRunning = false;
let _tapResult  = null;

function _mqTapStatus(msg) {
  const el = document.getElementById('mqTapStatus');
  if (el) el.textContent = msg;
}

export async function startMqTrafficTap() {
  if (_tapRunning) return;
  _tapRunning = true;
  const btn = document.getElementById('mqTapStartBtn');
  if (btn) btn.disabled = true;
  _mqTapStatus('Opening a real TCP connection between the mock MQP1/MQT1 channel listeners...');
  try {
    const res  = await fetch('/api/mq-traffic/start', { method: 'POST' });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || `request failed (${res.status})`);
    _tapResult = data;
    _renderTapResult();
    const noTls = !data.sent.hasTlsRecordHeader && !data.received.hasTlsRecordHeader;
    _mqTapStatus(noTls ? 'Done — cleartext in both directions, see findings below' : 'Done — see findings below');
  } catch (err) {
    _mqTapStatus('Error: ' + err.message);
  } finally {
    _tapRunning = false;
    if (btn) btn.disabled = false;
  }
}

function _renderTapResult() {
  const el = document.getElementById('mqTapResults');
  if (!el || !_tapResult) return;
  const esc = s => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;');
  const dir = (label, d) => {
    const tlsNote = d.hasTlsRecordHeader
      ? `<span style="color:#3a9a6a">TLS record header observed</span>`
      : `<span style="color:#e06060;font-weight:700">no TLS record header observed — cleartext</span>`;
    const runs = (d.runs || []).filter(r => r.trim().length >= 4);
    return `<div style="padding:4px 0;border-bottom:1px solid #111;font-size:9px;font-family:'IBM Plex Mono',monospace">` +
      `<div style="color:#8acce8;margin-bottom:2px">${esc(label)} (${d.byteLength} bytes) — ${tlsNote}</div>` +
      runs.map(r => `<div style="color:#e0a060">"${esc(r)}"</div>`).join('') +
      `</div>`;
  };
  el.innerHTML = dir('MQP1 → MQT1 (sent)', _tapResult.sent) + dir('MQT1 → MQP1 (received)', _tapResult.received);
}

// ── CSV/JSON export (all six tools) ────────────────────────────────────────
function _buildMqRows() {
  const rows = [['tool', 'key', 'status', 'detail', 'timestamp']];
  for (const r of _mqScanResults)
    rows.push(['subsystem-scan', r.cpf, r.status,
      [r.secsw && `SECSW=${r.secsw}`, r.patch && `CMDLEVEL=${r.cmdlevel} (${r.patch.risk}): ${r.patch.note}`].filter(Boolean).join(' | '),
      r.ts]);
  for (const r of _chlauthResults)
    rows.push(['chlauth-audit', r.channel, r.risk, r.detail, r.ts]);
  for (const r of _mqAuthResults)
    rows.push(['racf-mq-authority-scan', `${r.cls}:${r.profile}`, r.risk, r.detail, r.ts]);
  for (const r of _tlsResults)
    rows.push(['tls-cipher-audit', r.channel, r.risk, r.detail, r.ts]);
  for (const r of _sysqResults)
    rows.push(['system-queue-audit', r.queue, r.risk, r.detail, r.ts]);
  if (_tapResult) {
    const ts = new Date(_tapResult.startedAt).toISOString();
    rows.push(['traffic-tap', 'MQP1->MQT1 sent', _tapResult.sent.hasTlsRecordHeader ? 'OK' : 'HIGH',
      (_tapResult.sent.runs || []).join(' | '), ts]);
    rows.push(['traffic-tap', 'MQT1->MQP1 received', _tapResult.received.hasTlsRecordHeader ? 'OK' : 'HIGH',
      (_tapResult.received.runs || []).join(' | '), ts]);
  }
  return rows;
}

export function mqExportCsv() {
  const rows = _buildMqRows();
  if (rows.length === 1) return;
  const csv = rows.map(r => r.map(v => `"${String(v).replace(/"/g, '""')}"`).join(',')).join('\n');
  const name = `mq-scan-${new Date().toISOString().slice(0, 19).replace(/:/g, '-')}.csv`;
  saveAs(new Blob([csv], { type: 'text/csv' }), name);
}

export function mqExportJson() {
  const rows = _buildMqRows();
  if (rows.length === 1) return;
  const ts = new Date().toISOString().slice(0, 19).replace(/:/g, '-');
  exportFindingsJson('mq-scan', rows, `mq-scan-${ts}.json`);
}

Object.assign(window, {
  mqOnScreen, mqLoadDefaults, startMqScan, stopMqScan,
  startMqChlauthAudit, stopMqChlauthAudit,
  startMqAuthScan, stopMqAuthScan,
  startMqTlsAudit, stopMqTlsAudit,
  startMqSysqAudit, stopMqSysqAudit,
  startMqTrafficTap,
  mqExportCsv, mqExportJson,
});

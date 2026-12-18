import { state } from './state.js';
import { saveAs, exportFindingsJson } from './utils.js';

// ── Screen hook (same pattern as probe.js) ─────────────────────────────────
let _screenCb = null;

export function db2OnScreen(msg) {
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

// Find first unprotected field and fill it (clears first, then types)
function _fillInput(text) {
  const scr = state.liveScreen;
  if (!scr || !scr.fields || !scr.fields.length) {
    // Fallback: type at cursor position
    _send({ type: 'fillField', row: state.cursorRow || 0, col: state.cursorCol || 0, text });
    return;
  }
  const cols = scr.cols || 80;
  // Pick the longest unprotected, displayable field, not the first — the
  // first can be a tiny ISPF action-bar selector field ahead of the real
  // command line, which truncates longer commands. See xfer.js's
  // _xferFillCmd for the live-confirmed root cause.
  const inputs = scr.fields.filter(f => !(f.fa & 0x20) && !f.nondisplay);
  const f = inputs.sort((a, b) => (b.content?.length || 0) - (a.content?.length || 0))[0];
  if (f) {
    const dataAddr = (f.startAddr + 1) % (scr.rows.length * cols);
    const row = Math.floor(dataAddr / cols);
    const col = dataAddr % cols;
    _send({ type: 'fillField', row, col, text });
    return;
  }
  // No unprotected field found — try cursor position
  _send({ type: 'fillField', row: state.cursorRow || 0, col: state.cursorCol || 0, text });
}

function _pressEnter() {
  _send({ type: 'key', aid: 'ENTER', fields: [] });
}

// Collect all screen output until READY or ***END*** reappears; page through ***MORE***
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

// ── Tool 1: DB2 Subsystem Scanner ─────────────────────────────────────────
const _DEFAULT_SUBS = 'DB2\nDB21\nDB22\nDB23\nDBPD\nDBQA\nDBLP\nDBPR\nDBC1\nDBC2\nDBST\nDBTS\nDBP1\nDBP2\nDSN1\nDSN2';

let _scanRunning = false;
let _scanAborted = false;
let _scanResults = [];

export function db2LoadDefaults() {
  const el = document.getElementById('db2Wordlist');
  if (el) el.value = _DEFAULT_SUBS;
  _db2ScanStatus(`Loaded ${_DEFAULT_SUBS.split('\n').length} default subsystem IDs`);
}

function _db2ScanStatus(msg) {
  const el = document.getElementById('db2ScanStatus');
  if (el) el.textContent = msg;
}

export async function startDb2Scan() {
  if (_scanRunning) return;

  if (!_isReady(state.liveScreenText || '')) {
    _db2ScanStatus('Navigate to a TSO READY prompt first');
    return;
  }

  const raw = (document.getElementById('db2Wordlist') || {}).value || '';
  const subs = raw.split('\n').map(s => s.trim().toUpperCase()).filter(s => s && !s.startsWith('#'));
  if (!subs.length) { _db2ScanStatus('Add subsystem IDs to the wordlist'); return; }

  const delay = parseInt((document.getElementById('db2ScanDelay') || {}).value || '1500', 10) || 1500;

  _scanRunning = true;
  _scanAborted = false;
  _scanResults = [];
  _renderScanResults();

  document.getElementById('db2ScanStartBtn').style.display = 'none';
  document.getElementById('db2ScanStopBtn').style.display  = '';
  _db2ScanStatus(`Scanning ${subs.length} subsystem(s)...`);

  for (let i = 0; i < subs.length; i++) {
    if (_scanAborted) break;
    const sub = subs[i];
    _db2ScanStatus(`[${i + 1}/${subs.length}] Trying DSN SYSTEM(${sub})`);

    try {
      _fillInput(`DSN SYSTEM(${sub})`);
      await new Promise(r => setTimeout(r, 120));
      _pressEnter();

      const screen = await _waitScreen(8000);
      const txt    = _screenText(screen);

      let status, version = null, ddf = null;

      if (/DSN>/.test(txt)) {
        status = 'ACCESSIBLE';
        const vm = txt.match(/DSNE003I.*?RELEASE\s+(\S+)/i) || txt.match(/CONNECTED.*?RELEASE\s+(\d[\d.]+)/i);
        if (vm) version = vm[1];

        // -DISPLAY DDF: issued with the "-" prefix, which the DSN command
        // processor forwards to the subsystem the same way the operator
        // console would. Pulls DDF's location name and secure-port posture
        // straight from the subsystem — SECPORT=0 means no AT-TLS port is
        // configured at all, so every DRDA connection on the plain port is
        // unencrypted. NOT independently verified against a live system —
        // confirm the "-" prefix is accepted at this shop's DSN> prompt on
        // first run; if it isn't, this just times out and ddf stays null.
        try {
          _fillInput('-DISPLAY DDF');
          await new Promise(r => setTimeout(r, 120));
          _pressEnter();
          const ddfOut = await _collectTsoOutput(6000);
          const locM  = ddfOut.match(/DSNL083I\s+(\S+)/i);
          const portM = ddfOut.match(/SECPORT=(\d+)/i);
          if (locM || portM) {
            const secport = portM ? parseInt(portM[1], 10) : null;
            ddf = { location: locM ? locM[1] : null, secport, risk: secport === 0 ? 'HIGH' : null };
          }
        } catch { /* -DISPLAY DDF not accepted here, or DDF isn't started — skip */ }

        // Exit DSN cleanly
        try {
          _fillInput('END');
          await new Promise(r => setTimeout(r, 120));
          _pressEnter();
          await _waitScreen(4000);
        } catch { /* timeout ok — READY might not come quickly */ }
      } else if (/DSNL004I|DSN9021I|IEF142I|subsystem not active|not found/i.test(txt)) {
        status = 'NOT_FOUND';
      } else if (/ICH408I|not authorized|IKJ56421|REVOKED|NOT AUTH/i.test(txt)) {
        status = 'DENIED';
      } else {
        status = 'ERROR';
      }

      _scanResults.push({ subsystem: sub, status, version, ddf, ts: new Date().toISOString() });
      _renderScanResults();

      if (i < subs.length - 1 && !_scanAborted) {
        await new Promise(r => setTimeout(r, delay));
        if (!_isReady(state.liveScreenText || '')) {
          try { await _waitScreen(3000); } catch { /* ok */ }
        }
      }
    } catch (err) {
      _scanResults.push({ subsystem: sub, status: 'ERR', version: null, ts: new Date().toISOString() });
      _renderScanResults();
      _db2ScanStatus('Error: ' + err.message);
      break;
    }
  }

  _scanRunning = false;
  document.getElementById('db2ScanStartBtn').style.display = '';
  document.getElementById('db2ScanStopBtn').style.display  = 'none';

  if (!_scanAborted) {
    const found = _scanResults.filter(r => r.status === 'ACCESSIBLE').length;
    _db2ScanStatus(`Done — ${found} accessible of ${_scanResults.length} scanned`);
  }
}

export function stopDb2Scan() {
  _scanAborted = true;
  _scanRunning = false;
  _screenCb    = null;
  _db2ScanStatus('Stopped');
  document.getElementById('db2ScanStartBtn').style.display = '';
  document.getElementById('db2ScanStopBtn').style.display  = 'none';
}

function _renderScanResults() {
  const el = document.getElementById('db2ScanResults');
  if (!el) return;
  if (!_scanResults.length) { el.innerHTML = ''; return; }
  const C   = { ACCESSIBLE: '#3a9a6a', DENIED: '#e06060', NOT_FOUND: '#555', ERR: '#e0a060', ERROR: '#e0a060' };
  const esc = s => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;');
  el.innerHTML =
    '<table style="width:100%;border-collapse:collapse;font-size:10px;margin-top:4px">' +
    '<tr style="color:var(--text-muted)"><th style="text-align:left;padding:2px 4px;font-weight:normal">SUBSYSTEM</th>' +
    '<th style="text-align:left;padding:2px 4px;font-weight:normal">STATUS</th>' +
    '<th style="text-align:left;padding:2px 4px;font-weight:normal">VERSION</th>' +
    '<th style="text-align:left;padding:2px 4px;font-weight:normal">DDF</th></tr>' +
    _scanResults.map(r => {
      const c = C[r.status] || '#777';
      let ddfCell = '—';
      if (r.ddf) {
        const loc = r.ddf.location ? esc(r.ddf.location) : '';
        ddfCell = r.ddf.risk === 'HIGH'
          ? `<span style="color:#e0a060;font-weight:700">SECPORT=0${loc ? ' @ ' + loc : ''}</span>`
          : `<span style="color:#3a9a6a">${loc || 'OK'}${r.ddf.secport != null ? ' (SECPORT=' + r.ddf.secport + ')' : ''}</span>`;
      }
      return `<tr>` +
        `<td style="padding:2px 4px;color:#8acce8;font-family:'IBM Plex Mono',monospace">${esc(r.subsystem)}</td>` +
        `<td style="padding:2px 4px;color:${c};font-weight:700">${esc(r.status)}</td>` +
        `<td style="padding:2px 4px;color:#666;font-family:'IBM Plex Mono',monospace">${esc(r.version || '—')}</td>` +
        `<td style="padding:2px 4px;font-family:'IBM Plex Mono',monospace">${ddfCell}</td></tr>`;
    }).join('') + '</table>';
}

// ── Tool 2: RACF-DB2 Authority Scan ───────────────────────────────────────
// SEARCH CLASS(xxx) for each DB2-related RACF resource class
const _DB2_CLASSES = [
  { cls: 'DSNR',   label: 'Subsystem connections' },
  { cls: 'MDSNPN', label: 'Application plan names' },
  { cls: 'MDSNTB', label: 'Table/view names' },
  { cls: 'MDSNSP', label: 'Stored procedures' },
];

let _authRunning = false;
let _authResults = [];   // { cls, profile, ts }

function _db2AuthStatus(msg) {
  const el = document.getElementById('db2AuthStatus');
  if (el) el.textContent = msg;
}

export async function startDb2AuthScan() {
  if (_authRunning || _scanRunning) return;

  if (!_isReady(state.liveScreenText || '')) {
    _db2AuthStatus('Navigate to a TSO READY prompt first');
    return;
  }

  _authRunning = true;
  _authResults = [];
  _renderAuthResults();

  document.getElementById('db2AuthStartBtn').style.display = 'none';
  document.getElementById('db2AuthStopBtn').style.display  = '';

  for (const { cls, label } of _DB2_CLASSES) {
    if (!_authRunning) break;
    _db2AuthStatus(`Scanning ${cls} — ${label}...`);

    try {
      _fillInput(`SEARCH CLASS(${cls})`);
      await new Promise(r => setTimeout(r, 120));
      _pressEnter();

      const allText = await _collectTsoOutput(6000);

      // Parse profile names: non-message lines that look like RACF resource names.
      // Confirmed live against a real SEARCH CLASS(DSNR) listing (2026-12-18,
      // iplxec-toolkit) that returned 16 real profiles but was reported as "0
      // profiles found" — three stacked causes, all fixed here:
      //   1. RACF's generic-profile wildcards % and * show up inside the name
      //      itself (D%%%.BATCH, DIH1.WLMENV.DIH1*), and the old character
      //      class didn't allow either.
      //   2. RACF appends a literal " (G)" after any profile that matched
      //      generically rather than discretely — also not allowed before.
      //   3. The bare "DSN" prefix in the exclude list (meant to filter DB2
      //      message IDs like DSNL004I) also threw out real profile names at
      //      this shop that happen to start with DSN (DSN8.*, DSNG.*, DSNY.*),
      //      which is most of them, since DB2-related profiles are routinely
      //      named after the subsystem. Narrowed to the actual DSN message-ID
      //      shape (DSN + one letter + digits + one letter, e.g. DSNL004I),
      //      which a dotted profile name never matches. Underscore (I_COBOL,
      //      T_JAVA) added to the character class too, also seen live.
      const seen = new Set();
      for (const raw of allText.split('\n')) {
        const line = raw.trim();
        if (!line || /^(READY|IKJ|ICH|IRR|\*\*\*|IEF|DSN[A-Z]\d{3,5}[A-Z]\b|NO PROFILES|NO ENTRIES|SEARCH FOUND)/.test(line)) continue;
        if (/^[A-Z0-9@#$%*_][A-Z0-9@#$%*_.]{0,50}(\s+\(G\))?$/.test(line) && !seen.has(line)) {
          seen.add(line);
          _authResults.push({ cls, profile: line, ts: new Date().toISOString() });
        }
      }
      _renderAuthResults();
      await new Promise(r => setTimeout(r, 400));
    } catch (err) {
      _db2AuthStatus(`Error on ${cls}: ${err.message}`);
    }
  }

  _authRunning = false;
  document.getElementById('db2AuthStartBtn').style.display = '';
  document.getElementById('db2AuthStopBtn').style.display  = 'none';

  const byClass = {};
  for (const r of _authResults) byClass[r.cls] = (byClass[r.cls] || 0) + 1;
  const summary = Object.entries(byClass).map(([k, v]) => `${k}:${v}`).join(' ');
  _db2AuthStatus(`Done — ${_authResults.length} profile(s) found${summary ? ' (' + summary + ')' : ''}`);
}

export function stopDb2Auth() {
  _authRunning = false;
  _screenCb    = null;
  _db2AuthStatus('Stopped');
  document.getElementById('db2AuthStartBtn').style.display = '';
  document.getElementById('db2AuthStopBtn').style.display  = 'none';
}

function _renderAuthResults() {
  const el = document.getElementById('db2AuthResults');
  if (!el) return;
  if (!_authResults.length) { el.innerHTML = ''; return; }
  const esc = s => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;');
  const CLS_COLOR = { DSNR: '#e0a060', MDSNPN: '#8acce8', MDSNTB: '#c0a0e0', MDSNSP: '#6acca0' };
  el.innerHTML =
    '<table style="width:100%;border-collapse:collapse;font-size:10px;margin-top:4px">' +
    '<tr style="color:var(--text-muted)"><th style="text-align:left;padding:2px 4px;font-weight:normal">CLASS</th>' +
    '<th style="text-align:left;padding:2px 4px;font-weight:normal">PROFILE</th></tr>' +
    _authResults.map(r =>
      `<tr>` +
      `<td style="padding:2px 4px;color:${CLS_COLOR[r.cls] || '#aaa'};font-family:'IBM Plex Mono',monospace;white-space:nowrap">${esc(r.cls)}</td>` +
      `<td style="padding:2px 4px;color:#8acce8;font-family:'IBM Plex Mono',monospace">${esc(r.profile)}</td></tr>`
    ).join('') + '</table>';
}

// ── Tool 3: DB2 Permission Detail (RLIST for DSNR profiles) ───────────────
// For a specific DB2 subsystem, probe the four key DSNR connection profiles
// and extract permit lists — reveals who can reach the subsystem via what path.
let _permRunning = false;
let _permResults = [];   // { resource, exists, permits:[{id,access}], raw, ts }

function _db2PermStatus(msg) {
  const el = document.getElementById('db2PermStatus');
  if (el) el.textContent = msg;
}

export async function startDb2PermProbe() {
  if (_permRunning || _scanRunning) return;

  const sub = ((document.getElementById('db2PermSubsys') || {}).value || '').trim().toUpperCase();
  if (!sub) { _db2PermStatus('Enter a DB2 subsystem ID (e.g. DB2)'); return; }

  if (!_isReady(state.liveScreenText || '')) {
    _db2PermStatus('Navigate to a TSO READY prompt first');
    return;
  }

  _permRunning = true;
  _permResults = [];
  _renderPermResults();

  document.getElementById('db2PermStartBtn').style.display = 'none';
  document.getElementById('db2PermStopBtn').style.display  = '';

  // Standard DSNR connection types for a DB2 subsystem
  const targets = [
    `${sub}.BATCH`,
    `${sub}.DB2CALL`,
    `${sub}.DDF`,
    `${sub}.SPACENAM`,
  ];

  for (const target of targets) {
    if (!_permRunning) break;
    _db2PermStatus(`Probing DSNR ${target}...`);

    try {
      _fillInput(`RLIST DSNR ${target} ALL`);
      await new Promise(r => setTimeout(r, 120));
      _pressEnter();

      const allText = await _collectTsoOutput(6000);
      const notDefined = /ICH13003I|DOES NOT EXIST|NOT DEFINED|NOT FOUND/i.test(allText);

      // Parse permit entries: lines matching WORD (READ|UPDATE|ALTER|CONTROL|NONE) DIGITS
      const permits = [];
      for (const line of allText.split('\n')) {
        const m = line.trim().match(/^([A-Z0-9@#$]{1,8})\s+(READ|UPDATE|ALTER|CONTROL|NONE)\s+\d/i);
        if (m) permits.push({ id: m[1], access: m[2].toUpperCase() });
      }

      _permResults.push({ resource: target, exists: !notDefined, permits, raw: allText.trim(), ts: new Date().toISOString() });
      _renderPermResults();
      await new Promise(r => setTimeout(r, 300));
    } catch (err) {
      _permResults.push({ resource: target, exists: false, permits: [], raw: '', ts: new Date().toISOString() });
      _renderPermResults();
    }
  }

  _permRunning = false;
  document.getElementById('db2PermStartBtn').style.display = '';
  document.getElementById('db2PermStopBtn').style.display  = 'none';

  const found = _permResults.filter(r => r.exists).length;
  const publicHits = _permResults.filter(r => r.permits.some(p => p.id === 'PUBLIC')).length;
  let msg = `Done — ${found}/${_permResults.length} profiles exist`;
  if (publicHits) msg += ` | ${publicHits} have PUBLIC access`;
  _db2PermStatus(msg);
}

export function stopDb2Perm() {
  _permRunning = false;
  _screenCb    = null;
  _db2PermStatus('Stopped');
  document.getElementById('db2PermStartBtn').style.display = '';
  document.getElementById('db2PermStopBtn').style.display  = 'none';
}

function _renderPermResults() {
  const el = document.getElementById('db2PermResults');
  if (!el) return;
  if (!_permResults.length) { el.innerHTML = ''; return; }
  const esc = s => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;');
  const ACC_COLOR = { READ: '#3a9a6a', UPDATE: '#e0a060', ALTER: '#e06060', CONTROL: '#e06060', NONE: '#555' };

  el.innerHTML = _permResults.map(r => {
    if (!r.exists) {
      return `<div style="font-size:10px;color:#333;padding:3px 0;font-family:'IBM Plex Mono',monospace">`+
             `${esc(r.resource)} <span style="color:#2a2a2a">NOT DEFINED</span></div>`;
    }
    const permitBadges = r.permits.length
      ? r.permits.map(p => {
          const isPublic = p.id === 'PUBLIC';
          const bg = isPublic ? '#3a0808' : 'transparent';
          const border = isPublic ? '1px solid #8a2020' : '1px solid #2a2a2a';
          return `<span style="font-size:9px;padding:0 4px;border-radius:2px;background:${bg};border:${border};` +
                 `color:${ACC_COLOR[p.access] || '#aaa'};font-family:'IBM Plex Mono',monospace;white-space:nowrap">` +
                 `${esc(p.id)} ${esc(p.access)}</span>`;
        }).join(' ')
      : `<span style="font-size:9px;color:#444">no permits found</span>`;

    return `<div style="padding:3px 0;border-bottom:1px solid #111">` +
           `<div style="font-size:10px;color:#8acce8;font-family:'IBM Plex Mono',monospace;margin-bottom:2px">${esc(r.resource)}</div>` +
           `<div style="display:flex;flex-wrap:wrap;gap:3px">${permitBadges}</div>` +
           `</div>`;
  }).join('');
}

// ── Tool 4: Catalog Privilege & Hygiene Audit ──────────────────────────────
// DB2 has no RACF-style "SEARCH CLASS" equivalent for its own catalog grants
// — getting at SYSIBM.SYS* tables means running SQL. There's no TSO-foreground
// SQL session the way RACF commands have one, but DSNTEP2 (IBM's sample
// dynamic-SQL program) gets close: run it under DSN SYSTEM(ssid), and in the
// foreground its SYSIN/SYSPRINT default to the terminal — it reads ad hoc SQL
// typed at the terminal and echoes the result set back, same shape as every
// other tool in this file. A blank input line ends the DSNTEP2 session.
//
// Ported from iplxec-toolkit (2026-12-18) with its DSNTEP2 parsing fix
// already applied — see _parseDsntep2Rows below.

const _DSNTEP2_QUERIES = [
  {
    key: 'sys-authority',
    cols: ['GRANTEE', 'GRANTEETYPE', 'SYSADMAUTH', 'SYSCTRLAUTH', 'SYSOPRAUTH',
           'SDBADMAUTH', 'DATAACCESSAUTH', 'ACCESSCTRLAUTH', 'SQLADMAUTH', 'SECADMAUTH'],
    sql: `SELECT GRANTEE, GRANTEETYPE, SYSADMAUTH, SYSCTRLAUTH, SYSOPRAUTH, SDBADMAUTH, ` +
         `DATAACCESSAUTH, ACCESSCTRLAUTH, SQLADMAUTH, SECADMAUTH FROM SYSIBM.SYSUSERAUTH ` +
         `WHERE GRANTEE = 'PUBLIC' OR SYSADMAUTH IN ('G','Y') OR SYSCTRLAUTH IN ('G','Y') ` +
         `OR SYSOPRAUTH IN ('G','Y') OR SDBADMAUTH = 'Y' OR DATAACCESSAUTH = 'Y' ` +
         `OR ACCESSCTRLAUTH = 'Y' OR SQLADMAUTH IN ('G','Y') OR SECADMAUTH <> ' ';`,
  },
  {
    key: 'packadm',
    cols: ['GRANTEE', 'GRANTEETYPE', 'NAME'],
    sql: `SELECT GRANTEE, GRANTEETYPE, NAME FROM SYSIBM.SYSRESAUTH WHERE OBTYPE = 'C' ` +
         `AND QUALIFIER = 'PACKADM';`,
  },
  {
    key: 'db-authority',
    cols: ['GRANTEE', 'GRANTEETYPE', 'NAME', 'DBADMAUTH', 'DBCTRLAUTH', 'DBMAINTAUTH'],
    sql: `SELECT GRANTEE, GRANTEETYPE, NAME, DBADMAUTH, DBCTRLAUTH, DBMAINTAUTH ` +
         `FROM SYSIBM.SYSDBAUTH WHERE DBADMAUTH IN ('G','Y') OR DBCTRLAUTH IN ('G','Y') ` +
         `OR DBMAINTAUTH IN ('G','Y');`,
  },
  {
    key: 'audit-policies',
    cols: ['AUDITPOLICYNAME', 'CREATOR'],
    sql: `SELECT AUDITPOLICYNAME, CREATOR FROM SYSIBM.SYSAUDITPOLICIES;`,
  },
  {
    key: 'sample-db',
    cols: ['NAME', 'CREATOR'],
    sql: `SELECT NAME, CREATOR FROM SYSIBM.SYSDATABASE WHERE NAME LIKE 'DSN8%';`,
  },
  {
    // z/OS FTP's "SITE FILETYPE=SQL" support runs the query under plan
    // EZAFTPMQ. If EXECUTE on that plan is open to PUBLIC (IBM's install
    // default), any FTP logon can run arbitrary SELECTs against anything
    // their own ID can see, no JES, no SPUFI/DSNTEP2 session, no job in the
    // spool to find — a quiet way around the TSO/ISPF front door entirely.
    key: 'ftp-sql-plan',
    cols: ['GRANTEE', 'GRANTEETYPE'],
    sql: `SELECT GRANTEE, GRANTEETYPE FROM SYSIBM.SYSPLANAUTH ` +
         `WHERE PLANNAME = 'EZAFTPMQ' AND EXECUTEAUTH IN ('Y','G');`,
  },
];

let _catRunning = false;
let _catResults = [];   // { kind, risk, detail, ts }

function _db2CatStatus(msg) {
  const el = document.getElementById('db2CatStatus');
  if (el) el.textContent = msg;
}

// Pull data rows out of one DSNTEP2 query's raw terminal output.
//
// Confirmed live (2026-12-18, iplxec-toolkit) that whitespace-splitting
// against the first line matching all expected column names doesn't work:
// DSNTEP2 echoes the submitted SQL back first, under "***INPUT STATEMENT:",
// before printing the real result, and any query whose SELECT list words
// also appear in its own WHERE clause (e.g. packadm's "GRANTEE, GRANTEETYPE,
// NAME ... WHERE OBTYPE = 'C' AND QUALIFIER = 'PACKADM'") gets its echoed SQL
// mistaken for the header, producing garbage rows built from fragments of
// the SQL text itself (a literal 'C' or 'PACKADM'; as RACF IDs).
//
// The real report format — confirmed against three separate live listings
// in the same source, not just this one tool run — is a pipe-delimited,
// ruler-bordered table: a "+---+---+" ruler, a "| COL | COL |" header line,
// another ruler, then "| val | val |" data rows (each led by a row number
// like "1_" before the first pipe), then a closing ruler. Anchoring on the
// ruler lines means the SQL echo, which never contains a real "+---+" line
// on its own, can't be mistaken for the table.
function _parseDsntep2Rows(raw, cols) {
  const lines = raw.split('\n').map(l => l.trim());
  const rulerRe = /^\+[-+]+\+$/;
  const splitRow = line => line.split('|').slice(1, -1).map(s => s.trim());

  let rulerCount = 0, headerLine = -1;
  for (let i = 0; i < lines.length; i++) {
    if (rulerRe.test(lines[i])) {
      rulerCount++;
      if (rulerCount === 2) { headerLine = i - 1; break; }
    }
  }
  if (headerLine === -1) return [];

  const header = splitRow(lines[headerLine]);
  const rows = [];
  for (let i = headerLine + 2; i < lines.length; i++) {   // skip header + its closing ruler
    const line = lines[i];
    if (!line) continue;
    if (rulerRe.test(line)) break;                        // table's closing ruler
    if (/DSNT400I|DSNE610I|SQLCODE/i.test(line)) break;
    if (!line.includes('|')) continue;
    const parts = splitRow(line);
    if (parts.length !== header.length) continue;
    const row = {};
    header.forEach((c, idx) => { row[c] = parts[idx]; });
    rows.push(row);
  }
  return rows;
}

async function _runDsntep2Session(ssid, lib, queries, isRunningFn = () => true) {
  _fillInput(`DSN SYSTEM(${ssid})`);
  await new Promise(r => setTimeout(r, 120));
  _pressEnter();
  await _waitScreen(8000).catch(() => {});

  // Accept either shape: a bare HLQ with no dot (IBM's typical convention),
  // which gets ".RUNLIB.LOAD" appended same as before, or a complete dataset
  // name (already has a dot), used exactly as typed — confirmed live
  // (2026-12-18) that not every shop's run-library follows the HLQ.RUNLIB.LOAD
  // pattern (this one's is SYSDB2.DSN8.SSPGM, three qualifiers of its own).
  const libDsn = lib.includes('.') ? lib : `${lib}.RUNLIB.LOAD`;
  _fillInput(`RUN PROGRAM(DSNTEP2) PLAN(DSNTEP71) LIB('${libDsn}')`);
  await new Promise(r => setTimeout(r, 120));
  _pressEnter();
  await new Promise(r => setTimeout(r, 400));

  const outputs = {};
  for (const q of queries) {
    if (!isRunningFn()) break;
    _fillInput(q.sql);
    await new Promise(r => setTimeout(r, 120));
    _pressEnter();
    outputs[q.key] = await _collectTsoOutput(8000);
    await new Promise(r => setTimeout(r, 200));
  }

  // Null line ends DSNTEP2's SQL input loop; END leaves the DSN subcommand
  // session back to a plain TSO READY prompt.
  _fillInput('');
  await new Promise(r => setTimeout(r, 120));
  _pressEnter();
  await _collectTsoOutput(6000);

  _fillInput('END');
  await new Promise(r => setTimeout(r, 120));
  _pressEnter();
  await _waitScreen(4000).catch(() => {});

  return outputs;
}

const _PRIV_AUTH_COLS = ['SYSADMAUTH', 'SYSCTRLAUTH', 'SYSOPRAUTH', 'SDBADMAUTH',
  'DATAACCESSAUTH', 'ACCESSCTRLAUTH', 'SQLADMAUTH'];

export async function startDb2CatalogAudit() {
  if (_catRunning) return;

  if (!_isReady(state.liveScreenText || '')) {
    _db2CatStatus('Navigate to a TSO READY prompt first');
    return;
  }

  const ssid = ((document.getElementById('db2CatSsid') || {}).value || '').trim().toUpperCase();
  const lib  = ((document.getElementById('db2CatHlq')  || {}).value || '').trim().toUpperCase();
  if (!ssid) { _db2CatStatus('Enter the DB2 subsystem ID'); return; }
  if (!lib)  { _db2CatStatus('Enter the DSNTEP2 run-library: an HLQ like DSN910, or a full dataset name'); return; }

  const approvedRaw = ((document.getElementById('db2CatApproved') || {}).value || '');
  const approved = new Set(
    approvedRaw.split('\n').map(s => s.trim().toUpperCase()).filter(s => s && !s.startsWith('#'))
  );

  _catRunning = true;
  _catResults = [];
  _renderCatResults();
  document.getElementById('db2CatStartBtn').style.display = 'none';
  document.getElementById('db2CatStopBtn').style.display  = '';
  _db2CatStatus(`Running catalog queries via DSNTEP2 against ${ssid}...`);

  try {
    const out = await _runDsntep2Session(ssid, lib, _DSNTEP2_QUERIES, () => _catRunning);
    const ts = new Date().toISOString();

    const sysRows = _parseDsntep2Rows(out['sys-authority'], _DSNTEP2_QUERIES[0].cols);
    for (const row of sysRows) {
      const heldAuths = _PRIV_AUTH_COLS.filter(c => row[c] === 'Y' || row[c] === 'G');
      if (row.GRANTEE === 'PUBLIC' && heldAuths.length) {
        _catResults.push({ kind: 'sys-authority', risk: 'CRITICAL',
          detail: `PUBLIC holds system authority: ${heldAuths.join(', ')}`, ts });
      } else if (heldAuths.length && !approved.has(row.GRANTEE)) {
        _catResults.push({ kind: 'sys-authority', risk: 'HIGH',
          detail: `${row.GRANTEE} holds ${heldAuths.join(', ')} and is not on the approved-ID list`, ts });
      }
      if (row.SECADMAUTH && row.SECADMAUTH !== ' ' && row.SECADMAUTH !== '') {
        _catResults.push({ kind: 'secadm', risk: approved.has(row.GRANTEE) ? 'OK' : 'HIGH',
          detail: `${row.GRANTEE} holds SECADM authority${approved.has(row.GRANTEE) ? ' (on approved list)' : ' — not on the approved-ID list'}`, ts });
      }
    }

    const packadmRows = _parseDsntep2Rows(out['packadm'], _DSNTEP2_QUERIES[1].cols);
    for (const row of packadmRows) {
      _catResults.push({ kind: 'packadm',
        risk: row.GRANTEE === 'PUBLIC' ? 'CRITICAL' : (approved.has(row.GRANTEE) ? 'OK' : 'HIGH'),
        detail: `${row.GRANTEE} holds PACKADM on collection ${row.NAME}`, ts });
    }

    const dbRows = _parseDsntep2Rows(out['db-authority'], _DSNTEP2_QUERIES[2].cols);
    for (const row of dbRows) {
      const heldAuths = ['DBADMAUTH', 'DBCTRLAUTH', 'DBMAINTAUTH'].filter(c => row[c] === 'Y' || row[c] === 'G');
      if (!heldAuths.length) continue;
      _catResults.push({ kind: 'db-authority',
        risk: row.GRANTEE === 'PUBLIC' ? 'CRITICAL' : (approved.has(row.GRANTEE) ? 'OK' : 'HIGH'),
        detail: `${row.GRANTEE} holds ${heldAuths.join(', ')} on database ${row.NAME}`, ts });
    }

    const auditRows = _parseDsntep2Rows(out['audit-policies'], _DSNTEP2_QUERIES[3].cols);
    if (!auditRows.length) {
      _catResults.push({ kind: 'audit-policy', risk: 'HIGH', detail: 'No SYSIBM.SYSAUDITPOLICIES rows found — no audit policy is defined for this subsystem', ts });
    } else {
      for (const row of auditRows)
        _catResults.push({ kind: 'audit-policy', risk: 'OK', detail: `Audit policy defined: ${row.AUDITPOLICYNAME} (creator ${row.CREATOR})`, ts });
    }

    const sampleRows = _parseDsntep2Rows(out['sample-db'], _DSNTEP2_QUERIES[4].cols);
    for (const row of sampleRows)
      _catResults.push({ kind: 'sample-db', risk: 'HIGH', detail: `IBM sample database still present: ${row.NAME} (creator ${row.CREATOR})`, ts });

    const ftpSqlRows = _parseDsntep2Rows(out['ftp-sql-plan'], _DSNTEP2_QUERIES[5].cols);
    if (!ftpSqlRows.length) {
      _catResults.push({ kind: 'ftp-sql-plan', risk: 'OK', detail: 'No EXECUTE grant found on plan EZAFTPMQ — FTP SQL (SITE FILETYPE=SQL) support looks disabled or properly restricted', ts });
    } else {
      for (const row of ftpSqlRows) {
        _catResults.push({ kind: 'ftp-sql-plan',
          risk: row.GRANTEE === 'PUBLIC' ? 'CRITICAL' : (approved.has(row.GRANTEE) ? 'OK' : 'HIGH'),
          detail: `${row.GRANTEE} can EXECUTE plan EZAFTPMQ — can run SQL SELECTs via FTP's SITE FILETYPE=SQL, bypassing TSO/SPUFI and leaving no job in the spool`, ts });
      }
    }

    _renderCatResults();
    const critical = _catResults.filter(r => r.risk === 'CRITICAL').length;
    _db2CatStatus(`Done — ${_catResults.length} finding(s), ${critical} critical`);
  } catch (err) {
    _db2CatStatus('Error: ' + err.message);
  }

  _catRunning = false;
  document.getElementById('db2CatStartBtn').style.display = '';
  document.getElementById('db2CatStopBtn').style.display  = 'none';
}

export function stopDb2CatalogAudit() {
  _catRunning = false;
  _screenCb    = null;
  _db2CatStatus('Stopped');
  document.getElementById('db2CatStartBtn').style.display = '';
  document.getElementById('db2CatStopBtn').style.display  = 'none';
}

const _CAT_RISK_C = { CRITICAL: '#e06060', HIGH: '#e0a060', OK: '#3a9a6a' };

function _renderCatResults() {
  const el = document.getElementById('db2CatResults');
  if (!el) return;
  if (!_catResults.length) { el.innerHTML = ''; return; }
  const esc = s => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;');
  el.innerHTML = _catResults.map(r =>
    `<div style="padding:3px 0;border-bottom:1px solid #111;font-size:9px;font-family:'IBM Plex Mono',monospace">` +
    `<div style="display:flex;align-items:baseline;gap:6px">` +
    `<span style="color:${_CAT_RISK_C[r.risk] || '#aaa'};font-weight:700;min-width:60px">${esc(r.risk)}</span>` +
    `<span style="color:#8acce8;min-width:90px">${esc(r.kind)}</span>` +
    `</div>` +
    `<div style="color:#888;padding-left:66px">${esc(r.detail)}</div>` +
    `</div>`
  ).join('');
}

// ── Tool 5: RACF-DB2 Reconciliation Scan ───────────────────────────────────
// Two independent checks, because a shop can enforce catalog security either
// through DB2-internal GRANTs or through RACF (or, in a half-migrated setup,
// neither consistently):
//   Part A — PUBLIC access to the ~35 CIS-section-2.2 catalog table groups,
//            checked both ways (SYSTABAUTH, then the matching MDSNTB profiles).
//   Part B — DB2 catalog authority (SYSUSERAUTH/SYSPLANAUTH) held by a RACF ID
//            that's since been revoked or deleted outright — an orphaned
//            grant nobody cleaned up — plus any grantee that itself holds
//            CLASS AUTHORIZATIONS=USER, the attribute that lets someone
//            recreate a deleted ID's name and inherit its leftover grant.
//
// NOT independently verified against a live system — same caveat as Tool 4
// for the DSNTEP2 output. The "deleted ID" match (ICH30001I UNABLE TO
// LOCATE USER) is RACF's actual LISTUSER message for a nonexistent entry,
// but the REVOKED and CLASS AUTHORIZATIONS=USER matches are still loose
// substring matches on the ATTRIBUTES=/CLASS AUTHORIZATIONS= lines, since
// this author doesn't have confident recall of the exact field layout.
// Confirm all three against a real session before trusting a clean result.

const _CIS22_TABLES = [
  'LOCATIONS', 'IPNAMES', 'IPLIST', 'LUNAMES', 'LULIST', 'LUMODES', 'MODESELECT', 'USERNAMES',
  'SYSCONTEXT', 'SYSCONTEXTAUTHIDS', 'SYSCTXTTRUSTATTRS',
  'SYSDYNQRY', 'SYSDYNQRYDEP', 'SYSDYNQRY_TXTL',
  'SYSAUDITPOLICIES', 'SYSCOLAUTH', 'SYSCOLUMNS', 'SYSCONTROLS', 'SYSDATABASE', 'SYSDBAUTH',
  'SYSINDEXES', 'SYSOBJROLEDEP', 'SYSPACKAUTH', 'SYSPARMS', 'SYSPLAN', 'SYSPLANAUTH', 'SYSQUERY',
  'SYSRESAUTH', 'SYSROLES', 'SYSROUTINEAUTH', 'SYSROUTINES', 'SYSROUTINESTEXT', 'SYSSCHEMAAUTH',
  'SYSSEQUENCEAUTH', 'SYSSEQUENCES', 'SYSSTMT', 'SYSSTOGROUP', 'SYSTABAUTH', 'SYSTABLES',
  'SYSTABLESPACE', 'SYSTRIGGERS', 'SYSUSERAUTH', 'SYSVARIABLEAUTH', 'SYSVIEWS',
];

const _RECON_SQL = [
  {
    key: 'cis22-public',
    cols: ['GRANTEE', 'TCREATOR', 'TTNAME'],
    sql: `SELECT GRANTEE, TCREATOR, TTNAME FROM SYSIBM.SYSTABAUTH WHERE TCREATOR = 'SYSIBM' ` +
         `AND GRANTEE = 'PUBLIC' AND (TTNAME IN (${_CIS22_TABLES.map(t => `'${t}'`).join(',')}) ` +
         `OR TTNAME LIKE 'SYSPACK%' OR TTNAME LIKE 'SYSVARIABLES%');`,
  },
  {
    key: 'db2-grantees',
    cols: ['GRANTEE', 'GRANTEETYPE'],
    sql: `SELECT DISTINCT GRANTEE, GRANTEETYPE FROM SYSIBM.SYSUSERAUTH UNION ` +
         `SELECT DISTINCT GRANTEE, GRANTEETYPE FROM SYSIBM.SYSPLANAUTH WHERE GRANTEE <> 'PUBLIC';`,
  },
];

let _reconRunning = false;
let _reconResults = [];   // { kind, risk, detail, ts }

function _db2ReconStatus(msg) {
  const el = document.getElementById('db2ReconStatus');
  if (el) el.textContent = msg;
}

export async function startDb2Reconciliation() {
  if (_reconRunning) return;

  if (!_isReady(state.liveScreenText || '')) {
    _db2ReconStatus('Navigate to a TSO READY prompt first');
    return;
  }

  const ssid = ((document.getElementById('db2ReconSsid') || {}).value || '').trim().toUpperCase();
  const lib  = ((document.getElementById('db2ReconHlq')  || {}).value || '').trim().toUpperCase();
  if (!ssid) { _db2ReconStatus('Enter the DB2 subsystem ID'); return; }
  if (!lib)  { _db2ReconStatus('Enter the DSNTEP2 run-library: an HLQ like DSN910, or a full dataset name'); return; }

  _reconRunning = true;
  _reconResults = [];
  _renderReconResults();
  document.getElementById('db2ReconStartBtn').style.display = 'none';
  document.getElementById('db2ReconStopBtn').style.display  = '';
  _db2ReconStatus('Part A — checking PUBLIC catalog access via DSNTEP2...');

  try {
    const out = await _runDsntep2Session(ssid, lib, _RECON_SQL, () => _reconRunning);
    const ts = new Date().toISOString();

    // ── Part A1: DB2-internal PUBLIC grants on the CIS 2.2 table groups ──
    const publicRows = _parseDsntep2Rows(out['cis22-public'], _RECON_SQL[0].cols);
    for (const row of publicRows)
      _reconResults.push({ kind: 'cis22-sql', risk: 'CRITICAL',
        detail: `PUBLIC has SYSTABAUTH access to SYSIBM.${row.TTNAME}`, ts });

    // ── Part A2: RACF MDSNTB profiles over the same table set ──
    if (_reconRunning) {
      _db2ReconStatus('Part A — checking RACF MDSNTB profiles...');
      _fillInput('SEARCH CLASS(MDSNTB)');
      await new Promise(r => setTimeout(r, 120));
      _pressEnter();
      const searchOut = await _collectTsoOutput(6000);

      // Same three real-world fixes as Tool 2's SEARCH CLASS parsing (see the
      // comment there): allow % * _ in the name, strip RACF's trailing " (G)"
      // generic-profile marker (stripped here, not kept, since this profile
      // name gets used directly in the RLIST MDSNTB command below), and don't
      // bare-match "DSN" as a message-ID prefix since real profile names here
      // routinely start with it too.
      const profiles = [];
      for (const raw of searchOut.split('\n')) {
        const line = raw.trim();
        if (!line || /^(READY|IKJ|ICH|IRR|\*\*\*|IEF|DSN[A-Z]\d{3,5}[A-Z]\b|NO PROFILES|NO ENTRIES|SEARCH FOUND)/.test(line)) continue;
        const m = line.match(/^([A-Z0-9@#$%*_][A-Z0-9@#$%*_.]{0,50})(?:\s+\(G\))?$/);
        if (m) profiles.push(m[1]);
      }
      const cis22Profiles = profiles.filter(p => _CIS22_TABLES.some(t => p.includes(t)) || p.includes('SYSPACK') || p.includes('SYSVARIABLES'));

      for (const profile of cis22Profiles) {
        if (!_reconRunning) break;
        _fillInput(`RLIST MDSNTB ${profile} ALL`);
        await new Promise(r => setTimeout(r, 120));
        _pressEnter();
        const rlistOut = await _collectTsoOutput(6000);

        const uaccM = rlistOut.match(/UNIVERSAL ACCESS\s*\n?\s*-+\s*\n?\s*(\S+)/i) || rlistOut.match(/UACC\s*=\s*(\S+)/i);
        const uacc = uaccM ? uaccM[1].toUpperCase() : null;
        if (uacc && uacc !== 'NONE')
          _reconResults.push({ kind: 'cis22-racf', risk: 'CRITICAL',
            detail: `MDSNTB profile ${profile} has UACC(${uacc})`, ts });
        if (/ID\(\s*\*\s*\)/.test(rlistOut))
          _reconResults.push({ kind: 'cis22-racf', risk: 'HIGH',
            detail: `MDSNTB profile ${profile} permits ID(*)`, ts });
        await new Promise(r => setTimeout(r, 200));
      }
    }

    // ── Part B: DB2 catalog authority held by a revoked RACF ID ──
    if (_reconRunning) {
      _db2ReconStatus('Part B — cross-checking DB2 grantees against RACF REVOKE status...');
      const grantees = _parseDsntep2Rows(out['db2-grantees'], _RECON_SQL[1].cols)
        .map(r => r.GRANTEE).filter(g => g && g !== 'PUBLIC');
      const seen = new Set();

      for (const id of grantees) {
        if (!_reconRunning) break;
        if (seen.has(id)) continue;
        seen.add(id);

        _fillInput(`LISTUSER ${id}`);
        await new Promise(r => setTimeout(r, 120));
        _pressEnter();
        const luOut = await _collectTsoOutput(6000);

        // RACF's real "no such user" message is ICH30001I UNABLE TO LOCATE
        // USER ENTRY — a grantee that trips this has either been deleted
        // outright (DB2 keeps the catalog grant regardless of what RACF
        // knows) or was never an individual user at all (a DB2 role or RACF
        // group name sharing the grantee namespace). Flag it either way
        // rather than silently assuming it's harmless and skipping it — the
        // deleted-user case is the more dangerous of the two, and it's
        // exactly the "orphaned SYSADM" scenario this tool exists to catch.
        if (/ICH30001I|UNABLE TO LOCATE/i.test(luOut)) {
          _reconResults.push({ kind: 'orphaned-authority', risk: 'CRITICAL',
            detail: `${id} holds DB2 catalog authority (SYSUSERAUTH/SYSPLANAUTH) but RACF has no record of this ID (ICH30001I) — likely a deleted user whose DB2 grant was never revoked first, though it could also be a DB2 role or RACF group name; confirm before treating as a stale individual ID`, ts });
        } else if (/ATTRIBUTES[^\n]*REVOKE/i.test(luOut)) {
          _reconResults.push({ kind: 'orphaned-authority', risk: 'CRITICAL',
            detail: `${id} holds DB2 catalog authority (SYSUSERAUTH/SYSPLANAUTH) but is REVOKED in RACF`, ts });
        }
        if (/CLASS AUTHORIZATIONS[^\n]*\bUSER\b/i.test(luOut)) {
          _reconResults.push({ kind: 'clauth-user', risk: 'HIGH',
            detail: `${id} holds CLASS AUTHORIZATIONS=USER — combined with JOIN authority in any group, this ID can define a new user and inherit an orphaned DB2 grant under a reused name`, ts });
        }
        await new Promise(r => setTimeout(r, 250));
      }
    }

    _renderReconResults();
    const critical = _reconResults.filter(r => r.risk === 'CRITICAL').length;
    _db2ReconStatus(`Done — ${_reconResults.length} finding(s), ${critical} critical`);
  } catch (err) {
    _db2ReconStatus('Error: ' + err.message);
  }

  _reconRunning = false;
  document.getElementById('db2ReconStartBtn').style.display = '';
  document.getElementById('db2ReconStopBtn').style.display  = 'none';
}

export function stopDb2Reconciliation() {
  _reconRunning = false;
  _screenCb     = null;
  _db2ReconStatus('Stopped');
  document.getElementById('db2ReconStartBtn').style.display = '';
  document.getElementById('db2ReconStopBtn').style.display  = 'none';
}

const _RECON_RISK_C = { CRITICAL: '#e06060', HIGH: '#e0a060', OK: '#3a9a6a' };

function _renderReconResults() {
  const el = document.getElementById('db2ReconResults');
  if (!el) return;
  if (!_reconResults.length) { el.innerHTML = ''; return; }
  const esc = s => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;');
  el.innerHTML = _reconResults.map(r =>
    `<div style="padding:3px 0;border-bottom:1px solid #111;font-size:9px;font-family:'IBM Plex Mono',monospace">` +
    `<div style="display:flex;align-items:baseline;gap:6px">` +
    `<span style="color:${_RECON_RISK_C[r.risk] || '#aaa'};font-weight:700;min-width:60px">${esc(r.risk)}</span>` +
    `<span style="color:#8acce8;min-width:100px">${esc(r.kind)}</span>` +
    `</div>` +
    `<div style="color:#888;padding-left:66px">${esc(r.detail)}</div>` +
    `</div>`
  ).join('');
}

// ── CSV export (all five tools) ────────────────────────────────────────────
function _buildDb2Rows() {
  const rows = [['tool', 'key', 'status', 'detail', 'timestamp']];
  for (const r of _scanResults) {
    const ddfNote = r.ddf
      ? ` | DDF: ${r.ddf.location || '?'} SECPORT=${r.ddf.secport ?? '?'}${r.ddf.risk === 'HIGH' ? ' (no AT-TLS secure port)' : ''}`
      : '';
    rows.push(['subsystem-scan', r.subsystem, r.status, (r.version || '') + ddfNote, r.ts]);
  }
  for (const r of _authResults)
    rows.push(['racf-auth-scan', r.profile, r.cls, '', r.ts]);
  for (const r of _permResults)
    rows.push(['perm-probe', r.resource, r.exists ? 'EXISTS' : 'NOT_DEFINED',
      r.permits.map(p => `${p.id}:${p.access}`).join(';'), r.ts]);
  for (const r of _catResults)
    rows.push(['catalog-audit', r.kind, r.risk, r.detail, r.ts]);
  for (const r of _reconResults)
    rows.push(['racf-db2-reconciliation', r.kind, r.risk, r.detail, r.ts]);
  return rows;
}

export function db2ExportCsv() {
  const rows = _buildDb2Rows();
  if (rows.length === 1) return;
  const csv  = rows.map(r => r.map(v => `"${String(v).replace(/"/g, '""')}"`).join(',')).join('\n');
  const name = `db2-scan-${new Date().toISOString().slice(0, 19).replace(/:/g, '-')}.csv`;
  saveAs(new Blob([csv], { type: 'text/csv' }), name);
}

export function db2ExportJson() {
  const rows = _buildDb2Rows();
  if (rows.length === 1) return;
  const ts = new Date().toISOString().slice(0, 19).replace(/:/g, '-');
  exportFindingsJson('db2-scan', rows, `db2-scan-${ts}.json`);
}

Object.assign(window, {
  db2OnScreen, db2LoadDefaults, startDb2Scan, stopDb2Scan,
  startDb2AuthScan, stopDb2Auth,
  startDb2PermProbe, stopDb2Perm,
  startDb2CatalogAudit, stopDb2CatalogAudit,
  startDb2Reconciliation, stopDb2Reconciliation,
  db2ExportCsv, db2ExportJson,
});

// ── Screen utilities ───────────────────────────────────────────────

function screenToLines(screenData) {
  return (screenData.rows || []).map(row =>
    (Array.isArray(row) ? row : [])
      .map(c => c.char && c.char !== '\x00' ? c.char : ' ')
      .join('')
  );
}

function screenToLinesMasked(screenData) {
  return (screenData.rows || []).map(row =>
    (Array.isArray(row) ? row : [])
      .map(c => (c.nondisplay && c.char && c.char !== ' ') ? '#' : (c.char && c.char !== '\x00' ? c.char : ' '))
      .join('')
  );
}

function detectScreenState(screenLines) {
  const text = screenLines.join('\n');
  if (text.includes('FILELIST'))                                                      return 'zvm-filelist';
  if (text.includes('z/VM CMS') || (text.includes('CMS') && text.includes('Ready;'))) return 'zvm-cms';
  if (text.includes('z/VM CP')  || (text.includes('CP')  && text.includes('Ready;'))) return 'zvm-cp';
  if (text.includes('Enter LOGON') || text.includes('CP Logon'))                     return 'zvm-logon';
  if (text.includes('RUNNING') && !text.includes('ISPF'))                            return 'zvm-cp';
  if (text.includes('Data Set List Utility') || text.includes('RFE DSLIST') || text.includes('DSLIST')) return 'ispf34';
  if (text.includes('ISPF Primary Option Menu'))                                      return 'ispf-menu';
  if (text.includes('TSO/E LOGON'))                                                   return 'tso-logon';
  if (text.includes('READY') || text.includes('***'))                                 return 'tso-ready';
  return 'unknown';
}

// ── Screen parsers ─────────────────────────────────────────────────

function parseIspf34Screen(lines) {
  const datasets = [];
  let inList = false;

  for (const line of lines) {
    if (line.includes('ISPF  Data Set List') || line.includes('Data Set List Utility')
        || line.includes('RFE DSLIST') || line.includes('DSLIST')) {
      inList = true; continue;
    }
    if (!inList) continue;
    if (line.includes('**END**')) break;
    if (line.match(/^\s*(Name|Command|Dsname|Volume|Row|Scroll|F1=|S\s+DATA-SET)/i)) continue;
    if (line.trim() === '') continue;

    const stdMatch = line.match(/^\s{1,2}([A-Z$#@][A-Z0-9$#@.]{1,43})\s+(\d+)\s+\d+\s+(\d+)\s+\d+\s+(\w+)\s+(\w+)\s+(\d+)/);
    if (stdMatch) {
      datasets.push({ name: stdMatch[1].trim(), tracks: parseInt(stdMatch[2]), used: parseInt(stdMatch[3]), dsorg: stdMatch[4].trim(), recfm: stdMatch[5].trim(), lrecl: parseInt(stdMatch[6]) });
      continue;
    }

    const rfeMatch = line.match(/^\s*'\s+([A-Z$#@][A-Z0-9$#@.]{1,43})\s+(\w+)\s+(\d+)\s+(\d+)\s+(\w+)\s+(\w+)\s+(\d+)\s+(\d+)\s*(\d*)/);
    if (rfeMatch) {
      datasets.push({ name: rfeMatch[1].trim(), volume: rfeMatch[2].trim(), tracks: parseInt(rfeMatch[3]), used: parseInt(rfeMatch[4]), dsorg: rfeMatch[5].trim(), recfm: rfeMatch[6].trim(), lrecl: parseInt(rfeMatch[9]) || 0 });
    }
  }
  return datasets;
}

function parseFilelistScreen(lines) {
  const datasets = [];
  let inList = false;

  for (const line of lines) {
    if (line.includes('FILELIST')) { inList = true; continue; }
    if (!inList) continue;
    if (line.match(/Cmd\s+Filename|^[─\s]*$|PF\d|RUNNING|^\s{0,2}\w+=/)) continue;
    if (line.trim() === '') continue;

    const match = line.match(/^\s{2,8}([A-Z0-9$#@_\-]{1,8})\s+([A-Z0-9$#@_\-]{1,8})\s+([A-Z]\d)\s+([VF])\s+(\d+)\s+(\d+)/);
    if (match) {
      datasets.push({ name: match[1].trim() + ' ' + match[2].trim(), filemode: match[3].trim(), format: match[4].trim(), lrecl: parseInt(match[5]), records: parseInt(match[6]), dsorg: 'CMS', recfm: match[4].trim() });
    }
  }
  return datasets;
}

// ── Factory ────────────────────────────────────────────────────────

function createHandlers({ logger, send, Ebcdic }) {

  function handleXferQueueUpload(msg, ws, wsId, session) {
    const { data, filename, mode, lrecl, recfm, asciiMode } = msg;
    try {
      let buf = Buffer.from(data, 'base64');
      // Fixed-format (RECFM=F/FB) datasets have no delimiters between
      // records — the host slices the incoming byte stream into consecutive
      // LRECL-sized chunks positionally. EBCDIC-encoding raw text with its
      // embedded newlines still in it, then shipping it in arbitrary
      // wire-chunk sizes unrelated to LRECL, left every record boundary
      // drifting out of alignment with the source file's actual lines (the
      // merged-job-card bug). Only reformat for F/FB (or when RECFM wasn't
      // specified, the common case for plain text/JCL uploads) — V/VB/U
      // datasets use real variable-length records this simple fixed-width
      // scheme can't represent, so leave those as plain line-converted text
      // rather than force a transform that would corrupt them differently.
      const fmt = (recfm || '').toUpperCase().trim();
      // FBA/FBS/FBM/FA/FM etc. are all still fixed-length, just with extra
      // ANSI-carriage-control or machine-control flags tacked on — any
      // format starting with F needs the same positional-record padding.
      const isFixed = fmt === '' || fmt.startsWith('F');
      if ((mode || 'TEXT') === 'TEXT') {
        // Normalize CRLF/CR either way — a Windows-authored source file
        // shouldn't leave stray 0x0D bytes sitting inside EBCDIC records
        // whether or not this upload goes through the fixed-width path.
        const text = buf.toString('utf8').replace(/\r\n?/g, '\n');
        if (isFixed) {
          // Client-supplied; clamp to z/OS's real LRECL range so a bogus or
          // hostile value (e.g. lrecl: 100000000) can't force a huge
          // padEnd() allocation per line and exhaust the bridge's heap.
          const width = Math.min(Math.max(1, parseInt(lrecl, 10) || 80), 32760);
          if (text === '') {
            buf = Buffer.alloc(0);
          } else {
            const lines = text.endsWith('\n') ? text.slice(0, -1).split('\n') : text.split('\n');
            const fixed = lines.map(l => l.slice(0, width).padEnd(width, ' ')).join('');
            // Confirmed live (2026-12-14) via the mirror-image GET bug
            // (session.js's _indFileClose fix): IND$FILE's ASCII mode means
            // the HOST does the EBCDIC<->ASCII translation at the wire
            // boundary in both directions, not the client. Pre-encoding to
            // EBCDIC here when ASCII mode was requested means the host's
            // own translation pass runs a second time on already-EBCDIC
            // bytes, producing the same deterministic repeating-garbage
            // class confirmed for downloads, applied in reverse. Only
            // EBCDIC-encode for a non-ASCII transfer (z/VM CMS PUT, which
            // never uses the ASCII keyword and still expects real EBCDIC
            // bytes on the wire).
            buf = asciiMode ? Buffer.from(fixed, 'ascii') : Buffer.from(Ebcdic.fromAscii(fixed));
          }
        } else {
          buf = asciiMode ? Buffer.from(text, 'ascii') : Buffer.from(Ebcdic.fromAscii(text));
        }
      }
      session.indFileQueueUpload(buf);
      send(ws, { type: 'xfer.queued', message: `${filename || 'file'} queued (${buf.length} bytes) — type the IND$FILE command now` });
      logger.info(`[ws:${wsId}] xfer.queue-upload: ${buf.length} bytes queued for IND$FILE PUT`);
    } catch (err) {
      logger.error(`[ws:${wsId}] xfer.queue-upload error: ${err.message}`);
      send(ws, { type: 'xfer.error', message: err.message });
    }
  }

  function handleXferDownload(msg, ws, wsId, session) {
    const saveAs = msg.saveAs || msg.dataset?.split('.').pop().toLowerCase() + '.txt' || 'transfer.txt';
    session._indFileSaveAs = saveAs;
    // msg.dataset is actually the full typed GET command text (e.g. "IND$FILE
    // GET 'X.Y' ASCII CRLF") — confirmed live (2026-12-14): when it says
    // ASCII, the host does its own EBCDIC translation and CRLF insertion
    // before sending, so session._indFileClose must not translate again.
    session._indFileAsciiMode = /\bASCII\b/i.test(msg.dataset || '');
    logger.info(`[ws:${wsId}] xfer.download: saveAs=${saveAs} asciiMode=${session._indFileAsciiMode} — waiting for IND$FILE WSF exchange`);
  }

  function ensureCmsReady(session, ws, wsId) {
    return new Promise((resolve, reject) => {
      if (!session.lastScreen || !session.lastScreen.rows) {
        return reject(new Error('No screen data — connect to an LPAR first'));
      }
      const lines = screenToLines(session.lastScreen);
      const state = detectScreenState(lines);
      logger.info(`[ws:${wsId}] ensureCmsReady: screen state is ${state}`);

      if (state === 'zvm-cms') return resolve();
      if (state === 'zvm-logon') return reject(new Error('Not logged on — please log on first'));

      if (state === 'zvm-cp') {
        logger.info(`[ws:${wsId}] ensureCmsReady: at CP, sending IPL CMS`);
        send(ws, { type: 'xfer.status', message: 'At CP prompt — sending IPL CMS…' });
        session.sendAid('ENTER', [{ addr: session.cursorAddr || 0, value: 'IPL CMS' }]);
        const deadline = Date.now() + 15000;
        const poll = setInterval(() => {
          if (!session.lastScreen) return;
          const s = detectScreenState(screenToLines(session.lastScreen));
          if (s === 'zvm-cms') { clearInterval(poll); resolve(); }
          else if (Date.now() > deadline) { clearInterval(poll); reject(new Error('Timed out waiting for CMS Ready after IPL CMS')); }
        }, 500);
        return;
      }

      if (state === 'zvm-filelist') {
        logger.info(`[ws:${wsId}] ensureCmsReady: in FILELIST, sending PF3`);
        send(ws, { type: 'xfer.status', message: 'In FILELIST — exiting to CMS Ready…' });
        session.sendAid('PF3', []);
        const deadline = Date.now() + 8000;
        const poll = setInterval(() => {
          if (!session.lastScreen) return;
          const s = detectScreenState(screenToLines(session.lastScreen));
          if (s === 'zvm-cms') { clearInterval(poll); resolve(); }
          else if (Date.now() > deadline) { clearInterval(poll); reject(new Error('Timed out waiting for CMS Ready after PF3')); }
        }, 500);
        return;
      }

      resolve(); // unknown state — proceed anyway
    });
  }

  async function handleXferTsoUpload(msg, ws, wsId, session) {
    const { dataset, data, lrecl: msgLrecl } = msg;
    const lrecl = msgLrecl || 80;
    logger.info(`[ws:${wsId}] xfer.tso-upload → ${dataset}`);

    const fileLines = Buffer.from(data, 'base64').toString('utf8').replace(/\r\n/g, '\n').split('\n');
    if (fileLines.length && fileLines[fileLines.length - 1] === '') fileLines.pop();
    logger.info(`[ws:${wsId}] xfer.tso-upload: ${fileLines.length} lines, lrecl=${lrecl}`);

    const bare = dataset.replace(/^'|'$/g, '').trim().toUpperCase();
    const resolvedDataset = bare.includes('.') ? bare : `MVSCE01.${bare}`;
    const editCmd = `EDIT '${resolvedDataset}' DATA`;

    let lastScreenSnapshot = '';

    const typeCmd = (text) => {
      lastScreenSnapshot = session.lastScreen ? screenToLines(session.lastScreen).join('\n') : '';
      const fields = (session.lastScreen && session.lastScreen.fields) || [];
      const inputs = fields.filter(f => !f.protected && f.startAddr !== undefined);
      const f = inputs[inputs.length - 1];
      if (f && text) session.sendAid('ENTER', [{ addr: f.startAddr + 1, data: text }]);
      else           session.sendAid('ENTER', []);
    };

    const waitScr = (predicate, timeoutMs = 15000) => {
      const snapBefore = lastScreenSnapshot;
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => { session.removeListener('screen', check); reject(new Error('Timeout waiting for host response')); }, timeoutMs);
        function check(sd) {
          const text = screenToLines(sd).join('\n');
          if (text === snapBefore) return;
          if (!predicate || predicate(text)) { clearTimeout(timer); session.removeListener('screen', check); resolve(text); }
        }
        session.on('screen', check);
      });
    };

    // Detaching the stale listener on timeout (the previous fix here) stops
    // a *late* response from leaking into a *later* waitLine() call, but it
    // doesn't stop a different kind of cross-talk: native line-mode EDIT has
    // no per-line acknowledgment at all, so any unrelated unsolicited screen
    // write from the host (an operator broadcast, a WTO, anything not
    // actually caused by the line just typed) that happens to land inside a
    // *fresh* waitLine() window gets wrongly treated as "that line was
    // accepted, move on" by the very next call's listener. On a ~20 minute
    // transfer (826 lines x 1.5s for this file alone) a real production LPAR
    // has plenty of time to emit at least one such message, which is the
    // likely cause of ALLOCSPF.jcl still dying near its tail (line ~749 of
    // 826) even after the listener-leak fix. There is nothing to correlate
    // a screen event to a specific typed line in this protocol, so don't
    // try — just wait out a fixed pacing delay with no listener at all. That
    // makes every line's timing independent of host-initiated noise, at the
    // cost of never finishing early on a line that happened to echo fast.
    const waitLine = () => new Promise((resolve) => setTimeout(resolve, 1500));

    const typeLine = (text) => {
      if (text) session.sendInputLine(text);
      else      session.sendAid('ENTER', []);
    };

    // The blank ENTER that exits INPUT mode lands back on EDIT's "***"
    // command prompt — confirmed live (2026-12-14) that on a real z/OS
    // system this throws "ISPF SCREEN INPUT ERROR" when sent the INPUT-mode
    // screen's raw unformatted packet (sendInputLine/typeLine), right after
    // a full, correctly-written 826-line upload: the data itself was fine,
    // only this exit step broke. The likely cause is the reverse of the
    // "stuck at the edit prompt" bug this file already fixed once — that
    // fix assumed "***" has no field envelope like INPUT mode does, but on
    // this host "***" apparently *is* a real formatted field, so the raw
    // packet doesn't match what the screen expects. Rather than guess which
    // is true on a given host, check what's actually there: use the
    // field-aware write (same as typeCmd) when the current screen reports
    // real unprotected fields, and only fall back to the raw line-send path
    // when it genuinely has none.
    const typeAfterInput = (text) => {
      const fields = (session.lastScreen && session.lastScreen.fields) || [];
      const inputs = fields.filter(f => !f.protected && f.startAddr !== undefined);
      const f = inputs[inputs.length - 1];
      if (f) session.sendAid('ENTER', text ? [{ addr: f.startAddr + 1, data: text }] : []);
      else   typeLine(text);
    };

    try {
      send(ws, { type: 'xfer.progress', direction: 'upload', step: 'Starting EDIT...' });
      typeCmd(editCmd);
      await waitScr(t => /\d{5}/.test(t) || t.includes('INVALID DATA SET'), 10000);
      const openScreen = screenToLines(session.lastScreen).join('\n');
      if (openScreen.includes('INVALID DATA SET')) throw new Error(`EDIT rejected dataset: ${resolvedDataset}`);
      logger.info(`[ws:${wsId}] xfer.tso-upload: in INPUT mode`);

      send(ws, { type: 'xfer.progress', direction: 'upload', step: `Sending ${fileLines.length} lines...` });
      for (let i = 0; i < fileLines.length; i++) {
        // A client-side disconnect partway through a long file (this loop
        // alone runs ~20 minutes for an 826-line file at 1.5s/line) used to
        // go unnoticed — the server kept typing lines into a session nobody
        // was watching anymore, tying up the host EDIT session and this
        // socket's resources for the full remaining duration.
        if (ws.readyState !== ws.OPEN) {
          logger.warn(`[ws:${wsId}] xfer.tso-upload: client disconnected at line ${i + 1}/${fileLines.length}, aborting`);
          try { typeLine('END'); } catch {}
          return;
        }
        const line = fileLines[i].substring(0, lrecl) || ' ';
        if (i % 5 === 0) send(ws, { type: 'xfer.progress', direction: 'upload', step: `Line ${i + 1} of ${fileLines.length}`, bytes: i });
        typeLine(line);
        await waitLine();
      }

      send(ws, { type: 'xfer.progress', direction: 'upload', step: 'Saving...' });
      session.sendAid('ENTER', []);
      await waitScr(t => t.includes('EDIT') || t.includes('READY') || t.includes('SAVE'), 15000);

      // Everything from here on is after INPUT mode, at EDIT's "***"
      // command prompt — use typeAfterInput(), which checks the live
      // screen for a real field envelope instead of assuming either way.
      typeAfterInput('END');
      const afterEnd = await waitScr(t => t.includes('SAVE') || t.includes('READY'), 10000);

      if (afterEnd.includes('SAVE') && !afterEnd.includes('READY')) {
        typeAfterInput('SAVE');
        await waitScr(t => t.includes('EDIT') || t.includes('READY'), 10000);
        typeAfterInput('END');
        await waitScr(t => t.includes('READY'), 10000);
      }

      send(ws, { type: 'xfer.ok', message: `Uploaded ${fileLines.length} lines to ${resolvedDataset}` });
      logger.info(`[ws:${wsId}] xfer.tso-upload complete → ${resolvedDataset}`);

    } catch (err) {
      logger.error(`[ws:${wsId}] xfer.tso-upload error: ${err.message}`);
      send(ws, { type: 'xfer.error', message: `TSO EDIT upload failed: ${err.message}` });
      try { session.sendAid('ENTER', []); } catch {}
      try { typeAfterInput('END'); } catch {}
    }
  }

  async function handleXferTsoDownload(msg, ws, wsId, session) {
    const { dataset, saveAs } = msg;
    const bare = (dataset || '').replace(/^'|'$/g, '').trim().toUpperCase();
    const resolvedDataset = bare.includes('.') ? bare : `MVSCE01.${bare}`;

    const sdToText = (sd) => (sd.rows || []).map(row =>
      (Array.isArray(row) ? row : []).map(c => c.char || ' ').join('')
    ).join('\n');

    let _lastSnap = null;

    const waitScr = (pred, timeout = 15000) => {
      const snap = _lastSnap;
      return new Promise((res, rej) => {
        const t = setTimeout(() => { session.removeListener('screen', h); rej(new Error('Timeout waiting for host response')); }, timeout);
        function h(sd) {
          const txt = sdToText(sd);
          if (snap !== null && txt === snap) return;
          _lastSnap = txt;
          if (pred(txt)) { clearTimeout(t); session.removeListener('screen', h); res(txt); }
        }
        session.on('screen', h);
        if (session.lastScreen) {
          const cur = sdToText(session.lastScreen);
          if ((snap === null || cur !== snap) && pred(cur)) {
            clearTimeout(t); session.removeListener('screen', h); _lastSnap = cur; res(cur);
          }
        }
      });
    };

    const typeCmd = (text) => {
      _lastSnap = session.lastScreen ? sdToText(session.lastScreen) : null;
      const fields = (session.lastScreen && session.lastScreen.fields) || [];
      const inputs = fields.filter(f => !f.protected && f.startAddr !== undefined);
      const f = inputs[inputs.length - 1];
      const row = f ? Math.floor((f.startAddr + 1) / session.cols) + 1 : '?';
      const col = f ? ((f.startAddr + 1) % session.cols) + 1 : '?';
      logger.info(`[ws:${wsId}] typeCmd: text="${text}" field=${f ? `addr=${f.startAddr} row=${row} col=${col}` : 'NONE'} totalFields=${inputs.length}`);
      session.sendAid('ENTER', (f && text) ? [{ addr: f.startAddr + 1, data: text }] : []);
    };

    // Once inside the open EDIT session, the screen is native TSO EDIT's
    // unformatted line-mode protocol (no field envelope) — typeCmd()'s
    // field lookup finds nothing there and silently drops the command text.
    // Use the raw line-send path for anything issued after EDIT is open.
    const typeLine = (text) => {
      if (text) session.sendInputLine(text);
      else      session.sendAid('ENTER', []);
    };

    const scrapeLines = () => {
      const lines = (_lastSnap || '').split('\n');
      const out = [];
      for (const line of lines) {
        const m = line.match(/^\s*(\d{5})\s(.*)/);
        if (m) out.push({ num: parseInt(m[1]), text: m[2].trimEnd() });
      }
      return out;
    };

    session.setMaxListeners(50);
    logger.info(`[ws:${wsId}] xfer.tso-download -> ${resolvedDataset}`);
    send(ws, { type: 'xfer.progress', direction: 'download', step: 'Opening dataset...' });

    try {
      typeCmd(`EDIT '${resolvedDataset}' DATA`);
      await waitScr(t => t.includes('EDIT') || t.includes('INVALID DATA SET'), 15000);
      let openScreen = _lastSnap || '';
      if (openScreen.includes('INVALID DATA SET')) throw new Error(`Dataset not found: ${resolvedDataset}`);

      if (openScreen.includes('INPUT')) {
        typeCmd('');
        await waitScr(t => t.includes('EDIT') && !t.includes('INPUT'), 10000);
      }

      send(ws, { type: 'xfer.progress', direction: 'download', step: 'Reading data...' });
      typeLine('LIST');
      await waitScr(t => /\d{5}/.test(t) || t.includes('END OF DATA'), 10000);

      const allLines = new Map();
      let lastMaxNum = -1;
      let scrollAttempts = 0;
      const MAX_SCROLLS = 50;

      while (scrollAttempts < MAX_SCROLLS) {
        const screenTxt = _lastSnap || '';
        const scraped = scrapeLines();
        for (const { num, text } of scraped) allLines.set(num, text);
        if (screenTxt.includes('END OF DATA')) break;

        const maxNum = scraped.length ? Math.max(...scraped.map(l => l.num)) : lastMaxNum;
        session.sendAid('PF8', []);
        await waitScr(t => {
          const s = scrapeLines();
          if (!s.length) return false;
          const newMax = Math.max(...s.map(l => l.num));
          return newMax > maxNum || t.includes('END OF DATA');
        }, 10000);
        lastMaxNum = maxNum;
        scrollAttempts++;
      }

      for (const { num, text } of scrapeLines()) allLines.set(num, text);
      const dataLines = [...allLines.entries()].sort((a, b) => a[0] - b[0]).map(([, text]) => text);

      for (let exitTry = 0; exitTry < 4; exitTry++) {
        const snap = _lastSnap || '';
        if (snap.includes('READY') && !snap.includes('EDIT') && !snap.includes('INPUT')) break;
        typeLine('END');
        await waitScr(t => t !== snap, 8000).catch(() => {});
      }
      if ((_lastSnap || '').includes('NOTHING SAVED') || (_lastSnap || '').includes('ENTER SAVE OR END')) {
        typeLine('END');
        await waitScr(t => t.includes('READY'), 8000).catch(() => {});
      }

      const fileContent = dataLines.join('\n');
      const b64 = Buffer.from(fileContent, 'utf8').toString('base64');
      const fileName = saveAs || resolvedDataset.replace(/.*\(/, '').replace(')', '').toLowerCase() + '.txt';

      send(ws, { type: 'xfer.file', filename: fileName, data: b64 });
      send(ws, { type: 'xfer.ok', message: `Downloaded ${dataLines.length} lines from ${resolvedDataset}` });
      logger.info(`[ws:${wsId}] xfer.tso-download complete -> ${resolvedDataset} (${dataLines.length} lines)`);

    } catch (err) {
      logger.error(`[ws:${wsId}] xfer.tso-download error: ${err.message}`);
      send(ws, { type: 'xfer.error', message: `TSO EDIT download failed: ${err.message}` });
      try { session.sendAid('ENTER', []); } catch {}
      try { typeLine('END'); } catch {}
    }
  }

  function handleXferListDatasets(msg, ws, wsId, session) {
    const sessionType = msg.sessionType || 'TSO';
    logger.info(`[ws:${wsId}] xfer.listdatasets type=${sessionType}`);
    try {
      if (!session.lastScreen || !session.lastScreen.rows) {
        send(ws, { type: 'xfer.error', message: 'No screen data — connect to an LPAR first' });
        return;
      }
      const lines = screenToLines(session.lastScreen);
      const state = detectScreenState(lines);
      logger.info(`[ws:${wsId}] screen state: ${state}`);

      if (state === 'zvm-filelist') {
        const datasets = parseFilelistScreen(lines);
        if (!datasets.length) { send(ws, { type: 'xfer.error', message: 'FILELIST screen found but no files could be parsed' }); return; }
        logger.info(`[ws:${wsId}] xfer.listdatasets found ${datasets.length} CMS files`);
        send(ws, { type: 'xfer.datasets', datasets, sessionType: 'ZVM' });
      } else if (state === 'ispf34') {
        const datasets = parseIspf34Screen(lines);
        if (!datasets.length) { send(ws, { type: 'xfer.error', message: 'ISPF 3.4 / RFE DSLIST screen found but no datasets could be parsed' }); return; }
        logger.info(`[ws:${wsId}] xfer.listdatasets found ${datasets.length} datasets`);
        send(ws, { type: 'xfer.datasets', datasets, sessionType: 'TSO' });
      } else if (sessionType === 'ZVM') {
        send(ws, { type: 'xfer.error', message: 'Navigate to FILELIST in CMS then press ↺' });
      } else {
        send(ws, { type: 'xfer.error', message: 'Navigate to ISPF 3.4 (Dataset List) then press ↺' });
      }
    } catch (err) {
      logger.error(`[ws:${wsId}] xfer.listdatasets error: ${err.message}`);
      send(ws, { type: 'xfer.error', message: err.message });
    }
  }

  return {
    handleXferQueueUpload,
    handleXferDownload,
    handleXferTsoUpload,
    handleXferTsoDownload,
    handleXferListDatasets,
    ensureCmsReady,
  };
}

export { createHandlers, screenToLinesMasked };

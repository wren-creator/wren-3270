import { getCaptures, buildPcap } from '../features/pcap.js';
import { decodeCapture } from '../tn3270/wire-decode.js';

function send(res, code, body) {
  res.writeHead(code, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
  res.end(JSON.stringify(body));
}

export function handle(req, res, { sessions, logger } = {}) {
  if (req.url === '/api/wire' && req.method === 'GET') {
    const records = [];
    for (const cap of getCaptures()) {
      const decoded = decodeCapture(cap.frames, { cols: 80, rows: 24 });
      for (const r of decoded) records.push({ ...r, wsId: cap.wsId, host: cap.host, port: cap.port, raw: r.raw.toString('hex') });
    }
    records.sort((a, b) => a.ts - b.ts);
    records.forEach((r, i) => { r.no = i + 1; });
    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-cache', 'Access-Control-Allow-Origin': '*' });
    res.end(JSON.stringify(records));
    return true;
  }

  if (req.url === '/api/wire/pcap' && req.method === 'GET') {
    const pcap = buildPcap();
    res.writeHead(200, { 'Content-Type': 'application/vnd.tcpdump.pcap', 'Content-Disposition': 'attachment; filename="wire-inspector.pcap"', 'Access-Control-Allow-Origin': '*' });
    res.end(pcap);
    return true;
  }

  // Replaying used to only work from the Wire Inspector's own popup,
  // which reached back into the main window via window.opener to use
  // its already-open WebSocket (wireReplaySend in public/js/utils.js).
  // That's exactly what breaks it when Wire Inspector is opened as its
  // own tab/panel with no opener (e.g. the VS Code extension). The
  // server already holds every live session keyed by wsId (handlers/ws.js
  // does the equivalent of this on the sec.wireReplay WS message), so
  // it can inject the replay directly without needing a live window
  // reference anywhere.
  if (req.url === '/api/wire/replay' && req.method === 'POST') {
    let body = '';
    req.on('data', chunk => { body += chunk; });
    req.on('end', () => {
      let msg;
      try { msg = JSON.parse(body); } catch { send(res, 400, { error: 'Invalid JSON body' }); return; }

      const { wsId, hex, no } = msg;
      if (typeof hex !== 'string' || !hex.length) { send(res, 400, { error: 'hex is required' }); return; }

      const session = sessions?.get(wsId);
      if (!session || typeof session.sendRawAid !== 'function') {
        send(res, 404, { error: `Session #${wsId} is not currently connected — cannot replay.` });
        return;
      }

      logger?.info(`[api] Wire Inspector: replaying ${hex.length / 2}B outbound record into session #${wsId}`);
      session.sendRawAid(Buffer.from(hex, 'hex'));
      send(res, 200, { ok: true, no });
    });
    return true;
  }

  return false;
}

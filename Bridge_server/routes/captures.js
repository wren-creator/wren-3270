// POST /api/captures — writes one screenshot PNG (captured client-side by
// html2canvas, see public/js/capture.js) to captures/<engagementId>/, and
// records the write in the same audit trail /api/engagement writes to.
// engagementId is re-sanitized here independently of whatever the client
// claims — never trust a path segment because an earlier request validated
// it, re-validate at the point it's actually used as a path.
import fs from 'node:fs';
import path from 'node:path';
import { CAPTURES_DIR, sanitizeEngagementId, recordEvent } from '../features/engagement-audit.js';

const DATA_URL_PREFIX = 'data:image/png;base64,';
const MAX_BODY_BYTES = 10 * 1024 * 1024; // generous headroom over a full-screen PNG

function sanitizePane(raw) {
  const stripped = String(raw || '').replace(/[^A-Za-z0-9_-]/g, '');
  return stripped || 'pane';
}

export function handle(req, res) {
  if (req.url !== '/api/captures' || req.method !== 'POST') return false;

  let body = '';
  let tooLarge = false;
  req.on('data', chunk => {
    body += chunk;
    if (body.length > MAX_BODY_BYTES) { tooLarge = true; req.destroy(); }
  });
  req.on('end', () => {
    if (tooLarge) return; // connection already destroyed, nothing to respond to

    let payload;
    try { payload = JSON.parse(body); } catch { payload = {}; }

    const { engagementId, pane, dataUrl } = payload;
    if (typeof dataUrl !== 'string' || !dataUrl.startsWith(DATA_URL_PREFIX)) {
      res.writeHead(400, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
      res.end(JSON.stringify({ ok: false, error: 'dataUrl must be a data:image/png;base64, string' }));
      return;
    }

    const folder = sanitizeEngagementId(engagementId);
    const paneLabel = sanitizePane(pane);
    const buf = Buffer.from(dataUrl.slice(DATA_URL_PREFIX.length), 'base64');
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const file = `${stamp}-${paneLabel}.png`;
    const remoteAddress = req.headers['x-forwarded-for'] || req.socket.remoteAddress || 'unknown';

    try {
      const dir = path.join(CAPTURES_DIR, folder);
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, file), buf);
      recordEvent('capture', { engagementId: folder, pane: paneLabel, file, bytes: buf.length, remoteAddress });
    } catch (err) {
      res.writeHead(500, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
      res.end(JSON.stringify({ ok: false, error: `could not save capture: ${err.message}` }));
      return;
    }

    res.writeHead(200, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
    res.end(JSON.stringify({ ok: true, folder, file }));
  });
  return true;
}

// POST /api/engagement — the "Start session — engagement info" popup's
// backend. Writes an audit record on BOTH "Start session" and "Skip" (a
// skipped engagement still shows up in the trail, never a silent gap), with
// the server's own timestamp and the connecting socket's address, neither
// of which the browser can override. See features/engagement-audit.js and
// captures/README.md for why this doesn't reuse scope.js's auditAction().
import { sanitizeEngagementId, recordEvent } from '../features/engagement-audit.js';

export function handle(req, res) {
  if (req.url !== '/api/engagement' || req.method !== 'POST') return false;

  let body = '';
  req.on('data', chunk => { body += chunk; if (body.length > 20_000) req.destroy(); });
  req.on('end', () => {
    let payload;
    try { payload = JSON.parse(body); } catch { payload = {}; }

    const { engagementId, date, name, authorized, skipped } = payload;
    const folder = sanitizeEngagementId(engagementId);
    const status = skipped ? 'skipped' : (authorized ? 'accepted' : 'declined');
    const remoteAddress = req.headers['x-forwarded-for'] || req.socket.remoteAddress || 'unknown';

    try {
      recordEvent('engagement', {
        engagementId: folder,
        rawEngagementId: String(engagementId || ''),
        date: date ? String(date) : null,
        name: name ? String(name) : null,
        authorized: !!authorized,
        status,
        remoteAddress,
      });
    } catch (err) {
      res.writeHead(500, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
      res.end(JSON.stringify({ ok: false, error: `could not write audit record: ${err.message}` }));
      return;
    }

    res.writeHead(200, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
    res.end(JSON.stringify({ ok: true, folder, status }));
  });
  return true;
}

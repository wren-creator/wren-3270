// POST /api/mq-traffic/start — opens a real TCP connection between the two
// mock queue managers' channel listener ports and captures both
// directions' raw bytes. GET /api/mq-traffic — re-reads the last capture.
// A synchronous request/response route, not the WebSocket session
// protocol — this only ever touches the built-in mock fleet (two local
// loopback listeners), the same exception the RoE Scope Guard already
// makes for built-in mock LPARs, so no scope check applies here.
import { startChannelExchange, getLastCapture, extractAsciiMarkers } from '../features/mq-traffic-tap.js';

function buildReport(cap) {
  const sentBuf     = Buffer.from(cap.sentBase64, 'base64');
  const receivedBuf = Buffer.from(cap.receivedBase64, 'base64');
  return {
    startedAt: cap.startedAt,
    mqp1Port:  cap.mqp1Port,
    mqt1Port:  cap.mqt1Port,
    sent:      extractAsciiMarkers(sentBuf),
    received:  extractAsciiMarkers(receivedBuf),
  };
}

export function handle(req, res, ctx) {
  if (req.url === '/api/mq-traffic/start' && req.method === 'POST') {
    startChannelExchange().then(cap => {
      res.writeHead(200, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
      res.end(JSON.stringify(buildReport(cap)));
    }).catch(err => {
      ctx?.logger?.error?.(`[mq-traffic] ${err.message}`);
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: err.message }));
    });
    return true;
  }

  if (req.url === '/api/mq-traffic' && req.method === 'GET') {
    const cap = getLastCapture();
    if (!cap) {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'No capture yet — POST /api/mq-traffic/start first' }));
      return true;
    }
    res.writeHead(200, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
    res.end(JSON.stringify(buildReport(cap)));
    return true;
  }

  return false;
}

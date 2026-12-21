// Cross-LPAR MQ channel traffic tap — passive/heuristic, NOT a verified
// MQI/MCA protocol decode. IBM does not publicly document the raw TCP wire
// format of an MQ channel conversation the way it documents the 3270
// datastream (GA23-0059) or DDS/RPG column layouts, so there is nothing to
// build a verified byte-level decoder against (see mock-lpar.js's MQ block
// and DOCUMENTATION/MOCK-SERVERS.md for the same caveat). What this module
// does instead: open a real TCP connection between two mock queue
// managers' channel listener ports and carry a short, deliberately
// plaintext payload across it, so a passive capture has real bytes on a
// real socket to run a heuristic over — printable-ASCII runs, and a check
// for a TLS record header (0x16 0x03, a real, checkable signature, not a
// guess) to flag whether the exchange was encrypted at all.
//
// Real IBM MQ's default channel listener port is 1414 (documented). The
// two ports below are stand-ins on loopback, picked to avoid colliding
// with a real MQ listener that might be running on the same host.

import net from 'net';

const MQP1_PORT = 17414; // stand-in for MQP1's channel listener
const MQT1_PORT = 17415; // stand-in for MQT1's channel listener

let mqt1Listener = null;
let lastCapture  = null; // { startedAt, sent: Buffer, received: Buffer }

function ensureListener() {
  if (mqt1Listener) return mqt1Listener;
  mqt1Listener = net.createServer(socket => {
    socket.on('data', () => {}); // bytes are read by the connecting side's own capture
    socket.on('end', () => {
      // Receiver channel's own plaintext reply. Real queue managers
      // exchange FAP (Formats And Protocols) data at this point; this is
      // a short stand-in line, not a claimed real FAP exchange.
      socket.end('MQCHANNEL MQT1 RCVR READY QM=MQT1\r\n');
    });
    socket.on('error', () => {});
  });
  mqt1Listener.on('error', () => {}); // already listening (e.g. a second tap) — harmless
  return mqt1Listener;
}

// For tests: closes the listener so the process can exit cleanly (a
// listening TCP server otherwise keeps the event loop alive indefinitely).
// Not used by the route — the real bridge process is expected to keep
// this listener open for the life of the server.
export function stopListener() {
  if (mqt1Listener) { mqt1Listener.close(); mqt1Listener = null; }
}

function startListener() {
  const srv = ensureListener();
  if (!srv.listening) {
    try { srv.listen(MQT1_PORT, '127.0.0.1'); } catch { /* already listening */ }
  }
  return srv;
}

// Opens a real TCP connection from the "MQP1 sender channel" side to
// MQT1's receiver-channel listener and sends one cleartext line naming the
// channel, both queue managers, the queue it's delivering to, and an
// MCAUSER-shaped string — the same cross-LPAR SDR/RCVR pair
// (TO.MQT1/TO.MQP1) mock-lpar.js's MQ block already seeds with no TLS
// cipher negotiated (Tool 4 flags that from the MQSC side; this is the
// wire-level companion finding).
export function startChannelExchange() {
  startListener();
  return new Promise((resolve, reject) => {
    const sent = Buffer.from(
      'MQCHANNEL TO.MQT1 SDR MQP1->MQT1 MCAUSER=APPMQUSR QUEUE=SYSTEM.DEAD.LETTER.QUEUE\r\n',
      'latin1'
    );
    const startedAt = Date.now();
    const chunks = [];
    const socket = net.createConnection({ host: '127.0.0.1', port: MQT1_PORT }, () => {
      socket.end(sent);
    });
    const timer = setTimeout(() => { socket.destroy(); reject(new Error('channel exchange timed out')); }, 4000);
    socket.on('data', d => chunks.push(d));
    socket.on('end', () => {
      clearTimeout(timer);
      lastCapture = { startedAt, sent, received: Buffer.concat(chunks) };
      resolve(getLastCapture());
    });
    socket.on('error', err => { clearTimeout(timer); reject(err); });
  });
}

export function getLastCapture() {
  if (!lastCapture) return null;
  return {
    startedAt: lastCapture.startedAt,
    mqp1Port: MQP1_PORT,
    mqt1Port: MQT1_PORT,
    sentBase64: lastCapture.sent.toString('base64'),
    receivedBase64: lastCapture.received.toString('base64'),
  };
}

// Printable-ASCII runs of 4+ chars, and a check for a TLS record header
// (handshake type 0x16, version major 0x03 — TLS 1.0 through 1.3 all set
// the major version byte to 0x03). Its absence proves only that this one
// captured exchange carried no TLS record layer, not that the channel
// could never use TLS.
const ASCII_RUN_RE = /[\x20-\x7e]{4,}/g;

export function extractAsciiMarkers(buf) {
  const text = buf.toString('latin1');
  const runs = text.match(ASCII_RUN_RE) || [];
  const hasTlsRecordHeader = buf.length >= 2 && buf[0] === 0x16 && buf[1] === 0x03;
  return { runs, hasTlsRecordHeader, byteLength: buf.length };
}

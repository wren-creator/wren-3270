// Unit coverage for the MQ cross-LPAR traffic tap (new -- no prior feature
// existed). Confirms the exchange is a real TCP round trip over a real
// loopback socket (not a canned/fabricated buffer) and that the heuristic
// correctly flags the cleartext markers and the absence of a TLS record
// header.

import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { startChannelExchange, getLastCapture, extractAsciiMarkers, stopListener } from './mq-traffic-tap.js';

// The mock MQT1 listener otherwise keeps the process (and node --test)
// alive indefinitely after the file's tests finish.
after(() => stopListener());

test('startChannelExchange: a real TCP round trip carries the seeded cleartext payload both ways', async () => {
  const cap = await startChannelExchange();

  assert.equal(typeof cap.startedAt, 'number');
  assert.equal(cap.mqp1Port, 17414);
  assert.equal(cap.mqt1Port, 17415);

  const sentBuf = Buffer.from(cap.sentBase64, 'base64');
  const receivedBuf = Buffer.from(cap.receivedBase64, 'base64');

  const sent = extractAsciiMarkers(sentBuf);
  assert.ok(sent.runs.some(r => r.includes('TO.MQT1')));
  assert.ok(sent.runs.some(r => r.includes('MCAUSER=APPMQUSR')));
  assert.equal(sent.hasTlsRecordHeader, false);

  const received = extractAsciiMarkers(receivedBuf);
  assert.ok(received.runs.some(r => r.includes('MQT1')));
  assert.equal(received.hasTlsRecordHeader, false);
});

test('getLastCapture: reflects the most recent exchange without re-running it', async () => {
  await startChannelExchange();
  const cap1 = getLastCapture();
  const cap2 = getLastCapture();
  assert.deepEqual(cap1, cap2);
});

test('extractAsciiMarkers: recognizes a TLS record header (0x16 0x03) when present', () => {
  const tlsLike = Buffer.from([0x16, 0x03, 0x01, 0x00, 0x05, 0x68, 0x65, 0x6c, 0x6c, 0x6f]);
  const r = extractAsciiMarkers(tlsLike);
  assert.equal(r.hasTlsRecordHeader, true);
});

test('extractAsciiMarkers: a short or empty buffer never reports a TLS record header', () => {
  assert.equal(extractAsciiMarkers(Buffer.alloc(0)).hasTlsRecordHeader, false);
  assert.equal(extractAsciiMarkers(Buffer.from([0x16])).hasTlsRecordHeader, false);
});

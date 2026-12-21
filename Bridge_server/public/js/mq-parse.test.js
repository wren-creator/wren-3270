// Unit tests for the pure classifiers in mq.js: channel parsing (now
// including COMPMSG) and the Patch Currency Check added to Tool 1.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { _parseMqChannels, _mqPatchCurrencyNote } from './mq-parse.js';

test('_parseMqChannels: picks up CHLTYPE, MCAUSER, SSLCIPH and COMPMSG', () => {
  const txt = [
    'CSQ9022I MQP1 CSQMDRTC DISPLAY CHANNEL DETAILS',
    '   CHANNEL(TO.MQT1)',
    '      CHLTYPE(SDR)  MCAUSER()  SSLCIPH()  COMPMSG(ZLIBHIGH)',
    '   CHANNEL(HARDENED.SVRCONN)',
    '      CHLTYPE(SVRCONN)  MCAUSER(SVCUSER)  SSLCIPH(TLS_RSA_WITH_AES_256_CBC_SHA384)  COMPMSG(NONE)',
    'CSQ9023I MQP1 CSQMDRTC DISPLAY CHANNEL NORMAL COMPLETION',
  ].join('\n');
  const channels = _parseMqChannels(txt);
  assert.equal(channels.length, 2);
  assert.deepEqual(channels[0], { channel: 'TO.MQT1', chltype: 'SDR', mcauser: '', sslciph: '', compmsg: 'ZLIBHIGH' });
  assert.deepEqual(channels[1], {
    channel: 'HARDENED.SVRCONN', chltype: 'SVRCONN', mcauser: 'SVCUSER',
    sslciph: 'TLS_RSA_WITH_AES_256_CBC_SHA384', compmsg: 'NONE',
  });
});

test('_mqPatchCurrencyNote: a CMDLEVEL on a tracked CVE track reports MEDIUM with the caveat text', () => {
  const r = _mqPatchCurrencyNote('9.3.0');
  assert.equal(r.risk, 'MEDIUM');
  assert.match(r.note, /CVE-2026-10747/);
  assert.match(r.note, /CVE-2026-10027/);
  assert.match(r.note, /z\/OS applicability unconfirmed/);
});

test('_mqPatchCurrencyNote: a CMDLEVEL off any tracked track reports INFO, not a false CRITICAL', () => {
  const r = _mqPatchCurrencyNote('8.0.0');
  assert.equal(r.risk, 'INFO');
  assert.match(r.note, /no publicly tracked CVE/);
});

test('_mqPatchCurrencyNote: no CMDLEVEL at all returns null rather than guessing', () => {
  assert.equal(_mqPatchCurrencyNote(''), null);
  assert.equal(_mqPatchCurrencyNote(null), null);
});

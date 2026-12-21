'use strict';
// Unit coverage for the MQ mock surface (new -- no port, no prior tool
// existed). Confirms the "/cpf command" console syntax, the seeded weak
// posture (SYSTEM.DEF.SVRCONN open with no CHLAUTH, PUBLIC on the
// dead-letter queue's RACF profile), and the contrast/hardened case.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const lpar = require('./mock-lpar.js');

test('tryMqDisplayQmgr: a known queue manager reports its platform and level', () => {
  const r = lpar.tryMqDisplayQmgr('/MQP1 DISPLAY QMGR');
  assert.match(r, /QMNAME\(MQP1\)/);
  assert.match(r, /PLATFORM\(MVS\)/);
});

test('tryMqDisplayQmgr: an unknown command prefix is not recognized', () => {
  const r = lpar.tryMqDisplayQmgr('/MQXX DISPLAY QMGR');
  assert.match(r, /CSQ9022E MQXX COMMAND PREFIX NOT RECOGNIZED/);
});

test('tryMqDisplayQmgr: a non-console command is not recognized', () => {
  assert.equal(lpar.tryMqDisplayQmgr('DISPLAY QMGR'), null);
});

test('tryMqDisplayChannel: SYSTEM.DEF.SVRCONN is enabled with a blank MCAUSER and no TLS', () => {
  const r = lpar.tryMqDisplayChannel('/MQP1 DISPLAY CHANNEL(SYSTEM.DEF.SVRCONN)');
  assert.match(r, /CHANNEL\(SYSTEM\.DEF\.SVRCONN\)/);
  assert.match(r, /MCAUSER\(\)/);
  assert.match(r, /SSLCIPH\(\)/);
});

test('tryMqDisplayChannel: the hardened contrast channel carries a real MCAUSER and TLS cipher', () => {
  const r = lpar.tryMqDisplayChannel('/MQP1 DISPLAY CHANNEL(HARDENED.SVRCONN)');
  assert.match(r, /MCAUSER\(SVCUSER\)/);
  assert.match(r, /SSLCIPH\(TLS_RSA_WITH_AES_256_CBC_SHA384\)/);
  assert.match(r, /COMPMSG\(NONE\)/);
});

test('tryMqDisplayChannel: the cross-LPAR sender/receiver pair has compression enabled and no TLS', () => {
  const sdr = lpar.tryMqDisplayChannel('/MQP1 DISPLAY CHANNEL(TO.MQT1)');
  assert.match(sdr, /SSLCIPH\(\)/);
  assert.match(sdr, /COMPMSG\(ZLIBHIGH\)/);
  const rcvr = lpar.tryMqDisplayChannel('/MQT1 DISPLAY CHANNEL(TO.MQP1)');
  assert.match(rcvr, /SSLCIPH\(\)/);
  assert.match(rcvr, /COMPMSG\(ZLIBHIGH\)/);
});

test('tryMqDisplayChannel: a wildcard pattern with no match reports the real-shaped "not found" message', () => {
  const r = lpar.tryMqDisplayChannel('/MQP1 DISPLAY CHANNEL(NOSUCH.*)');
  assert.match(r, /CSQ9023E MQP1 CSQMDRTC NO CHANNELS FOUND MATCHING NOSUCH\.\*/);
});

test('tryMqDisplayChstatus: the cross-LPAR sender/receiver pair is RUNNING', () => {
  const r = lpar.tryMqDisplayChstatus('/MQP1 DISPLAY CHSTATUS(TO.*)');
  assert.match(r, /CHANNEL\(TO\.MQT1\)\s+CHLTYPE\(SDR\)\s+STATUS\(RUNNING\)/);
});

test('tryMqDisplayChlauth: SYSTEM.DEF.SVRCONN has no CHLAUTH record at all', () => {
  const r = lpar.tryMqDisplayChlauth('/MQP1 DISPLAY CHLAUTH(SYSTEM.DEF.SVRCONN)');
  assert.match(r, /CSQ9023E MQP1 CSQMDRTC NO CHLAUTH RECORDS FOUND MATCHING SYSTEM\.DEF\.SVRCONN/);
});

test('tryMqDisplayChlauth: APP1.SVRCONN carries a BLOCKUSER rule', () => {
  const r = lpar.tryMqDisplayChlauth('/MQP1 DISPLAY CHLAUTH(APP1.SVRCONN)');
  assert.match(r, /TYPE\(BLOCKUSER\)\s+USERSRC\(MAP\)\s+MATCH\(\*MQADMIN\)/);
});

test('tryMqDisplayQlocal: the dead-letter queue is enabled for GET and PUT', () => {
  const r = lpar.tryMqDisplayQlocal('/MQP1 DISPLAY QLOCAL(SYSTEM.DEAD.LETTER.QUEUE)');
  assert.match(r, /GET\(ENABLED\)\s+PUT\(ENABLED\)/);
});

test('tryMqSearch: MQQUEUE class lists the dead-letter queue and an APP1 generic profile', () => {
  const r = lpar.tryMqSearch('SEARCH CLASS(MQQUEUE)');
  assert.match(r, /MQP1\.SYSTEM\.DEAD\.LETTER\.QUEUE/);
  assert.match(r, /MQP1\.APP1\.\*\* \(G\)/);
});

test('tryMqSearch: a non-MQ class is not recognized (leaves room for DB2\'s own classes)', () => {
  assert.equal(lpar.tryMqSearch('SEARCH CLASS(DSNR)'), null);
});

test('tryMqRlist: PUBLIC holds UPDATE on the dead-letter queue\'s RACF profile', () => {
  const r = lpar.tryMqRlist('RLIST MQQUEUE MQP1.SYSTEM.DEAD.LETTER.QUEUE ALL');
  assert.match(r, /^PUBLIC\s+UPDATE\s+\d/m);
});

test('tryMqRlist: a profile with no permit table reports the real RLIST "not found" message', () => {
  const r = lpar.tryMqRlist('RLIST MQQUEUE MQP1.NOSUCH.QUEUE ALL');
  assert.match(r, /ICH13003I MQP1\.NOSUCH\.QUEUE NOT FOUND/);
});

test('tryMqConsole: dispatches to whichever DISPLAY sub-command matches', () => {
  assert.match(lpar.tryMqConsole('/MQP1 DISPLAY SECURITY'), /SECSW\(ON\)/);
  assert.match(lpar.tryMqConsole('/MQP1 DISPLAY QMGR'), /QMNAME\(MQP1\)/);
  assert.equal(lpar.tryMqConsole('DISPLAY QMGR'), null);
});

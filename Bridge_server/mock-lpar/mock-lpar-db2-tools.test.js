'use strict';
// Unit coverage for the DB2 mock surface, ported from iplxec-toolkit
// (confirmed live there 2026-12-18 off the real DB2-on-z/OS testing
// session for Tools 1-5 in public/js/db2.js). Covers the real report
// shapes/bugs that session found: DSNTEP2's pipe-delimited ruler table
// (not whitespace-split), SEARCH CLASS's wildcard/(G) suffix, RLIST's
// UACC=/ID(*) forms, and LISTUSER's ICH30001I-for-deleted message.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const lpar = require('./mock-lpar.js');

test('tryDsnSystem: a known subsystem connects and reports its release', () => {
  const r = lpar.tryDsnSystem('DSN SYSTEM(DSN8)');
  assert.equal(r.ok, true);
  assert.equal(r.ssid, 'DSN8');
  assert.match(r.text, /DSNE003I.*RELEASE 12\.1\.5/);
});

test('tryDsnSystem: an unknown subsystem reports DSNL004I, not connected', () => {
  const r = lpar.tryDsnSystem('DSN SYSTEM(DBXX)');
  assert.equal(r.ok, false);
  assert.match(r.text, /DSNL004I SUBSYSTEM DBXX NOT ACTIVE/);
});

test('tryDsnSystem: a non-DSN-SYSTEM command is not recognized', () => {
  assert.equal(lpar.tryDsnSystem('LISTUSER'), null);
});

test('tryDisplayDdf: reports the SECPORT=0 posture this mock models', () => {
  const r = lpar.tryDisplayDdf();
  assert.match(r, /DSNL084I.*SECPORT=0/);
});

test('tryDb2Search: DSNR profiles include a real-shaped wildcard and (G) suffix', () => {
  const r = lpar.tryDb2Search('SEARCH CLASS(DSNR)');
  assert.match(r, /D%%%\.BATCH \(G\)/);
  assert.match(r, /DSN8\.DDF \(G\)/);
});

test('tryDb2Search: an empty class reports the real RACF "no entries" message', () => {
  const r = lpar.tryDb2Search('SEARCH CLASS(MDSNPN)');
  assert.match(r, /ICH13003I NO ENTRIES MEET SEARCH CRITERIA/);
});

test('tryDb2Search: a non-SEARCH-CLASS command is not recognized', () => {
  assert.equal(lpar.tryDb2Search('RLIST DSNR DSN8.BATCH ALL'), null);
});

test('tryDb2Rlist: DSNR permit lines satisfy Tool 3\'s WORD ACCESS DIGIT regex', () => {
  const r = lpar.tryDb2Rlist('RLIST DSNR DSN8.BATCH ALL');
  assert.match(r, /^PUBLIC\s+READ\s+\d/m);
});

test('tryDb2Rlist: a profile with no permit table reports NOT DEFINED-shaped text', () => {
  const r = lpar.tryDb2Rlist('RLIST DSNR DSN8.SPACENAM ALL');
  assert.match(r, /NOT FOUND/);
});

test('tryDb2Rlist: MDSNTB profile carries a UACC= line and an ID(*) permit', () => {
  const uacc = lpar.tryDb2Rlist('RLIST MDSNTB DSN8.SYSUSERAUTH ALL');
  assert.match(uacc, /UACC=READ/);
  const idstar = lpar.tryDb2Rlist('RLIST MDSNTB DSN8.SYSVIEWS ALL');
  assert.match(idstar, /ID\(\*\)/);
});

test('tryListuserDb2: a deleted-but-granted ID reports the real ICH30001I message', () => {
  const r = lpar.tryListuserDb2('OLDADMIN');
  assert.equal(r, 'ICH30001I UNABLE TO LOCATE USER ENTRY');
});

test('tryListuserDb2: a revoked ID still carries live DB2 authority (orphaned grant)', () => {
  const r = lpar.tryListuserDb2('TEMPID3');
  assert.match(r, /ATTRIBUTES=REVOKE/);
});

test('tryListuserDb2: a CLASS AUTHORIZATIONS=USER ID is flagged', () => {
  const r = lpar.tryListuserDb2('BATCHSVC');
  assert.match(r, /CLASS AUTHORIZATIONS=USER/);
});

test('tryListuserDb2: an unlisted ID defaults to a clean, existing user', () => {
  const r = lpar.tryListuserDb2('RANDOMID');
  assert.match(r, /ATTRIBUTES=NONE/);
  assert.match(r, /CLASS AUTHORIZATIONS=NONE/);
});

test('tryDsntep2Query: sys-authority parses to a header/data ruler table with a PUBLIC finding', () => {
  const sql = "SELECT GRANTEE, GRANTEETYPE, SYSADMAUTH, SYSCTRLAUTH, SYSOPRAUTH, SDBADMAUTH, DATAACCESSAUTH, ACCESSCTRLAUTH, SQLADMAUTH, SECADMAUTH FROM SYSIBM.SYSUSERAUTH;";
  const out = lpar.tryDsntep2Query(sql);
  assert.match(out, /\*\*\*INPUT STATEMENT:/);
  const rows = parseRuler(out);
  assert.equal(rows.length, 2);
  const pub = rows.find(r => r.GRANTEE === 'PUBLIC');
  assert.equal(pub.SYSOPRAUTH, 'Y');
});

test('tryDsntep2Query: packadm query is not fooled by its own echoed SQL (the real bug this session found)', () => {
  // packadm's real query repeats the word PACKADM in its WHERE clause,
  // which is exactly what fooled the old whitespace-splitting parser into
  // reading its own echoed input as the header row.
  const sql = "SELECT GRANTEE, GRANTEETYPE, NAME FROM SYSIBM.SYSRESAUTH WHERE AUTHHOWGOT='E' AND PACKADM='Y';";
  const out = lpar.tryDsntep2Query(sql);
  const rows = parseRuler(out);
  assert.equal(rows.length, 2);
  assert.equal(rows[0].GRANTEE, 'DBADMIN1');
});

test('tryDsntep2Query: ftp-sql-plan flags PUBLIC holding EXECUTE on EZAFTPMQ', () => {
  const sql = "SELECT GRANTEE, GRANTEETYPE FROM SYSIBM.SYSPLANAUTH WHERE NAME='EZAFTPMQ' AND EXECUTEAUTH <> 'N';";
  const out = lpar.tryDsntep2Query(sql);
  const rows = parseRuler(out);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].GRANTEE, 'PUBLIC');
});

test('tryDsntep2Query: audit-policies with zero rows still produces a valid, empty ruler table', () => {
  const sql = 'SELECT AUDITPOLICYNAME, CREATOR FROM SYSIBM.SYSAUDITPOLICIES;';
  const out = lpar.tryDsntep2Query(sql);
  const rows = parseRuler(out);
  assert.equal(rows.length, 0);
});

test('tryDsntep2Query: db2-grantees (Tool 5) is distinguished from sys-authority by its UNION/SYSPLANAUTH shape', () => {
  const sql = "SELECT DISTINCT GRANTEE, GRANTEETYPE FROM SYSIBM.SYSUSERAUTH UNION SELECT DISTINCT GRANTEE, GRANTEETYPE FROM SYSIBM.SYSPLANAUTH WHERE GRANTEE <> 'PUBLIC';";
  const out = lpar.tryDsntep2Query(sql);
  const rows = parseRuler(out);
  const grantees = rows.map(r => r.GRANTEE);
  assert.ok(grantees.includes('OLDADMIN'));
  assert.ok(grantees.includes('TEMPID3'));
});

test('tryDsntep2Query: an unrecognized query reports a real-shaped SQLCODE -204 error', () => {
  const out = lpar.tryDsntep2Query('SELECT * FROM SYSIBM.NOSUCHTABLE;');
  assert.match(out, /DSNT408I SQLCODE = -204/);
});

// RLIST STARTED -- closes the STC Profile Scanner's (public/js/sdsf.js
// Tool 2) mock-coverage gap. Also covers the real bug found while building
// this: the scanner used to look for ICH10006I as its "no profile" signal,
// which IBM's RACF command-message docs confirm is an unrelated RDEFINE
// message, not a profile-not-found message at all. ICH13003I is RLIST's
// real generic "not found" message (command processor 13), same one this
// file's own DB2 RLIST handlers already use.
test('tryRlistStarted: a profiled STC reports USER/GROUP/PRIVILEGED/TRUSTED lines', () => {
  const r = lpar.tryRlistStarted('RLIST STARTED TCPIP.* ALL');
  assert.match(r, /USER TO BE ASSOCIATED:\s*TCPIP/);
  assert.match(r, /GROUP:\s*STCGROUP/);
  assert.match(r, /PRIVILEGED:\s*NO/);
  assert.match(r, /TRUSTED:\s*YES/);
});

test('tryRlistStarted: the deliberately PRIVILEGED STC reports PRIVILEGED: YES', () => {
  const r = lpar.tryRlistStarted('RLIST STARTED RACF.* ALL');
  assert.match(r, /PRIVILEGED:\s*YES/);
});

test('tryRlistStarted: an unprofiled STC reports the real RLIST "not found" message, not ICH10006I', () => {
  const r = lpar.tryRlistStarted('RLIST STARTED FTPD.* ALL');
  assert.match(r, /ICH13003I FTPD\.\* NOT FOUND/);
});

test('tryRlistStarted: DB2 address-space STCs for both mock subsystems are profiled', () => {
  const mstr = lpar.tryRlistStarted('RLIST STARTED DSN8MSTR.* ALL');
  assert.match(mstr, /USER TO BE ASSOCIATED:\s*DSN8MSTR/);
  const dbm1 = lpar.tryRlistStarted('RLIST STARTED DB2PDBM1.* ALL');
  assert.match(dbm1, /USER TO BE ASSOCIATED:\s*DB2PDBM1/);
});

test('tryRlistStarted: a non-RLIST-STARTED command is not recognized', () => {
  assert.equal(lpar.tryRlistStarted('RLIST DSNR DSN8.BATCH ALL'), null);
});

// Mirrors db2.js's own _parseDsntep2Rows: anchor on the ruler lines, not on
// whatever line happens to contain all the column names (that's the bug
// this session found and fixed).
function parseRuler(raw) {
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
  for (let i = headerLine + 2; i < lines.length; i++) {
    const line = lines[i];
    if (!line) continue;
    if (rulerRe.test(line)) break;
    if (!line.includes('|')) continue;
    const parts = splitRow(line);
    if (parts.length !== header.length) continue;
    const row = {};
    header.forEach((c, idx) => { row[c] = parts[idx]; });
    rows.push(row);
  }
  return rows;
}

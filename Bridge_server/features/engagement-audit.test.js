import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// CAPTURES_DIR is read from process.env at import time, so set it before
// importing the module under test.
let tmpDir;
let sanitizeEngagementId, recordEvent, CAPTURES_DIR;

beforeEach(async () => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'captures-test-'));
  process.env.CAPTURES_DIR = tmpDir;
  const mod = await import(`./engagement-audit.js?t=${Date.now()}-${Math.random()}`);
  ({ sanitizeEngagementId, recordEvent, CAPTURES_DIR } = mod);
});

afterEach(() => {
  delete process.env.CAPTURES_DIR;
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test('sanitizeEngagementId: passes a clean id through unchanged', () => {
  assert.equal(sanitizeEngagementId('ACME-2026-Q4'), 'ACME-2026-Q4');
});

test('sanitizeEngagementId: strips path traversal to a safe string, never a path', () => {
  const r = sanitizeEngagementId('../../etc/passwd');
  assert.equal(r.includes('/'), false);
  assert.equal(r.includes('.'), false);
  assert.equal(r, 'etcpasswd');
});

test('sanitizeEngagementId: a slash-only or empty id falls back to default', () => {
  assert.equal(sanitizeEngagementId('///'), 'default');
  assert.equal(sanitizeEngagementId(''), 'default');
  assert.equal(sanitizeEngagementId(null), 'default');
  assert.equal(sanitizeEngagementId(undefined), 'default');
});

test('sanitizeEngagementId: strips spaces and other punctuation', () => {
  assert.equal(sanitizeEngagementId('ACME 2026 Q4!'), 'ACME2026Q4');
});

test('recordEvent: appends a JSONL line with a server timestamp to CAPTURES_DIR/audit.log', () => {
  recordEvent('engagement', { engagementId: 'ACME-2026-Q4', status: 'accepted' });
  const log = fs.readFileSync(path.join(CAPTURES_DIR, 'audit.log'), 'utf8').trim().split('\n');
  assert.equal(log.length, 1);
  const entry = JSON.parse(log[0]);
  assert.equal(entry.kind, 'engagement');
  assert.equal(entry.engagementId, 'ACME-2026-Q4');
  assert.equal(entry.status, 'accepted');
  assert.equal(typeof entry.ts, 'string');
  assert.ok(!Number.isNaN(Date.parse(entry.ts)));
});

test('recordEvent: a skip is recorded, not left out of the trail', () => {
  recordEvent('engagement', { engagementId: 'default', status: 'skipped' });
  const log = fs.readFileSync(path.join(CAPTURES_DIR, 'audit.log'), 'utf8').trim().split('\n');
  const entry = JSON.parse(log[0]);
  assert.equal(entry.status, 'skipped');
});

test('recordEvent: multiple events append, none overwritten', () => {
  recordEvent('engagement', { status: 'accepted' });
  recordEvent('capture', { file: 'x.png' });
  const log = fs.readFileSync(path.join(CAPTURES_DIR, 'audit.log'), 'utf8').trim().split('\n');
  assert.equal(log.length, 2);
  assert.equal(JSON.parse(log[0]).kind, 'engagement');
  assert.equal(JSON.parse(log[1]).kind, 'capture');
});

test('recordEvent: creates CAPTURES_DIR if it does not exist yet', () => {
  fs.rmSync(CAPTURES_DIR, { recursive: true, force: true });
  recordEvent('engagement', { status: 'accepted' });
  assert.equal(fs.existsSync(path.join(CAPTURES_DIR, 'audit.log')), true);
});

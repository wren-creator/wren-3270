// Engagement capture audit trail. Deliberately NOT built on scope.js's
// auditAction() — that helper is a no-op whenever no scope.json is loaded
// (the common case for training/demo use, by scope.js's own design), so an
// operator could fill in "Start session — engagement info", check "Yes,
// authorized", and have the bridge silently record nothing at all. This
// module writes unconditionally, on both acceptance and skip, independent
// of the RoE Scope Guard's active/inactive state. See captures/README.md.
import fs from 'node:fs';
import path from 'node:path';
import { getAppRoot } from '../app-paths.js';

export const CAPTURES_DIR = process.env.CAPTURES_DIR || path.join(getAppRoot(), 'captures');
const AUDIT_LOG = path.join(CAPTURES_DIR, 'audit.log');

// Strict allowlist, not a cleanup pass: the engagement ID is about to become
// a filesystem path segment, so "fix it into something similar" is the
// wrong instinct — anything outside [A-Za-z0-9_-] is dropped outright, and
// an ID that is empty or entirely invalid after that falls back to
// 'default' rather than producing an empty or surprising path.
export function sanitizeEngagementId(raw) {
  const stripped = String(raw || '').replace(/[^A-Za-z0-9_-]/g, '');
  return stripped || 'default';
}

// One append-only JSONL line per event. kind: 'engagement' | 'capture'.
// Unlike scope.js's audit(), this does NOT swallow write failures — the
// audit write is the entire point of the /api/engagement and /api/captures
// routes that call this, so a disk-full or permissions error should surface
// as a real failure response to the operator, not a silent false "logged".
// Callers are expected to catch and report, not this function.
export function recordEvent(kind, detail = {}) {
  fs.mkdirSync(CAPTURES_DIR, { recursive: true });
  const line = JSON.stringify({ ts: new Date().toISOString(), kind, ...detail }) + '\n';
  fs.appendFileSync(AUDIT_LOG, line);
}

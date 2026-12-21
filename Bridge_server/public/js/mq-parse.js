// Pure parsing/classification helpers for mq.js, split out (same reason
// as400sec-parse.js is split from as400.js) so they're importable in a
// Node test without pulling in state.js's browser-only `window` access.

export function _parseMqChannels(txt) {
  const channels = [];
  const lines = txt.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const m = lines[i].match(/CHANNEL\(([\w$#@.]+)\)/);
    if (!m) continue;
    const next = lines[i + 1] || '';
    const tM = next.match(/CHLTYPE\((\w+)\)/);
    const uM = next.match(/MCAUSER\(([^)]*)\)/);
    const sM = next.match(/SSLCIPH\(([^)]*)\)/);
    const cM = next.match(/COMPMSG\(([^)]*)\)/);
    channels.push({ channel: m[1], chltype: tM ? tM[1] : '', mcauser: uM ? uM[1] : '', sslciph: sM ? sM[1] : '', compmsg: cM ? cM[1] : '' });
  }
  return channels;
}

export function _parseMqChlauthChannels(txt) {
  const names = new Set();
  for (const line of txt.split('\n')) {
    const m = line.match(/CHANNEL\(([\w$#@.]+)\)/);
    if (m) names.add(m[1]);
  }
  return names;
}

// Patch Currency note (added 2026-12-21) — same spirit as db2.js's version
// fingerprinting (extract the version, let the reader cross-reference it,
// don't hardcode a vulnerable/not-vulnerable verdict). CMDLEVEL tracks
// below are ones IBM has published CVEs against this year (CVE-2026-10747,
// CVSS 10.0, pre-auth RCE in protocol processing; CVE-2026-10027, CVSS 8.1,
// pre-auth RCE in channel-compression decompression) — confirmed against
// IBM's own bulletins. Both bulletins list only Multiplatform editions
// (Windows/AIX/Linux/Solaris/IBM i) as affected; no z/OS APAR naming either
// CVE was found via public search, so z/OS applicability is NOT confirmed
// either way. CMDLEVEL also can't show PTF-level patching the way a
// Multiplatform fix-pack number can — a track match here is a prompt to
// check this site's real maintenance history, never a confirmed verdict.
export const _MQ_KNOWN_CVE_TRACKS = new Set(['9.1', '9.2', '9.3', '9.4', '10.0']);

export function _mqPatchCurrencyNote(cmdlevel) {
  if (!cmdlevel) return null;
  const track = cmdlevel.split('.').slice(0, 2).join('.');
  if (_MQ_KNOWN_CVE_TRACKS.has(track)) {
    return {
      risk: 'MEDIUM',
      note: `CMDLEVEL(${cmdlevel}) is on the ${track} track, which has published fixes for two pre-auth RCEs this year ` +
        `(CVE-2026-10747, CVE-2026-10027 — Multiplatform editions; z/OS applicability unconfirmed). CMDLEVEL alone ` +
        `doesn't show PTF-level patching — check this site's actual MQ maintenance history before relying on this.`,
    };
  }
  return { risk: 'INFO', note: `CMDLEVEL(${cmdlevel}) — no publicly tracked CVE for this track found as of this writing (not exhaustive)` };
}

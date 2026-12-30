# captures

This directory is bind-mounted into the bridge container at `/app/captures`
(see `docker-compose.yml`), so a screenshot taken in the browser lands here,
on the host, immediately.

## Layout

```
captures/
  audit.log              one JSON line per engagement/capture event — never edited by hand
  <engagement-id>/
    2026-11-12T15-32-01Z-left.png
    2026-11-12T15-34-18Z-right.png
```

`<engagement-id>` is whatever the "Start session — engagement info" popup
collected, run through a strict allowlist (`features/engagement-audit.js`'s
`sanitizeEngagementId()`): letters, digits, `-` and `_` only. Anything else —
a slash, `..`, a space — is stripped before it's ever used as a folder name,
not silently "fixed" into something that looks similar. An empty or
fully-invalid ID falls back to `default/`.

The popup shows before every session/tab opens, 3270/5250, SSH, FTP, or
Telnet alike, not once per browser load — each tab gets its own answer, its
own `audit.log` line, and its own folder here. Two tabs can share a folder
(type the same ID twice, or one as skipped) or each land in its own,
whichever matches the engagement; a capture always goes to the folder its
own tab resolved, never the first tab's answer.

## The audit trail

`audit.log` is append-only JSONL, written server-side by
`features/engagement-audit.js`, independent of the RoE Scope Guard
(`scope.json`) — it writes whether or not a scope file is configured, and it
writes on **both** "Start session" and "Skip", so a skipped engagement still
shows up in the trail instead of leaving a gap. Each line carries a
server-stamped timestamp and the connecting socket's remote address, neither
of which the browser can override — the client supplies the engagement ID,
operator name, and the "authorized" attestation; the server supplies the
`when` and `from`.

This is evidence for a report, not a security control — it doesn't gate or
block anything. It records intent and provides a chain for the engagement,
nothing more.

## Never committed

Both the PNGs and `audit.log` can contain real customer screen content,
hostnames, and engagement identifiers. `.gitignore` excludes everything in
this directory except this README — only the mount point and its
documentation are tracked.

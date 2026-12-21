# Changelog

## 0.1.0

- Initial release: `Open Terminal View`, `Reconnect Terminal View`, and
  `Run Open Macro File` commands, backed by the existing bridge's
  `tn3270-client.html` and `/api/macro-run`.

## Unreleased

- Fixed: "Open Terminal View" rendered a blank panel. A custom webview can't
  iframe a plain `http://` page without it being silently blocked as mixed
  content. Now delegates to VS Code's built-in Simple Browser instead of a
  custom webview + iframe.

## Unreleased (2)

- Added: `Open Wire Inspector` command, opening `/wire` as its own panel
  (same treatment as Session Viewer and Proxy Viewer).

## Unreleased (3)

- Fixed (bridge-side, no extension changes needed): Wire Inspector's
  replay button used to need a `window.opener` link back to the session
  tab, so it silently did nothing from this standalone panel. Replay now
  goes through the bridge server (`POST /api/wire/replay`), so it works
  the same here as it does in a regular browser tab.

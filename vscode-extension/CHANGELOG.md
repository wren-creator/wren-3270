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

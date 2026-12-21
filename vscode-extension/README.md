# Wren/3270 Bridge (VS Code extension)

Opens the Wren/3270 browser client in a panel inside VS Code, and adds a
command to run a macro file against a live LPAR straight from the command
palette.

## Why this exists

Macro building and screen diagnostics were already possible from a browser
tab next to the editor, but that meant constant alt-tabbing: write a step,
switch windows, check the screen, switch back. This extension keeps both in
one window:

- **Screen and macro side by side.** The terminal view sits in a VS Code
  panel next to the macro `.json` you're editing, so you can watch the
  screen update as you write and debug a step instead of switching windows
  to check it.
- **Command palette instead of a URL.** `Wren/3270: Open Terminal View` and
  `Wren/3270: Reconnect Terminal View` replace pasting the bridge's URL into
  a browser tab and hunting for the right one to refresh.
- **Run the macro you're looking at, not a copy of it.** `Wren/3270: Run
  Open Macro File` sends the file that's open in the active editor straight
  to the bridge's `/api/macro-run` endpoint, against an LPAR profile you
  pick from the bridge's own list, no copy-pasting the macro into the web
  UI first.
- **One canonical client.** The commands open the existing
  `tn3270-client.html` served by the bridge in VS Code's built-in Simple
  Browser, rather than reimplementing the terminal inside a custom webview.
  Every feature the browser client has, the VS Code view has too, and a fix
  to the client doesn't need to be ported into a second codebase.

## Credit

The idea of porting a piece of the Wren/3270 client into VS Code itself,
rather than only driving it through MCP, came from seeing **Scott
Piersall's [Iron3270](https://iron3270.scottpiersall.com)** client. Credit
to him for that approach.

## Setup

1. Start the Wren/3270 bridge (`Bridge_server/`) as usual.
2. Try it out, two ways:
   - Open this `vscode-extension/` folder in VS Code and press `F5`
     (`Run 3270 Bridge Extension`). A dev-host window opens with the
     terminal view already showing, no need to run the command by hand.
   - Or from a terminal, run `./run-dev-host.sh` (or, from inside VS
     Code, **Tasks: Run Task** → `3270 Bridge: Launch Dev Host`). This
     launches an isolated dev-host window with its own profile, so it
     never collides with the window you're already working in.
3. To actually install it day to day: `vsce package` from this folder,
   then install the generated `.vsix`.
4. Set `wren3270.bridgeUrl` if the bridge isn't on `http://localhost:8081`.
5. To run macro files from the command palette, set
   `wren3270.macroRunApiKey` to the bridge's `MACRO_RUN_API_KEY`.

## Commands

| Command | What it does |
|---|---|
| `Wren/3270: Open Terminal View` | Opens the bridge's terminal client in a side panel. |
| `Wren/3270: Reconnect Terminal View` | Reloads the panel (fresh WebSocket session). |
| `Wren/3270: Open Session Viewer` | Opens `/traffic` in its own panel. |
| `Wren/3270: Open Proxy Viewer` | Opens `/logs` in its own panel. |
| `Wren/3270: Open Wire Inspector` | Opens `/wire` in its own panel (viewing only, see note below on replay). |
| `Wren/3270: Run Open Macro File` | Runs the active editor's macro JSON against an LPAR profile you pick, via `/api/macro-run`. |

### A note on the in-page popup tools

Session Viewer, Proxy Viewer (Logs Viewer), and Wire Inspector are
implemented client-side with `window.open(...)`, a real popup window. VS
Code's Simple Browser can't spawn those, so clicking "⇄ Session Viewer",
"≡ Proxy Viewer", or "🔌 Wire Inspector" inside the embedded panel does
nothing visible. `Wren/3270: Open Session Viewer`,
`Wren/3270: Open Proxy Viewer`, and `Wren/3270: Open Wire Inspector`
sidestep that by opening the `/traffic`, `/logs`, and `/wire` routes
directly as their own panels.

Wire Inspector's **replay** button is the one exception: it genuinely
needs a live `window.opener` link back to the session tab to resend a
captured record over that session's actual WebSocket, and a standalone
panel doesn't have that link, so replay silently won't do anything there
either. Viewing captured traffic works fine; use the browser tab (not the
VS Code panel) when you need to replay a record. See the roadmap for the
idea of fixing this properly.

`Open Session Viewer` lands in its own column (to the right of the
terminal view) by calling Simple Browser's internal `simpleBrowser.api.open`
command, which accepts a `viewColumn` option that the public
`simpleBrowser.show` command doesn't. That command isn't part of Simple
Browser's public API, so a future VS Code update could change or remove
it — the code falls back to plain `simpleBrowser.show` if it does, just
without the automatic column placement.

## Settings

| Setting | Default | Purpose |
|---|---|---|
| `wren3270.bridgeUrl` | `http://localhost:8081` | Base URL of the running bridge. |
| `wren3270.macroRunApiKey` | `""` | Must match the bridge's `MACRO_RUN_API_KEY` to run macros from here. |

## What this isn't

This is not a reimplementation of the 3270 terminal inside VS Code's
webview APIs. Opening the bridge's own `tn3270-client.html` as a plain
`http://` page inside a *custom* webview gets silently blocked as mixed
content (blank panel, no visible error), so the commands hand the URL to
VS Code's built-in Simple Browser instead, which already handles that
correctly. The client itself only has to be maintained in one place.

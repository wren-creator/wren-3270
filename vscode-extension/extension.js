const vscode = require('vscode');
const http = require('http');
const https = require('https');

function getConfig() {
  const cfg = vscode.workspace.getConfiguration('wren3270');
  return {
    bridgeUrl: (cfg.get('bridgeUrl') || 'http://localhost:8081').replace(/\/+$/, ''),
    macroRunApiKey: cfg.get('macroRunApiKey') || '',
  };
}

// A custom webview panel can't iframe a plain http:// page — VS Code's
// webview content runs in a context where that gets silently blocked as
// mixed content (blank panel, no visible error). The built-in Simple
// Browser already solves exactly this, so we delegate to it instead of
// reimplementing it.
async function showTerminal(cacheBust) {
  const { bridgeUrl } = getConfig();
  const url = `${bridgeUrl}/tn3270-client.html${cacheBust ? `?_r=${Date.now()}` : ''}`;
  try {
    await vscode.commands.executeCommand('simpleBrowser.show', url);
  } catch (err) {
    vscode.window.showErrorMessage(`Wren/3270: couldn't open the Simple Browser (${err.message}).`);
  }
}

function openTerminal() {
  return showTerminal(false);
}

// The in-page "⇄ Session Viewer" / "≡ Proxy Viewer" / "🔌 Wire Inspector"
// buttons call window.open(...), a real popup window — Simple Browser
// can't spawn those, so the click does nothing when the client is
// embedded. Each is just a server route though, so open it directly as
// its own Simple Browser panel instead of depending on the in-page popup
// working. Wire Inspector's replay button used to need a window.opener
// link back to the session tab for this same reason, but replay now goes
// through the bridge server (routes/wire.js's /api/wire/replay) instead,
// so it works the same whether this is a standalone panel or a browser
// tab — no extension-side change needed for that part.
async function openBridgeRoute(route, label) {
  const { bridgeUrl } = getConfig();
  const url = `${bridgeUrl}${route}`;
  try {
    // simpleBrowser.api.open isn't in Simple Browser's contributed
    // commands (so it won't show in the palette), but it is registered
    // and it's the only one of the two that accepts a viewColumn — that's
    // how we land it in its own column instead of wherever "Beside"
    // happens to land. It's an internal command, not public API, so a
    // future VS Code could change or drop it; fall back to the public
    // simpleBrowser.show (no column control) if it does.
    await vscode.commands.executeCommand('simpleBrowser.api.open', url, { viewColumn: vscode.ViewColumn.Three, preserveFocus: true });
  } catch {
    try {
      await vscode.commands.executeCommand('simpleBrowser.show', url);
    } catch (err) {
      vscode.window.showErrorMessage(`Wren/3270: couldn't open the ${label} (${err.message}).`);
    }
  }
}

function openSessionViewer() {
  return openBridgeRoute('/traffic', 'Session Viewer');
}

function openProxyViewer() {
  return openBridgeRoute('/logs', 'Proxy Viewer');
}

function openWireInspector() {
  return openBridgeRoute('/wire', 'Wire Inspector');
}

function reconnect() {
  return showTerminal(true);
}

function httpJson(url, { method = 'GET', headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const lib = url.startsWith('https:') ? https : http;
    const payload = body ? JSON.stringify(body) : undefined;
    const req = lib.request(url, {
      method,
      headers: {
        'Content-Type': 'application/json',
        ...(payload ? { 'Content-Length': Buffer.byteLength(payload) } : {}),
        ...headers,
      },
    }, res => {
      let data = '';
      res.on('data', chunk => { data += chunk; });
      res.on('end', () => {
        let parsed;
        try { parsed = data ? JSON.parse(data) : {}; } catch { parsed = { raw: data }; }
        if (res.statusCode >= 200 && res.statusCode < 300) resolve(parsed);
        else reject(new Error(parsed.error || `HTTP ${res.statusCode}`));
      });
    });
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

async function runMacroFile() {
  const editor = vscode.window.activeTextEditor;
  if (!editor) {
    vscode.window.showErrorMessage('Wren/3270: open a macro .json file first.');
    return;
  }

  const { bridgeUrl, macroRunApiKey } = getConfig();
  if (!macroRunApiKey) {
    vscode.window.showErrorMessage('Wren/3270: set "wren3270.macroRunApiKey" to the bridge\u2019s MACRO_RUN_API_KEY before running a macro from here.');
    return;
  }

  let macro;
  try {
    macro = JSON.parse(editor.document.getText());
  } catch (err) {
    vscode.window.showErrorMessage(`Wren/3270: the open file isn't valid macro JSON (${err.message}).`);
    return;
  }
  if (!Array.isArray(macro.steps)) {
    vscode.window.showErrorMessage('Wren/3270: the open file has no "steps" array \u2014 is this a macro file?');
    return;
  }

  let profiles = [];
  try {
    profiles = await httpJson(`${bridgeUrl}/api/profiles`);
  } catch (err) {
    vscode.window.showErrorMessage(`Wren/3270: couldn't reach the bridge at ${bridgeUrl} (${err.message}). Is it running?`);
    return;
  }
  if (!profiles.length) {
    vscode.window.showErrorMessage('Wren/3270: the bridge has no LPAR profiles configured (lpars.txt).');
    return;
  }

  const pick = await vscode.window.showQuickPick(
    profiles.map(p => ({ label: p.name, description: `${p.host}:${p.port}`, profile: p })),
    { placeHolder: 'Run this macro against which LPAR profile?' }
  );
  if (!pick) return;

  const output = vscode.window.createOutputChannel('Wren/3270');
  output.show(true);
  output.appendLine(`Running "${macro.name || editor.document.fileName}" against ${pick.profile.name} (${pick.profile.host}:${pick.profile.port})...`);

  try {
    const result = await httpJson(`${bridgeUrl}/api/macro-run`, {
      method: 'POST',
      headers: { 'x-macro-run-key': macroRunApiKey },
      body: {
        host: pick.profile.host,
        port: pick.profile.port,
        tls: !!pick.profile.tls,
        protocol: pick.profile.protocol || '3270',
        macro,
      },
    });
    output.appendLine(JSON.stringify(result, null, 2));
    if (result.status === 'completed') {
      vscode.window.showInformationMessage(`Wren/3270: macro completed.`);
    } else {
      vscode.window.showWarningMessage(`Wren/3270: macro returned "${result.status}" \u2014 ${result.message || ''}`);
    }
  } catch (err) {
    output.appendLine(`ERROR: ${err.message}`);
    vscode.window.showErrorMessage(`Wren/3270: macro run failed (${err.message}).`);
  }
}

function activate(context) {
  context.subscriptions.push(
    vscode.commands.registerCommand('wren3270.openTerminal', openTerminal),
    vscode.commands.registerCommand('wren3270.reconnect', reconnect),
    vscode.commands.registerCommand('wren3270.openSessionViewer', openSessionViewer),
    vscode.commands.registerCommand('wren3270.openProxyViewer', openProxyViewer),
    vscode.commands.registerCommand('wren3270.openWireInspector', openWireInspector),
    vscode.commands.registerCommand('wren3270.runMacroFile', runMacroFile)
  );

  // In a debug/dev-host session (F5, or run-dev-host.sh), open the
  // terminal view right away instead of waiting for it to be invoked by
  // hand — that's the whole point of a dev-host launch. Never do this in
  // a real install: end users open it when they want it.
  if (context.extensionMode === vscode.ExtensionMode.Development) {
    openTerminal();
  }
}

function deactivate() {}

module.exports = { activate, deactivate };

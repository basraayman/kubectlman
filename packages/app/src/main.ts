/**
 * The desktop window: a second front end onto the loopback service, not its host.
 *
 * What that means in code, and why none of it is negotiable:
 *
 * - The engine is NOT restructured to live in here. It stays a separate OS process speaking HTTP
 *   on loopback, which is what lets the CLI and an assistant be clients of the same running thing,
 *   with one writer for collections.
 * - The window loads `http://127.0.0.1:<port>` — the same origin, the same page and the same
 *   bearer the browser front end uses. There is no privileged channel into the service and no
 *   preload exposing anything the page did not already have over HTTP, because there is nothing
 *   for one to expose: everything the UI can do, it does with `fetch` and the launch token.
 * - The service still refuses an unauthenticated request for the UI. The window is not exempt; it
 *   authenticates with the token in the URL fragment exactly as a browser does.
 *
 * Two Electron facts this file is shaped around, both measured here rather than assumed:
 *
 * 1. **`await app.whenReady()` at the top level of an ESM main process never resolves.** Electron
 *    does not pump its message loop until the entry module has finished evaluating, so a top-level
 *    await on `ready` deadlocks the app: the window never opens and nothing is logged. Verified on
 *    Electron 45.7.0 — `isReady()` was still false five seconds in. Everything below therefore
 *    hangs off `app.whenReady().then(...)` and this file has no top-level await.
 * 2. **`utilityProcess.fork` runs the engine's ESM entry on Electron's own Node** (24.23.0 under
 *    Electron 45), which is how the service starts without `ELECTRON_RUN_AS_NODE` and without
 *    shipping a second runtime. That fuse is disabled; see scripts/apply-fuses.mjs.
 */

import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { app, BrowserWindow, dialog, Menu, utilityProcess, type UtilityProcess } from 'electron';
import {
  attach, dataDir, isServiceUrl, waitForService, windowUrl,
  type DiscoveryIo, type Launch,
} from './discovery.js';
import { menuTemplate } from './menu.js';

/**
 * The macOS app menu is built from `app.getName()`, so without this it reads "About Electron",
 * "Hide Electron" and "Quit Electron" — which is what an unpackaged Electron app is called.
 *
 * The same name also picks Electron's own `userData` directory, and THAT is the part worth
 * spelling out. On macOS, naming the app `kubectlman` makes `userData`
 * `~/Library/Application Support/kubectlman` — which is the ENGINE's data directory, mode 0700,
 * holding the launch token, the credential-plugin grants and the run history. Electron would then
 * drop `Cache/`, `GPUCache/` and `Crashpad/` in beside them. (Windows and Linux would not collide:
 * Electron uses `%APPDATA%` and `~/.config` where the engine uses `%LOCALAPPDATA%` and
 * `$XDG_DATA_HOME`. One explicit path is better than three platform rules, two of which happen to
 * be safe.)
 *
 * Both calls are before `whenReady`, which is the only time either can be set.
 */
app.setName('kubectlman');
app.setPath('userData', path.join(app.getPath('appData'), 'kubectlman-app'));

/**
 * Chromium has six connections for one address, and everything that is followed holds one. With six
 * logs open there was none left: no answer to anything, Stop included.
 */
app.commandLine.appendSwitch('ignore-connections-limit', '127.0.0.1');

/** How long to wait for a service we just started. Slow first launches walk PATH for a kubectl. */
const START_TIMEOUT_MS = 45_000;

const io: DiscoveryIo = {
  dataDir: dataDir(),
  readFile: async (file) => (await import('node:fs/promises')).readFile(file, 'utf8'),
  fetch,
  sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
  now: () => Date.now(),
};

/**
 * The engine's built entry, beside this one. `packages/app/dist/main.js` → the engine's
 * `packages/engine/dist/main.js`; a packaged layout keeps the two `dist` directories as siblings
 * under `packages/`, so this holds there too.
 *
 * It is the BUILT entry on purpose. `src/main.ts` needs two experimental flags and a resolve hook,
 * which is what made this app impossible to ship until the build existed.
 */
const engineEntry = fileURLToPath(new URL('../../engine/dist/main.js', import.meta.url));

/**
 * The service this process started, if it started one. Null when the window attached to a service
 * that was already running — `npm start` in a terminal, or another launch of this app.
 *
 * Lifetime, which the design leaves to the builder and which this resolves deliberately: the app
 * stops ONLY a service it started itself, and never one it found. Stopping a service you did not
 * start would kill the CLI's and an assistant's engine out from under them. Leaving behind one you
 * did start would mean quitting the app silently left an HTTP service holding cluster access
 * running, with nothing in the UI to see it or stop it. Real supervision — launchd, systemd, a
 * Windows service — belongs to the packaging milestone; until it exists, "the app cleans up after
 * itself and touches nothing else" is the honest position.
 */
let started: UtilityProcess | null = null;
let launch: Launch | null = null;
let mainWindow: BrowserWindow | null = null;

/* ------------------------------------------------------------------------------ the splash */

/**
 * What the window shows while the service starts, so the first thing a user sees is not a white
 * rectangle. A `data:` URL rather than a file, so no part of this app is ever loaded over
 * `file://` and the `GrantFileProtocolExtraPrivileges` fuse can be turned off without hesitation.
 *
 * It is inert: no script, no network, and a Content-Security-Policy that permits neither.
 */
function splash(message: string, detail = ''): string {
  const page = `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'">
<title>kubectlman</title>
<style>
  :root { color-scheme: dark; }
  body { margin: 0; min-height: 100vh; display: grid; place-items: center; background: #1b1c21;
         color: #8b9099; font: 13px/1.6 ui-sans-serif, -apple-system, system-ui, sans-serif; }
  main { max-width: 32rem; padding: 2rem; text-align: center; }
  h1 { font-size: 13px; letter-spacing: .14em; text-transform: uppercase; color: #ff6c37;
       margin: 0 0 .8rem; }
  p { margin: 0; }
  pre { margin: 1rem 0 0; white-space: pre-wrap; text-align: left; color: #6c7079;
        font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 12px; }
</style></head>
<body><main><h1>kubectlman</h1><p>${escapeHtml(message)}</p>${
    detail === '' ? '' : `<pre>${escapeHtml(detail)}</pre>`
  }</main></body></html>`;
  return `data:text/html;charset=utf-8,${encodeURIComponent(page)}`;
}

/** The splash is the only HTML this process composes, and nothing untrusted reaches it. Still. */
function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) =>
    ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
}

/* --------------------------------------------------------------------------- the lockdown */

/**
 * Where a renderer may go: the service's own origin, and nowhere else, ever.
 *
 * Every hook is attached to every `webContents` the moment it is created, rather than to the one
 * window, so a webContents this file did not make is covered by the same rules.
 *
 * - `will-navigate` and `will-frame-navigate`: a top-level and a sub-frame navigation. The first
 *   does not cover the second, which is why both are here even though the page's own CSP permits
 *   no frames at all.
 * - `will-redirect`: a server redirect off the origin, which `will-navigate` does not see.
 * - `setWindowOpenHandler`: denies unconditionally, including for the service's own origin. The
 *   page has no links and inserts command output as text, never as markup, so there is nothing
 *   legitimate to open — and the one thing a `window.open` here could be is cluster output that
 *   talked a renderer into opening a window. It is not handed to `shell.openExternal` either: that
 *   would turn any string the page displays into a URL the user's browser visits. What does get
 *   there goes through the service, which knows where it came from: see `openLink` in options.ts.
 * - `will-attach-webview`: refused outright. This app has no webview and never will.
 */
function lockDown(contents: Electron.WebContents): void {
  // One predicate for all three events. `launch === null` means the service origin is not known
  // yet (the splash is up), and then nothing is allowed at all.
  const block = (details: Electron.Event & { url: string }): void => {
    if (launch === null || !isServiceUrl(details.url, launch)) details.preventDefault();
  };
  contents.on('will-navigate', (details) => block(details));
  contents.on('will-frame-navigate', (details) => block(details));
  contents.on('will-redirect', (details) => block(details));
  contents.setWindowOpenHandler(() => ({ action: 'deny' }));
  contents.on('will-attach-webview', (e) => e.preventDefault());
}

/**
 * The page holds itself open while something in it would be lost. A browser asks about
 * that in its own words; Electron asks nothing and does nothing, so without this the close button
 * would have stopped working for no reason anybody could see.
 */
function askBeforeLeaving(win: BrowserWindow): void {
  win.webContents.on('will-prevent-unload', (e) => {
    const answer = dialog.showMessageBoxSync(win, {
      type: 'question',
      message: 'Lose what is open here?',
      detail: 'Something is not saved yet, or a shell, a port forward or a change to a cluster is still running.',
      buttons: ['Stay', 'Go on'],
      defaultId: 0,
      cancelId: 0,
    });
    // Preventing the event is what lets the page go.
    if (answer === 1) e.preventDefault();
  });
}

/* ----------------------------------------------------------------------------- the service */

/**
 * Start the engine as a child, with stdout thrown away.
 *
 * `stdio: ['ignore', 'ignore', 'pipe']` is a security choice, not a tidiness one. The engine's
 * launch line carries the token — `open http://127.0.0.1:<port>/#token=…` — so piping stdout
 * anywhere would put it in this process's memory and, with `inherit`, in whatever log a packaged
 * app's stdout lands in. It is dropped at the pipe. stderr is kept, bounded, because a service
 * that fails to start has to be able to say why, and it carries no token.
 *
 * The token is read from the 0600 file instead, which is also how the app finds a service it did
 * not start — one discovery path, not two.
 */
function startService(died: AbortController): UtilityProcess {
  // A window reopened from the dock boots again. Anything this process started and has not been
  // able to reach is stopped first, so `started` never loses the only reference to a live child.
  stopService();
  stderrTail = '';
  exitCode = undefined;
  const child = utilityProcess.fork(engineEntry, [], {
    serviceName: 'kubectlman engine',
    stdio: ['ignore', 'ignore', 'pipe'],
    env: {
      ...process.env,
      KUBECTLMAN_DOWNLOADS: app.getPath('downloads'),
      ...(app.isPackaged && { KUBECTLMAN_LAUNCHER: JSON.stringify(launcher()) }),
    },
  });
  // The one thing the service can ask of the window: which file or folder somebody means. Its page has no
  // way to ask, and what comes back is a path the person picked, which the service then judges.
  child.on('message', (m: { ask?: unknown } | null) => {
    const ask = m?.ask;
    if (ask !== 'kubeconfig' && ask !== 'collections') return;
    void choose(DIALOGS[ask]).then((chosen) => child.postMessage({ ask, chosen }), () => child.postMessage({ ask }));
  });
  child.stderr?.setEncoding('utf8');
  child.stderr?.on('data', (chunk: string) => {
    stderrTail = (stderrTail + chunk).slice(-4000);
  });
  // A service that cannot start is dead in milliseconds, and waiting out the start timeout before
  // saying so is forty-five seconds of a window that looks like it is working.
  child.once('exit', (code) => {
    exitCode = code;
    died.abort();
  });
  return child;
}

const DIALOGS: Record<'kubeconfig' | 'collections', Electron.OpenDialogOptions> = {
  // `~/.kube` is where they usually are, and it is hidden.
  kubeconfig: { title: 'Add a kubeconfig', buttonLabel: 'Add', properties: ['openFile', 'showHiddenFiles', 'dontAddToRecent'] },
  collections: { title: 'A folder for your collections', buttonLabel: 'Use this folder', properties: ['openDirectory', 'createDirectory', 'dontAddToRecent'] },
};

async function choose(options: Electron.OpenDialogOptions): Promise<string | undefined> {
  const { filePaths } = await (mainWindow === null ? dialog.showOpenDialog(options) : dialog.showOpenDialog(mainWindow, options));
  return filePaths[0];
}

let stderrTail = '';
let exitCode: number | undefined;

/** Stop a service this process started. Never called for one it found. */
function stopService(): void {
  if (started === null) return;
  const child = started;
  started = null;
  try { child.kill(); } catch { /* already gone */ }
}

/* ------------------------------------------------------------------------------ the window */

function createWindow(): BrowserWindow {
  const win = new BrowserWindow({
    width: 1280,
    height: 820,
    minWidth: 960,
    minHeight: 600,
    show: false,
    title: 'kubectlman',
    // Painted before any content, so the window is never a white flash on a dark page.
    backgroundColor: '#1b1c21',
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      nodeIntegrationInSubFrames: false,
      sandbox: true,
      webviewTag: false,
      webSecurity: true,
      // No preload. The page talks to the service over HTTP with the launch token and needs
      // nothing from this process; a bridge would be new attack surface for no new capability.
      //
      // An IN-MEMORY session (no `persist:` prefix), so nothing the page holds is written to
      // disk — including the URL fragment that carries the token, and any storage a future
      // version of the page might reach for.
      partition: 'kubectlman',
    },
  });
  /*
   * Nothing the page displays may ask the OS for anything.
   *
   * Chromium treats `http://127.0.0.1` as a SECURE CONTEXT — the localhost exception — so
   * notifications, clipboard-read, geolocation, media capture, WebUSB, serial and HID are all
   * askable from this origin, and the service's `default-src 'none'` CSP has nothing to say about
   * permissions. The page asks for none of them; these three handlers make that a property of the
   * window rather than a property of the page, which matters in a window whose whole job is
   * rendering output from a cluster.
   */
  const { session } = win.webContents;
  session.setPermissionRequestHandler((_contents, _permission, done) => done(false));
  session.setPermissionCheckHandler(() => false);
  session.setDevicePermissionHandler(() => false);

  askBeforeLeaving(win);
  win.once('ready-to-show', () => win.show());
  win.on('closed', () => { mainWindow = null; });
  return win;
}

/** See `menu.ts`. Nothing is pressed on the splash, which has no keys. */
function installMenu(): void {
  Menu.setApplicationMenu(Menu.buildFromTemplate(menuTemplate(process.platform, app.getName(), ({ key, shift }) => {
    if (launch === null || mainWindow === null) return;
    const modifiers: ('meta' | 'control' | 'shift')[] = [process.platform === 'darwin' ? 'meta' : 'control', ...(shift ? ['shift' as const] : [])];
    for (const type of ['keyDown', 'keyUp'] as const) mainWindow.webContents.sendInputEvent({ type, keyCode: key, modifiers });
  })));
}

/* -------------------------------------------------------------------------------- the boot */

/**
 * Boot one window, swallowing nothing. A rejected `loadURL` — the window closed while the service
 * was starting, most often — must not become an unhandled rejection, and must not be silent.
 */
function openWorkbench(win: BrowserWindow): void {
  void boot(win).catch((err: unknown) => {
    if (win.isDestroyed()) return;
    process.stderr.write(`kubectlman: could not open the workbench: ${String(err)}\n`);
  });
}

async function boot(win: BrowserWindow): Promise<void> {
  await win.loadURL(splash('Starting the service…'));

  launch = (await attach(io)) ?? null;
  if (launch === null) {
    const died = new AbortController();
    started = startService(died);
    launch = (await waitForService(io, START_TIMEOUT_MS, 150, died.signal)) ?? null;
  }

  if (launch === null) {
    stopService();
    const why = stderrTail.trim()
      || (exitCode === undefined
        ? `${engineEntry}\nstarted but never answered within ${START_TIMEOUT_MS / 1000}s.`
        : `${engineEntry}\nexited with code ${exitCode} and printed nothing.`
          + '\n\nIs the engine built? Run:  npm run build');
    await win.loadURL(splash(
      'The kubectlman service did not start. Nothing has been run and nothing has changed.',
      why,
    ));
    return;
  }

  // The token travels in the fragment, which is never sent to a server, and this URL is handed
  // straight to loadURL — it is in no argv, no log and no environment variable.
  await win.loadURL(windowUrl(launch));
}

/** The command-line program that comes with the installers: `scripts/build-cli.mjs`. */
const cli = path.join(process.resourcesPath, 'bin', process.platform === 'win32' ? 'kubectlman.exe' : 'kubectlman');

/**
 * What an assistant has to start to use this app. Not this program itself: macOS counts that as the
 * app being open already, and then opening the app does nothing. An AppImage is the exception, since
 * what is in it has no path that lasts: that one starts itself and hands over to the CLI below.
 */
const launcher = (): string[] => (process.env.APPIMAGE === undefined ? [cli, 'mcp'] : [process.env.APPIMAGE, 'mcp']);

/*
 * One app, one service, one writer. A second launch focuses the window that exists rather than
 * starting a second engine — which is the concurrency answer the design names, enforced where a
 * second process would otherwise be created.
 */
if (app.isPackaged && process.argv.includes('mcp')) {
  spawn(cli, ['mcp'], { stdio: 'inherit' }).once('exit', (code) => app.exit(code ?? 1)).once('error', () => app.exit(1));
} else if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.enableSandbox();

  app.on('second-instance', () => {
    if (mainWindow === null) return;
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.focus();
  });

  app.on('web-contents-created', (_e, contents) => lockDown(contents));

  app.whenReady().then(() => {
    installMenu();
    mainWindow = createWindow();
    openWorkbench(mainWindow);

    // macOS: clicking the dock icon with no window open opens one again, against the same service.
    app.on('activate', () => {
      if (mainWindow !== null) return;
      mainWindow = createWindow();
      openWorkbench(mainWindow);
    });
  }, (err: unknown) => {
    process.stderr.write(`kubectlman: electron failed to start: ${String(err)}\n`);
    app.exit(1);
  });

  // Closing the last window ends the app everywhere but macOS, where the convention is to stay in
  // the dock. The service is stopped from `will-quit`, which both paths reach, and not from `before-quit`:
  // the page can still ask to stay open then, and it would be left without a service.
  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') app.quit();
  });

  app.on('will-quit', () => stopService());
}

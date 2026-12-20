const {
  app, BrowserWindow, Tray, Menu, shell, ipcMain,
  Notification, clipboard, nativeImage, dialog, screen,
} = require('electron');
const { autoUpdater } = require('electron-updater');
const path = require('path');
const fs = require('fs');
const http = require('http');
const https = require('https');

app.setAppUserModelId('qBittorrent Desktop');

// Hidden windows (the preloaded add popup) otherwise get the lowest process
// priority, and under heavy CPU load they can take tens of seconds to respond.
app.commandLine.appendSwitch('disable-renderer-backgrounding');

// Accept self-signed / untrusted HTTPS certificates when the user allows it
// (common for self-hosted / Docker qBittorrent behind HTTPS). Gated on config
// so it can be turned off for strict validation. Governs the embedded Web UI;
// the Node API calls use a matching rejectUnauthorized below.
app.on('certificate-error', (event, webContents, url, error, certificate, callback) => {
  if (config.allowUntrustedCerts !== false) {
    event.preventDefault();
    callback(true);
  } else {
    callback(false);
  }
});

// ── Single-instance lock (required for second-instance + file-association) ──
const gotLock = app.requestSingleInstanceLock();
if (!gotLock) { app.quit(); process.exit(0); }

// ── Config ──────────────────────────────────────────────────────────────────
const configPath = path.join(app.getPath('userData'), 'config.json');

const DEFAULT_CONFIG = {
  qbUrl: '',
  username: '',
  password: '',
  startMinimized: false,
  minimizeToTray: true,
  runAtStartup: false,
  clipboardMonitor: true,
  registerMagnetHandler: true,
  allowUntrustedCerts: true,
  autoAddMagnets: false,
  autoAddTorrents: false,
  useQbtAddDialog: false,
  notificationsEnabled: true,
  completionNotifications: true,
  addedNotifications: true,
  updateNotifications: true,
  trayHintNotifications: true,
  pausedByApp: [],
  pauseIncludesSeeding: false,
  autoUpdate: true,
  dismissedUpdateVersion: '',
  magnetPopupTimeout: 12,
  pathMappings: [{ remote: '/downloads', local: 'Z:\\qbittorrent' }],
  windowBounds: { width: 1280, height: 800 },
};

function loadConfig() {
  let cfg = {};
  try {
    if (fs.existsSync(configPath)) cfg = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  } catch (e) {}
  // Migrate the old single remote/local pair to the pathMappings array.
  if (!Array.isArray(cfg.pathMappings) && (cfg.remoteDownloadPath || cfg.localDownloadPath)) {
    cfg.pathMappings = [{
      remote: cfg.remoteDownloadPath || '/downloads',
      local: cfg.localDownloadPath || 'Z:\\qbittorrent',
    }];
  }
  delete cfg.remoteDownloadPath;
  delete cfg.localDownloadPath;
  return { ...DEFAULT_CONFIG, ...cfg };
}

function saveConfig(cfg) {
  try { fs.writeFileSync(configPath, JSON.stringify(cfg, null, 2)); } catch (e) {}
}

let config = loadConfig();

// ── qBittorrent Web API ──────────────────────────────────────────────────────
let qbtCookie = null;

function qbtBaseUrl() {
  if (!config.qbUrl) return null;
  return new URL(config.qbUrl.replace(/\/$/, ''));
}

function qbtGet(apiPath) {
  const base = qbtBaseUrl();
  if (!base) return Promise.resolve(null);
  const mod = base.protocol === 'https:' ? https : http;
  const headers = {
    'Referer': config.qbUrl,
    ...(qbtCookie ? { Cookie: qbtCookie } : {}),
  };
  return new Promise((resolve, reject) => {
    const req = mod.request(
      { hostname: base.hostname, port: parseInt(base.port) || (base.protocol === 'https:' ? 443 : 80), path: apiPath, method: 'GET', headers, rejectUnauthorized: config.allowUntrustedCerts === false },
      (res) => {
        const sc = res.headers['set-cookie'];
        if (sc) qbtCookie = sc.map(c => c.split(';')[0]).join('; ');
        // Only trust successful responses: a server that is mid-restart must not
        // clear the version, but a 200 without the header means it's gone.
        if (res.statusCode >= 200 && res.statusCode < 300) {
          setDockerVersion(res.headers['x-docker-version'] || null);
        }
        let data = '';
        res.on('data', d => (data += d));
        res.on('end', () => resolve({ status: res.statusCode, body: data.trim() }));
      },
    );
    req.on('error', reject);
    req.end();
  });
}

function qbtPost(apiPath, fields) {
  const base = qbtBaseUrl();
  if (!base) return Promise.resolve(null);
  const mod = base.protocol === 'https:' ? https : http;
  const body = new URLSearchParams(fields).toString();
  const headers = {
    'Content-Type': 'application/x-www-form-urlencoded',
    'Content-Length': Buffer.byteLength(body),
    'Referer': config.qbUrl,
    ...(qbtCookie ? { Cookie: qbtCookie } : {}),
  };
  return new Promise((resolve, reject) => {
    const req = mod.request(
      { hostname: base.hostname, port: parseInt(base.port) || (base.protocol === 'https:' ? 443 : 80), path: apiPath, method: 'POST', headers, rejectUnauthorized: config.allowUntrustedCerts === false },
      (res) => {
        const sc = res.headers['set-cookie'];
        if (sc) qbtCookie = sc.map(c => c.split(';')[0]).join('; ');
        let data = '';
        res.on('data', d => (data += d));
        res.on('end', () => resolve({ status: res.statusCode, body: data.trim(), setCookie: sc || [] }));
      },
    );
    req.on('error', reject);
    req.setTimeout(10000, () => req.destroy(new Error('timeout')));
    req.write(body);
    req.end();
  });
}

function qbtPostMultipart(apiPath, files) {
  const base = qbtBaseUrl();
  if (!base) return Promise.resolve(null);
  const mod = base.protocol === 'https:' ? https : http;
  const boundary = '----qBtDesktop' + Date.now().toString(16);
  const parts = [];
  for (const { name, filename, data } of files) {
    parts.push(Buffer.from(
      `--${boundary}\r\nContent-Disposition: form-data; name="${name}"; filename="${filename}"\r\nContent-Type: application/x-bittorrent\r\n\r\n`,
    ));
    parts.push(data);
    parts.push(Buffer.from('\r\n'));
  }
  parts.push(Buffer.from(`--${boundary}--\r\n`));
  const body = Buffer.concat(parts);
  const headers = {
    'Content-Type': `multipart/form-data; boundary=${boundary}`,
    'Content-Length': body.length,
    'Referer': config.qbUrl,
    ...(qbtCookie ? { Cookie: qbtCookie } : {}),
  };
  return new Promise((resolve, reject) => {
    const req = mod.request(
      { hostname: base.hostname, port: parseInt(base.port) || (base.protocol === 'https:' ? 443 : 80), path: apiPath, method: 'POST', headers, rejectUnauthorized: config.allowUntrustedCerts === false },
      (res) => {
        const sc = res.headers['set-cookie'];
        if (sc) qbtCookie = sc.map(c => c.split(';')[0]).join('; ');
        let data = '';
        res.on('data', d => (data += d));
        res.on('end', () => resolve({ status: res.statusCode, body: data.trim() }));
      },
    );
    req.on('error', reject);
    req.write(body);
    req.end();
  });
}

async function ensureLoggedIn() {
  if (!config.username) return true;
  try {
    const res = await qbtPost('/api/v2/auth/login', { username: config.username, password: config.password });
    if (!res || res.status < 200 || res.status >= 300 || /^fail/i.test(res.body)) return false;
    // qBittorrent 4.x answers "Ok."; 5.x answers 204 with an empty body, so the
    // session cookie is what tells success apart.
    return res.body === 'Ok.' || res.body === 'Ok' || res.setCookie.some(c => /SID/i.test(c));
  } catch (e) {
    return false;
  }
}

async function qbtApiCall(fn) {
  try {
    let res = await fn();
    if (res.status === 403) {
      qbtCookie = null;
      await ensureLoggedIn();
      res = await fn();
    }
    return res;
  } catch (e) {
    return null;
  }
}

function isQbtSuccess(res) {
  // qBittorrent returns 200 + "Ok." on success. Accept any 200 that isn't an
  // explicit "Fails." — some versions vary capitalisation or omit the period.
  return res && res.status === 200 && !res.body.toLowerCase().startsWith('fail');
}

async function addMagnetViaApi(magnetUrl) {
  const res = await qbtApiCall(() => qbtPost('/api/v2/torrents/add', { urls: magnetUrl }));
  return isQbtSuccess(res);
}

async function addTorrentFileViaApi(filePath) {
  let fileData;
  try { fileData = fs.readFileSync(filePath); } catch (e) { return false; }
  const res = await qbtApiCall(() =>
    qbtPostMultipart('/api/v2/torrents/add', [{ name: 'torrents', filename: path.basename(filePath), data: fileData }]),
  );
  return isQbtSuccess(res);
}

// ── Windows / Tray ──────────────────────────────────────────────────────────
let mainWindow = null;
let settingsWindow = null;
let magnetPopupWindow = null;
// What the add-confirmation popup is currently offering:
// { kind: 'magnet' | 'torrent', value: <magnet URL | file path>, name }
let pendingAdd = null;
let tray = null;
let clipboardInterval = null;
let lastClipboardText = '';
let isQuitting = false;
let updateDownloaded = false;
let manualUpdateCheck = false;
let dockerVersion = null; // version of the qBittorrent Docker image, if it advertises one

function getMagnetName(magnetUrl) {
  const match = magnetUrl.match(/[?&]dn=([^&]+)/);
  if (match) return decodeURIComponent(match[1].replace(/\+/g, ' ')).slice(0, 80);
  return 'Unknown Torrent';
}

function getIconPath() {
  for (const p of [
    path.join(process.resourcesPath || '', 'assets', 'icon.ico'),
    path.join(__dirname, 'assets', 'icon.ico'),
  ]) {
    if (fs.existsSync(p)) return p;
  }
  return null;
}

function createMainWindow() {
  const bounds = config.windowBounds || { width: 1280, height: 800 };
  mainWindow = new BrowserWindow({
    width: bounds.width, height: bounds.height, x: bounds.x, y: bounds.y,
    minWidth: 800, minHeight: 600,
    title: 'qBittorrent Desktop',
    backgroundColor: '#1a1a2e',
    icon: getIconPath(),
    webPreferences: {
      preload: path.join(__dirname, 'preload-main.js'),
      contextIsolation: false, // needed so preload can patch prototypes before qBt's scripts
      nodeIntegration: false,
      webSecurity: false,
      allowRunningInsecureContent: true,
    },
    show: !config.startMinimized && !process.argv.includes('--hidden'),
    autoHideMenuBar: true,
  });

  loadQbittorrent();

  mainWindow.on('close', (e) => {
    if (!isQuitting && config.minimizeToTray) {
      e.preventDefault();
      mainWindow.hide();
      showTrayNotification('qBittorrent Desktop is running in the tray.', undefined, 'trayHintNotifications');
    } else {
      saveWindowBounds();
      // The hidden add popup would otherwise keep the app running.
      if (!isQuitting) { isQuitting = true; app.quit(); }
    }
  });
  mainWindow.on('closed', () => { mainWindow = null; });
  mainWindow.on('resize', saveWindowBounds);
  mainWindow.on('move', saveWindowBounds);

  mainWindow.webContents.on('did-fail-load', (event, errorCode, errorDescription) => {
    if (errorCode === -3) return;
    mainWindow.webContents.loadFile(path.join(__dirname, 'error.html'), {
      query: { url: config.qbUrl, error: errorDescription },
    });
  });

  watchFileDownloads(mainWindow.webContents.session);

  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (url.startsWith('http') && !url.startsWith(config.qbUrl)) {
      shell.openExternal(url);
      return { action: 'deny' };
    }
    return { action: 'allow' };
  });

  // Append the Docker image version (if the server exposes it) to the title bar.
  mainWindow.webContents.on('page-title-updated', (event, title) => {
    if (dockerVersion) {
      event.preventDefault();
      mainWindow.setTitle(`${title}  —  Docker ${dockerVersion}`);
    }
  });
}

async function loadQbittorrent() {
  if (!mainWindow) return;
  qbtCookie = null; // reset session on reload/URL change
  if (!config.qbUrl) {
    mainWindow.loadFile(path.join(__dirname, 'error.html'));
    openSettings();
    return;
  }
  const url = config.qbUrl.replace(/\/$/, '');
  // Log in with the saved credentials and hand the session to the window, so
  // the Web UI does not ask for them again.
  if (config.username) {
    try {
      if (await ensureLoggedIn() && qbtCookie && mainWindow && !mainWindow.isDestroyed()) {
        for (const pair of qbtCookie.split('; ')) {
          const eq = pair.indexOf('=');
          if (eq <= 0) continue;
          await mainWindow.webContents.session.cookies.set({
            url: url + '/', name: pair.slice(0, eq), value: pair.slice(eq + 1),
            path: '/', httpOnly: true, secure: url.startsWith('https:'),
          });
        }
      }
    } catch (e) { /* the Web UI shows its own login page */ }
  }
  if (!mainWindow || mainWindow.isDestroyed()) return;
  mainWindow.loadURL(url).catch(() => {});
  mainWindow.setTitle('qBittorrent Desktop — ' + url);
}

function saveWindowBounds() {
  if (!mainWindow || mainWindow.isMinimized() || mainWindow.isMaximized()) return;
  config.windowBounds = mainWindow.getBounds();
  saveConfig(config);
}

function createTray() {
  const iconPath = getIconPath();
  const trayIcon = iconPath
    ? nativeImage.createFromPath(iconPath).resize({ width: 16, height: 16 })
    : nativeImage.createEmpty();
  tray = new Tray(trayIcon);
  tray.setToolTip('qBittorrent Desktop');
  tray.on('double-click', showMainWindow);
  updateTrayMenu();
}

function updateTrayMenu() {
  if (!tray) return;
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: `qBittorrent Desktop v${app.getVersion()}`, enabled: false },
    ...(updateDownloaded
      ? [{ label: '⟳ Restart to Install Update', click: restartAndInstall }]
      : []),
    { type: 'separator' },
    { label: 'Open qBittorrent Desktop', click: showMainWindow },
    { type: 'separator' },
    { label: 'Add Magnet from Clipboard', click: addMagnetFromClipboard },
    { label: 'Add .torrent File…', click: addTorrentFromDialog },
    pausedByApp().length
      ? { label: `Resume (${pausedByApp().length} paused)`, click: resumeDownloads }
      : { label: config.pauseIncludesSeeding ? 'Pause All Torrents' : 'Pause All Downloads',
          click: pauseDownloads, enabled: !!config.qbUrl },
    { type: 'separator' },
    { label: 'Settings', click: openSettings },
    { label: "What's New", click: openChangelog },
    // Portable builds can't self-update, so don't offer an action that can't work.
    ...(isPortable ? [] : [{ label: 'Check for Updates', click: checkForUpdatesManual }]),
    { label: 'Open in Browser', click: () => shell.openExternal(config.qbUrl) },
    { type: 'separator' },
    { label: 'Quit', click: () => { isQuitting = true; app.quit(); } },
  ]));
}

function showMainWindow() {
  if (!mainWindow || mainWindow.isDestroyed()) {
    if (isQuitting || !app.isReady()) return;
    createMainWindow();
  }
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
}

// Showing a Windows toast makes Electron auto-create a Start-menu shortcut
// carrying our AppUserModelID. In dev that shortcut points at the bare
// electron.exe (no app path) and can hijack toast activation, so only ever
// show notifications from the packaged app.
function canNotify(category) {
  if (!(app.isPackaged && Notification.isSupported())) return false;
  if (config.notificationsEnabled === false) return false;
  if (category && config[category] === false) return false;
  return true;
}

function showTrayNotification(body, onClick, category) {
  if (!canNotify(category)) return;
  const n = new Notification({ title: 'qBittorrent Desktop', body, icon: getIconPath() || undefined, silent: true });
  n.on('click', onClick || showMainWindow);
  n.show();
}

// ── Pause / resume downloads (tray) ─────────────────────────────────────────
// Stops the unfinished torrents that are currently running, and the seeding
// ones too when pauseIncludesSeeding is on. Remembers exactly which ones it
// stopped so Resume starts those and never a torrent the user had stopped.
const STOPPED_STATES = new Set(['stoppedDL', 'stoppedUP', 'pausedDL', 'pausedUP']);

function pausedByApp() {
  return Array.isArray(config.pausedByApp) ? config.pausedByApp : [];
}

// qBittorrent 5.x names these stop/start; 4.x used pause/resume.
async function qbtTorrentAction(action, hashes) {
  const legacy = { stop: 'pause', start: 'resume' }[action];
  const fields = { hashes: hashes.join('|') };
  let res = await qbtApiCall(() => qbtPost(`/api/v2/torrents/${action}`, fields));
  if (res && res.status === 404) res = await qbtApiCall(() => qbtPost(`/api/v2/torrents/${legacy}`, fields));
  return !!res && res.status === 200;
}

function showPauseError(what) {
  dialog.showMessageBox(mainWindow || undefined, {
    type: 'error', title: `Could not ${what} downloads`,
    message: `Could not ${what} downloads.\n\nMake sure qBittorrent is reachable and credentials are correct in Settings.`,
  });
}

async function pauseDownloads() {
  const res = await qbtApiCall(() => qbtGet('/api/v2/torrents/info'));
  let torrents = null;
  try { torrents = res && res.status === 200 ? JSON.parse(res.body) : null; } catch {}
  if (!Array.isArray(torrents)) return showPauseError('pause');

  const includeSeeding = config.pauseIncludesSeeding === true;
  const hashes = torrents
    .filter((t) => !STOPPED_STATES.has(t.state) && (includeSeeding || t.progress < 1))
    .map((t) => t.hash);
  if (!hashes.length) {
    showTrayNotification(includeSeeding ? 'No running torrents to pause.' : 'No active downloads to pause.');
    return;
  }
  if (!(await qbtTorrentAction('stop', hashes))) return showPauseError('pause');

  config.pausedByApp = [...new Set([...pausedByApp(), ...hashes])];
  saveConfig(config);
  updateTrayMenu();
  const noun = includeSeeding ? 'torrent' : 'download';
  showTrayNotification(`Paused ${hashes.length} ${noun}${hashes.length === 1 ? '' : 's'}.`
    + (includeSeeding ? '' : ' Finished torrents keep seeding.'));
}

async function resumeDownloads() {
  const hashes = pausedByApp();
  if (!hashes.length) return;
  if (!(await qbtTorrentAction('start', hashes))) return showPauseError('resume');

  config.pausedByApp = [];
  saveConfig(config);
  updateTrayMenu();
  showTrayNotification(`Resumed ${hashes.length} torrent${hashes.length === 1 ? '' : 's'}.`);
}

// ── Magnet + torrent handling ────────────────────────────────────────────────
function isMagnetLink(text) {
  return typeof text === 'string' && text.trim().startsWith('magnet:?');
}

async function addMagnetFromClipboard() {
  const text = clipboard.readText().trim();
  if (!isMagnetLink(text)) {
    dialog.showMessageBox(mainWindow || undefined, {
      type: 'info', title: 'No Magnet Link', message: 'No magnet link found in clipboard.',
    });
    return;
  }
  if (await openInQbtDialog({ magnets: [text] })) return;
  const ok = await addMagnetViaApi(text);
  if (ok) {
    showTrayNotification('Magnet link added to qBittorrent.', undefined, 'addedNotifications');
    if (mainWindow && mainWindow.isVisible()) mainWindow.webContents.reload();
  } else {
    dialog.showMessageBox(mainWindow || undefined, {
      type: 'error', title: 'Failed to Add Magnet',
      message: 'Could not add the magnet link.\n\nMake sure qBittorrent is reachable and credentials are correct in Settings.',
    });
  }
}

async function addTorrentFromDialog() {
  const result = await dialog.showOpenDialog(mainWindow || undefined, {
    title: 'Open Torrent File',
    filters: [{ name: 'Torrent Files', extensions: ['torrent'] }],
    properties: ['openFile', 'multiSelections'],
  });
  if (result.canceled || !result.filePaths.length) return;
  if (await openInQbtDialog({ files: result.filePaths })) return;
  for (const filePath of result.filePaths) {
    const ok = await addTorrentFileViaApi(filePath);
    if (!ok) {
      dialog.showMessageBox(mainWindow || undefined, {
        type: 'error', title: 'Failed to Add Torrent',
        message: `Could not add: ${path.basename(filePath)}\n\nCheck that qBittorrent is reachable.`,
      });
      return;
    }
  }
  showTrayNotification(`Added ${result.filePaths.length} torrent(s) to qBittorrent.`, undefined, 'addedNotifications');
  if (mainWindow && mainWindow.isVisible()) mainWindow.webContents.reload();
}

async function handleFileArg(filePath) {
  if (!filePath) return;
  filePath = filePath.trim().replace(/^"|"$/g, ''); // strip quotes Windows sometimes adds
  if (filePath.toLowerCase().endsWith('.torrent') && fs.existsSync(filePath)) {
    if (config.autoAddTorrents) await addTorrentFile(filePath);
    else showAddPopup({ kind: 'torrent', value: filePath, name: path.basename(filePath) });
  }
}

async function addTorrentFile(filePath) {
  if (await openInQbtDialog({ files: [filePath] })) return;
  const ok = await addTorrentFileViaApi(filePath);
  showTrayNotification(ok ? `Added: ${path.basename(filePath)}` : `Failed to add: ${path.basename(filePath)}`, undefined, 'addedNotifications');
  if (ok && mainWindow && mainWindow.isVisible()) mainWindow.webContents.reload();
}

async function handleMagnetArg(magnetUrl) {
  if (!magnetUrl) return;
  handleDetectedMagnet(magnetUrl);
}

// Either add the magnet straight away (if the user opted in) or show the popup.
async function handleDetectedMagnet(magnetUrl) {
  if (!magnetUrl) return;
  if (config.autoAddMagnets) {
    if (await openInQbtDialog({ magnets: [magnetUrl] })) return;
    const ok = await addMagnetViaApi(magnetUrl);
    if (ok) {
      showTrayNotification(`Magnet added: ${getMagnetName(magnetUrl)}`, undefined, 'addedNotifications');
      if (mainWindow && mainWindow.isVisible()) mainWindow.webContents.reload();
    } else {
      dialog.showMessageBox(mainWindow || undefined, {
        type: 'error', title: 'Failed to Add Magnet',
        message: 'Could not add the magnet link.\n\nMake sure qBittorrent is reachable and credentials are correct in Settings.',
      });
    }
  } else {
    showAddPopup({ kind: 'magnet', value: magnetUrl, name: getMagnetName(magnetUrl) });
  }
}

function parseCommandLine(argv) {
  const magnet = argv.find(a => isMagnetLink(a));
  const torrent = argv.find(a => a.toLowerCase().endsWith('.torrent'));
  return { magnet, torrent };
}

// ── Add-confirmation popup (magnets and .torrent files) ─────────────────────
// The popup window is created once, hidden, and kept loaded, so showing it is
// instant even when the CPU is busy (starting a new window can take seconds).
// The auto-dismiss timer only starts once the popup is actually on screen.
let popupLoaded = false;
let popupTimer = null;
let popupShowQueued = false;

function createAddPopupWindow() {
  if (magnetPopupWindow && !magnetPopupWindow.isDestroyed()) return magnetPopupWindow;
  popupLoaded = false;
  magnetPopupWindow = new BrowserWindow({
    width: 420, height: 172,
    alwaysOnTop: true,
    frame: false,
    resizable: false,
    skipTaskbar: true,
    focusable: true,
    backgroundColor: '#16213e',
    webPreferences: {
      preload: path.join(__dirname, 'preload-popup.js'),
      contextIsolation: true,
      nodeIntegration: false,
      backgroundThrottling: false,
    },
    show: false,
    roundedCorners: true,
  });
  magnetPopupWindow.loadFile(path.join(__dirname, 'magnet-popup.html'));
  magnetPopupWindow.webContents.once('did-finish-load', () => {
    popupLoaded = true;
    if (popupShowQueued) presentAddPopup();
  });
  // Keep the window for next time: hide instead of close, except when quitting.
  magnetPopupWindow.on('close', (e) => {
    if (!isQuitting) { e.preventDefault(); hideAddPopup(); }
  });
  magnetPopupWindow.on('closed', () => {
    clearTimeout(popupTimer);
    magnetPopupWindow = null;
    popupLoaded = false;
  });
  return magnetPopupWindow;
}

function hideAddPopup() {
  clearTimeout(popupTimer);
  popupShowQueued = false;
  if (magnetPopupWindow && !magnetPopupWindow.isDestroyed()) magnetPopupWindow.hide();
}

function presentAddPopup() {
  popupShowQueued = false;
  const win = magnetPopupWindow;
  if (!win || win.isDestroyed() || !pendingAdd) return;
  const seconds = Number(config.magnetPopupTimeout) > 0 ? Number(config.magnetPopupTimeout) : 12;
  const { workArea } = screen.getPrimaryDisplay();
  const [W, H] = win.getSize();
  win.setPosition(workArea.x + workArea.width - W - 16, workArea.y + workArea.height - H - 16);
  win.webContents.send('popup-show', pendingAdd.kind, pendingAdd.name, seconds);
  win.show();
  // (Re)start the countdown now that it is visible; a new item restarts it.
  clearTimeout(popupTimer);
  popupTimer = setTimeout(hideAddPopup, seconds * 1000);
}

function showAddPopup(item) {
  pendingAdd = item;
  createAddPopupWindow();
  if (popupLoaded) presentAddPopup();
  else popupShowQueued = true; // shown as soon as the page has loaded
}

// ── Completion notifications ─────────────────────────────────────────────────
const knownProgress = new Map();    // hash → last seen progress (0–1)
const completedHashes = new Set();  // hashes already counted as complete
let completionPollInterval = null;

async function checkCompletions(initialLoad = false) {
  try {
    const res = await qbtApiCall(() => qbtGet('/api/v2/torrents/info'));
    if (!res || res.status !== 200) return;
    const torrents = JSON.parse(res.body);
    // An empty list usually means the server is (re)starting — don't touch state,
    // otherwise the recheck on restart would look like fresh completions.
    if (!Array.isArray(torrents) || torrents.length === 0) return;

    for (const t of torrents) {
      const prev = knownProgress.get(t.hash);
      const done = t.progress >= 1;
      if (done) {
        // Notify only the first time we actually watch a torrent go from
        // incomplete → complete. Already-complete torrents (seeded on startup)
        // and torrents that merely re-check after a server restart are in
        // completedHashes, so they never re-notify.
        if (!initialLoad && !completedHashes.has(t.hash) && prev !== undefined && prev < 1 && canNotify('completionNotifications')) {
          const n = new Notification({
            title: 'Download Complete',
            body: t.name,
            icon: getIconPath() || undefined,
          });
          n.on('click', showMainWindow);
          n.show();
        }
        completedHashes.add(t.hash);
      }
      knownProgress.set(t.hash, t.progress);
    }

    // Prune progress for removed torrents. Keep completedHashes — it's cheap and
    // prevents re-notifying if a torrent briefly disappears during a restart.
    const hashes = new Set(torrents.map(t => t.hash));
    for (const h of [...knownProgress.keys()]) {
      if (!hashes.has(h)) knownProgress.delete(h);
    }
  } catch {}
}

function startCompletionMonitor() {
  if (completionPollInterval) return;
  checkCompletions(true); // seed initial state, no notifications
  completionPollInterval = setInterval(() => checkCompletions(false), 30000);
}

// ── Clipboard monitor ────────────────────────────────────────────────────────
function startClipboardMonitor() {
  if (clipboardInterval) return;
  lastClipboardText = clipboard.readText();
  clipboardInterval = setInterval(() => {
    if (!config.clipboardMonitor) return;
    try {
      const text = clipboard.readText().trim();
      if (text === lastClipboardText) return;
      lastClipboardText = text;
      if (isMagnetLink(text)) handleDetectedMagnet(text);
    } catch (e) {}
  }, 1000);
}

// ── Settings window ──────────────────────────────────────────────────────────
function openSettings() {
  if (settingsWindow) { settingsWindow.focus(); return; }
  const saved = config.settingsBounds || {};
  settingsWindow = new BrowserWindow({
    width: saved.width || 520,
    height: saved.height || 580,
    minWidth: 440,
    minHeight: 420,
    useContentSize: true, // size refers to the web content area (robust across Electron/DPI)
    resizable: true,
    title: 'qBittorrent Desktop — Settings',
    icon: getIconPath(),
    parent: mainWindow || undefined,
    backgroundColor: '#1a1a2e',
    webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, nodeIntegration: false },
    autoHideMenuBar: true,
  });
  settingsWindow.loadFile(path.join(__dirname, 'settings.html'));

  const saveSettingsBounds = () => {
    if (!settingsWindow || settingsWindow.isDestroyed() || settingsWindow.isMinimized() || settingsWindow.isMaximized()) return;
    const cs = settingsWindow.getContentBounds();
    config.settingsBounds = { width: cs.width, height: cs.height };
    saveConfig(config);
  };
  settingsWindow.on('resize', saveSettingsBounds);
  settingsWindow.on('closed', () => { settingsWindow = null; });
}

// ── What's New (changelog from the bundled README) ─────────────────────────
let changelogWindow = null;

function readChangelog() {
  let text;
  try { text = fs.readFileSync(path.join(__dirname, 'README.md'), 'utf8'); } catch (e) { return []; }
  const start = text.indexOf('\n## Changelog');
  if (start < 0) return [];
  const section = text.slice(start + 1).split(/\n## (?!#)/)[0].split('## Changelog')[1] || '';
  const entries = [];
  for (const line of section.split(/\r?\n/)) {
    const h = line.match(/^### v(\d+\.\d+\.\d+)/);
    if (h) entries.push({ version: h[1], notes: [] });
    else if (entries.length && /^- /.test(line)) entries[entries.length - 1].notes.push(line.slice(2).trim());
  }
  return entries;
}

function openChangelog() {
  if (changelogWindow) { changelogWindow.show(); changelogWindow.focus(); return; }
  changelogWindow = new BrowserWindow({
    width: 760, height: 560, minWidth: 520, minHeight: 360,
    title: "qBittorrent Desktop — What's New",
    icon: getIconPath(),
    backgroundColor: '#1a1a2e',
    webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, nodeIntegration: false },
    autoHideMenuBar: true,
  });
  const openOutside = (url) => { if (/^https?:/i.test(url)) shell.openExternal(url); };
  changelogWindow.webContents.setWindowOpenHandler(({ url }) => { openOutside(url); return { action: 'deny' }; });
  changelogWindow.webContents.on('will-navigate', (e, url) => { e.preventDefault(); openOutside(url); });
  changelogWindow.loadFile(path.join(__dirname, 'changelog.html'));
  changelogWindow.on('closed', () => { changelogWindow = null; });
}

ipcMain.handle('get-changelog', () => readChangelog());
ipcMain.handle('open-changelog', () => openChangelog());

// ── qBittorrent's own add-torrent dialog (optional) ─────────────────────────
// Resolves 'ready' once the Web UI can open its add dialog, 'unsupported' when
// the loaded page cannot (login page, qBittorrent 4.x), or 'timeout'.
async function waitForQbtWebUi(timeoutMs) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    if (!mainWindow || mainWindow.isDestroyed()) return 'unsupported';
    try {
      const state = await mainWindow.webContents.executeJavaScript(`(() => {
        if (document.readyState !== 'complete') return 'loading';
        const c = window.qBittorrent && window.qBittorrent.Client;
        if (c && typeof c.createAddTorrentWindow === 'function' && typeof c.uploadTorrentFiles === 'function'
            && document.getElementById('transferList')) return 'ready';
        if (document.getElementById('loginform') || (c && !c.createAddTorrentWindow)) return 'unsupported';
        return 'loading';
      })()`, true);
      if (state !== 'loading') return state;
    } catch (e) { /* page is navigating */ }
    await new Promise(r => setTimeout(r, 300));
  }
  return 'timeout';
}

// Opens qBittorrent's add dialog for the given magnets / .torrent files when the
// "use qBittorrent's add dialog" setting is on. Returns false when the caller
// should add directly instead (setting off, or the Web UI cannot show it).
async function openInQbtDialog({ magnets = [], files = [] }) {
  if (!config.useQbtAddDialog) return false;
  showMainWindow();
  try {
    const torrents = files.map(f => ({ name: path.basename(f), data: fs.readFileSync(f).toString('base64') }));
    if (await waitForQbtWebUi(15000) !== 'ready') return false;
    return await mainWindow.webContents.executeJavaScript(`(() => {
      const client = window.qBittorrent.Client;
      for (const m of ${JSON.stringify(magnets)}) client.createAddTorrentWindow(m, m);
      const t = ${JSON.stringify(torrents)};
      if (t.length) client.uploadTorrentFiles(t.map(x => new File(
        [Uint8Array.from(atob(x.data), ch => ch.charCodeAt(0))], x.name, { type: 'application/x-bittorrent' })));
      return true;
    })()`, true);
  } catch (e) {
    return false;
  }
}

// ── IPC ──────────────────────────────────────────────────────────────────────
ipcMain.handle('get-version', () => app.getVersion());
ipcMain.handle('get-config', () => config);
ipcMain.handle('save-config', (event, newConfig) => {
  const urlChanged = newConfig.qbUrl !== config.qbUrl;
  const certChanged = newConfig.allowUntrustedCerts !== config.allowUntrustedCerts;
  // pausedByApp is owned by the tray actions; the Settings window holds a copy
  // from when it opened, which must not overwrite a pause made since then.
  config = { ...config, ...newConfig, pausedByApp: config.pausedByApp };
  saveConfig(config);
  app.setLoginItemSettings({
    openAtLogin: !!config.runAtStartup,
    args: config.runAtStartup ? ['--hidden'] : [],
  });
  applyMagnetHandler();
  updateTrayMenu();
  if (urlChanged || certChanged) loadQbittorrent();
  return { ok: true };
});
ipcMain.handle('open-settings', () => openSettings());
ipcMain.handle('reload', () => loadQbittorrent());
ipcMain.handle('check-for-updates', () => checkForUpdatesManual());
ipcMain.handle('open-in-browser', () => { if (config.qbUrl) shell.openExternal(config.qbUrl); });

// pia-qbittorrent-docker sets an "X-Docker-Version" header on every Web UI
// response. qbtGet() reports it from each successful call, and the completion
// poller calls it every 30s — so a container updated in place shows its new
// version without restarting the app. null (header absent) strips the suffix.
function setDockerVersion(version) {
  const v = (version || '').toString().trim() || null;
  if (v === dockerVersion) return;
  dockerVersion = v;
  if (mainWindow && !mainWindow.isDestroyed()) {
    const base = mainWindow.getTitle().split('  —  Docker ')[0];
    mainWindow.setTitle(v ? `${base}  —  Docker ${v}` : base);
  }
}

// ── Downloads of completed files (qBittorrent 5.3.0+ Web UI) ───────────────
// The Web UI can download a finished file through torrents/downloadFile. When
// path mapping shows that file is already on this PC, offer to open it there
// instead of copying it over the network. Otherwise the download goes ahead.
const bypassDownloads = new Set();

async function localCopyOfTorrentFile(hash, fileId) {
  const [infoRes, filesRes] = await Promise.all([
    qbtApiCall(() => qbtGet(`/api/v2/torrents/info?hashes=${encodeURIComponent(hash)}`)),
    qbtApiCall(() => qbtGet(`/api/v2/torrents/files?hash=${encodeURIComponent(hash)}`)),
  ]);
  if (!infoRes || infoRes.status !== 200 || !filesRes || filesRes.status !== 200) return null;
  const torrent = JSON.parse(infoRes.body)[0];
  const files = JSON.parse(filesRes.body);
  if (!torrent || !Array.isArray(files)) return null;
  // `file` is the file index; the server also accepts the file's path.
  const file = files.find((f) => String(f.index) === String(fileId)) || files.find((f) => f.name === fileId);
  if (!file) return null;
  // Same location the server streams from: the incomplete-downloads folder
  // while the torrent is unfinished (if one is used), otherwise the save path.
  const base = (torrent.progress < 1 && torrent.download_path) ? torrent.download_path : torrent.save_path;
  const remote = `${String(base).replace(/[/\\]+$/, '')}/${file.name}`;
  const local = mapRemoteToLocal(remote);
  if (local === remote) return null; // no path mapping covers it
  return fs.existsSync(local) ? local : null;
}

async function handleFileDownload(url, hash, fileId) {
  let local = null;
  try { local = await localCopyOfTorrentFile(hash, fileId); } catch {}
  const download = () => {
    if (!mainWindow || mainWindow.isDestroyed()) return;
    bypassDownloads.add(url);
    mainWindow.webContents.downloadURL(url);
  };
  if (!local) return download();

  const { response } = await dialog.showMessageBox(mainWindow || undefined, {
    type: 'question',
    title: 'File already on this PC',
    message: 'This file is already on this PC.',
    detail: local,
    buttons: ['Open', 'Show in Folder', 'Download Anyway', 'Cancel'],
    defaultId: 0,
    cancelId: 3,
  });
  if (response === 0) shell.openPath(local);
  else if (response === 1) shell.showItemInFolder(local);
  else if (response === 2) download();
}

const watchedSessions = new WeakSet();
function watchFileDownloads(session) {
  if (watchedSessions.has(session)) return;
  watchedSessions.add(session);
  session.on('will-download', (event, item) => {
    const url = item.getURL();
    if (bypassDownloads.delete(url)) return; // re-issued by handleFileDownload
    let u;
    try { u = new URL(url); } catch { return; }
    if (!u.pathname.endsWith('/api/v2/torrents/downloadFile')) return;
    const hash = u.searchParams.get('hash');
    const fileId = u.searchParams.get('file');
    if (!hash || fileId === null) return;
    event.preventDefault();
    handleFileDownload(url, hash, fileId);
  });
}

function mapRemoteToLocal(remotePath) {
  const mappings = Array.isArray(config.pathMappings) ? config.pathMappings : [];
  // Pick the mapping whose remote base is the longest matching prefix, so more
  // specific mappings (e.g. /downloads/movies) win over general ones (/downloads).
  let best = null;
  for (const m of mappings) {
    const remoteBase = (m.remote || '').replace(/\/+$/, '');
    if (!remoteBase) continue;
    if (remotePath === remoteBase || remotePath.startsWith(remoteBase + '/')) {
      if (!best || remoteBase.length > best.base.length) {
        best = { base: remoteBase, local: (m.local || '').replace(/[/\\]+$/, '') };
      }
    }
  }
  if (best) {
    const rel = remotePath.slice(best.base.length).replace(/\//g, path.sep);
    return best.local + rel;
  }
  return remotePath;
}

ipcMain.handle('open-local-path', (event, remotePath) => {
  const localPath = mapRemoteToLocal(remotePath);
  try {
    const stat = fs.statSync(localPath);
    if (stat.isDirectory()) shell.openPath(localPath);
    else shell.showItemInFolder(localPath);
  } catch {
    dialog.showMessageBox(mainWindow || undefined, {
      type: 'error',
      title: 'Cannot Open Path',
      message: `Path not found:\n${localPath}\n\nCheck the path mapping in Settings.`,
    });
  }
});

// Contents tab: open the clicked file with its default app, or open the folder.
ipcMain.handle('open-content-path', async (event, remotePath) => {
  const localPath = mapRemoteToLocal(remotePath);
  try {
    if (!fs.existsSync(localPath)) throw new Error('not found');
    const err = await shell.openPath(localPath); // file → default app, folder → Explorer
    if (err) throw new Error(err);
  } catch {
    dialog.showMessageBox(mainWindow || undefined, {
      type: 'error',
      title: 'Cannot Open',
      message: `Could not open:\n${localPath}\n\nCheck the path mapping in Settings.`,
    });
  }
});

// Popup IPC
ipcMain.handle('popup-add', async () => {
  const item = pendingAdd;
  if (!item) return;
  hideAddPopup();
  if (item.kind === 'torrent') {
    await addTorrentFile(item.value);
    return;
  }
  // Keep lastClipboardText as the URL so it won't re-trigger while the link
  // is still in the clipboard, but will fire again if copied a second time.
  lastClipboardText = item.value;
  if (await openInQbtDialog({ magnets: [item.value] })) return;
  const ok = await addMagnetViaApi(item.value);
  if (ok && mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.reload();
});

ipcMain.handle('popup-dismiss', () => {
  hideAddPopup();
  if (pendingAdd && pendingAdd.kind === 'magnet') lastClipboardText = pendingAdd.value;
});

// ── Magnet protocol handler ──────────────────────────────────────────────────
function applyMagnetHandler() {
  if (config.registerMagnetHandler !== false) {
    if (process.defaultApp && process.argv.length >= 2) {
      app.setAsDefaultProtocolClient('magnet', process.execPath, [path.resolve(process.argv[1])]);
    } else {
      app.setAsDefaultProtocolClient('magnet');
    }
  } else {
    app.removeAsDefaultProtocolClient('magnet');
  }
}

// ── Auto-update (electron-updater + GitHub Releases) ─────────────────────────
// Never download or install without asking first — checking for updates is the
// only thing that can happen automatically. But one "Download && Install" click
// is the only permission needed; once given, the download and the eventual
// restart/install proceed on their own without a second confirmation.

// The "restart to install" step has silently no-op'd for some users (works on
// a second attempt). We swallowed autoUpdater's 'error' event, so there was
// no way to see why. Log every stage to a file so a real failure is captured
// instead of guessed at.
const updateLogPath = path.join(app.getPath('userData'), 'update.log');
const UPDATE_LOG_MAX_BYTES = 64 * 1024;
function logUpdate(line) {
  try {
    // Appended to on every check (startup + every 6h), so keep it bounded.
    if (fs.existsSync(updateLogPath) && fs.statSync(updateLogPath).size > UPDATE_LOG_MAX_BYTES) {
      const kept = fs.readFileSync(updateLogPath, 'utf8').slice(-UPDATE_LOG_MAX_BYTES / 2);
      fs.writeFileSync(updateLogPath, `[log truncated]\n${kept}`);
    }
    fs.appendFileSync(updateLogPath, `[${new Date().toISOString()}] ${line}\n`);
  } catch (e) {}
}

// electron-builder sets this only for the portable target. The portable build
// is a single self-contained exe with no install dir or uninstaller, so
// electron-updater's NsisUpdater has nothing to hand off to — updates can
// never apply. Detect it so we don't offer an action that silently no-ops.
const isPortable = !!process.env.PORTABLE_EXECUTABLE_DIR;
function canSelfUpdate() {
  return app.isPackaged && !isPortable;
}

function promptDownloadUpdate(info) {
  // Skip a version the user already said "not now" to, unless they explicitly
  // triggered this check themselves (a manual check should always respond).
  if (!manualUpdateCheck && info.version === config.dismissedUpdateVersion) return;
  dialog.showMessageBox(mainWindow || undefined, {
    type: 'info',
    title: 'Update Available',
    buttons: ['Download && Install', 'Not Now'],
    defaultId: 0,
    cancelId: 1,
    message: `Version ${info.version} is available (you're on v${app.getVersion()}).`,
    detail: 'Download and install it now?',
  }).then((r) => {
    if (r.response === 0) {
      logUpdate(`User confirmed download of ${info.version}. Calling downloadUpdate().`);
      autoUpdater.downloadUpdate().catch((e) => logUpdate(`downloadUpdate() rejected: ${e && e.stack || e}`));
    } else {
      logUpdate(`User declined download of ${info.version}.`);
      config.dismissedUpdateVersion = info.version;
      saveConfig(config);
    }
  });
}

function restartAndInstall() {
  logUpdate('Restarting to install update. Setting isQuitting=true, calling quitAndInstall(true, true).');
  isQuitting = true;
  autoUpdater.quitAndInstall(true, true);
  // If the install actually proceeds, the process exits shortly after this
  // and the line below never runs. If it *does* run, quitAndInstall
  // returned without tearing down the app — that's the bug, caught in the act.
  setTimeout(() => logUpdate('Still running 5s after quitAndInstall() — it did not exit the app.'), 5000);
}

function setupAutoUpdater() {
  // Needs a packaged, installed build + published latest.yml. Portable can't
  // apply an update at all, so don't even check.
  if (!canSelfUpdate()) return;

  autoUpdater.autoDownload = false;
  autoUpdater.autoInstallOnAppQuit = false;
  logUpdate(`setupAutoUpdater: app v${app.getVersion()}, autoUpdate=${config.autoUpdate !== false}`);

  autoUpdater.on('checking-for-update', () => logUpdate('checking-for-update'));
  autoUpdater.on('update-not-available', (info) => logUpdate(`update-not-available (latest is ${info && info.version})`));
  autoUpdater.on('update-available', (info) => {
    logUpdate(`update-available: ${info.version}`);
    promptDownloadUpdate(info);
  });
  autoUpdater.on('download-progress', (p) => logUpdate(`download-progress: ${Math.round(p.percent)}%`));

  autoUpdater.on('update-downloaded', (info) => {
    logUpdate(`update-downloaded: ${info.version} (${info.downloadedFile || 'no path reported'})`);
    updateDownloaded = true;
    updateTrayMenu();
    // Permission was already given at the "Download && Install" prompt — no
    // second confirmation, just a heads-up before restarting.
    showTrayNotification(`Installing update ${info.version}, restarting…`, undefined, 'updateNotifications');
    restartAndInstall();
  });

  // Previously swallowed entirely, which hid the real cause of the "click does
  // nothing, works on the 2nd try" reports. Now logged instead of silenced —
  // the user still isn't nagged with a dialog for a background check failure.
  autoUpdater.on('error', (e) => logUpdate(`error: ${e && e.stack || e}`));

  // Only check automatically when enabled; the tray "Check for Updates" still works.
  if (config.autoUpdate !== false) autoUpdater.checkForUpdates().catch((e) => logUpdate(`checkForUpdates() rejected: ${e && e.stack || e}`));
  // Re-check periodically while the app stays open (every 6 hours).
  setInterval(() => {
    if (config.autoUpdate !== false) autoUpdater.checkForUpdates().catch((e) => logUpdate(`checkForUpdates() rejected: ${e && e.stack || e}`));
  }, 6 * 60 * 60 * 1000);
}

function checkForUpdatesManual() {
  if (isPortable) {
    dialog.showMessageBox(mainWindow || undefined, {
      type: 'info', title: 'Updates',
      message: "The portable build can't update itself.",
      detail: 'Download the latest version manually from the Releases page, or use the installer version for automatic updates.',
      buttons: ['Open Releases Page', 'Close'],
      defaultId: 0,
      cancelId: 1,
    }).then((r) => {
      if (r.response === 0) shell.openExternal('https://github.com/GeorgeAL78/qbittorrent-desktop/releases/latest');
    });
    return;
  }
  if (!app.isPackaged) {
    dialog.showMessageBox(mainWindow || undefined, {
      type: 'info', title: 'Updates',
      message: 'Auto-update is only available in the installed version.',
    });
    return;
  }
  if (updateDownloaded) {
    logUpdate('Manual check clicked while an update was already downloaded — restarting to install directly.');
    restartAndInstall();
    return;
  }
  logUpdate('Manual check for updates triggered.');
  manualUpdateCheck = true;
  autoUpdater.checkForUpdates()
    .then((r) => {
      const latest = r && r.updateInfo && r.updateInfo.version;
      if (!latest || latest === app.getVersion()) {
        dialog.showMessageBox(mainWindow || undefined, {
          type: 'info', title: 'Up to Date',
          message: `You're on the latest version (v${app.getVersion()}).`,
        });
      }
      // Otherwise the 'update-available' handler above shows the prompt.
    })
    .catch((e) => {
      logUpdate(`Manual checkForUpdates() rejected: ${e && e.stack || e}`);
      dialog.showMessageBox(mainWindow || undefined, {
        type: 'error', title: 'Update Check Failed',
        message: 'Could not check for updates. Please try again later.',
      });
    })
    .finally(() => { manualUpdateCheck = false; });
}

// ── App lifecycle ────────────────────────────────────────────────────────────
app.on('second-instance', async (event, commandLine) => {
  showMainWindow();
  const { magnet, torrent } = parseCommandLine(commandLine);
  if (magnet) await handleMagnetArg(magnet);
  if (torrent) await handleFileArg(torrent);
});

app.whenReady().then(async () => {
  createMainWindow();
  createTray();
  createAddPopupWindow();
  startClipboardMonitor();
  startCompletionMonitor();
  setupAutoUpdater();

  applyMagnetHandler();

  // Handle magnet/torrent passed on first launch
  const { magnet, torrent } = parseCommandLine(process.argv.slice(1));
  if (magnet) await handleMagnetArg(magnet);
  if (torrent) await handleFileArg(torrent);
});

// macOS: magnet links from browser
app.on('open-url', async (event, url) => {
  event.preventDefault();
  if (isMagnetLink(url)) await handleMagnetArg(url);
});

app.on('window-all-closed', () => { if (isQuitting) app.quit(); });
// Windows shutdown/restart/logoff: quit cleanly instead of letting Windows
// force-kill the process tree after the "preventing shutdown" grace period.
app.on('session-end', () => { isQuitting = true; app.quit(); });
app.on('activate', () => {
  if (BrowserWindow.getAllWindows().length === 0) createMainWindow();
  else showMainWindow();
});
app.on('before-quit', () => {
  isQuitting = true;
  if (clipboardInterval) clearInterval(clipboardInterval);
  if (completionPollInterval) clearInterval(completionPollInterval);
});

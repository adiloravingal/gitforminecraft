// Electron desktop shell. All logic lives in ./core so the same app also runs headless.
// Closing the window keeps the app running in the menu bar / system tray so it
// can keep syncing the world over Wi-Fi while you play.
const { app, BrowserWindow, shell, dialog, ipcMain, Tray, Menu, nativeImage, Notification } = require('electron');
const path = require('path');
const { startCore } = require('./core/server');

const ASSETS = path.join(__dirname, '..', 'assets');
let core;
let win;
let tray = null;
let quitting = false;
let hintShown = false;

if (!app.requestSingleInstanceLock()) app.quit();
app.on('second-instance', showWindow);
app.on('activate', showWindow);

function showWindow() {
  if (!win) return;
  if (win.isMinimized()) win.restore();
  win.show();
  win.focus();
}

function statusText(s) {
  const L = s.remoteLock;
  if (s.hosting) return `You are hosting · ${s.players.length} online`;
  if (L && s.lockFresh && L.machineId !== s.me.machineId) return `${L.hostName} is hosting`;
  if (!s.settings.repoUrl) return 'Not set up';
  return 'Nobody is hosting';
}

function createTray() {
  try {
    const mac = process.platform === 'darwin';
    let img = nativeImage.createFromPath(path.join(ASSETS, mac ? 'trayTemplate.png' : 'tray.png')).resize({ width: mac ? 16 : 20, height: mac ? 16 : 20 });
    if (mac) img.setTemplateImage(true);
    tray = new Tray(img);
    tray.setToolTip('GitForMinecraft');
    tray.on('click', showWindow);
    const update = (s) => {
      const text = statusText(s);
      tray.setToolTip(`GitForMinecraft — ${text}`);
      tray.setContextMenu(Menu.buildFromTemplate([
        { label: text, enabled: false },
        { type: 'separator' },
        { label: 'Open GitForMinecraft', click: showWindow },
        { label: 'Quit', click: () => app.quit() },
      ]));
    };
    update(core.host.snapshot());
    let last = '';
    core.host.on('state', (s) => { const t = statusText(s); if (t !== last) { last = t; update(s); } });
  } catch {
    tray = null; // some Linux desktops have no tray; closing then quits normally
  }
}

app.whenReady().then(async () => {
  core = await startCore({ openFolder: (p) => shell.openPath(p) });

  ipcMain.handle('pick-folder', async () => {
    const r = await dialog.showOpenDialog(win, { properties: ['openDirectory'], title: 'Pick a Minecraft world folder (contains level.dat)' });
    return r.canceled ? null : r.filePaths[0];
  });

  win = new BrowserWindow({
    width: 1180,
    height: 800,
    minWidth: 760,
    minHeight: 560,
    title: 'GitForMinecraft',
    icon: path.join(ASSETS, 'icon.png'),
    backgroundColor: '#101214',
    webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true },
  });
  win.removeMenu();
  win.loadURL(core.url);
  win.webContents.setWindowOpenHandler(({ url }) => { shell.openExternal(url); return { action: 'deny' }; });
  createTray();

  // Windows/Linux: download updates in the background and install on quit.
  // (macOS needs a paid Apple signature for that, so the app shows a Download button instead.)
  if (app.isPackaged && process.platform !== 'darwin') {
    try {
      const { autoUpdater } = require('electron-updater');
      autoUpdater.checkForUpdatesAndNotify().catch(() => {});
      setInterval(() => autoUpdater.checkForUpdatesAndNotify().catch(() => {}), 6 * 3600 * 1000);
    } catch {}
  }

  // Close button → keep running in the tray (keeps Wi-Fi sync going while you play).
  win.on('close', (e) => {
    if (quitting) return;
    e.preventDefault();
    if (!tray) { app.quit(); return; } // no tray: closing = quitting (with the hosting check)
    win.hide();
    if (!hintShown && Notification.isSupported()) {
      hintShown = true;
      new Notification({
        title: 'GitForMinecraft is still running',
        body: `It keeps your world synced in the ${process.platform === 'darwin' ? 'menu bar' : 'system tray'}. Use Quit there to exit.`,
      }).show();
    }
  });
});

// Quitting (tray → Quit, Cmd+Q, or window closed without a tray):
// never leave while hosting without stopping the server and uploading the world.
app.on('before-quit', async (e) => {
  if (quitting) return;
  if (!core || !core.host.state.hosting) { quitting = true; core && core.host.shutdown().catch(() => {}); return; }
  e.preventDefault();
  showWindow();
  const { response } = await dialog.showMessageBox(win, {
    type: 'question',
    buttons: ['Stop server, upload & quit', 'Cancel'],
    defaultId: 0,
    cancelId: 1,
    message: 'You are hosting the world.',
    detail: 'Quitting will stop the server, upload the world to GitHub and let someone else host.',
  });
  if (response !== 0) return;
  quitting = true;
  try { await core.host.shutdown(); } catch {}
  app.quit();
});

app.on('window-all-closed', () => { if (!tray) app.quit(); });

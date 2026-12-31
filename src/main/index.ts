import { homedir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { app, BrowserWindow, Menu, nativeTheme, net, shell } from 'electron'
import { OMARCHY_CHANNEL } from '@shared/api'
import { APP_NAME } from '@shared/app'
import windowIcon from '../../build/icon.png?asset'
import { ConnectionStore } from './connection-store'
import { DriverHost } from './driver-host-client'
import { HistoryStore } from './history-store'
import { registerIpc, TITLE_BAR_HEIGHT } from './ipc'
import { passwordStore } from './keyring'
import { hyprlandFolder, Omarchy } from './omarchy'
import { TabStore } from './tab-store'
import { installerFor, packageType, UPDATED_ARGUMENT } from './update-install'
import { Updater } from './updater'

let mainWindow: BrowserWindow | null = null
const host = new DriverHost()
/** Followed from the start: Electron takes longer to be ready than this does, so the window need not wait for it. */
const omarchy = new Omarchy({
  home: homedir(),
  hyprland: hyprlandFolder(process.env),
  onChange: (theme) => mainWindow?.webContents.send(OMARCHY_CHANNEL, theme),
})
const omarchyRead = process.platform === 'linux' ? omarchy.start() : Promise.resolve()

// Read by Chromium as it starts, so it has to be said before the app is ready.
const keyring = passwordStore(process.platform, process.env, app.commandLine.hasSwitch('password-store'))
if (keyring) app.commandLine.appendSwitch('password-store', keyring)

function createWindow(): void {
  const theme = omarchy.theme()
  const dark = theme ? theme.mode === 'dark' : nativeTheme.shouldUseDarkColors
  const window = new BrowserWindow({
    title: APP_NAME,
    width: 1360,
    height: 860,
    // A tiling window manager gives a window the room it has. Asked for more, the page
    // would be laid out wider than the window and cut off at its edge.
    ...(process.platform === 'linux' ? { minWidth: 480, minHeight: 320 } : { minWidth: 900, minHeight: 560 }),
    show: false,
    // macOS takes the icon from the app bundle; elsewhere the window carries it.
    ...(process.platform === 'darwin' ? {} : { icon: windowIcon }),
    backgroundColor: theme?.colors.background ?? (dark ? '#14161b' : '#ffffff'),
    titleBarStyle: 'hidden',
    titleBarOverlay:
      process.platform === 'darwin'
        ? undefined
        : {
            color: dark ? '#191c22' : '#f6f6f4',
            symbolColor: dark ? '#e6e8ee' : '#1c1d21',
            height: TITLE_BAR_HEIGHT,
          },
    trafficLightPosition: { x: 14, y: 12 },
    webPreferences: {
      preload: join(__dirname, '../preload/index.js'),
      sandbox: true,
      contextIsolation: true,
    },
  })
  mainWindow = window

  // Shown once there is something to see. On Wayland "ready-to-show" sometimes never comes while a debugger
  // is attached, as in the smoke test, so a page that has loaded is enough. The window has its color by then.
  const show = () => {
    if (!window.isDestroyed() && !window.isVisible()) window.show()
  }
  window.once('ready-to-show', show)
  window.webContents.once('did-finish-load', show)
  window.on('closed', () => {
    if (mainWindow === window) mainWindow = null
    // The tabs that owned the sessions went with the window.
    void host.closeSessions()
  })

  // The window only ever shows the app itself; anything else opens in the browser.
  window.webContents.setWindowOpenHandler(({ url }) => {
    if (url.startsWith('https://')) void shell.openExternal(url)
    return { action: 'deny' }
  })
  window.webContents.on('will-navigate', (event) => event.preventDefault())

  if (!app.isPackaged) {
    window.webContents.on('before-input-event', (_event, input) => {
      // F12 alone: Ctrl+F12 opens the list of a result's columns.
      if (input.type === 'keyDown' && input.key === 'F12' && !input.control && !input.meta && !input.alt && !input.shift) {
        window.webContents.toggleDevTools()
      }
    })
  }

  const devServer = process.env.ELECTRON_RENDERER_URL
  if (!app.isPackaged && devServer) void window.loadURL(devServer)
  else void window.loadFile(join(__dirname, '../renderer/index.html'))
}

function installMenu(): void {
  if (process.platform === 'darwin') {
    // macOS needs an Edit menu for copy and paste to work at all.
    Menu.setApplicationMenu(
      Menu.buildFromTemplate([
        { role: 'appMenu' },
        { role: 'editMenu' },
        { label: 'Window', submenu: [{ role: 'minimize' }, { role: 'zoom' }, { role: 'togglefullscreen' }] },
      ]),
    )
  } else {
    // The default menu would claim Ctrl+W and Ctrl+R, which belong to tabs and the editor.
    Menu.setApplicationMenu(null)
  }
}

/**
 * Where a new version waits to be installed: a cache folder, which a roaming
 * profile does not carry around. Not "hedgerow-updater", which the Windows
 * installer fills with a copy of itself for a kind of updater this app does not use.
 */
function updatesFolder(): string {
  const local = process.env.LOCALAPPDATA
  if (process.platform === 'win32' && local && isAbsolute(local)) return join(local, APP_NAME, 'Updates')
  const cache = process.env.XDG_CACHE_HOME || join(homedir(), '.cache')
  if (process.platform === 'linux' && isAbsolute(cache)) return join(cache, 'hedgerow', 'updates')
  return join(app.getPath('temp'), 'hedgerow-updates')
}

function createUpdater(): Updater {
  // Electron's own fetch, so the system's proxy settings apply.
  const fetch = (url: string, init: { headers: Record<string, string>; signal: AbortSignal }) =>
    net.fetch(url, { ...init, credentials: 'omit', cache: 'no-store' })
  return new Updater({
    check: {
      fetch,
      current: app.getVersion(),
      platform: process.platform,
      // An Intel build on an Apple silicon Mac should be offered the build made for that Mac.
      arch: app.runningUnderARM64Translation ? 'arm64' : process.arch,
      packaged: app.isPackaged ? packageType(process.resourcesPath) : null,
    },
    fetchFile: fetch,
    installer: installerFor({
      name: app.getName(),
      platform: process.platform,
      packaged: app.isPackaged,
      executable: process.execPath,
      appImage: process.env.APPIMAGE,
      args: process.argv.slice(1),
    }),
    folder: updatesFolder(),
    quit: () => app.quit(),
  })
}

function start(): void {
  const updater = createUpdater()

  app.on('second-instance', () => {
    if (!mainWindow) return
    if (mainWindow.isMinimized()) mainWindow.restore()
    mainWindow.focus()
  })

  void app.whenReady().then(async () => {
    await omarchyRead

    // One file holds the saved connections, the tabs that were open and what was run.
    const db = new DatabaseSync(join(app.getPath('userData'), 'app.db'))
    // A write-ahead log: a save then waits for the disk once instead of several times, which a long
    // Run all, saving its history as it goes, would otherwise feel. Saved connections and kept tabs
    // still wait for the disk; the history, which can do without its last statements, does not.
    db.exec('PRAGMA journal_mode = WAL')
    const store = new ConnectionStore(db)
    const tabs = new TabStore(db)
    const history = new HistoryStore(db)
    registerIpc({ store, tabs, history, host, updater, omarchy, window: () => mainWindow })
    installMenu()
    createWindow()
    // Later, because the installer that started this version may still be finishing.
    setTimeout(() => void updater.clearDownloads(), 60_000).unref()

    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) createWindow()
    })
  })

  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') app.quit()
  })

  let stopping = false
  app.on('before-quit', (event) => {
    if (stopping) return
    // Quit a moment later, once running statements have been stopped. Cut off instead,
    // a statement would finish on the server, and commit, after the app is gone.
    // A downloaded update is installed only then, for the same reason.
    stopping = true
    event.preventDefault()
    void host
      .shutdown()
      .finally(() => updater.finish())
      .finally(() => app.quit())
  })
}

/**
 * A copy started by an update can find the version it replaces still closing.
 * It waits a few seconds for that one to go, rather than handing over to it.
 */
async function waitForTheOldVersion(): Promise<boolean> {
  for (let attempt = 0; attempt < 50; attempt++) {
    await new Promise((resolve) => setTimeout(resolve, 200))
    if (app.requestSingleInstanceLock()) return true
  }
  return false
}

if (app.requestSingleInstanceLock()) {
  start()
} else if (process.argv.includes(UPDATED_ARGUMENT)) {
  void waitForTheOldVersion().then((only) => (only ? start() : app.quit()))
} else {
  app.quit()
}

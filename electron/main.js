const {
  app,
  BrowserWindow,
  clipboard,
  ipcMain,
  nativeTheme,
  session,
  shell,
  systemPreferences
} = require('electron')
const os = require('os')
const path = require('path')
const PearRuntime = require('pear-runtime')
const FramedStream = require('framed-stream')

const { isMac, isLinux, isWindows } = require('which-runtime')
const { command, flag } = require('paparam')
const pkg = require('../package.json')
const { name, productName, version, upgrade } = pkg

const protocol = name
const mainWorkerSpecifier = '/workers/main.js'

const workers = new Map()
const sidecars = new Set() // the Bare worker processes, so quitting ends them

// Ask each worker to leave the swarm, then make sure it is gone
function killWorkers() {
  for (const sidecar of sidecars) {
    sidecar.kill('SIGTERM')
    setTimeout(() => sidecar.kill('SIGKILL'), 2000).unref()
  }
}

const appName = productName ?? name

const cmd = command(
  appName,
  flag('--storage <dir>', 'pass custom storage to pear-runtime'),
  flag('--no-updates', 'start without OTA updates'),
  flag('--no-sandbox', 'start without Chromium sandbox').hide()
)

cmd.parse(app.isPackaged ? process.argv.slice(1) : process.argv.slice(2))

const pearStore = cmd.flags.storage
const updates = cmd.flags.updates

if (pearStore) app.setPath('userData', pearStore)

// WT_FAKE_MEDIA=1: Chromium's fake microphone and no permission prompt, with
// sound off, for the live call end-to-end run (npm run e2e:call)
if (process.env.WT_FAKE_MEDIA) {
  app.commandLine.appendSwitch('use-fake-device-for-media-stream')
  app.commandLine.appendSwitch('use-fake-ui-for-media-stream')
  app.commandLine.appendSwitch('mute-audio')
}

ipcMain.on('pkg', (evt) => {
  evt.returnValue = pkg
})

function getAppPath() {
  if (!app.isPackaged) return null
  if (isLinux && process.env.APPIMAGE) return process.env.APPIMAGE
  if (isWindows) return process.execPath
  return path.join(process.resourcesPath, '..', '..')
}

function sendToAll(name, data) {
  for (const win of BrowserWindow.getAllWindows()) {
    if (!win.isDestroyed()) win.webContents.send(name, data)
  }
}

function shouldUpdate() {
  if (!updates) return false

  if (isWindows) {
    const isMsix = process.windowsStore ?? false
    if (isMsix) {
      return app.isPackaged
    }
    return false
  }

  if (isMac) {
    if (process.mas) {
      return false
    }
    return app.isPackaged
  }

  // TODO: Linux Snap and Flatpak should not update.
  return app.isPackaged
}

function getWorker(specifier) {
  if (workers.has(specifier)) return workers.get(specifier)
  const appPath = getAppPath()
  let dir = null
  if (pearStore) {
    console.log('pear store: ' + pearStore)
    dir = pearStore
  } else if (appPath === null) {
    dir = path.join(os.tmpdir(), 'pear', appName)
  } else {
    const isSnap = !!process.env.SNAP_USER_COMMON
    const linuxConfigHome = process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config')
    dir = isMac
      ? path.join(os.homedir(), 'Library', 'Application Support', appName)
      : isLinux
        ? isSnap
          ? path.join(process.env.SNAP_USER_COMMON, appName)
          : path.join(linuxConfigHome, appName)
        : path.join(os.homedir(), 'AppData', 'Local', appName)
  }

  const extension = isLinux ? '.AppImage' : isMac ? '.app' : '.msix'

  const worker = PearRuntime.run(require.resolve('..' + specifier), [
    shouldUpdate(),
    version,
    upgrade,
    productName + extension,
    dir,
    appPath
  ])
  const pipe = new FramedStream(worker)
  sidecars.add(worker)
  worker.once('exit', () => sidecars.delete(worker))

  function sendWorkerStdout(data) {
    sendToAll('pear:worker:stdout:' + specifier, data)
  }
  function sendWorkerStderr(data) {
    sendToAll('pear:worker:stderr:' + specifier, data)
  }
  function sendWorkerIPC(data) {
    sendToAll('pear:worker:ipc:' + specifier, data)
  }
  function onBeforeQuit() {
    pipe.destroy()
    killWorkers()
  }
  ipcMain.handle('pear:worker:writeIPC:' + specifier, (evt, data) => {
    return pipe.write(data)
  })
  workers.set(specifier, pipe)
  pipe.on('data', sendWorkerIPC)
  worker.stdout.on('data', sendWorkerStdout)
  worker.stderr.on('data', sendWorkerStderr)
  worker.once('exit', (code) => {
    app.removeListener('before-quit', onBeforeQuit)
    ipcMain.removeHandler('pear:worker:writeIPC:' + specifier)
    pipe.removeListener('data', sendWorkerIPC)
    worker.stdout.removeListener('data', sendWorkerStdout)
    worker.stderr.removeListener('data', sendWorkerStderr)
    sendToAll('pear:worker:exit:' + specifier, code)
    workers.delete(specifier)
  })
  app.on('before-quit', onBeforeQuit)
  return pipe
}

async function createWindow() {
  const win = new BrowserWindow({
    width: 1080,
    height: 720,
    minWidth: 420,
    minHeight: 560,
    title: appName,
    titleBarStyle: 'hiddenInset',
    trafficLightPosition: { x: 18, y: 20 },
    vibrancy: 'sidebar',
    visualEffectState: 'followWindow',
    backgroundColor: '#00000000',
    webPreferences: {
      autoplayPolicy: 'no-user-gesture-required',
      // the review pass runs in a hidden window; keep its timers at full speed
      backgroundThrottling: !process.env.WT_CAPTURE && !process.env.WT_E2E,
      preload: path.join(__dirname, '..', 'electron', 'preload.js'),
      sandbox: true,
      nodeIntegration: false,
      contextIsolation: true
    }
  })

  // In development, echo the renderer's console into this terminal
  if (!app.isPackaged) {
    win.webContents.on('console-message', (evt) => {
      console.log(`[renderer:${evt.level}] ${evt.message} (${evt.sourceId}:${evt.lineNumber})`)
    })
  }

  const devServerUrl = process.env.PEAR_DEV_SERVER_URL

  if (devServerUrl) {
    await win.loadURL(devServerUrl)
    win.webContents.openDevTools()
    return
  }

  // WT_SCENARIO=<name> opens the mock in that state (see renderer/mock.js)
  // WT_MOCK=1 (implied by the review and test modes) swaps in renderer/mock.js
  const query = {}
  if (process.env.WT_SCENARIO) query.scenario = process.env.WT_SCENARIO
  const script = process.env.WT_E2E_SCRIPT || 'e2e.js'
  if (
    process.env.WT_MOCK ||
    process.env.WT_SCENARIO ||
    process.env.WT_CAPTURE ||
    (process.env.WT_E2E && script === 'e2e.js')
  ) {
    query.mock = '1'
  }
  if (process.env.WT_E2E_ROLE) query.role = process.env.WT_E2E_ROLE
  // WT_STUN=off (LAN only) or a stun: URL overrides the calls setting
  if (process.env.WT_STUN) query.stun = process.env.WT_STUN
  await win.loadFile(path.join(__dirname, '..', 'renderer', 'index.html'), { query })

  // WT_CAPTURE=<dir> screenshots every mock scenario, for design review
  if (process.env.WT_CAPTURE) captureStates(win, process.env.WT_CAPTURE)
  // WT_E2E=<dir> clicks through the whole app (renderer/e2e.js)
  if (process.env.WT_E2E) runEndToEnd(win, process.env.WT_E2E)
}

async function runEndToEnd(win, dir) {
  const fs = require('fs')
  fs.mkdirSync(dir, { recursive: true })
  const run = (js) => win.webContents.executeJavaScript(js)
  const script = process.env.WT_E2E_SCRIPT || 'e2e.js'
  // WT_E2E_SHARED=<file> lets two instances hand each other values (an invite)
  const sharedFile = process.env.WT_E2E_SHARED
  const readShared = () => {
    try {
      return JSON.parse(fs.readFileSync(sharedFile, 'utf-8'))
    } catch {
      return {}
    }
  }
  let syncing = null
  if (sharedFile) {
    syncing = setInterval(() => {
      run(`window.__shared = ${JSON.stringify(readShared())}`).catch(() => {})
    }, 300)
  }
  await run(`import('./${script}').then((m) => { window.__e2e = m })`)
  const count = await run('window.__e2e.steps.length')
  const results = []
  for (let i = 0; i < count; i++) {
    const result = await run(`window.__e2e.runStep(${i})`)
    if (sharedFile && result.publish) {
      fs.writeFileSync(sharedFile, JSON.stringify({ ...readShared(), ...result.publish }))
    }
    const file = String(i + 1).padStart(2, '0') + '.png'
    try {
      const image = await win.webContents.capturePage()
      fs.writeFileSync(path.join(dir, file), image.toPNG())
    } catch (err) {
      console.log(`# screenshot ${file} failed: ${err.message}`)
    }
    results.push({ ...result, screenshot: file })
    console.log(
      `${result.ok ? 'ok' : 'not ok'} ${i + 1} - ${result.name}${result.error ? ' # ' + result.error : ''}`
    )
  }
  clearInterval(syncing)
  fs.writeFileSync(path.join(dir, 'results.json'), JSON.stringify(results, null, 2))
  const failed = results.filter((r) => !r.ok).length
  console.log(`# ${count - failed}/${count} passed`)
  // app.exit skips before-quit, so end the workers here
  killWorkers()
  setTimeout(() => app.exit(failed ? 1 : 0), 500)
}

async function captureStates(win, dir) {
  const fs = require('fs')
  fs.mkdirSync(dir, { recursive: true })
  // WT_THEME=light|dark and WT_SIZE=<w>x<h> vary the review pass
  if (process.env.WT_THEME) nativeTheme.themeSource = process.env.WT_THEME
  if (process.env.WT_SIZE) win.setSize(...process.env.WT_SIZE.split('x').map(Number))
  const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
  const run = (js) => win.webContents.executeJavaScript(js)
  const shots = JSON.parse(await run('JSON.stringify(window.__captures)'))
  for (const [name, js, delay] of shots) {
    await run(js)
    await wait(delay)
    const image = await win.webContents.capturePage()
    fs.writeFileSync(path.join(dir, name + '.png'), image.toPNG())
  }
  killWorkers()
  app.quit()
}

ipcMain.handle('pear:applyUpdate', () => {
  const pipe = getWorker(mainWorkerSpecifier)

  return new Promise((resolve, reject) => {
    function onData(data) {
      const message = data.toString()

      if (message === 'pear:updateApplied') {
        pipe.removeListener('data', onData)
        resolve()
      }
    }

    pipe.on('data', onData)
    pipe.write('pear:applyUpdate')
  })
})
ipcMain.handle('app:openMicSettings', () =>
  shell.openExternal('x-apple.systempreferences:com.apple.preference.security?Privacy_Microphone')
)
ipcMain.handle('app:writeClipboard', (evt, text) => clipboard.writeText(String(text)))
ipcMain.handle('app:readClipboard', () => clipboard.readText())
ipcMain.handle('pear:startWorker', (evt, filename) => {
  getWorker(filename)
  return true
})
ipcMain.handle('app:afterUpdate', () => {
  if (isLinux && process.env.APPIMAGE) {
    app.relaunch({
      execPath: process.env.APPIMAGE,
      args: [
        '--appimage-extract-and-run',
        ...process.argv.slice(1).filter((arg) => arg !== '--appimage-extract-and-run')
      ]
    })
  } else if (!isWindows) {
    app.relaunch()
  }
  app.quit()
})

// The renderer records with getUserMedia. Grant it the microphone and nothing else.
function allowMicrophone() {
  session.defaultSession.setPermissionCheckHandler((wc, permission) => permission === 'media')
  session.defaultSession.setPermissionRequestHandler((wc, permission, callback, details) => {
    const audioOnly = !details.mediaTypes || details.mediaTypes.every((type) => type === 'audio')
    callback(permission === 'media' && audioOnly)
  })
  if (isMac) systemPreferences.askForMediaAccess('microphone').catch(() => {})
}

function handleDeepLink(url) {
  console.log('deep link:', url)
}

app.setAsDefaultProtocolClient(protocol)

app.on('open-url', (evt, url) => {
  evt.preventDefault()
  handleDeepLink(url)
})

const lock = app.requestSingleInstanceLock()

if (!lock) {
  app.quit()
} else {
  app.on('second-instance', (evt, args) => {
    const url = args.find((arg) => arg.startsWith(protocol + '://'))
    if (url) handleDeepLink(url)
  })

  app.whenReady().then(() => {
    allowMicrophone()
    createWindow().catch((err) => {
      console.error('Failed to create window:', err)
      app.quit()
    })

    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) {
        createWindow().catch((err) => {
          console.error('Failed to create window:', err)
        })
      }
    })
  })

  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') {
      app.quit()
    }
  })
}

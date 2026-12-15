// MyFuji desktop (Windows): the same web app, plus TCP for Wi-Fi tethering and auto-update.
const { app, BrowserWindow, ipcMain, protocol, net: enet, session, shell } = require('electron')
const path = require('path')
const fs = require('fs')
const os = require('os')
const tcp = require('net')
const { pathToFileURL } = require('url')
const { autoUpdater } = require('electron-updater')

protocol.registerSchemesAsPrivileged([{ scheme: 'app', privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true } }])

const WWW = path.join(__dirname, 'www')
let win = null

function createWindow() {
  win = new BrowserWindow({
    width: 1440, height: 900, minWidth: 900, minHeight: 600,
    backgroundColor: '#0f0f11', title: 'MyFuji', autoHideMenuBar: true,
    webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, sandbox: false },
  })
  win.loadURL('app://myfuji/index.html')
  win.webContents.setWindowOpenHandler(({ url }) => { shell.openExternal(url); return { action: 'deny' } })
}

app.whenReady().then(() => {
  protocol.handle('app', req => {
    const p = decodeURIComponent(new URL(req.url).pathname).replace(/^\/+/, '') || 'index.html'
    const file = path.normalize(path.join(WWW, p))
    if (!file.startsWith(WWW)) return new Response('', { status: 403 })
    return enet.fetch(pathToFileURL(file).toString())
  })
  // WebUSB: choose the Fujifilm camera without a picker, and allow USB for our own page
  session.defaultSession.on('select-usb-device', (e, details, cb) => {
    e.preventDefault()
    const d = details.deviceList.find(x => x.vendorId === 0x04CB)
    cb(d ? d.deviceId : '')
  })
  session.defaultSession.setPermissionCheckHandler((_wc, perm) => perm === 'usb' || perm === 'fileSystem' || perm === 'clipboard-sanitized-write')
  session.defaultSession.setDevicePermissionHandler(d => d.deviceType === 'usb')
  createWindow()
  autoUpdater.autoDownload = true
  autoUpdater.checkForUpdatesAndNotify().catch(() => {})
})
app.on('window-all-closed', () => app.quit())

// ---- app helpers ----
ipcMain.on('app:version', e => { e.returnValue = app.getVersion() })
ipcMain.handle('app:checkUpdates', async () => {
  try {
    const r = await autoUpdater.checkForUpdates()
    const v = r && r.updateInfo && r.updateInfo.version
    return v && v !== app.getVersion() ? `Загружается версия ${v}; она установится при закрытии MyFuji.` : `Установлена последняя версия (${app.getVersion()}).`
  } catch (e) { return 'Не удалось проверить обновления: ' + e.message }
})
autoUpdater.on('update-downloaded', () => {
  if (win) win.webContents.executeJavaScript(`window.__desktopUpdate && window.__desktopUpdate()`).catch(() => {})
})
ipcMain.handle('app:restartUpdate', () => autoUpdater.quitAndInstall())
ipcMain.handle('app:saveFile', (_e, name, base64) => {
  const dir = path.join(app.getPath('downloads'), 'MyFuji')
  fs.mkdirSync(dir, { recursive: true })
  const f = path.join(dir, path.basename(name))
  fs.writeFileSync(f, Buffer.from(base64, 'base64'))
  shell.showItemInFolder(f)
  return f
})

// ---- TCP for Wi-Fi tethering ----
const conns = new Map()
let seq = 0
ipcMain.handle('net:open', (_e, host, port, mode, timeout) => new Promise((res, rej) => {
  const s = tcp.connect({ host, port, noDelay: true })
  const id = 's' + (++seq)
  const c = { s, buf: Buffer.alloc(0), waiters: [], latest: null, closed: false, mode }
  const t = setTimeout(() => { s.destroy(); rej(new Error('timeout')) }, timeout)
  s.once('connect', () => { clearTimeout(t); conns.set(id, c); res(id) })
  s.on('error', err => { clearTimeout(t); c.closed = true; flush(c, err); rej(err) })
  s.on('close', () => { c.closed = true; flush(c, new Error('Камера закрыла соединение')) })
  s.on('data', d => {
    c.buf = Buffer.concat([c.buf, d])
    if (c.mode === 'frames') {
      while (c.buf.length >= 4) {
        const len = c.buf.readUInt32LE(0)
        if (len < 4) { c.buf = Buffer.alloc(0); break }
        if (c.buf.length < len) break
        c.latest = c.buf.subarray(4, len)
        c.buf = c.buf.subarray(len)
      }
    } else flush(c)
  })
}))
function flush(c, err) {
  while (c.waiters.length) {
    const w = c.waiters[0]
    if (c.buf.length >= w.n) {
      c.waiters.shift(); clearTimeout(w.t)
      const out = c.buf.subarray(0, w.n); c.buf = c.buf.subarray(w.n); w.res(new Uint8Array(out))
    } else if (err || c.closed) { c.waiters.shift(); clearTimeout(w.t); w.rej(err || new Error('closed')) }
    else break
  }
}
ipcMain.handle('net:write', (_e, id, data) => new Promise((res, rej) => {
  const c = conns.get(id); if (!c) return rej(new Error('Соединение закрыто'))
  c.s.write(Buffer.from(data), err => err ? rej(err) : res(true))
}))
ipcMain.handle('net:readExact', (_e, id, n, timeout) => new Promise((res, rej) => {
  const c = conns.get(id); if (!c) return rej(new Error('Соединение закрыто'))
  const w = { n, res, rej, t: null }
  w.t = setTimeout(() => { const i = c.waiters.indexOf(w); if (i >= 0) c.waiters.splice(i, 1); rej(new Error(`USB read timeout (${timeout}ms)`)) }, timeout)
  c.waiters.push(w); flush(c)
}))
ipcMain.handle('net:latest', (_e, id) => {
  const c = conns.get(id); if (!c || !c.latest) return null
  const l = c.latest; c.latest = null; return new Uint8Array(l)
})
ipcMain.handle('net:close', (_e, id) => { const c = conns.get(id); if (c) { conns.delete(id); c.s.destroy() } return true })
ipcMain.handle('net:scan', async (_e, port, timeout) => {
  const found = []
  const nets = Object.values(os.networkInterfaces()).flat().filter(a => a && a.family === 'IPv4' && !a.internal)
  const tries = []
  for (const a of nets) {
    const p = a.address.split('.').slice(0, 3).join('.') + '.'
    for (let i = 1; i < 255; i++) {
      const h = p + i
      if (h === a.address) continue
      tries.push(new Promise(r => {
        const s = tcp.connect({ host: h, port })
        const t = setTimeout(() => { s.destroy(); r() }, timeout)
        s.once('connect', () => { clearTimeout(t); found.push(h); s.destroy(); r() })
        s.once('error', () => { clearTimeout(t); r() })
      }))
    }
  }
  await Promise.all(tries)
  return found.sort()
})

// MyFuji desktop (Windows): the same web app, plus TCP for Wi-Fi tethering and auto-update.
const { app, BrowserWindow, ipcMain, protocol, net: enet, session, shell, dialog } = require('electron')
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
  // window size: remembered bounds, else 85% of the screen it opens on
  const { screen } = require('electron')
  const boundsFile = path.join(app.getPath('userData'), 'window.json')
  let saved = null
  try { saved = JSON.parse(fs.readFileSync(boundsFile, 'utf8')) } catch {}
  const area = screen.getPrimaryDisplay().workAreaSize
  const visible = saved && screen.getAllDisplays().some(d => {
    const b = d.workArea
    return saved.x >= b.x - 50 && saved.y >= b.y - 50 && saved.x < b.x + b.width - 100 && saved.y < b.y + b.height - 100
  })
  win = new BrowserWindow({
    width: visible ? saved.width : Math.round(Math.min(area.width * 0.85, 2400)),
    height: visible ? saved.height : Math.round(area.height * 0.85),
    x: visible ? saved.x : undefined, y: visible ? saved.y : undefined,
    minWidth: 900, minHeight: 600,
    backgroundColor: '#0f0f11', title: 'MyFuji', autoHideMenuBar: true,
    titleBarStyle: 'hidden', titleBarOverlay: { color: '#17171a', symbolColor: '#ececef', height: 52 },
    webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, sandbox: false },
  })
  if (visible && saved.max) win.maximize()
  const saveBounds = () => { try { fs.writeFileSync(boundsFile, JSON.stringify({ ...win.getNormalBounds(), max: win.isMaximized() })) } catch {} }
  win.on('close', saveBounds)
  // Ctrl + / Ctrl - / Ctrl 0: interface scale, remembered
  const zoomFile = path.join(app.getPath('userData'), 'zoom.txt')
  win.webContents.on('did-finish-load', () => {
    let z = 1
    try { z = Number(fs.readFileSync(zoomFile, 'utf8')) || 1 } catch {}
    win.webContents.setZoomFactor(z)
  })
  win.webContents.on('before-input-event', (e, inp) => {
    if (!inp.control || inp.type !== 'keyDown') return
    const k = inp.key
    let z = win.webContents.getZoomFactor()
    if (k === '=' || k === '+') z = Math.min(2, Math.round((z + 0.1) * 10) / 10)
    else if (k === '-') z = Math.max(0.7, Math.round((z - 0.1) * 10) / 10)
    else if (k === '0') z = 1
    else return
    e.preventDefault()
    win.webContents.setZoomFactor(z)
    try { fs.writeFileSync(zoomFile, String(z)) } catch {}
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
// ── Folder for pictures downloaded over Wi-Fi ──
const folderCfg = () => path.join(app.getPath('userData'), 'import-folder.txt')
const folderGet = () => { try { const p = fs.readFileSync(folderCfg(), 'utf8').trim(); return p && fs.existsSync(p) ? p : '' } catch { return '' } }
const writers = new Map()
let wseq = 0
ipcMain.handle('folder:pick', async e => {
  const r = await dialog.showOpenDialog(BrowserWindow.fromWebContents(e.sender), { properties: ['openDirectory', 'createDirectory'], defaultPath: folderGet() || undefined })
  if (r.canceled || !r.filePaths[0]) return folderGet()
  fs.writeFileSync(folderCfg(), r.filePaths[0]); return r.filePaths[0]
})
ipcMain.handle('folder:name', () => folderGet())
ipcMain.handle('folder:list', () => { const d = folderGet(); try { return d ? fs.readdirSync(d) : [] } catch { return [] } })
ipcMain.handle('folder:begin', (_e, name) => {
  const d = folderGet(); if (!d) return ''
  const safe = path.basename(String(name)).replace(/[<>:"/\\|?*]/g, '_')
  const final = path.join(d, safe), tmp = final + '.part'
  const id = 'w' + (++wseq); writers.set(id, { fd: fs.openSync(tmp, 'w'), tmp, final }); return id
})
ipcMain.handle('folder:append', (_e, id, data) => { const w = writers.get(id); if (!w) return false; fs.writeSync(w.fd, Buffer.from(data)); return true })
ipcMain.handle('folder:end', (_e, id) => {
  const w = writers.get(id); if (!w) return false
  writers.delete(id); fs.closeSync(w.fd); fs.renameSync(w.tmp, w.final); return true
})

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
// Fujifilm wireless tether discovery (libfuji discovery.c): UDP "PCSS/1.0" broadcast to 51562,
// the camera connects to our TCP 51560 and tells where its command port is.
ipcMain.handle('net:invite', (_e, timeout) => new Promise((resolve, reject) => {
  const dgram = require('dgram')
  const locals = []
  for (const list of Object.values(os.networkInterfaces())) for (const a of list || []) if (a.family === 'IPv4' && !a.internal) locals.push(a.address)
  const socks = []
  let timer, tick
  const server = tcp.createServer(c => {
    let buf = ''
    c.setEncoding('latin1')
    c.on('data', d => {
      buf += d
      if (!/^SERVICE\s*:.*\r?\n/im.test(buf)) return
      c.end(Buffer.concat([Buffer.from('HTTP/1.1 200 OK\r\n'), Buffer.from([0])]))
      const f = k => (new RegExp('^\\s*' + k + '\\s*:\\s*(\\S+)', 'im').exec(buf) || [])[1]
      setTimeout(() => finish(null, { ip: f('DSC') || c.remoteAddress.replace(/^::ffff:/, ''), port: Number(f('DSCPORT')) || 55740, name: f('CAMERANAME') || '', raw: buf.slice(0, 400) }), 150)
    })
    c.on('error', () => {})
  })
  const finish = (err, v) => {
    clearTimeout(timer); clearInterval(tick)
    for (const [s] of socks) try { s.close() } catch {}
    try { server.close() } catch {}
    err ? reject(err) : resolve(v)
  }
  server.on('error', e => finish(e))
  server.listen(51560, () => {
    for (const ip of locals) {
      const s = dgram.createSocket('udp4')
      s.on('error', () => {})
      s.bind(0, ip, () => { try { s.setBroadcast(true) } catch {} })
      socks.push([s, ip])
    }
    const send = () => {
      for (const [s, ip] of socks) {
        const msg = Buffer.concat([Buffer.from(`DISCOVERY * HTTP/1.1\r\nHOST: ${ip}\r\nMX: 5\r\nSERVICE: PCSS/1.0\r\n`), Buffer.from([0])])
        for (const dst of [ip.replace(/\.\d+$/, '.255'), '255.255.255.255']) s.send(msg, 51562, dst, () => {})
      }
    }
    send(); tick = setInterval(send, 1000)
    timer = setTimeout(() => finish(new Error('камера не ответила')), timeout || 60000)
  })
}))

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

// ---- USB on Windows through the system camera driver (WPD helper, see wpd/wpd.cpp) ----
const { spawn } = require('child_process')
let wpdProc = null, wpdBuf = '', wpdWaiters = [], wpdQueue = Promise.resolve()
function wpdPath() {
  const packed = path.join(process.resourcesPath || '', 'MyFujiWpd.exe')
  return fs.existsSync(packed) ? packed : path.join(__dirname, 'wpd', 'MyFujiWpd.exe')
}
function wpdStart() {
  if (wpdProc) return
  wpdProc = spawn(wpdPath(), [], { windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] })
  wpdProc.stdout.setEncoding('utf8')
  wpdProc.stdout.on('data', d => {
    wpdBuf += d
    let i
    while ((i = wpdBuf.indexOf('\n')) >= 0) {
      const line = wpdBuf.slice(0, i).replace(/\r$/, ''); wpdBuf = wpdBuf.slice(i + 1)
      if (line === 'READY') continue
      const w = wpdWaiters[0]; if (w) w(line)
    }
  })
  const fail = () => { wpdProc = null; const ws = wpdWaiters; wpdWaiters = []; ws.forEach(w => w('ERR\thelper stopped')) }
  wpdProc.on('exit', fail); wpdProc.on('error', fail)
}
// one request at a time; collects lines until the reply is complete
function wpdRequest(line, multi, timeoutMs = 20000) {
  const run = () => new Promise(res => {
    wpdStart()
    const lines = []
    let done = false
    // a stuck driver call must not freeze the app: restart the helper and report
    const t = setTimeout(() => {
      if (done) return
      done = true
      const i = wpdWaiters.indexOf(onLine); if (i >= 0) wpdWaiters.splice(i, 1)
      try { wpdProc && wpdProc.kill() } catch {}
      wpdProc = null; wpdBuf = ''
      res(['ERR\ttimeout ' + line.split('\t').slice(0, 2).join(' ')])
    }, timeoutMs)
    const onLine = l => {
      if (done) return
      if (multi && l !== 'END' && !l.startsWith('ERR')) { lines.push(l); return }
      done = true; clearTimeout(t)
      wpdWaiters.shift(); lines.push(l); res(lines)
    }
    wpdWaiters.push(onLine)
    wpdProc.stdin.write(line + '\n')
  })
  const p = wpdQueue.then(run, run)
  wpdQueue = p.catch(() => {})
  return p
}
ipcMain.handle('wpd:list', async () => {
  const lines = await wpdRequest('LIST', true)
  return lines.filter(l => l.startsWith('DEV\t')).map(l => { const f = l.split('\t'); return { id: f[1], name: f[2] || '', maker: f[3] || '' } })
})
ipcMain.handle('wpd:open', async (_e, id) => {
  const [l] = await wpdRequest('OPEN\t' + id, false)
  if (l !== 'OK') throw new Error(l.replace(/^ERR\t/, ''))
  return true
})
ipcMain.handle('wpd:exec', async (_e, op, params, mode, data) => {
  const b64 = data && data.length ? Buffer.from(data).toString('base64') : '-'
  const [l] = await wpdRequest(`EXEC\t0x${op.toString(16)}\t${(params || []).join(',')}\t${mode}\t${b64}`, false, op === 0x9 || op === 0x1009 || mode === 'W' ? 120000 : 20000)
  if (!l.startsWith('RES\t')) throw new Error(l.replace(/^ERR\t/, '') || 'no reply')
  const f = l.split('\t')
  return { code: Number(f[1]), params: f[2] ? f[2].split(',').map(Number) : [], data: f[3] && f[3] !== '-' ? new Uint8Array(Buffer.from(f[3], 'base64')) : new Uint8Array(0) }
})
ipcMain.handle('wpd:close', async () => { if (wpdProc) await wpdRequest('CLOSE', false); return true })
app.on('will-quit', () => { if (wpdProc) { try { wpdProc.kill() } catch {} } })

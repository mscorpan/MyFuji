const { contextBridge, ipcRenderer } = require('electron')

contextBridge.exposeInMainWorld('MyFujiNet', {
  open: (host, port, mode, timeout) => ipcRenderer.invoke('net:open', host, port, mode, timeout),
  write: (sock, data) => ipcRenderer.invoke('net:write', sock, data),
  readExact: (sock, n, timeout) => ipcRenderer.invoke('net:readExact', sock, n, timeout),
  latest: sock => ipcRenderer.invoke('net:latest', sock),
  close: sock => ipcRenderer.invoke('net:close', sock),
  scan: (port, timeout) => ipcRenderer.invoke('net:scan', port, timeout),
  invite: timeout => ipcRenderer.invoke('net:invite', timeout),
})

contextBridge.exposeInMainWorld('MyFujiApp', {
  platform: 'desktop',
  version: () => ipcRenderer.sendSync('app:version'),
  checkUpdates: async () => {
    const msg = await ipcRenderer.invoke('app:checkUpdates')
    window.dispatchEvent(new CustomEvent('myfuji-message', { detail: msg }))
  },
  restartUpdate: () => ipcRenderer.invoke('app:restartUpdate'),
  saveFile: (name, _mime, base64) => { ipcRenderer.invoke('app:saveFile', name, base64) },
})

contextBridge.exposeInMainWorld('MyFujiFolder', {
  pick: () => ipcRenderer.invoke('folder:pick'),
  name: () => ipcRenderer.invoke('folder:name'),
  list: () => ipcRenderer.invoke('folder:list'),
  begin: name => ipcRenderer.invoke('folder:begin', name),
  append: (token, data) => ipcRenderer.invoke('folder:append', token, data),
  end: token => ipcRenderer.invoke('folder:end', token),
})

// Windows: USB through the system camera driver
if (process.platform === 'win32') {
  contextBridge.exposeInMainWorld('MyFujiWpd', {
    list: () => ipcRenderer.invoke('wpd:list'),
    open: id => ipcRenderer.invoke('wpd:open', id),
    exec: (op, params, mode, data) => ipcRenderer.invoke('wpd:exec', op, params, mode, data),
    close: () => ipcRenderer.invoke('wpd:close'),
  })
}

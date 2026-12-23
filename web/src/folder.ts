// A folder chosen by the user where downloaded pictures are written.
// Android: Storage Access Framework tree (native MyFujiApp.folder* methods).
// Windows app: a normal folder (window.MyFujiFolder, Electron preload).

interface AndroidFolder {
  folderPick(): void
  folderName(): string
  folderList(): string
  fileBegin(name: string, mime: string): string
  fileAppend(token: string, base64: string): boolean
  fileEnd(token: string): boolean
}
interface DesktopFolder {
  pick(): Promise<string>
  name(): Promise<string>
  list(): Promise<string[]>
  begin(name: string): Promise<string>
  append(token: string, data: Uint8Array): Promise<boolean>
  end(token: string): Promise<boolean>
}
declare global {
  interface Window { MyFujiFolder?: DesktopFolder; __folderCb?: (name: string) => void }
}

function b64(u8: Uint8Array): string {
  let s = ''
  for (let i = 0; i < u8.length; i += 0x8000) s += String.fromCharCode(...u8.subarray(i, i + 0x8000))
  return btoa(s)
}

export interface FolderApi {
  pick(): Promise<string>
  name(): Promise<string>
  list(): Promise<string[]>
  begin(name: string, mime: string): Promise<string>
  append(token: string, data: Uint8Array): Promise<boolean>
  end(token: string): Promise<boolean>
}

function android(): FolderApi | null {
  const a = window.MyFujiApp as unknown as Partial<AndroidFolder> | undefined
  if (!a || typeof a.folderPick !== 'function') return null
  const n = a as AndroidFolder
  return {
    pick: () => new Promise(res => { window.__folderCb = name => res(name); n.folderPick() }),
    name: async () => n.folderName(),
    list: async () => { try { return JSON.parse(n.folderList()) as string[] } catch { return [] } },
    begin: async (name, mime) => n.fileBegin(name, mime),
    append: async (t, d) => n.fileAppend(t, b64(d)),
    end: async t => n.fileEnd(t),
  }
}

function desktop(): FolderApi | null {
  const d = window.MyFujiFolder
  if (!d) return null
  return { pick: () => d.pick(), name: () => d.name(), list: () => d.list(), begin: name => d.begin(name), append: (t, x) => d.append(t, x), end: t => d.end(t) }
}

let api: FolderApi | null | undefined
export function folderApi(): FolderApi | null {
  if (api === undefined) api = desktop() ?? android()
  return api
}

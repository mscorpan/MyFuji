// In the MyFuji Android app the page runs in a WebView, which has no WebUSB.
// The app exposes a native USB bridge (window.MyFujiUSB); this file wraps it in the
// small part of the WebUSB API that ptp/transport.ts uses, so the camera code is unchanged.

interface NativeUSB {
  call(id: string, method: string, argsJson: string): void
}
interface NativeApp {
  saveFile(name: string, mime: string, base64: string): void
  checkUpdates(): void
  version(): string
  platform?: string
}
declare global {
  interface Window {
    MyFujiUSB?: NativeUSB
    MyFujiApp?: NativeApp
    __usbCb?: (id: string, ok: boolean, payload: string) => void
    __usbEvent?: (type: string) => void
  }
}

const pending = new Map<string, { res: (v: unknown) => void; rej: (e: unknown) => void }>()
let seq = 0
export let lastDiag = ''

function call<T>(method: string, args: unknown[] = []): Promise<T> {
  const id = String(++seq)
  return new Promise<T>((res, rej) => {
    pending.set(id, { res: res as (v: unknown) => void, rej })
    window.MyFujiUSB!.call(id, method, JSON.stringify(args))
  })
}

function b64encode(u8: Uint8Array): string {
  let s = ''
  for (let i = 0; i < u8.length; i += 0x8000) s += String.fromCharCode(...u8.subarray(i, i + 0x8000))
  return btoa(s)
}
function b64decode(b: string): Uint8Array {
  const s = atob(b); const u = new Uint8Array(s.length)
  for (let i = 0; i < s.length; i++) u[i] = s.charCodeAt(i)
  return u
}

interface NativeDev { name: string; productName: string; productId: number; vendorId: number }
interface NativeEp { number: number; direction: 'in' | 'out'; type: 'bulk' | 'interrupt' | 'isochronous' | 'control' }

class BridgeDevice {
  productName: string; productId: number; vendorId: number
  configuration: { interfaces: { alternate: { endpoints: { endpointNumber: number; direction: string; type: string }[] } }[] } | null = null
  private name: string
  constructor(d: NativeDev) { this.name = d.name; this.productName = d.productName; this.productId = d.productId; this.vendorId = d.vendorId }
  async open() {
    const eps = await call<NativeEp[]>('open', [this.name])
    this.configuration = { interfaces: [{ alternate: { endpoints: eps.map(e => ({ endpointNumber: e.number, direction: e.direction, type: e.type })) } }] }
  }
  async selectConfiguration(_n: number) { /* done natively on open */ }
  async claimInterface(_n: number) { /* done natively on open */ }
  async releaseInterface(_n: number) { /* done natively on close */ }
  async close() { await call('close') }
  async transferOut(ep: number, data: BufferSource) {
    const u8 = data instanceof Uint8Array ? data : new Uint8Array(data instanceof ArrayBuffer ? data : (data as ArrayBufferView).buffer)
    const n = await call<number>('transferOut', [ep, b64encode(u8)])
    return { status: 'ok' as const, bytesWritten: n }
  }
  nativeTimeout = true
  async transferIn(ep: number, length: number, timeout = 5000) {
    const b = await call<string>('transferIn', [ep, length, timeout])
    const u = b64decode(b)
    return { status: 'ok' as const, data: new DataView(u.buffer) }
  }
}

if (window.MyFujiUSB && !('usb' in navigator)) {
  window.__usbCb = (id, ok, payload) => {
    const p = pending.get(id); if (!p) return
    pending.delete(id)
    let v: unknown = payload
    try { v = JSON.parse(payload) } catch { /* plain string */ }
    ok ? p.res(v) : p.rej(new Error(String(v)))
  }
  const target = new EventTarget()
  window.__usbEvent = (type: string) => target.dispatchEvent(new Event(type))
  const usb = {
    async requestDevice(_opts: unknown) {
      const list = await call<NativeDev[]>('list')
      if (!list.length) {
        const all = await call<string[]>('listAll').catch(() => [] as string[])
        lastDiag = all.length ? 'Android видит USB-устройства: ' + all.join('; ') : 'Android не видит ни одного USB-устройства'
        throw new DOMException('Камера не найдена', 'NotFoundError')
      }
      const ok = await call<boolean>('permission', [list[0].name])
      if (!ok) throw new DOMException('Доступ к USB не разрешён', 'SecurityError')
      return new BridgeDevice(list[0])
    },
    async getDevices() { return [] },
    addEventListener: target.addEventListener.bind(target),
    removeEventListener: target.removeEventListener.bind(target),
  }
  Object.defineProperty(navigator, 'usb', { value: usb, configurable: true })
}

export const isDesktopApp = window.MyFujiApp?.platform === 'desktop'
export const isAndroidApp = !!window.MyFujiApp && !isDesktopApp

/** Save a generated file: native in the Android app, a download link elsewhere. */
export function saveText(name: string, text: string, mime = 'application/json'): boolean {
  if (window.MyFujiApp) { window.MyFujiApp.saveFile(name, mime, b64encode(new TextEncoder().encode(text))); return true }
  return false
}

/** Save binary data: native in the Android app; returns false elsewhere (caller downloads). */
export function saveBytes(name: string, data: Uint8Array, mime: string): boolean {
  if (window.MyFujiApp) { window.MyFujiApp.saveFile(name, mime, b64encode(data)); return true }
  return false
}

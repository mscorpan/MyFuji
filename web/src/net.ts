// TCP access for Wi-Fi tethering. Browsers cannot open sockets, so this exists only in the
// MyFuji Android app (native bridge) and the MyFuji desktop app (Electron preload).
//
// Fujifilm Wi-Fi tether (as documented in libgphoto2's fujiptpip.c):
//  - command pipe 55740: one PTP/IP-style init packet, then the same containers as USB bulk
//  - event pipe 55741 and live view JPEG pipe 55742, opened after InitiateOpenCapture;
//    each packet is <u32 length incl. itself><payload>.

export interface NetApi {
  /** mode 'stream': plain reads; 'frames': a native reader keeps only the newest length-prefixed packet */
  open(host: string, port: number, mode: 'stream' | 'frames', timeoutMs: number): Promise<string>
  write(sock: string, data: Uint8Array): Promise<void>
  readExact(sock: string, n: number, timeoutMs: number): Promise<Uint8Array>
  /** newest complete packet since the last call (without the length prefix), or null */
  latest(sock: string): Promise<Uint8Array | null>
  close(sock: string): Promise<void>
  /** hosts in the local network that accept connections on the port */
  scan(port: number, timeoutMs: number): Promise<string[]>
  /** Fujifilm wireless tether discovery: waits until the camera announces itself, returns its command address */
  invite?(timeoutMs: number): Promise<{ ip: string; port: number; name: string }>
  inviteCancel?(): Promise<void>
}

declare global {
  interface Window {
    MyFujiNet?: NetApi
    MyFujiNetNative?: { call(id: string, method: string, argsJson: string): void }
  }
}

function b64e(u8: Uint8Array): string {
  let s = ''
  for (let i = 0; i < u8.length; i += 0x8000) s += String.fromCharCode(...u8.subarray(i, i + 0x8000))
  return btoa(s)
}
function b64d(b: string): Uint8Array {
  const s = atob(b); const u = new Uint8Array(s.length)
  for (let i = 0; i < s.length; i++) u[i] = s.charCodeAt(i)
  return u
}

/** Android: the native side answers through window.__netCb(id, ok, payloadJson). */
function androidNet(): NetApi | null {
  const nat = window.MyFujiNetNative
  if (!nat) return null
  const pending = new Map<string, { res: (v: unknown) => void; rej: (e: unknown) => void }>()
  let seq = 0
  ;(window as unknown as { __netCb: (id: string, ok: boolean, p: string) => void }).__netCb = (id, ok, p) => {
    const x = pending.get(id); if (!x) return
    pending.delete(id)
    let v: unknown = p
    try { v = JSON.parse(p) } catch { /* plain */ }
    ok ? x.res(v) : x.rej(new Error(String(v)))
  }
  const call = <T>(m: string, a: unknown[]) => new Promise<T>((res, rej) => {
    const id = 'n' + (++seq); pending.set(id, { res: res as (v: unknown) => void, rej }); nat.call(id, m, JSON.stringify(a))
  })
  return {
    open: (h, p, mode, t) => call<string>('open', [h, p, mode, t]),
    write: async (s, d) => { await call('write', [s, b64e(d)]) },
    readExact: async (s, n, t) => b64d(await call<string>('readExact', [s, n, t])),
    latest: async s => { const b = await call<string>('latest', [s]); return b ? b64d(b) : null },
    close: async s => { await call('close', [s]) },
    scan: (p, t) => call<string[]>('scan', [p, t]),
    invite: t => call<{ ip: string; port: number; name: string }>('invite', [t]),
    inviteCancel: async () => { await call('inviteCancel', []) },
  }
}

let api: NetApi | null | undefined
export function netApi(): NetApi | null {
  if (api === undefined) api = window.MyFujiNet ?? androidNet()
  return api
}
export const hasWifi = () => !!netApi()

const PORT_CMD = 55740

function u32(v: DataView, o: number) { return v.getUint32(o, true) }

/**
 * Looks like the small part of a WebUSB device the PTP transport uses, but talks to the
 * camera's command pipe. transferIn returns exactly one complete container.
 */
export class WifiDevice {
  productName = 'FUJIFILM (Wi-Fi)'
  productId = 0
  vendorId = 0x04CB
  nativeTimeout = true
  configuration = { interfaces: [{ alternate: { endpoints: [
    { endpointNumber: 1, direction: 'in', type: 'bulk' }, { endpointNumber: 2, direction: 'out', type: 'bulk' }] } }] }
  private sock = ''
  constructor(public net: NetApi, public host: string, private log: (s: string) => void, private port = PORT_CMD) {}

  /** TCP connect + Fujifilm init handshake. The camera may ask to confirm the connection on its screen. */
  async connect(): Promise<void> {
    const deadline = Date.now() + 60_000
    let lastErr = ''
    // the Fujifilm command port is 55740; X-H2 announces 15740 (another protocol) — try both
    const ports = [...new Set([PORT_CMD, this.port])]
    let pi = 0
    while (Date.now() < deadline) {
      this.port = ports[pi++ % ports.length]
      try { this.sock = await this.net.open(this.host, this.port, 'stream', 5000) } catch (e) {
        lastErr = String((e as Error).message ?? e)
        this.log(`Wi-Fi: ${this.host}:${this.port} не отвечает, повтор`)
        await new Promise(r => setTimeout(r, 1000)); continue
      }
      try {
      const req = new Uint8Array(82)
      const v = new DataView(req.buffer)
      v.setUint32(0, 82, true); v.setUint32(4, 1, true); v.setUint32(8, 0x8f53e4f2, true)
      req.set(guid(), 12)
      const name = 'MyFuji'
      for (let i = 0; i < name.length; i++) v.setUint16(28 + i * 2, name.charCodeAt(i), true)
      await this.net.write(this.sock, req)
      const hdr = await this.net.readExact(this.sock, 8, 60_000)
      const hv = new DataView(hdr.buffer, hdr.byteOffset, 8)
      const len = u32(hv, 0), type = u32(hv, 4)
      const rest = len > 8 ? await this.net.readExact(this.sock, len - 8, 5000) : new Uint8Array(0)
      if (type === 2) {
        const nm: string[] = []
        const rv = new DataView(rest.buffer, rest.byteOffset, rest.byteLength)
        for (let o = 20; o + 1 < rest.length; o += 2) { const c = rv.getUint16(o, true); if (!c) break; nm.push(String.fromCharCode(c)) }
        if (nm.length) this.productName = nm.join('') + ' (Wi-Fi)'
        this.log(`Wi-Fi: connected to ${this.productName} at ${this.host}`)
        return
      }
      lastErr = type === 5 ? 'камера отклонила подключение' : `неожиданный ответ ${type} (длина ${len}): ${Array.from(rest.subarray(0, 24)).map(b => b.toString(16).padStart(2, '0')).join(' ')}`
      } catch (e) { lastErr = `${this.port}: ${String((e as Error).message ?? e)}` }
      this.log('Wi-Fi init: ' + lastErr + ', retry')
      await this.net.close(this.sock).catch(() => {})
      await new Promise(r => setTimeout(r, 1500))
    }
    throw new Error(lastErr || 'нет ответа камеры')
  }

  async open() { /* connected already */ }
  async selectConfiguration(_n: number) {}
  async claimInterface(_n: number) {}
  async releaseInterface(_n: number) {}
  async close() { if (this.sock) await this.net.close(this.sock).catch(() => {}); this.sock = '' }

  async transferOut(_ep: number, data: BufferSource) {
    const u8 = data instanceof Uint8Array ? data : new Uint8Array(data as ArrayBuffer)
    await this.net.write(this.sock, u8)
    return { status: 'ok' as const, bytesWritten: u8.length }
  }
  async transferIn(_ep: number, _length: number, timeout = 5000) {
    const h = await this.net.readExact(this.sock, 4, timeout)
    const len = new DataView(h.buffer, h.byteOffset, 4).getUint32(0, true)
    const body = len > 4 ? await this.net.readExact(this.sock, len - 4, Math.max(timeout, 10_000)) : new Uint8Array(0)
    const all = new Uint8Array(len); all.set(h, 0); all.set(body, 4)
    return { status: 'ok' as const, data: new DataView(all.buffer) }
  }
}

function guid(): Uint8Array {
  const K = 'myfuji:guid'
  let g: string | null = null
  try { g = localStorage.getItem(K) } catch { /* ignore */ }
  if (!g || g.length !== 32) {
    g = Array.from(crypto.getRandomValues(new Uint8Array(16))).map(b => b.toString(16).padStart(2, '0')).join('')
    try { localStorage.setItem(K, g) } catch { /* ignore */ }
  }
  return Uint8Array.from(g.match(/../g)!.map(h => parseInt(h, 16)))
}

/** Pulls the JPEG out of a live view packet (a short header precedes FF D8). */
export function jpegFromPacket(p: Uint8Array): Uint8Array | null {
  for (let i = 0; i < Math.min(p.length - 1, 64); i++) if (p[i] === 0xFF && p[i + 1] === 0xD8) return p.subarray(i)
  return null
}

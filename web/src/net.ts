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
    // X-H2 announces 15740 (standard PTP/IP) after discovery; older bodies use the Fuji port 55740
    const ports = [...new Set([this.port, PORT_CMD])]
    let pi = 0
    const tried = new Map<number, string>()
    while (Date.now() < deadline) {
      if (lastErr && this.port) tried.set(this.port, lastErr.replace(/^failed to connect to \S+ \(port \d+\) from \S+ \(port \d+\) after \d+ms: /, ''))
      this.port = ports[pi++ % ports.length]
      try { this.sock = await this.net.open(this.host, this.port, 'stream', 5000) } catch (e) {
        lastErr = String((e as Error).message ?? e)
        this.log(`Wi-Fi: ${this.host}:${this.port} не отвечает, повтор`)
        await new Promise(r => setTimeout(r, 1000)); continue
      }
      try {
      if (this.port !== PORT_CMD) {
        await this.ptpipInit()
        this.log(`Wi-Fi: connected (PTP/IP) to ${this.productName} at ${this.host}:${this.port}`)
        return
      }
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
    if (lastErr) tried.set(this.port, lastErr.replace(/^failed to connect to \S+ \(port \d+\) from \S+ \(port \d+\) after \d+ms: /, ''))
    throw new Error(tried.size ? [...tried].map(([p, e]) => `порт ${p}: ${e}`).join(' · ') : (lastErr || 'нет ответа камеры'))
  }

  // ── standard PTP/IP (ISO 15740 / CIPA DC-005), used on port 15740 ──
  private ptpip = false
  private evSock = ''
  private outBuf: Uint8Array = new Uint8Array(0)
  private heldCmd: Uint8Array | null = null
  private inQueue: Uint8Array[] = []

  private async readPacket(timeout: number): Promise<{ type: number; body: Uint8Array }> {
    for (;;) {
      const h = await this.net.readExact(this.sock, 8, timeout)
      const v = new DataView(h.buffer, h.byteOffset, 8)
      const len = v.getUint32(0, true), type = v.getUint32(4, true)
      const body = len > 8 ? await this.net.readExact(this.sock, len - 8, Math.max(timeout, 10_000)) : new Uint8Array(0)
      if (type === 13) { // probe request -> probe response
        const r = new Uint8Array(8); const rv = new DataView(r.buffer); rv.setUint32(0, 8, true); rv.setUint32(4, 14, true)
        await this.net.write(this.sock, r); continue
      }
      return { type, body }
    }
  }

  private async ptpipInit(): Promise<void> {
    const name = 'MyFuji'
    const nameBytes = (name.length + 1) * 2
    const len = 8 + 16 + nameBytes + 4
    const req = new Uint8Array(len); const v = new DataView(req.buffer)
    v.setUint32(0, len, true); v.setUint32(4, 1, true)
    req.set(guid(), 8)
    for (let i = 0; i < name.length; i++) v.setUint16(24 + i * 2, name.charCodeAt(i), true)
    v.setUint32(24 + nameBytes, 0x00010000, true)
    await this.net.write(this.sock, req)
    const ack = await this.readPacket(60_000)
    if (ack.type === 5) throw new Error('камера отклонила подключение (PTP/IP)')
    if (ack.type !== 2) throw new Error('PTP/IP: неожиданный ответ ' + ack.type)
    const av = new DataView(ack.body.buffer, ack.body.byteOffset, ack.body.byteLength)
    const conn = av.getUint32(0, true)
    const nm: string[] = []
    for (let o = 20; o + 1 < ack.body.length; o += 2) { const c = av.getUint16(o, true); if (!c) break; nm.push(String.fromCharCode(c)) }
    if (nm.length) this.productName = nm.join('') + ' (Wi-Fi)'
    // event channel
    this.evSock = await this.net.open(this.host, this.port, 'frames', 5000)
    const ev = new Uint8Array(12); const evv = new DataView(ev.buffer)
    evv.setUint32(0, 12, true); evv.setUint32(4, 3, true); evv.setUint32(8, conn, true)
    await this.net.write(this.evSock, ev)
    this.ptpip = true
  }

  private async sendOpRequest(cmd: Uint8Array, dataPhase: number): Promise<void> {
    const cv = new DataView(cmd.buffer, cmd.byteOffset, cmd.byteLength)
    const code = cv.getUint16(6, true), tid = cv.getUint32(8, true)
    const params = cmd.subarray(12)
    const len = 18 + params.length
    const p = new Uint8Array(len); const v = new DataView(p.buffer)
    v.setUint32(0, len, true); v.setUint32(4, 6, true); v.setUint32(8, dataPhase, true)
    v.setUint16(12, code, true); v.setUint32(14, tid, true); p.set(params, 18)
    await this.net.write(this.sock, p)
  }

  private async flushHeld(dataPhase: number): Promise<void> {
    if (!this.heldCmd) return
    const c = this.heldCmd; this.heldCmd = null
    await this.sendOpRequest(c, dataPhase)
  }

  /** One USB-style container (command or data) from the PTP transport. */
  private async ptpipOut(c: Uint8Array): Promise<void> {
    const v = new DataView(c.buffer, c.byteOffset, c.byteLength)
    const type = v.getUint16(4, true), tid = v.getUint32(8, true)
    if (type === 1) { await this.flushHeld(1); this.heldCmd = c.slice(); return }
    // data phase out: OperationRequest(dataPhase=2), StartData, EndData
    await this.flushHeld(2)
    const payload = c.subarray(12)
    const sd = new Uint8Array(20); const sv = new DataView(sd.buffer)
    sv.setUint32(0, 20, true); sv.setUint32(4, 9, true); sv.setUint32(8, tid, true)
    sv.setUint32(12, payload.length, true); sv.setUint32(16, 0, true)
    await this.net.write(this.sock, sd)
    const ed = new Uint8Array(12 + payload.length); const ev = new DataView(ed.buffer)
    ev.setUint32(0, ed.length, true); ev.setUint32(4, 12, true); ev.setUint32(8, tid, true); ed.set(payload, 12)
    await this.net.write(this.sock, ed)
  }

  /** Reads PTP/IP packets until one USB-style container (data or response) can be returned. */
  private async ptpipIn(timeout: number): Promise<Uint8Array> {
    if (this.inQueue.length) return this.inQueue.shift()!
    const held = this.heldCmd
    let code = 0
    if (held) code = new DataView(held.buffer, held.byteOffset, held.byteLength).getUint16(6, true)
    await this.flushHeld(1)
    const parts: Uint8Array[] = []
    let dataTid = 0
    for (;;) {
      const p = await this.readPacket(timeout)
      const bv = new DataView(p.body.buffer, p.body.byteOffset, p.body.byteLength)
      if (p.type === 9) { dataTid = bv.getUint32(0, true); parts.length = 0; continue }
      if (p.type === 10 || p.type === 12) {
        parts.push(p.body.subarray(4))
        if (p.type === 10) continue
        const total = parts.reduce((n, x) => n + x.length, 0)
        const out = new Uint8Array(12 + total); const ov = new DataView(out.buffer)
        ov.setUint32(0, out.length, true); ov.setUint16(4, 2, true); ov.setUint16(6, code || this.lastCode, true); ov.setUint32(8, dataTid, true)
        let o = 12; for (const x of parts) { out.set(x, o); o += x.length }
        return out
      }
      if (p.type === 7) {
        const rc = bv.getUint16(0, true), tid = bv.getUint32(2, true)
        const params = p.body.subarray(6)
        const out = new Uint8Array(12 + params.length); const ov = new DataView(out.buffer)
        ov.setUint32(0, out.length, true); ov.setUint16(4, 3, true); ov.setUint16(6, rc, true); ov.setUint32(8, tid, true); out.set(params, 12)
        return out
      }
      // anything else (cancel, unknown) is ignored
    }
  }
  private lastCode = 0

  async open() { /* connected already */ }
  async selectConfiguration(_n: number) {}
  async claimInterface(_n: number) {}
  async releaseInterface(_n: number) {}
  async close() {
    if (this.evSock) await this.net.close(this.evSock).catch(() => {}); this.evSock = ''
    if (this.sock) await this.net.close(this.sock).catch(() => {}); this.sock = ''
  }

  async transferOut(_ep: number, data: BufferSource) {
    const u8 = data instanceof Uint8Array ? data : new Uint8Array(data as ArrayBuffer)
    if (this.ptpip) {
      // the transport may split one container into chunks: reassemble, then translate
      const b = new Uint8Array(this.outBuf.length + u8.length); b.set(this.outBuf); b.set(u8, this.outBuf.length); this.outBuf = b
      while (this.outBuf.length >= 12) {
        const need = new DataView(this.outBuf.buffer, this.outBuf.byteOffset, 4).getUint32(0, true)
        if (this.outBuf.length < need) break
        const c = this.outBuf.slice(0, need); this.outBuf = this.outBuf.slice(need)
        if (new DataView(c.buffer).getUint16(4, true) === 1) this.lastCode = new DataView(c.buffer).getUint16(6, true)
        await this.ptpipOut(c)
      }
      return { status: 'ok' as const, bytesWritten: u8.length }
    }
    await this.net.write(this.sock, u8)
    return { status: 'ok' as const, bytesWritten: u8.length }
  }
  async transferIn(_ep: number, _length: number, timeout = 5000) {
    if (this.ptpip) {
      const c = await this.ptpipIn(timeout)
      return { status: 'ok' as const, data: new DataView(c.buffer, c.byteOffset, c.byteLength) }
    }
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

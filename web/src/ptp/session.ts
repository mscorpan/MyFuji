/**
 * Fujifilm camera session — high-level operations over PTP.
 *
 * This is the port of rawji's FujiCamera class (fuji_usb.py).
 * Phase 1 implements: connect, openSession, closeSession.
 * Phases 2-3 will add: sendRaf, getProfile, setProfile, triggerConversion, waitForResult.
 */

import { USBTransport, type LogFn } from './transport.ts'
import { PTPOp, PTPResp, FujiOp, FujiProp, FujiPropNames, respName } from './constants.ts'
import type { WpdApi } from './transport.ts'
import { WifiDevice, jpegFromPacket, type NetApi } from '../net.ts'
import { packU16, packU32, packPTPString, concat, PTPReader, parsePTPStringRaw } from '../util/binary.ts'

// ==========================================================================
// Types for device inspection
// ==========================================================================

export interface DeviceInfo {
  model: string
  serialNumber: string
  manufacturer: string
  deviceVersion: string
  properties: number[]
  operations: number[]
}

export interface RawProp {
  id: number
  name: string
  bytes: Uint8Array
  /** Decoded: int16 for 2-byte, uint32 for 4-byte, PTP string if starts with valid length byte */
  value: number | string
}

export interface PresetData {
  slot: number
  name: string
  settings: RawProp[]
}

// ==========================================================================
// Command queue — serializes camera I/O, latest-wins for renders
// ==========================================================================

/** Thrown when a queued action is superseded (e.g. a newer render replaces a pending one). */
export class CancelledError extends Error {
  constructor() { super('Cancelled') }
}

type QueueTag = 'render' | 'default'

interface QueueItem {
  tag: QueueTag
  fn: () => Promise<unknown>
  resolve: (value: unknown) => void
  reject: (reason: unknown) => void
}

/** Smart-decode raw property bytes: PTP string, int16, uint32, or hex */
function decodePropValue(data: Uint8Array): number | string {
  // Try PTP string: first byte = numChars, followed by UCS-2LE
  // Heuristic: if length ≥ 3 and first byte × 2 + 1 ≈ total length, it's a string
  if (data.length >= 3) {
    const numChars = data[0]
    const expectedLen = 1 + numChars * 2
    if (numChars >= 2 && (expectedLen === data.length || expectedLen === data.length + 1)) {
      return parsePTPStringRaw(data)
    }
  }

  const view = new DataView(data.buffer, data.byteOffset, data.byteLength)

  // 2 bytes → int16 LE (most common for Fuji properties)
  if (data.length === 2) return view.getInt16(0, true)

  // 4 bytes → int32 LE
  if (data.length === 4) return view.getInt32(0, true)

  // 1 byte
  if (data.length === 1) return data[0]

  // Fallback: hex dump
  return '0x' + Array.from(data.slice(0, 16)).map(b => b.toString(16).padStart(2, '0')).join('')
}

export class FujiCamera {
  private transport: USBTransport
  private log: LogFn
  private sessionOpen = false

  /** Camera model name from PTP DeviceInfo (e.g. "X100VI") */
  modelName = ''
  /** Supported device property IDs from PTP DeviceInfo */
  supportedProperties: Set<number> = new Set()
  /** Supported PTP operations from DeviceInfo */
  supportedOps: Set<number> = new Set()
  /** Base profile from the camera (cached after first RAF upload) */
  baseProfile: Uint8Array | null = null
  /** Whether a RAF is currently loaded in camera memory */
  rafLoaded = false

  // Command queue — serializes all camera I/O
  private queue: QueueItem[] = []
  private draining = false

  constructor(log: LogFn = console.log) {
    this.log = log
    this.transport = new USBTransport(log)
  }

  /**
   * Enqueue a camera action. Only one action runs at a time.
   * Tag 'render' enables latest-wins: pending renders are cancelled when a new one arrives.
   */
  private enqueue<T>(tag: QueueTag, fn: () => Promise<T>): Promise<T> {
    if (tag === 'render') {
      // Latest-wins: cancel any pending renders
      for (let i = this.queue.length - 1; i >= 0; i--) {
        if (this.queue[i].tag === 'render') {
          this.queue[i].reject(new CancelledError())
          this.queue.splice(i, 1)
        }
      }
    }

    return new Promise<T>((resolve, reject) => {
      this.queue.push({ tag, fn, resolve: resolve as (v: unknown) => void, reject })
      if (!this.draining) this.drain()
    })
  }

  private async drain(): Promise<void> {
    this.draining = true
    while (this.queue.length > 0) {
      const item = this.queue.shift()!
      try {
        const result = await item.fn()
        item.resolve(result)
      } catch (err) {
        item.reject(err)
      }
    }
    this.draining = false
  }

  /** Cancel all pending queue items (used on disconnect). */
  private clearQueue(): void {
    for (const item of this.queue) {
      item.reject(new CancelledError())
    }
    this.queue = []
  }

  get connected(): boolean {
    return this.transport.device !== null
  }

  get deviceName(): string {
    return this.transport.device?.productName ?? 'Unknown camera'
  }

  /** Connect to camera (opens USB device + PTP session) */
  async connect(): Promise<{ ok: true } | { ok: false, error: string }> {
    const result = await this.transport.connect()
    if (!result.ok) return result

    if (!await this.openSession()) return { ok: false, error: 'other' }

    // Fetch model name + supported properties from PTP DeviceInfo
    try {
      const info = await this.getDeviceInfo()
      this.modelName = info.model
      this.supportedProperties = new Set(info.properties)
      this.supportedOps = new Set(info.operations)
    } catch {
      // Non-fatal — fall back to USB product name
      this.modelName = this.transport.device?.productName ?? 'Unknown camera'
    }
    return { ok: true }
  }

  /** Windows desktop app: connect through the system camera driver (no driver change needed). */
  async connectWpd(api: WpdApi): Promise<{ ok: true } | { ok: false, error: string }> {
    let devs: { id: string; name: string; maker: string }[] = []
    try { devs = await api.list() } catch (e) { return { ok: false, error: String(e) } }
    this.log('WPD devices: ' + (devs.map(d => `${d.maker} ${d.name}`).join('; ') || 'none'))
    const d = devs.find(x => /fujifilm/i.test(x.maker + ' ' + x.name) || /X-[A-Z]\d/i.test(x.name))
    if (!d) return { ok: false, error: 'cancelled' }
    try { await api.open(d.id) } catch (e) { return { ok: false, error: String((e as Error).message ?? e) } }
    this.transport.attachWpd(api, d.name || 'FUJIFILM')
    await this.openSession()
    try {
      const info = await this.getDeviceInfo()
      this.modelName = info.model || d.name; this.supportedProperties = new Set(info.properties); this.supportedOps = new Set(info.operations)
    } catch (e) { this.modelName = d.name; this.log('GetDeviceInfo: ' + e) }
    this.log(`Connected via Windows driver: ${this.modelName}`)
    return { ok: true }
  }

  /** Wi-Fi tethering: sockets for the event and live view pipes */
  private wifiPipes: { net: NetApi; evt: string; jpg: string } | null = null
  get isWifi(): boolean { return this.transport.wifi }

  /** Connect over Wi-Fi (camera in wireless tether mode). */
  async connectWifi(net: NetApi, host: string, port = 55740): Promise<{ ok: true } | { ok: false, error: string }> {
    const dev = new WifiDevice(net, host, this.log, port)
    try { await dev.connect() } catch (e) { return { ok: false, error: String((e as Error).message ?? e) } }
    this.transport.attachWifi(dev)
    if (!await this.openSession()) { await this.transport.disconnect(); return { ok: false, error: 'OpenSession' } }
    try {
      const info = await this.getDeviceInfo()
      this.modelName = info.model; this.supportedProperties = new Set(info.properties); this.supportedOps = new Set(info.operations)
    } catch { this.modelName = dev.productName }
    if (!this.modelName) this.modelName = dev.productName
    this.supportedOps.add(0x101C); this.supportedOps.add(0x100E)
    // Fujifilm Wi-Fi init sequence (libgphoto2): InitSequence=5, echo AppVersion, then open capture
    await this.writePropU16(0xDF01, 5).catch(() => false)
    const av = await this.readProp(0xDF24)
    if (av) await this.writePropRaw(0xDF24, av.bytes).catch(() => false)
    const oc = await this.transport.sendCommand(0x101C, [0, 0])
    if (oc.code === PTPResp.OK) this.liveTid = this.transport.lastTransactionId
    else this.log('InitiateOpenCapture: ' + respName(oc.code))
    let evt = '', jpg = ''
    for (let i = 0; i < 5 && (!evt || !jpg); i++) {
      try { evt ||= await net.open(host, 55741, 'frames', 3000) } catch { /* retry */ }
      try { jpg ||= await net.open(host, 55742, 'frames', 3000) } catch { /* retry */ }
      if (!evt || !jpg) await this.sleep(200)
    }
    if (evt && jpg) this.wifiPipes = { net, evt, jpg }
    else this.log('Wi-Fi: live view pipes not available')
    return { ok: true }
  }

  // ── Wi-Fi import ("Беспроводная связь" mode, the one Fujifilm XApp uses) ──
  // Sequence follows libfuji (petabyt/libfuji, fuji_setup / fuji_download_file_ex).
  private importCount = 0
  private camState = -1

  /** Reads the Fujifilm event list (D212): u16 count, then {u16 code, u32 value}. */
  private async fujiEvents(): Promise<void> {
    const p = await this.readProp(0xD212)
    if (!p || p.bytes.length < 2) return
    const b = p.bytes, v = new DataView(b.buffer, b.byteOffset, b.byteLength)
    const n = v.getUint16(0, true)
    for (let i = 0; i < n && 2 + i * 6 + 6 <= b.length; i++) {
      const code = v.getUint16(2 + i * 6, true), val = v.getUint32(4 + i * 6, true)
      if (code === 0xDF00) this.camState = val
      else if (code === 0xD222) this.importCount = val
    }
  }

  private async writeU32(prop: number, val: number): Promise<boolean> {
    const d = new Uint8Array(4); new DataView(d.buffer).setUint32(0, val, true)
    return this.writePropRaw(prop, d)
  }

  /** Same value width as the camera reported (2 or 4 bytes). */
  private async writeLike(prop: number, like: Uint8Array, val: number): Promise<boolean> {
    return like.length === 2 ? this.writePropU16(prop, val) : this.writeU32(prop, val)
  }

  /**
   * Connects to the camera in its Wi-Fi image transfer mode for downloading pictures.
   * The camera may show a confirmation dialog; onWait is called while it is pending.
   */
  async connectWifiImport(net: NetApi, host: string, onWait?: () => void): Promise<{ ok: true } | { ok: false, error: string }> {
    const dev = new WifiDevice(net, host, this.log)
    try { await dev.connect() } catch (e) { return { ok: false, error: String((e as Error).message ?? e) } }
    this.transport.attachWifi(dev)
    await this.sleep(80)
    if (!await this.openSession()) { await this.transport.disconnect(); return { ok: false, error: 'OpenSession' } }
    this.modelName = dev.productName
    this.camState = -1; this.importCount = 0
    try {
      await this.fujiEvents()
      const t0 = Date.now()
      while (this.camState <= 0 && Date.now() - t0 < 90_000) {
        onWait?.(); await this.sleep(300); await this.fujiEvents()
      }
      if (this.camState <= 0) throw new Error('камера не подтвердила подключение')
      const df24 = await this.readProp(0xDF24)
      const remote = !!df24 || this.camState === 6
      const st = this.camState
      const mode = remote ? 5 : st === 1 ? 1 : st === 3 ? 3 : 2
      this.log(`Wi-Fi import: state ${st}, mode ${mode}`)
      await this.writePropU16(0xDF01, mode)
      await this.fujiEvents()
      if (st !== 1) {
        if (!df24) {
          const v = await this.readProp(0xDF22)
          if (v) await this.writePropRaw(0xDF22, v.bytes).catch(() => false)
        } else {
          await this.writeLike(0xDF24, df24.bytes, 0x2000C).catch(() => false)
        }
        if (df24 && this.camState === 6) {
          // enter and leave remote mode once, then switch to the image browser
          await this.fujiEvents()
          const oc = await this.transport.sendCommand(0x101C, [0, 0])
          const tid = this.transport.lastTransactionId
          await this.fujiEvents()
          if (oc.code === PTPResp.OK) await this.transport.sendCommand(0x1018, [tid]).catch(() => null)
          await this.fujiEvents()
          await this.writePropU16(0xDF00, 6)
          await this.fujiEvents(); await this.fujiEvents()
          await this.writePropU16(0xDF01, 11)
          await this.fujiEvents()
          const v25 = await this.readProp(0xDF25)
          if (v25) await this.writeLike(0xDF25, v25.bytes, 5).catch(() => false)
          await this.fujiEvents()
        }
      }
      if (!this.importCount) {
        const c = await this.readProp(0xD222)
        if (c && typeof c.value === 'number') this.importCount = c.value
      }
      this.log(`Wi-Fi import: ${this.importCount} снимков на карте`)
      this.inBrowse = true
      return { ok: true }
    } catch (e) {
      await this.transport.disconnect().catch(() => {})
      return { ok: false, error: String((e as Error).message ?? e) }
    }
  }

  /**
   * Wireless tether over an access point (e.g. the phone's hotspot), for receiving new shots.
   * libfuji: after discovery and OpenSession this mode uses plain PTP (GetObjectHandles etc.).
   */
  async connectWifiTether(net: NetApi, host: string, port: number): Promise<{ ok: true } | { ok: false, error: string }> {
    const dev = new WifiDevice(net, host, this.log, port)
    try { await dev.connect() } catch (e) { return { ok: false, error: String((e as Error).message ?? e) } }
    this.transport.attachWifi(dev)
    await this.sleep(80)
    if (!await this.openSession()) { await this.transport.disconnect(); return { ok: false, error: 'OpenSession' } }
    this.modelName = dev.productName
    try { const info = await this.getDeviceInfo(); if (info.model) this.modelName = info.model } catch { /* optional */ }
    return { ok: true }
  }

  /** Handles of the pictures the camera currently offers in tether mode. */
  tetherHandles(): Promise<number[]> {
    return this.enqueue('default', async () => {
      await this.readProp(0xD212).catch(() => null)
      return this.handles()
    })
  }

  /** Info + (for JPEG) download of one tether object, in 1 MB parts. */
  tetherFetch(h: number, onStart: (name: string) => Promise<boolean>, onPart: (part: Uint8Array, done: number, total: number) => Promise<void>): Promise<{ name: string; jpeg: boolean; ok: boolean } | null> {
    return this.enqueue('default', async () => {
      const oi = await this.transport.sendCommand(PTPOp.GetObjectInfo, [h], 15_000)
      if (oi.code !== PTPResp.OK) return null
      const r = new PTPReader(oi.data)
      r.u32(); const fmt = r.u16(); r.u16(); const size = r.u32()
      r.u16(); r.u32(); r.u32(); r.u32(); r.u32(); r.u32(); r.u32(); r.u32(); r.u16(); r.u32(); r.u32()
      const name = r.str()
      const jpeg = fmt === 0x3801 || /\.jpe?g$/i.test(name)
      if (!jpeg) return { name, jpeg, ok: true }
      if (!await onStart(name)) return { name, jpeg, ok: false }
      let off = 0, ok = size > 0
      while (off < size) {
        const n = Math.min(0x100000, size - off)
        const g = await this.transport.sendCommand(0x101B, [h, off, n], 60_000)
        if (g.code !== PTPResp.OK || !g.data.length) { ok = false; break }
        off += g.data.length
        await onPart(g.data, off, size)
      }
      return { name, jpeg, ok }
    })
  }

  // ── Picture browser used by the «Импорт» tab, over any connection ──
  /** 'browse' = Wi-Fi image-transfer mode (handles are 1..N); otherwise plain PTP object handles. */
  get browseMode(): boolean { return this.inBrowse }
  private inBrowse = false

  /** Picture handles, newest first. */
  listObjects(): Promise<number[]> {
    return this.enqueue('default', async () => {
      if (this.inBrowse) {
        await this.fujiEvents()
        return Array.from({ length: this.importCount }, (_, i) => this.importCount - i)
      }
      const hs = await this.handles()
      return hs.reverse()
    })
  }

  /** Name, size, date and type of one picture. */
  objInfo(h: number): Promise<{ name: string; size: number; date: string; jpeg: boolean; thumb: boolean } | null> {
    return this.enqueue('default', async () => {
      const oi = await this.transport.sendCommand(PTPOp.GetObjectInfo, [h], 15_000)
      if (oi.code !== PTPResp.OK) return null
      const r = new PTPReader(oi.data)
      r.u32(); const fmt = r.u16(); r.u16(); const size = r.u32()
      const tf = r.u16(); const ts = r.u32(); r.u32(); r.u32(); r.u32(); r.u32(); r.u32(); r.u32(); r.u16(); r.u32(); r.u32()
      const name = r.str(); let date = ''
      try { date = r.str() } catch { /* optional */ }
      if (fmt === 0x3001) return null // folder
      return { name, size, date, jpeg: fmt === 0x3801 || /\.jpe?g$/i.test(name), thumb: tf !== 0 && ts > 0 }
    })
  }

  /** Small JPEG preview of a picture (GetThumb). */
  thumb(h: number): Promise<Uint8Array | null> {
    return this.enqueue('default', async () => {
      const t = await this.transport.sendCommand(0x100A, [h], 15_000)
      return t.code === PTPResp.OK && t.data.length ? t.data : null
    })
  }

  /** Full-size download in 1 MB parts. */
  fetchObject(h: number, onPart: (part: Uint8Array, done: number, total: number) => Promise<void>): Promise<boolean> {
    if (this.inBrowse) return this.importGet(h, onPart)
    return this.enqueue('default', async () => {
      const oi = await this.transport.sendCommand(PTPOp.GetObjectInfo, [h], 15_000)
      if (oi.code !== PTPResp.OK) return false
      const r = new PTPReader(oi.data); r.u32(); r.u16(); r.u16()
      const size = r.u32()
      let off = 0
      while (off < size) {
        const n = Math.min(0x100000, size - off)
        const g = await this.transport.sendCommand(0x101B, [h, off, n], 60_000)
        if (g.code !== PTPResp.OK || !g.data.length) return false
        off += g.data.length
        await onPart(g.data, off, size)
      }
      return size > 0
    })
  }

  /** Number of pictures the camera offers (refreshes the event list first). */
  importTotal(): Promise<number> {
    return this.enqueue('default', async () => { await this.fujiEvents(); return this.importCount })
  }

  /** Object info for handle n (1-based in this mode). */
  importInfo(h: number): Promise<{ name: string; size: number; date: string; jpeg: boolean } | null> {
    return this.enqueue('default', async () => {
      const oi = await this.transport.sendCommand(PTPOp.GetObjectInfo, [h], 15_000)
      if (oi.code !== PTPResp.OK) return null
      const r = new PTPReader(oi.data)
      r.u32(); const fmt = r.u16(); r.u16(); const size = r.u32()
      r.u16(); r.u32(); r.u32(); r.u32(); r.u32(); r.u32(); r.u32(); r.u32(); r.u16(); r.u32(); r.u32()
      const name = r.str(); let date = ''
      try { date = r.str() } catch { /* optional */ }
      return { name, size, date, jpeg: fmt === 0x3801 || /\.jpe?g$/i.test(name) }
    })
  }

  /** Downloads one picture in 1 MB parts; onPart gets each part as it arrives. */
  importGet(h: number, onPart: (part: Uint8Array, done: number, total: number) => Promise<void>): Promise<boolean> {
    return this.enqueue('default', async () => {
      await this.fujiEvents()
      // full-size file instead of the reduced smartphone copy
      await this.writePropU16(0xD227, 1).catch(() => false)
      let ok = false
      try {
        const oi = await this.transport.sendCommand(PTPOp.GetObjectInfo, [h], 15_000)
        if (oi.code !== PTPResp.OK) return false
        const r = new PTPReader(oi.data); r.u32(); r.u16(); r.u16()
        const size = r.u32()
        let off = 0; ok = size > 0
        while (off < size) {
          const n = Math.min(0x100000, size - off)
          const g = await this.transport.sendCommand(0x101B, [h, off, n], 60_000)
          if (g.code !== PTPResp.OK || !g.data.length) { ok = false; break }
          off += g.data.length
          await onPart(g.data, off, size)
        }
      } finally {
        await this.fujiEvents().catch(() => {})
        await this.writePropU16(0xD227, 0).catch(() => false)
      }
      return ok
    })
  }

  /** Best-effort session close for page unload — fire and forget, no await. */
  emergencyClose(): void {
    if (this.sessionOpen) {
      this.transport.fireCloseSession()
    }
  }

  /** Disconnect (close session + release USB). Cancels all pending queue items. */
  async disconnect(): Promise<void> {
    this.clearQueue()
    this.inBrowse = false
    if (this.wifiPipes) { const w = this.wifiPipes; this.wifiPipes = null; await w.net.close(w.evt).catch(() => {}); await w.net.close(w.jpg).catch(() => {}) }
    if (this.liveTid && this.sessionOpen && !this.transport.wifi) await this.stopLiveNow()
    this.liveTid = 0; this.fpRange = null
    if (this.sessionOpen) {
      await this.closeSession()
    }
    await this.transport.disconnect()
  }

  private async openSession(): Promise<boolean> {
    this.log('Opening PTP session...')

    const sessionId = 1
    const { code } = await this.transport.sendCommand(PTPOp.OpenSession, [sessionId])

    if (code === PTPResp.OK) {
      this.sessionOpen = true
      this.log('Session opened')
      return true
    }

    if (code === PTPResp.SessionAlreadyOpen) {
      // Stale session from a previous page load. CloseSession clears the
      // camera's PTP state, but the transport is left confused (transaction
      // IDs out of sync). Reset the USB connection after closing so the
      // retry starts with a clean transport — same as a manual reconnect.
      this.log('Stale session detected, closing and resetting...')
      try {
        await this.transport.sendCommand(PTPOp.CloseSession)
      } catch {
        // Ignore — best-effort
      }
      await this.transport.resetConnection()
      const retry = await this.transport.sendCommand(PTPOp.OpenSession, [sessionId])
      if (retry.code === PTPResp.OK) {
        this.sessionOpen = true
        this.log('Session opened')
        return true
      }
      this.log(`OpenSession failed after reset: ${respName(retry.code)}`)
      return false
    }

    this.log(`OpenSession failed: ${respName(code)}`)
    return false
  }

  private async closeSession(): Promise<void> {
    this.log('Closing session...')
    try {
      const { code } = await this.transport.sendCommand(PTPOp.CloseSession)
      if (code === PTPResp.OK) {
        this.log('Session closed')
      }
    } catch {
      // Ignore errors on close
    }
    this.sessionOpen = false
  }

  // ==========================================================================
  // Device inspection — enumerate & read camera properties
  // ==========================================================================

  /** Read PTP DeviceInfo to discover supported operations and properties */
  async getDeviceInfo(): Promise<DeviceInfo> {
    const { code, data } = await this.transport.sendCommand(PTPOp.GetDeviceInfo)
    if (code !== PTPResp.OK) {
      throw new Error(`GetDeviceInfo failed: ${respName(code)}`)
    }

    const r = new PTPReader(data)
    r.u16()       // StandardVersion
    r.u32()       // VendorExtensionID
    r.u16()       // VendorExtensionVersion
    r.str()       // VendorExtensionDesc
    r.u16()       // FunctionalMode

    const operations = r.u16array()
    r.u16array()  // EventsSupported
    const properties = r.u16array()
    r.u16array()  // CaptureFormats
    r.u16array()  // ImageFormats

    const manufacturer = r.str()
    const model = r.str()
    const deviceVersion = r.str()
    const serialNumber = r.str()

    this.log(`${model} (${deviceVersion}), ${properties.length} properties supported`)
    return { model, serialNumber, manufacturer, deviceVersion, properties, operations }
  }

  /** Read a single property value (GetDevicePropValue), smart-decoded */
  async readProp(propId: number): Promise<RawProp | null> {
    try {
      const { code, data } = await this.transport.sendCommand(
        PTPOp.GetDevicePropValue, [propId],
      )
      if (code !== PTPResp.OK || data.length === 0) return null

      const name = FujiPropNames[propId] ?? `0x${propId.toString(16).toUpperCase()}`
      return { id: propId, name, bytes: data, value: decodePropValue(data) }
    } catch {
      return null
    }
  }

  /** Write a uint16 value to a device property */
  async writePropU16(propId: number, value: number): Promise<boolean> {
    const data = packU16(value) as Uint8Array<ArrayBuffer>
    const { code } = await this.transport.sendDataCommand(
      PTPOp.SetDevicePropValue, [propId], data,
    )
    return code === PTPResp.OK
  }

  /** Write raw bytes to a device property */
  async writePropRaw(propId: number, bytes: Uint8Array): Promise<boolean> {
    const data = new Uint8Array(bytes) as Uint8Array<ArrayBuffer>
    const { code } = await this.transport.sendDataCommand(
      PTPOp.SetDevicePropValue, [propId], data,
    )
    return code === PTPResp.OK
  }

  /** Write a PTP string to a device property */
  async writePropString(propId: number, value: string): Promise<boolean> {
    const data = packPTPString(value) as Uint8Array<ArrayBuffer>
    const { code } = await this.transport.sendDataCommand(
      PTPOp.SetDevicePropValue, [propId], data,
    )
    return code === PTPResp.OK
  }

  /**
   * Write a complete preset to a camera slot with verification.
   * Returns { ok, errors }. Errors list any properties that failed to write or verify.
   */
  /**
   * Write a complete preset to a camera slot with verification.
   * Returns { ok, warnings }. Write failures on individual properties are
   * non-fatal warnings (some properties like D19C, D19F, D1A1 are read-only).
   * Only slot selection or name write failure is fatal.
   */
  async writePreset(
    slot: number,
    name: string,
    settings: RawProp[],
  ): Promise<{ ok: boolean; warnings: string[] }> {
    return this.enqueue('default', async () => {
      const warnings: string[] = []

      // 1. Select slot — fatal if fails
      if (!await this.writePropU16(0xD18C, slot)) {
        return { ok: false, warnings: ['Failed to select slot'] }
      }
      await new Promise(r => setTimeout(r, 100))

      // 2. Write name — fatal if fails (hex dumps from old versions become "C<slot>")
      if (!name.trim() || /^0x[0-9a-f]*$/i.test(name.trim())) name = `C${slot}`
      if (!await this.writePropString(0xD18D, name)) {
        return { ok: false, warnings: ['Failed to write preset name'] }
      }

      // 3. Write all settings — track which succeeded for verification
      // Conditional properties (D193/D194, D19C, D19F) are already excluded
      // by translateUIToPresetProps() when they shouldn't be written.
      const written = new Set<number>()
      const same = (a: Uint8Array, b: Uint8Array) => a.length === b.length && a.every((x, i) => x === b[i])
      const unchanged = new Set<number>()
      for (const s of settings) {
        // values already in the slot are not rewritten, so the camera does not reject settings nobody changed
        const cur = await this.readProp(s.id)
        if (cur && same(cur.bytes, s.bytes)) { unchanged.add(s.id); continue }
        const ok = await this.writePropRaw(s.id, s.bytes)
        if (ok) {
          written.add(s.id)
        } else {
          const propName = FujiPropNames[s.id] ?? '0x' + s.id.toString(16)
          const hex = Array.from(s.bytes).map(b => b.toString(16).padStart(2, '0')).join(' ')
          warnings.push(`${propName}: write rejected [${hex}]`)
        }
      }

      // 4. Verify name
      const verifyName = await this.readProp(0xD18D)
      if (verifyName && typeof verifyName.value === 'string' && verifyName.value !== name) {
        return { ok: false, warnings: [`Name verify failed: wrote "${name}" read "${verifyName.value}"`] }
      }

      // 5. Verify only successfully written properties
      for (const s of settings) {
        if (!written.has(s.id)) continue
        const rb = await this.readProp(s.id)
        if (!rb) continue
        if (s.bytes.length === rb.bytes.length) {
          let match = true
          for (let i = 0; i < s.bytes.length; i++) {
            if (s.bytes[i] !== rb.bytes[i]) { match = false; break }
          }
          if (!match) {
            const propName = FujiPropNames[s.id] ?? '0x' + s.id.toString(16)
            // the camera accepted the write but stores another value (e.g. grain on some models):
            // keep the rest of the preset and report what the camera kept
            const hx = (b: Uint8Array) => Array.from(b).map(x => x.toString(16).padStart(2, '0')).join(' ')
            warnings.push(`${propName}: камера сохранила [${hx(rb.bytes)}] вместо [${hx(s.bytes)}]`)
            this.log(`Verify ${propName}: wrote ${hx(s.bytes)} read ${hx(rb.bytes)}`)
          }
        }
      }

      this.log(`Slot ${slot}: wrote ${written.size}, unchanged ${unchanged.size}, of ${settings.length} properties`)
      return { ok: true, warnings }
    })
  }


  // ==========================================================================
  // Tethered shooting (camera in USB TETHER SHOOTING AUTO): live view, touch AF, capture.
  // Protocol as used by libgphoto2 for Fujifilm: InitiateOpenCapture starts live view,
  // frames are object 0x80000001; D208 + InitiateCapture drive AF and release; D209 = AF status.
  // ==========================================================================

  private liveTid = 0
  private fpRange: { min: number[]; max: number[] } | null = null
  get inLive(): boolean { return this.liveTid !== 0 || !!this.wifiPipes }
  get canTether(): boolean { return this.supportedOps.has(0x101C) || this.supportedOps.has(0x100E) }

  private sleep(ms: number) { return new Promise(r => setTimeout(r, ms)) }

  private async startLiveNow(): Promise<string | null> {
    if (this.transport.wifi) return this.wifiPipes ? null : 'нет канала живого вида по Wi-Fi'
    if (this.liveTid) return null
    if (this.supportedProperties.has(0xD207)) await this.writePropU16(0xD207, 2).catch(() => false)
    let code = 0
    for (let i = 0; i < 5; i++) {
      code = (await this.transport.sendCommand(0x101C, [0, 0])).code
      if (code === PTPResp.OK) { this.liveTid = this.transport.lastTransactionId; return null }
      await this.sleep(150)
    }
    return respName(code)
  }
  private async stopLiveNow(): Promise<void> {
    if (this.transport.wifi) return   // over Wi-Fi the open capture also carries the event pipes
    if (!this.liveTid) return
    const tid = this.liveTid; this.liveTid = 0
    try { await this.transport.sendCommand(0x1018, [tid]) } catch { /* ignore */ }
  }

  /** Start live view. Returns null on success or the camera's refusal reason. */
  liveStart(): Promise<string | null> { return this.enqueue('default', () => this.startLiveNow()) }
  liveStop(): Promise<void> { return this.enqueue('default', () => this.stopLiveNow()) }

  /** One live view JPEG, or null if the camera has no new frame yet. */
  liveFrame(): Promise<Uint8Array | null> {
    if (this.wifiPipes) {
      const w = this.wifiPipes
      return w.net.latest(w.jpg).then(p => p ? jpegFromPacket(p) : null)
    }
    return this.enqueue('render', async () => {
      if (!this.liveTid) return null
      const H = 0x80000001
      let ok = false
      for (let i = 0; i < 20; i++) {
        const r = await this.transport.sendCommand(PTPOp.GetObjectInfo, [H])
        if (r.code === PTPResp.OK) { ok = true; break }
        if (r.code !== PTPResp.InvalidObjectHandle && r.code !== 0x2019) return null
        await this.sleep(10)
      }
      if (!ok) return null
      const g = await this.transport.sendCommand(PTPOp.GetObject, [H], 10_000)
      try { await this.transport.sendCommand(PTPOp.DeleteObject, [H, 0]) } catch { /* ignore */ }
      return g.code === PTPResp.OK && g.data.length > 100 ? g.data : null
    })
  }

  private async afStatusWait(ms: number): Promise<number> {
    const t0 = Date.now()
    let v = 1
    while (Date.now() - t0 < ms) {
      const p = await this.readProp(0xD209)
      v = typeof p?.value === 'number' ? p.value & 0xFFFF : 0
      if (v !== 1) return v
      await this.sleep(60)
    }
    return v
  }

  private async focusRange(): Promise<{ min: number[]; max: number[] } | null> {
    if (this.fpRange) return this.fpRange
    try {
      const { code, data } = await this.transport.sendCommand(PTPOp.GetDevicePropDesc, [0xD347])
      if (code !== PTPResp.OK) return null
      const r = new PTPReader(data)
      r.u16(); const type = r.u16(); r.u8()
      if (type !== 0xFFFF) return null
      r.str(); r.str()
      const form = r.u8()
      if (form !== 1) return null
      const num = (x: string) => x.split(',').map(Number)
      this.fpRange = { min: num(r.str()), max: num(r.str()) }
      this.log(`Focus point range ${this.fpRange.min} … ${this.fpRange.max}`)
      return this.fpRange
    } catch { return null }
  }

  /**
   * Move the focus point to a place on the frame (0..1 from the left / top) and focus there.
   * Returns 'ok' | 'nofocus' | 'nopoint' (camera refused the point; AF still ran on the current one).
   */
  focusAt(nx: number, ny: number): Promise<'ok' | 'nofocus' | 'nopoint'> {
    return this.enqueue('default', async () => {
      let moved = false
      const rg = await this.focusRange()
      if (rg) {
        const cur = await this.readProp(0xD347)
        const size = typeof cur?.value === 'string' ? Number(cur.value.split(',')[2]) || rg.min[2] || 1 : rg.min[2] || 1
        const x = Math.round(rg.min[0] + nx * (rg.max[0] - rg.min[0]))
        const y = Math.round(rg.min[1] + ny * (rg.max[1] - rg.min[1]))
        const v = `${x},${y},${size}`
        moved = await this.writePropString(0xD347, v).catch(() => false)
        if (!moved) moved = await this.writePropString(0xD395, v).catch(() => false)
        this.log(`Focus point ${v}: ${moved ? 'ok' : 'refused'}`)
      }
      if (this.supportedProperties.has(0xD207)) await this.writePropU16(0xD207, 2).catch(() => false)
      await this.writePropU16(0xD208, 0x0200)
      await this.transport.sendCommand(0x100E, [0, 0])
      const st = await this.afStatusWait(4000)
      // release the half-press so live view keeps running
      await this.writePropU16(0xD208, 0x0004).catch(() => false)
      await this.transport.sendCommand(0x100E, [0, 0]).catch(() => null)
      if (!moved && rg) return 'nopoint'
      return st === 3 ? 'nofocus' : 'ok'
    })
  }

  private async handles(): Promise<number[]> {
    const { code, data } = await this.transport.sendCommand(PTPOp.GetObjectHandles, [0xFFFFFFFF, 0, 0])
    if (code !== PTPResp.OK) return []
    return new PTPReader(data).u32array()
  }

  /**
   * Focus and take a picture. Returns the JPEG if the camera produced one
   * (RAF-only shots stay on the card), plus the file names created.
   */
  capture(): Promise<{ ok: boolean; jpeg?: Uint8Array; files: string[]; error?: string }> {
    return this.enqueue('default', async () => {
      const wasLive = !!this.liveTid
      await this.stopLiveNow()
      if (this.supportedProperties.has(0xD207)) await this.writePropU16(0xD207, 2).catch(() => false)
      const before = new Set(await this.handles())
      await this.writePropU16(0xD208, 0x0200)
      await this.transport.sendCommand(0x100E, [0, 0])
      const st = await this.afStatusWait(5000)
      if (st === 3) {
        await this.writePropU16(0xD208, 0x0004).catch(() => false)
        await this.transport.sendCommand(0x100E, [0, 0]).catch(() => null)
        if (wasLive) await this.startLiveNow()
        return { ok: false, files: [], error: 'nofocus' }
      }
      await this.writePropU16(0xD208, 0x0304)
      const rel = await this.transport.sendCommand(0x100E, [0, 0])
      if (rel.code !== PTPResp.OK) {
        if (wasLive) await this.startLiveNow()
        return { ok: false, files: [], error: respName(rel.code) }
      }
      const files: string[] = []
      let jpeg: Uint8Array | undefined
      const t0 = Date.now()
      let fresh: number[] = []
      while (Date.now() - t0 < 15000) {
        await this.sleep(300)
        await this.readProp(0xD212)   // drains Fuji events
        fresh = (await this.handles()).filter(h => !before.has(h))
        if (fresh.length) { await this.sleep(400); fresh = (await this.handles()).filter(h => !before.has(h)); break }
      }
      for (const h of fresh) {
        const oi = await this.transport.sendCommand(PTPOp.GetObjectInfo, [h])
        if (oi.code !== PTPResp.OK) continue
        const r = new PTPReader(oi.data)
        r.u32(); const fmt = r.u16(); r.u16(); r.u32(); r.u16(); r.u32(); r.u32(); r.u32(); r.u32(); r.u32(); r.u32(); r.u32(); r.u16(); r.u32(); r.u32()
        const name = r.str()
        if (fmt === 0x3001) continue
        files.push(name)
        if (fmt === 0x3801 && !jpeg) {
          const g = await this.transport.sendCommand(PTPOp.GetObject, [h], 60_000)
          if (g.code === PTPResp.OK) jpeg = g.data
        }
      }
      if (wasLive) await this.startLiveNow()
      return { ok: true, jpeg, files }
    })
  }

  /** Lightweight read to check if camera is still connected. Enqueued to avoid USB conflicts. */
  async heartbeat(): Promise<void> {
    return this.enqueue('default', async () => {
      const prop = await this.readProp(0xD212)
      if (!prop) throw new Error('heartbeat failed')
    })
  }

  /** Scan all Fuji vendor properties (uses GetDevicePropValue) */
  async scanProperties(): Promise<RawProp[]> {
    return this.enqueue('default', async () => {
      const info = await this.getDeviceInfo()
      const fujiProps = info.properties.filter(p => p >= 0xD000)
      this.log(`Scanning ${fujiProps.length} Fuji properties...`)

      const results: RawProp[] = []
      for (const propId of fujiProps) {
        if (propId === FujiProp.RawConvProfile) continue
        const prop = await this.readProp(propId)
        if (prop) results.push(prop)
      }

      this.log(`Read ${results.length} properties`)
      return results
    })
  }

  /**
   * Scan all 7 custom presets (C1-C7).
   *
   * Hypothesis: D18C selects the preset slot, D18D-D1A5 hold its settings.
   * We cycle D18C through 1-7, reading the settings for each slot.
   */
  async scanPresets(): Promise<PresetData[]> {
    return this.enqueue('default', async () => {
      // Check if camera supports preset properties (X-Processor 4 may not)
      if (this.supportedProperties.size > 0 && !this.supportedProperties.has(0xD18C)) {
        this.log('Camera does not advertise preset properties (D18C) — skipping preset scan')
        return []
      }

      // Save current slot so we can restore it
      const origSlot = await this.readProp(0xD18C)
      const origSlotVal = origSlot && typeof origSlot.value === 'number' ? origSlot.value : 1

      const presets: PresetData[] = []

      for (let slot = 1; slot <= 7; slot++) {
        const ok = await this.writePropU16(0xD18C, slot)
        if (!ok) {
          this.log(`Failed to select slot ${slot}`)
          if (slot === 1) {
            this.log('Slot selection not supported — aborting preset scan')
            break
          }
          continue
        }

        await new Promise(r => setTimeout(r, 100))

        const nameProp = await this.readProp(0xD18D)
        // the name is always a PTP string; an unnamed slot reads as 01 00 00 (empty string)
        let name = ''
        if (nameProp) { try { name = nameProp.bytes.length >= 1 && nameProp.bytes[0] > 0 ? parsePTPStringRaw(nameProp.bytes) : '' } catch { name = '' } }
        name = name.replace(/\0+$/, '').trim()

        const settings: RawProp[] = []
        for (let pid = 0xD18E; pid <= 0xD1A5; pid++) {
          const prop = await this.readProp(pid)
          if (prop) settings.push(prop)
        }

        presets.push({ slot, name, settings })
        this.log(`C${slot}: "${name}" (${settings.length} settings)`)
      }

      await this.writePropU16(0xD18C, origSlotVal)
      return presets
    })
  }

  // ==========================================================================
  // Phase 2: RAF Upload + Profile Read
  // ==========================================================================

  /**
   * Upload a RAF file to the camera.
   *
   * Two-step process using Fuji vendor commands:
   * 1. SendObjectInfo (0x900C) — tells camera about the incoming file
   * 2. SendObject2 (0x900D) — sends the actual RAF data
   *
   * The ObjectInfo structure must match what the camera expects exactly —
   * wrong ObjectFormat (e.g., 0x5000 instead of 0xF802) causes silent failure.
   */
  async sendRaf(data: ArrayBuffer): Promise<void> {
    const sizeMB = (data.byteLength / 1024 / 1024).toFixed(1)
    this.log(`Sending RAF file (${sizeMB} MB)...`)

    // Build PTP ObjectInfo structure
    const objectInfo = concat(
      packU32(0),              // StorageID
      packU16(0xF802),         // ObjectFormat — MUST be 0xF802 for RAF
      packU16(0),              // ProtectionStatus
      packU32(data.byteLength),// CompressedSize
      packU16(0),              // ThumbFormat
      packU32(0),              // ThumbCompressedSize
      packU32(0),              // ThumbPixWidth
      packU32(0),              // ThumbPixHeight
      packU32(0),              // ImagePixWidth
      packU32(0),              // ImagePixHeight
      packU32(0),              // ImageBitDepth
      packU32(0),              // ParentObject
      packU16(0),              // AssociationType
      packU32(0),              // AssociationDesc
      packU32(0),              // SequenceNumber
      packPTPString('FUP_FILE.dat'), // Filename
      new Uint8Array([0]),     // CaptureDate (empty)
      new Uint8Array([0]),     // ModificationDate (empty)
      new Uint8Array([0]),     // Keywords (empty)
    )

    // Step 1: Send ObjectInfo
    this.log('Sending object info...')
    const infoResult = await this.transport.sendDataCommand(
      FujiOp.SendObjectInfo,
      [0, 0, 0], // storage_id, handle, 0
      objectInfo,
    )
    if (infoResult.code !== PTPResp.OK) {
      throw new Error(`SendObjectInfo failed: ${respName(infoResult.code)}`)
    }

    // Step 2: Send RAF data
    this.log('Uploading RAF data...')
    const sendResult = await this.transport.sendDataCommand(
      FujiOp.SendObject2,
      [],
      new Uint8Array(data),
      60_000, // 60s timeout for large files
    )
    if (sendResult.code !== PTPResp.OK) {
      throw new Error(`SendObject failed: ${respName(sendResult.code)}`)
    }

    this.log('RAF file uploaded')
  }

  /**
   * Read the current RAW conversion profile from the camera (property 0xD185).
   *
   * This returns the camera's d185 binary profile — a 605-byte or 632-byte
   * structure containing all current conversion parameters.
   * The camera needs a RAF loaded first for this to return valid data.
   */
  async getProfile(): Promise<Uint8Array> {
    this.log('Reading profile from camera...')

    const { code, data } = await this.transport.sendCommand(
      PTPOp.GetDevicePropValue,
      [FujiProp.RawConvProfile],
    )

    if (code !== PTPResp.OK) {
      throw new Error(`GetDevicePropValue(0xD185) failed: ${respName(code)}`)
    }

    if (data.length === 0) {
      throw new Error('Profile data is empty — is a RAF file loaded?')
    }

    this.log(`Profile received: ${data.length} bytes`)
    return data
  }

  // ==========================================================================
  // Phase 3: Profile Write + Conversion
  // ==========================================================================

  /** Send a modified profile to the camera (property 0xD185) */
  async setProfile(profile: Uint8Array<ArrayBuffer>): Promise<void> {
    this.log(`Sending modified profile (${profile.length} bytes)...`)

    const { code } = await this.transport.sendDataCommand(
      PTPOp.SetDevicePropValue,
      [FujiProp.RawConvProfile],
      profile,
    )

    if (code !== PTPResp.OK) {
      throw new Error(`SetDevicePropValue(0xD185) failed: ${respName(code)}`)
    }

    this.log('Profile sent')
  }

  /** Trigger RAW conversion (set property 0xD183 to 0) */
  async triggerConversion(): Promise<void> {
    this.log('Triggering conversion...')

    const data = packU16(0) as Uint8Array<ArrayBuffer>
    const { code } = await this.transport.sendDataCommand(
      PTPOp.SetDevicePropValue,
      [FujiProp.StartRawConversion],
      data,
    )

    if (code !== PTPResp.OK) {
      throw new Error(`StartRawConversion failed: ${respName(code)}`)
    }

    this.log('Conversion started')
  }

  /**
   * Poll for the converted JPEG and download it.
   *
   * After triggering conversion, the camera processes the RAF and creates
   * a temporary JPEG object. We poll GetObjectHandles until it appears,
   * download it, then delete the temp object.
   */
  async waitForResult(timeoutMs = 30_000): Promise<Uint8Array> {
    this.log('Waiting for result...')
    const start = Date.now()

    while (Date.now() - start < timeoutMs) {
      const { code, data } = await this.transport.sendCommand(
        PTPOp.GetObjectHandles,
        [0xFFFFFFFF, 0x0000, 0x00000000],
      )

      if (code !== PTPResp.OK) {
        throw new Error(`GetObjectHandles failed: ${respName(code)}`)
      }

      // Parse handle array: uint32 count, then uint32[] handles
      if (data.length >= 8) {
        const view = new DataView(data.buffer, data.byteOffset, data.byteLength)
        const numHandles = view.getUint32(0, true)

        if (numHandles > 0) {
          const handle = view.getUint32(4, true)
          this.log(`Conversion complete (handle=0x${handle.toString(16).padStart(8, '0')})`)

          // Download the JPEG
          this.log('Downloading JPEG...')
          const getResult = await this.transport.sendCommand(
            PTPOp.GetObject,
            [handle],
            60_000, // Large JPEGs may take a moment
          )

          if (getResult.code !== PTPResp.OK) {
            throw new Error(`GetObject failed: ${respName(getResult.code)}`)
          }

          const jpeg = getResult.data
          const sizeMB = (jpeg.length / 1024 / 1024).toFixed(1)
          this.log(`Downloaded ${sizeMB} MB`)

          // Clean up temp object
          try {
            await this.transport.sendCommand(PTPOp.DeleteObject, [handle])
          } catch {
            // Non-fatal
          }

          return jpeg
        }
      }

      // Poll every second
      await new Promise(r => setTimeout(r, 1000))
    }

    throw new Error(`Conversion timeout after ${timeoutMs / 1000}s`)
  }

  /**
   * Upload a RAF and cache the base profile. Call this once per file.
   * After this, use reconvert() for fast re-renders with different settings.
   */
  async loadRaf(data: ArrayBuffer): Promise<Uint8Array> {
    return this.enqueue('default', async () => {
      await this.sendRaf(data)
      this.baseProfile = await this.getProfile()
      this.rafLoaded = true

      await this.setProfile(this.baseProfile as Uint8Array<ArrayBuffer>)
      await this.triggerConversion()
      return this.waitForResult()
    })
  }

  /**
   * Re-convert the already-loaded RAF with new settings.
   * Enqueued as 'render' — latest-wins: pending renders are cancelled
   * when a new one arrives, so only the most recent settings get processed.
   */
  async reconvert(
    buildProfile: (base: Uint8Array) => Uint8Array<ArrayBuffer>,
  ): Promise<Uint8Array> {
    return this.enqueue('render', async () => {
      if (!this.rafLoaded || !this.baseProfile) {
        throw new Error('No RAF loaded — call loadRaf() first')
      }

      const modified = buildProfile(this.baseProfile)
      await this.setProfile(modified)
      await this.triggerConversion()
      return this.waitForResult()
    })
  }
}

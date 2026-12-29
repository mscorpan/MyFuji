// Reads the Fujifilm recipe a JPEG was shot with (EXIF + Fujifilm MakerNotes).
// Tag numbers and value codes follow the public ExifTool FujiFilm tag table.
// Only known codes are converted; unknown ones are reported, never guessed.

import { PRESET_DEFAULTS, type PresetUIValues } from './profile/preset-translate.ts'
import { FilmSim, GrainEffect, WBMode } from './profile/enums.ts'

export interface ExifRecipe {
  values: PresetUIValues
  /** fields actually read from the file */
  found: (keyof PresetUIValues)[]
  info: { make?: string; model?: string; lens?: string; fnumber?: number; exposure?: number; iso?: number; focal?: number; date?: string }
}

type Tags = Record<number, number | number[] | string | { at: number; n: number }>

function readIfd(d: DataView, off: number, base: number, le: boolean, lo: number, hi: number): Tags {
  const ok = (a: number, s: number) => a >= lo && a + s <= hi
  const out: Tags = {}
  if (!ok(off, 2)) return out
  const count = d.getUint16(off, le)
  if (count > 500 || !ok(off + 2, count * 12)) return out
  const SIZE: Record<number, number> = { 1: 1, 2: 1, 3: 2, 4: 4, 5: 8, 6: 1, 7: 1, 8: 2, 9: 4, 10: 8 }
  for (let i = 0; i < count; i++) {
    const e = off + 2 + i * 12
    const tag = d.getUint16(e, le), type = d.getUint16(e + 2, le), n = d.getUint32(e + 4, le)
    const sz = SIZE[type]
    if (!sz || n > 1e6) continue
    const total = sz * n
    const at = total <= 4 ? e + 8 : base + d.getUint32(e + 8, le)
    if (!ok(at, total)) continue
    if (type === 2) {
      let s = ''
      for (let j = 0; j < Math.min(n, 256); j++) { const c = d.getUint8(at + j); if (!c) break; s += String.fromCharCode(c) }
      out[tag] = s.trim()
    } else if (type === 7) out[tag] = { at, n }
    else {
      const vals: number[] = []
      for (let j = 0; j < Math.min(n, 8); j++) {
        const x = at + j * sz
        switch (type) {
          case 1: vals.push(d.getUint8(x)); break
          case 3: vals.push(d.getUint16(x, le)); break
          case 4: vals.push(d.getUint32(x, le)); break
          case 5: vals.push(d.getUint32(x, le) / (d.getUint32(x + 4, le) || 1)); break
          case 6: vals.push(d.getInt8(x)); break
          case 8: vals.push(d.getInt16(x, le)); break
          case 9: vals.push(d.getInt32(x, le)); break
          case 10: vals.push(d.getInt32(x, le) / (d.getInt32(x + 4, le) || 1)); break
        }
      }
      out[tag] = n === 1 ? vals[0] : vals
    }
  }
  return out
}

const num = (v: unknown): number | undefined => typeof v === 'number' ? v : Array.isArray(v) && typeof v[0] === 'number' ? v[0] : undefined
const s16 = (v: number) => (v > 0x7fff && v <= 0xffff ? v - 0x10000 : v)
const s8 = (v: number) => (v > 0x7f && v <= 0xff ? v - 0x100 : s16(v))

const FILM_MODE: Record<number, number> = {
  0x000: FilmSim.Provia, 0x100: FilmSim.Provia, 0x110: FilmSim.Astia, 0x120: FilmSim.Astia, 0x130: FilmSim.Astia,
  0x200: FilmSim.Velvia, 0x300: FilmSim.Provia, 0x400: FilmSim.Velvia,
  0x500: FilmSim.ProNegStd, 0x501: FilmSim.ProNegHi, 0x600: FilmSim.ClassicChrome, 0x700: FilmSim.Eterna,
  0x800: FilmSim.ClassicNeg, 0x900: FilmSim.EternaBleach, 0xa00: FilmSim.NostalgicNeg, 0xb00: FilmSim.RealaAce,
}
const MONO_SAT: Record<number, number> = {
  0x300: FilmSim.Monochrome, 0x301: FilmSim.MonochromeR, 0x302: FilmSim.MonochromeYe, 0x303: FilmSim.MonochromeG,
  0x310: FilmSim.Sepia, 0x500: FilmSim.Acros, 0x501: FilmSim.AcrosR, 0x502: FilmSim.AcrosYe, 0x503: FilmSim.AcrosG,
}
const COLOR: Record<number, number> = { 0x0: 0, 0x80: 1, 0x100: 2, 0xc0: 3, 0xe0: 4, 0x180: -1, 0x400: -2, 0x4c0: -3, 0x4e0: -4 }
const SHARP: Record<number, number> = { 0: -4, 1: -3, 2: -2, 3: 0, 4: 2, 5: 3, 6: 4, 0x82: -1, 0x84: 1 }
const NR: Record<number, number> = { 0x0: 0, 0x100: 2, 0x180: 1, 0x1c0: 3, 0x1e0: 4, 0x200: -2, 0x280: -1, 0x2c0: -3, 0x2e0: -4 }
const WB: Record<number, number> = {
  0x0: WBMode.Auto, 0x1: WBMode.Auto, 0x2: WBMode.AmbiencePriority, 0x100: WBMode.Daylight, 0x200: WBMode.Shade,
  0x300: WBMode.Fluorescent1, 0x301: WBMode.Fluorescent2, 0x302: WBMode.Fluorescent3, 0x400: WBMode.Incandescent,
  0x600: WBMode.Underwater, 0xff0: WBMode.ColorTemp,
}
const EFFECT: Record<number, number> = { 0: 0, 32: 1, 64: 2 }

/** Parses a JPEG; returns null when it has no Fujifilm MakerNotes. Throws on a broken file. */
export function readFujiRecipe(buf: ArrayBuffer): ExifRecipe | null {
  const d = new DataView(buf)
  if (d.byteLength < 4 || d.getUint16(0) !== 0xffd8) throw new Error('Это не JPEG-файл.')
  let p = 2, tiff = -1, end = 0
  while (p + 4 <= d.byteLength) {
    if (d.getUint8(p) !== 0xff) break
    const m = d.getUint8(p + 1)
    if (m === 0xda || m === 0xd9) break
    if (m === 0xff) { p++; continue }
    const len = d.getUint16(p + 2)
    if (len < 2 || p + 2 + len > d.byteLength) break
    if (m === 0xe1 && len >= 8 && d.getUint32(p + 4) === 0x45786966 && d.getUint16(p + 8) === 0) { tiff = p + 10; end = p + 2 + len; break }
    p += 2 + len
  }
  if (tiff < 0) return null
  const order = d.getUint16(tiff), le = order === 0x4949
  if (!le && order !== 0x4d4d) throw new Error('Повреждённый блок EXIF.')
  const ifd0 = readIfd(d, tiff + d.getUint32(tiff + 4, le), tiff, le, tiff, end)
  const exifOff = num(ifd0[0x8769])
  const ex = exifOff !== undefined ? readIfd(d, tiff + exifOff, tiff, le, tiff, end) : {}
  const info: ExifRecipe['info'] = {
    make: typeof ifd0[0x010f] === 'string' ? ifd0[0x010f] as string : undefined,
    model: typeof ifd0[0x0110] === 'string' ? ifd0[0x0110] as string : undefined,
    lens: typeof ex[0xa434] === 'string' ? ex[0xa434] as string : undefined,
    fnumber: num(ex[0x829d]), exposure: num(ex[0x829a]), iso: num(ex[0x8827]), focal: num(ex[0x920a]),
    date: typeof ex[0x9003] === 'string' ? ex[0x9003] as string : undefined,
  }
  const mk = ex[0x927c]
  if (!mk || typeof mk !== 'object' || Array.isArray(mk) || mk.n < 12) return null
  const sig = String.fromCharCode(...new Uint8Array(buf, mk.at, 8))
  if (sig !== 'FUJIFILM') return null
  const t = readIfd(d, mk.at + d.getUint32(mk.at + 8, true), mk.at, true, mk.at, Math.min(d.byteLength, mk.at + mk.n))

  const v: PresetUIValues = { ...PRESET_DEFAULTS }
  const found: (keyof PresetUIValues)[] = []
  const set = <K extends keyof PresetUIValues>(k: K, x: number | undefined) => { if (x !== undefined && Number.isFinite(x)) { v[k] = x; found.push(k) } }

  const sat = num(t[0x1003])
  const fm = num(t[0x1401])
  if (sat !== undefined && MONO_SAT[sat] !== undefined) set('filmSimulation', MONO_SAT[sat])
  else if (fm !== undefined) set('filmSimulation', FILM_MODE[fm])
  if (sat !== undefined && COLOR[sat] !== undefined) set('color', COLOR[sat])

  const wb = num(t[0x1002])
  if (wb !== undefined) set('whiteBalance', WB[wb])
  if (wb === 0xff0) set('wbColorTemp', num(t[0x1005]))
  const ft = t[0x100a]
  if (Array.isArray(ft) && ft.length >= 2) {
    // newer bodies store the fine-tune ×20
    const k = Math.max(Math.abs(ft[0]), Math.abs(ft[1])) > 9 ? 20 : 1
    set('wbShiftR', Math.round(ft[0] / k)); set('wbShiftB', Math.round(ft[1] / k))
  }

  const drs = num(t[0x1402]), dr = num(t[0x1403])
  if (drs === 0) set('dynamicRange', 0)
  else if (dr !== undefined) set('dynamicRange', dr >= 400 ? 3 : dr >= 200 ? 2 : 1)
  else if (drs === 0x100) set('dynamicRange', 1)
  else if (drs === 0x200) set('dynamicRange', 2)
  else if (drs === 0x201) set('dynamicRange', 3)

  const tone = (x: number | undefined) => x === undefined ? undefined : -s16(x) / 16
  set('shadowTone', tone(num(t[0x1040])))
  set('highlightTone', tone(num(t[0x1041])))
  const sh = num(t[0x1001]); if (sh !== undefined) set('sharpness', SHARP[sh])
  const nr = num(t[0x100e]); if (nr !== undefined) set('noiseReduction', NR[nr])
  const cl = num(t[0x100f]); if (cl !== undefined) { const c = s16(cl); set('clarity', Math.abs(c) >= 1000 ? Math.round(c / 1000) : c) }

  const gr = num(t[0x1047]), gs = num(t[0x104c])
  if (gr !== undefined) {
    // 16/48 = weak/strong small (newer bodies), 32/64 = weak/strong with size in 0x104C
    const strength = gr >= 48 ? 3 : gr >= 16 ? 2 : 0
    const large = gr === 16 || gr === 48 ? false : gs === 32
    set('grainEffect', !strength ? GrainEffect.Off : strength === 2 ? (large ? GrainEffect.WeakLarge : GrainEffect.WeakSmall) : (large ? GrainEffect.StrongLarge : GrainEffect.StrongSmall))
  }
  const sk = num(t[0x104a]); if (sk !== undefined) set('smoothSkin', EFFECT[sk])
  const cc = num(t[0x1048]); if (cc !== undefined) set('colorChrome', EFFECT[cc])
  const ccb = num(t[0x104e]); if (ccb !== undefined) set('colorChromeFxBlue', EFFECT[ccb])
  const bw = num(t[0x1049]); if (bw !== undefined) set('monoWC', s8(bw))
  const bm = num(t[0x104b]); if (bm !== undefined) set('monoMG', s8(bm))

  if (!found.length) return null
  if (!found.includes('filmSimulation')) v.filmSimulation = FilmSim.Provia
  return { values: v, found, info }
}

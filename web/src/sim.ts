// Approximate, client-side simulation of Fujifilm image-quality settings on an RGB image.
// It is a visual guide only — the camera's own processing (RAF → camera) is the exact result.

import { FilmSim, WBMode, GrainEffect } from './profile/enums.ts'
import type { PresetUIValues } from './profile/preset-translate.ts'

type V3 = [number, number, number]
interface Look { sat: number; con: number; sh: V3; hi: V3; mono?: V3; sepia?: boolean; lift?: number }

const LOOKS: Record<number, Look> = {
  [FilmSim.Provia]:        { sat: 1.0,  con: 0.10, sh: [0, 0, 0], hi: [0, 0, 0] },
  [FilmSim.Velvia]:        { sat: 1.45, con: 0.24, sh: [0.01, -0.01, 0.02], hi: [0, 0, 0] },
  [FilmSim.Astia]:         { sat: 1.10, con: 0.02, sh: [0, 0, 0.01], hi: [0.015, 0.005, 0] },
  [FilmSim.ClassicChrome]: { sat: 0.72, con: 0.20, sh: [-0.02, 0, 0.02], hi: [0.015, 0.01, -0.01] },
  [FilmSim.RealaAce]:      { sat: 1.05, con: 0.14, sh: [0, 0, 0], hi: [0, 0, 0] },
  [FilmSim.ProNegHi]:      { sat: 0.95, con: 0.12, sh: [0, 0, 0], hi: [0.01, 0.005, 0] },
  [FilmSim.ProNegStd]:     { sat: 0.85, con: -0.06, sh: [0, 0, 0], hi: [0.005, 0, 0] },
  [FilmSim.ClassicNeg]:    { sat: 0.92, con: 0.30, sh: [-0.03, 0.01, 0.025], hi: [0.03, 0.01, -0.03] },
  [FilmSim.NostalgicNeg]:  { sat: 1.0,  con: 0.05, sh: [0.01, 0.005, 0], hi: [0.04, 0.02, -0.03], lift: 0.02 },
  [FilmSim.Eterna]:        { sat: 0.62, con: -0.16, sh: [-0.01, 0.005, 0.015], hi: [0, 0, 0], lift: 0.03 },
  [FilmSim.EternaBleach]:  { sat: 0.32, con: 0.45, sh: [0, 0, 0.01], hi: [0, 0, 0] },
  [FilmSim.Acros]:         { sat: 0, con: 0.24, sh: [0, 0, 0], hi: [0, 0, 0], mono: [0.30, 0.59, 0.11] },
  [FilmSim.AcrosYe]:       { sat: 0, con: 0.26, sh: [0, 0, 0], hi: [0, 0, 0], mono: [0.42, 0.53, 0.05] },
  [FilmSim.AcrosR]:        { sat: 0, con: 0.30, sh: [0, 0, 0], hi: [0, 0, 0], mono: [0.72, 0.28, 0.0] },
  [FilmSim.AcrosG]:        { sat: 0, con: 0.24, sh: [0, 0, 0], hi: [0, 0, 0], mono: [0.22, 0.73, 0.05] },
  [FilmSim.Monochrome]:    { sat: 0, con: 0.08, sh: [0, 0, 0], hi: [0, 0, 0], mono: [0.30, 0.59, 0.11] },
  [FilmSim.MonochromeYe]:  { sat: 0, con: 0.10, sh: [0, 0, 0], hi: [0, 0, 0], mono: [0.42, 0.53, 0.05] },
  [FilmSim.MonochromeR]:   { sat: 0, con: 0.14, sh: [0, 0, 0], hi: [0, 0, 0], mono: [0.72, 0.28, 0.0] },
  [FilmSim.MonochromeG]:   { sat: 0, con: 0.08, sh: [0, 0, 0], hi: [0, 0, 0], mono: [0.22, 0.73, 0.05] },
  [FilmSim.Sepia]:         { sat: 0, con: 0.06, sh: [0, 0, 0], hi: [0, 0, 0], mono: [0.30, 0.59, 0.11], sepia: true },
}

function wbGain(v: PresetUIValues): V3 {
  let g: V3 = [1, 1, 1]
  switch (v.whiteBalance) {
    case WBMode.AmbiencePriority: g = [1.05, 1.0, 0.93]; break
    case WBMode.Daylight: g = [1.02, 1.0, 0.97]; break
    case WBMode.Shade: g = [1.09, 1.0, 0.88]; break
    case WBMode.Incandescent: g = [0.78, 0.95, 1.35]; break
    case WBMode.Fluorescent1: g = [0.95, 0.97, 1.12]; break
    case WBMode.Fluorescent2: g = [1.0, 0.96, 1.05]; break
    case WBMode.Fluorescent3: g = [1.04, 0.97, 0.98]; break
    case WBMode.Underwater: g = [1.25, 1.0, 0.85]; break
    case WBMode.ColorTemp: {
      const t = (v.wbColorTemp - 5500) / 1000
      g = [1 + 0.07 * t, 1, 1 - 0.08 * t]; break
    }
  }
  g[0] *= 1 + 0.025 * v.wbShiftR
  g[2] *= 1 + 0.025 * v.wbShiftB
  return g
}

const clamp = (x: number) => (x < 0 ? 0 : x > 1 ? 1 : x)

function buildLut(v: PresetUIValues, look: Look): Float32Array {
  const lut = new Float32Array(256)
  const h = v.highlightTone, s = v.shadowTone
  const dr = v.dynamicRange === 3 ? 0.5 : v.dynamicRange === 2 ? 0.28 : 0
  for (let i = 0; i < 256; i++) {
    let x = i / 255
    x = x + (look.lift ?? 0) * (1 - x) * (1 - x)
    x = x - look.con * Math.sin(2 * Math.PI * x) / (2 * Math.PI) * 1.6
    if (x > 0.5) x += h * 0.045 * Math.sin(Math.PI * (x - 0.5) / 0.5)
    else x -= s * 0.045 * Math.sin(Math.PI * x / 0.5)
    if (dr && x > 0.62) x -= dr * (x - 0.62) * (x - 0.62) * 1.6
    lut[i] = clamp(x)
  }
  return lut
}

function boxBlur(src: Float32Array, w: number, h: number, r: number): Float32Array {
  const tmp = new Float32Array(src.length), out = new Float32Array(src.length)
  const d = 2 * r + 1
  for (let y = 0; y < h; y++) {
    let acc = 0; const o = y * w
    for (let x = -r; x <= r; x++) acc += src[o + Math.min(w - 1, Math.max(0, x))]
    for (let x = 0; x < w; x++) {
      tmp[o + x] = acc / d
      acc += src[o + Math.min(w - 1, x + r + 1)] - src[o + Math.max(0, x - r)]
    }
  }
  for (let x = 0; x < w; x++) {
    let acc = 0
    for (let y = -r; y <= r; y++) acc += tmp[Math.min(h - 1, Math.max(0, y)) * w + x]
    for (let y = 0; y < h; y++) {
      out[y * w + x] = acc / d
      acc += tmp[Math.min(h - 1, y + r + 1) * w + x] - tmp[Math.max(0, y - r) * w + x]
    }
  }
  return out
}

// deterministic noise so the grain does not flicker between renders
function noise(n: number, seed = 1234567): Float32Array {
  const a = new Float32Array(n); let s = seed
  for (let i = 0; i < n; i++) { s = (s * 1103515245 + 12345) >>> 0; a[i] = (s / 4294967296) - 0.5 }
  return a
}

export function simulate(src: ImageData, v: PresetUIValues): ImageData {
  const { width: w, height: h } = src
  const n = w * h
  const look = LOOKS[v.filmSimulation] ?? LOOKS[FilmSim.Provia]
  const g = wbGain(v)
  const lut = buildLut(v, look)
  const sat = look.mono ? 0 : look.sat * (1 + 0.11 * v.color)
  const cc = [0, 0.07, 0.13][v.colorChrome] ?? 0
  const ccb = [0, 0.08, 0.15][v.colorChromeFxBlue] ?? 0

  const R = new Float32Array(n), G = new Float32Array(n), B = new Float32Array(n), Y = new Float32Array(n)
  const d = src.data
  for (let i = 0, p = 0; i < n; i++, p += 4) {
    let r = clamp(d[p] / 255 * g[0]), gg = clamp(d[p + 1] / 255 * g[1]), b = clamp(d[p + 2] / 255 * g[2])
    if (look.mono) {
      let m = r * look.mono[0] + gg * look.mono[1] + b * look.mono[2]
      m = lut[Math.round(clamp(m) * 255)]
      r = gg = b = m
      if (look.sepia) { r = clamp(m * 1.07 + 0.02); gg = m * 0.98; b = m * 0.82 }
      else if (v.monoWC || v.monoMG) {
        r = clamp(m + 0.006 * v.monoWC + 0.004 * v.monoMG)
        gg = clamp(m - 0.006 * v.monoMG)
        b = clamp(m - 0.006 * v.monoWC + 0.004 * v.monoMG)
      }
    } else {
      r = lut[Math.round(r * 255)]; gg = lut[Math.round(gg * 255)]; b = lut[Math.round(b * 255)]
      const y = 0.299 * r + 0.587 * gg + 0.114 * b
      // saturation
      r = y + (r - y) * sat; gg = y + (gg - y) * sat; b = y + (b - y) * sat
      // split toning from film look
      const tS = Math.max(0, 1 - y * 2), tH = Math.max(0, y * 2 - 1)
      r += look.sh[0] * tS + look.hi[0] * tH; gg += look.sh[1] * tS + look.hi[1] * tH; b += look.sh[2] * tS + look.hi[2] * tH
      // colour chrome: deepen saturated colours
      const mx = Math.max(r, gg, b), mn = Math.min(r, gg, b), cs = mx - mn
      if (cc && cs > 0.25) { const k = 1 - cc * (cs - 0.25) * 1.4; r *= k; gg *= k; b *= k }
      // colour chrome FX blue: deepen blues
      if (ccb && b > r && b > gg && cs > 0.12) { const k = ccb * (cs - 0.12) * 1.6; r -= k * 0.9; gg -= k * 0.6; b -= k * 0.15 }
      r = clamp(r); gg = clamp(gg); b = clamp(b)
    }
    R[i] = r; G[i] = gg; B[i] = b
    Y[i] = 0.299 * r + 0.587 * gg + 0.114 * b
  }

  // detail: sharpness (small radius), clarity (large radius), noise reduction (soften)
  const sharp = v.sharpness * 0.22
  const clar = v.clarity * 0.09
  const nr = v.noiseReduction > 0 ? v.noiseReduction * 0.06 : 0
  if (sharp || clar || nr) {
    const s1 = sharp || nr ? boxBlur(Y, w, h, 1) : null
    const s2 = clar ? boxBlur(boxBlur(Y, w, h, Math.max(4, Math.round(w / 120))), w, h, Math.max(4, Math.round(w / 120))) : null
    for (let i = 0; i < n; i++) {
      let dY = 0
      if (s1) dY += (Y[i] - s1[i]) * (sharp - nr)
      if (s2) { const mid = 1 - Math.abs(Y[i] * 2 - 1); dY += (Y[i] - s2[i]) * clar * mid }
      R[i] += dY; G[i] += dY; B[i] += dY
    }
  }

  // grain
  if (v.grainEffect !== GrainEffect.Off) {
    const strong = (v.grainEffect & 0xFF) === 3
    const large = (v.grainEffect >> 8) === 1
    const amp = strong ? 0.075 : 0.04
    let nz = noise(n)
    if (large) { nz = boxBlur(nz, w, h, 1); for (let i = 0; i < n; i++) nz[i] *= 2.4 }
    for (let i = 0; i < n; i++) {
      const m = 1 - Math.abs(Y[i] * 2 - 1) * 0.6
      const k = nz[i] * amp * m
      R[i] += k; G[i] += k; B[i] += k
    }
  }

  const out = new ImageData(w, h)
  const o = out.data
  for (let i = 0, p = 0; i < n; i++, p += 4) {
    o[p] = clamp(R[i]) * 255; o[p + 1] = clamp(G[i]) * 255; o[p + 2] = clamp(B[i]) * 255; o[p + 3] = 255
  }
  return out
}

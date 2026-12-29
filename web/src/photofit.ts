// «Из фото»: a Fujifilm recipe that looks like a given photo, and comparison of a test shot
// with that photo. All work is done on small copies of the images (≤ 160 px).

import { fitToTarget } from './lut.ts'
import { MONOCHROME_SIMS } from './profile/enums.ts'
import type { PresetUIValues } from './profile/preset-translate.ts'

const clamp = (x: number, a = 0, b = 1) => Math.max(a, Math.min(b, x))
const lum = (r: number, g: number, b: number) => 0.2126 * r + 0.7152 * g + 0.0722 * b

/** Downscales to at most `max` px on the long side. */
export function small(img: ImageData | ImageBitmap | HTMLImageElement | HTMLCanvasElement, max = 160): ImageData {
  const w0 = img.width, h0 = img.height
  const k = Math.min(1, max / Math.max(w0, h0))
  const w = Math.max(1, Math.round(w0 * k)), h = Math.max(1, Math.round(h0 * k))
  const c = document.createElement('canvas'); c.width = w; c.height = h
  const x = c.getContext('2d', { willReadFrequently: true })!
  if (img instanceof ImageData) {
    const t = document.createElement('canvas'); t.width = w0; t.height = h0
    t.getContext('2d')!.putImageData(img, 0, 0); x.drawImage(t, 0, 0, w, h)
  } else x.drawImage(img, 0, 0, w, h)
  return x.getImageData(0, 0, w, h)
}

export interface Stats {
  q: number[]          // luminance quantiles 5,10,25,50,75,90,95 %
  mean: number
  contrast: number
  chroma: number
  castR: number        // log(R/G) in near-neutral midtones (+ = warm)
  castB: number        // log(B/G) (+ = cool)
  castTrust: number    // 0..1: how many near-neutral pixels supported the cast
  mono: boolean
  palette: string[]    // 5 dominant tones, dark → light
}

export function describe(img: ImageData): Stats {
  const d = img.data, n = d.length / 4
  const h = new Array(256).fill(0)
  let ys = 0, y2 = 0, ch = 0, nw = 0, rg = 0, bg = 0, grey = 0
  const bins: [number, number, number, number][] = Array.from({ length: 5 }, () => [0, 0, 0, 0])
  for (let i = 0; i < d.length; i += 4) {
    const r = d[i] / 255, g = d[i + 1] / 255, b = d[i + 2] / 255
    const y = lum(r, g, b), c = Math.max(r, g, b) - Math.min(r, g, b)
    h[Math.min(255, Math.round(y * 255))]++
    ys += y; y2 += y * y; ch += c
    if (c < 0.03) grey++
    if (y > 0.12 && y < 0.9) {
      const w = Math.pow(Math.max(0, 1 - c / 0.27), 2)
      nw += w; rg += w * Math.log((r + 0.035) / (g + 0.035)); bg += w * Math.log((b + 0.035) / (g + 0.035))
    }
    const bi = Math.min(4, Math.floor(y * 5)); const bb = bins[bi]; bb[0] += r; bb[1] += g; bb[2] += b; bb[3]++
  }
  const q = [0.05, 0.1, 0.25, 0.5, 0.75, 0.9, 0.95].map(p => { let s = 0; for (let i = 0; i < 256; i++) { s += h[i]; if (s >= n * p) return i / 255 } return 1 })
  const hex = (x: number) => Math.round(clamp(x) * 255).toString(16).padStart(2, '0')
  return {
    q, mean: ys / n, contrast: Math.sqrt(Math.max(0, y2 / n - (ys / n) ** 2)), chroma: ch / n,
    castR: nw ? rg / nw : 0, castB: nw ? bg / nw : 0, castTrust: clamp(nw / n * 3.8),
    mono: grey / n > 0.9 || ch / n < 0.025,
    palette: bins.filter(b => b[3]).map(b => '#' + hex(b[0] / b[3]) + hex(b[1] / b[3]) + hex(b[2] / b[3])),
  }
}

/**
 * A neutral stand-in for the scene before any "look": tones spread to a typical range,
 * colour cast removed (as far as near-neutral areas tell), saturation brought to a typical level.
 * It is an assumption, not the original scene: the recipe is an estimate.
 */
export function neutralProxy(img: ImageData, f = describe(img)): ImageData {
  const d = img.data, out = new ImageData(img.width, img.height)
  const o = out.data
  const [, q10, , q50, , q90] = f.q
  const lo = clamp(0.29 / Math.max(0.035, q50 - q10), 0.64, 1.6), hi = clamp(0.29 / Math.max(0.035, q90 - q50), 0.64, 1.6)
  const mid = clamp(q50 + (0.5 - q50) * 0.16, 0.08, 0.92)
  const castR = f.castR * f.castTrust, castB = f.castB * f.castTrust
  const cr = Math.exp(-castR * 0.88), cb = Math.exp(-castB * 0.88)
  const gain = f.mono ? 1 : clamp(Math.pow(0.17 / Math.max(0.018, f.chroma), 0.75), 0.58, 1.85)
  for (let i = 0; i < d.length; i += 4) {
    let r = d[i] / 255, g = d[i + 1] / 255, b = d[i + 2] / 255
    const y = lum(r, g, b)
    const ny = clamp(mid + (y - q50) * (y <= q50 ? lo : hi), 0.006, 0.994)
    if (f.mono) { r = g = b = ny }
    else {
      r *= cr; b *= cb
      const y1 = lum(r, g, b)
      r = ny + (r - y1) * gain; g = ny + (g - y1) * gain; b = ny + (b - y1) * gain
    }
    o[i] = clamp(r) * 255; o[i + 1] = clamp(g) * 255; o[i + 2] = clamp(b) * 255; o[i + 3] = 255
  }
  return out
}

export interface PhotoMatch {
  base: ImageData                 // neutral base the recipe is applied to (proxy or the user's neutral shot)
  stats: Stats
  options: { values: PresetUIValues; score: number }[]
  paired: boolean
}

/** Recipe options for a photo; `neutral` is an optional unedited shot of the same frame. */
export function matchPhoto(ref: ImageData, neutral?: ImageData | null): PhotoMatch {
  const target = small(ref)
  const stats = describe(target)
  let base: ImageData
  if (neutral) {
    const t = document.createElement('canvas'); t.width = neutral.width; t.height = neutral.height
    t.getContext('2d')!.putImageData(neutral, 0, 0)
    const c = document.createElement('canvas'); c.width = target.width; c.height = target.height
    const x = c.getContext('2d', { willReadFrequently: true })!; x.drawImage(t, 0, 0, target.width, target.height)
    base = x.getImageData(0, 0, target.width, target.height)
  } else base = neutralProxy(target, stats)
  return { base, stats, options: fitToTarget(base, target, 3), paired: !!neutral }
}

export interface Suggestion { key: keyof PresetUIValues; label: string; from: number; to: number; strong: boolean }

/**
 * Compares the reference look with a test JPEG shot with recipe `v` and proposes small corrections.
 * Same scene and light give meaningful numbers; otherwise the difference may come from the light.
 */
export function refine(ref: ImageData, test: ImageData, v: PresetUIValues): { diffs: { label: string; value: number; note: string }[]; suggest: Suggestion[] } {
  const a = describe(small(ref)), b = describe(small(test))
  const mono = MONOCHROME_SIMS.has(v.filmSimulation)
  const suggest: Suggestion[] = []
  const add = (key: keyof PresetUIValues, label: string, delta: number, min: number, max: number, strong: boolean) => {
    if (!delta) return
    const to = clamp(v[key] + delta, min, max)
    if (to !== v[key]) suggest.push({ key, label, from: v[key], to, strong })
  }
  const warm = (a.castR - a.castB) - (b.castR - b.castB)
  const sat = a.chroma - b.chroma
  const lo = (b.q[1] - b.q[3]) - (a.q[1] - a.q[3])
  const hi = (a.q[5] - a.q[3]) - (b.q[5] - b.q[3])
  if (!mono) {
    if (Math.abs(sat) > 0.02) add('color', 'Цвет', clamp(Math.round(sat / 0.03), -2, 2), -4, 4, Math.abs(sat) > 0.04)
    const rr = a.castR - b.castR, bb = a.castB - b.castB
    if (Math.abs(rr) > 0.035) add('wbShiftR', 'ББ: красный', clamp(Math.round(rr / 0.04), -2, 2), -9, 9, Math.min(a.castTrust, b.castTrust) > 0.22)
    if (Math.abs(bb) > 0.035) add('wbShiftB', 'ББ: синий', clamp(Math.round(bb / 0.04), -2, 2), -9, 9, Math.min(a.castTrust, b.castTrust) > 0.22)
  }
  if (Math.abs(lo) > 0.025) add('shadowTone', 'Тени', clamp(Math.round(lo / 0.045 * 2) / 2, -1.5, 1.5), -2, 4, Math.abs(lo) > 0.05)
  if (Math.abs(hi) > 0.025) add('highlightTone', 'Светлые', clamp(Math.round(hi / 0.045 * 2) / 2, -1.5, 1.5), -2, 4, Math.abs(hi) > 0.05)
  const diffs = [
    { label: 'Тепло', value: clamp(-warm * 4, -1, 1), note: Math.abs(warm) < 0.03 ? '≈' : warm > 0 ? 'холоднее' : 'теплее' },
    { label: 'Насыщенность', value: clamp(-sat * 8, -1, 1), note: Math.abs(sat) < 0.02 ? '≈' : sat > 0 ? 'ниже' : 'выше' },
    { label: 'Контраст', value: clamp((b.contrast - a.contrast) * 8, -1, 1), note: Math.abs(b.contrast - a.contrast) < 0.02 ? '≈' : b.contrast > a.contrast ? 'выше' : 'ниже' },
    { label: 'Яркость', value: clamp((b.mean - a.mean) * 5, -1, 1), note: Math.abs(b.mean - a.mean) < 0.04 ? '≈' : b.mean > a.mean ? 'светлее' : 'темнее' },
  ]
  return { diffs, suggest }
}

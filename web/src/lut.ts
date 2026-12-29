// .cube 3D LUT: parse, apply, and fit the closest Fujifilm recipe (approximate, via sim.ts).
import { FilmSim, MONOCHROME_SIMS } from './profile/enums.ts'
import { PRESET_DEFAULTS, type PresetUIValues } from './profile/preset-translate.ts'
import { simulate } from './sim.ts'

export interface Lut { size: number; data: Float32Array; min: number[]; max: number[]; title: string }

export function parseCube(text: string): Lut {
  let size = 0, title = ''
  let min = [0, 0, 0], max = [1, 1, 1]
  const vals: number[] = []
  for (const raw of text.split(/\r?\n/)) {
    const l = raw.trim()
    if (!l || l.startsWith('#')) continue
    const up = l.toUpperCase()
    if (up.startsWith('TITLE')) { title = l.replace(/^TITLE\s*/i, '').replace(/"/g, ''); continue }
    if (up.startsWith('LUT_3D_SIZE')) { size = parseInt(l.split(/\s+/)[1]); continue }
    if (up.startsWith('LUT_1D_SIZE')) throw new Error('1D LUT не поддерживается — нужен 3D LUT (.cube)')
    if (up.startsWith('DOMAIN_MIN')) { min = l.split(/\s+/).slice(1).map(Number); continue }
    if (up.startsWith('DOMAIN_MAX')) { max = l.split(/\s+/).slice(1).map(Number); continue }
    if (/^[A-Z_]/.test(up)) continue
    const p = l.split(/\s+/).map(Number)
    if (p.length >= 3 && p.every(n => !isNaN(n))) vals.push(p[0], p[1], p[2])
  }
  if (!size || vals.length < size * size * size * 3) throw new Error('Файл не похож на 3D LUT (.cube)')
  return { size, data: Float32Array.from(vals.slice(0, size * size * size * 3)), min, max, title }
}

export function applyLut(src: ImageData, lut: Lut): ImageData {
  const { size: N, data: D, min, max } = lut
  const out = new ImageData(src.width, src.height)
  const s = src.data, o = out.data
  const idx = (r: number, g: number, b: number) => ((b * N + g) * N + r) * 3
  for (let p = 0; p < s.length; p += 4) {
    const c = [0, 1, 2].map(k => {
      const v = (s[p + k] / 255 - min[k]) / (max[k] - min[k])
      return Math.min(N - 1, Math.max(0, v * (N - 1)))
    })
    const [x, y, z] = c
    const x0 = Math.floor(x), y0 = Math.floor(y), z0 = Math.floor(z)
    const x1 = Math.min(N - 1, x0 + 1), y1 = Math.min(N - 1, y0 + 1), z1 = Math.min(N - 1, z0 + 1)
    const fx = x - x0, fy = y - y0, fz = z - z0
    for (let k = 0; k < 3; k++) {
      const c00 = D[idx(x0, y0, z0) + k] * (1 - fx) + D[idx(x1, y0, z0) + k] * fx
      const c10 = D[idx(x0, y1, z0) + k] * (1 - fx) + D[idx(x1, y1, z0) + k] * fx
      const c01 = D[idx(x0, y0, z1) + k] * (1 - fx) + D[idx(x1, y0, z1) + k] * fx
      const c11 = D[idx(x0, y1, z1) + k] * (1 - fx) + D[idx(x1, y1, z1) + k] * fx
      const v = (c00 * (1 - fy) + c10 * fy) * (1 - fz) + (c01 * (1 - fy) + c11 * fy) * fz
      o[p + k] = Math.max(0, Math.min(255, v * 255))
    }
    o[p + 3] = 255
  }
  return out
}

function err(a: ImageData, b: ImageData): number {
  let e = 0
  const x = a.data, y = b.data
  for (let i = 0; i < x.length; i += 4) {
    const dr = x[i] - y[i], dg = x[i + 1] - y[i + 1], db = x[i + 2] - y[i + 2]
    e += 0.3 * dr * dr + 0.5 * dg * dg + 0.2 * db * db
  }
  return Math.sqrt(e / (x.length / 4)) / 255
}

const COLOR_SIMS = [FilmSim.Provia, FilmSim.Velvia, FilmSim.Astia, FilmSim.ClassicChrome, FilmSim.RealaAce, FilmSim.ProNegHi,
  FilmSim.ProNegStd, FilmSim.ClassicNeg, FilmSim.NostalgicNeg, FilmSim.Eterna, FilmSim.EternaBleach]
const MONO_SIMS = [FilmSim.Acros, FilmSim.AcrosYe, FilmSim.AcrosR, FilmSim.AcrosG, FilmSim.Monochrome, FilmSim.Sepia]

/** Best-fit recipe for the LUT's look on a reference image. Returns values and a 0–100 similarity score. */
export function fitRecipe(ref: ImageData, lut: Lut): { values: PresetUIValues; score: number } {
  return fitToTarget(ref, applyLut(ref, lut), 1)[0]
}

/**
 * Searches the Fujifilm recipe whose simulation turns `src` into `target` (same frame).
 * Returns the `top` best recipes, each optimised for its own film simulation.
 */
export function fitToTarget(src: ImageData, target: ImageData, top = 3): { values: PresetUIValues; score: number }[] {
  let chroma = 0
  for (let i = 0; i < target.data.length; i += 4) { const d = target.data; chroma += Math.max(d[i], d[i + 1], d[i + 2]) - Math.min(d[i], d[i + 1], d[i + 2]) }
  const avgChroma = chroma / (target.data.length / 4)
  const mono = avgChroma < 6
  // toned black-and-white (sepia, selenium, cyanotype…): try monochrome sims too and let the error decide
  const toned = !mono && avgChroma < 30
  const base: PresetUIValues = { ...PRESET_DEFAULTS, whiteBalance: 2, dynamicRange: 0 }
  const E = (v: PresetUIValues) => err(simulate(src, v), target)

  const all = (mono ? MONO_SIMS : toned ? [...COLOR_SIMS, ...MONO_SIMS] : COLOR_SIMS).map(s => { const v = { ...base, filmSimulation: s }; return { v, e: E(v) } }).sort((a, b) => a.e - b.e)
  const ranked = all.slice(0, Math.max(3, top + 1))
  if (toned) for (const s of [FilmSim.Sepia, FilmSim.Monochrome]) { const x = all.find(a => a.v.filmSimulation === s); if (x && !ranked.includes(x)) ranked.push(x) }
  const steps: [keyof PresetUIValues, number[]][] = [
    ['highlightTone', [-2, -1.5, -1, -0.5, 0, 0.5, 1, 1.5, 2, 3, 4]],
    ['shadowTone', [-2, -1.5, -1, -0.5, 0, 0.5, 1, 1.5, 2, 3, 4]],
    ['color', [-4, -3, -2, -1, 0, 1, 2, 3, 4]],
    ['wbShiftR', [-9, -7, -5, -4, -3, -2, -1, 0, 1, 2, 3, 4, 5, 7, 9]],
    ['wbShiftB', [-9, -7, -5, -4, -3, -2, -1, 0, 1, 2, 3, 4, 5, 7, 9]],
    ['colorChrome', [0, 1, 2]], ['colorChromeFxBlue', [0, 1, 2]], ['dynamicRange', [0, 2, 3]],
    ['monoWC', [-9, -6, -3, 0, 3, 6, 9]], ['monoMG', [-6, -3, 0, 3, 6]],
  ]
  const out: { v: PresetUIValues; e: number }[] = []
  for (const start of ranked) {
    let v = { ...start.v }, e = start.e
    for (let pass = 0; pass < 2; pass++) {
      for (const [k, opts] of steps) {
        const m = MONOCHROME_SIMS.has(v.filmSimulation)
        if (!m && (k === 'monoWC' || k === 'monoMG')) continue
        if (m && (k === 'color' || k === 'colorChromeFxBlue' || k === 'wbShiftR' || k === 'wbShiftB')) continue
        for (const o of opts) {
          const t = { ...v, [k]: o }
          const te = E(t)
          if (te < e - 1e-6) { v = t; e = te }
        }
      }
    }
    out.push({ v, e })
  }
  out.sort((a, b) => a.e - b.e)
  return out.slice(0, top).map(b => ({ values: b.v, score: Math.max(0, Math.round(100 * (1 - b.e / 0.25))) }))
}

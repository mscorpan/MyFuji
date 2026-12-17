// Built-in collection: looks modelled on the descriptions of the Leica Looks (not Leica's own data).
// Each look is generated as a 33³ LUT in code (no files), and has a precomputed closest
// Fujifilm recipe (leica-recipes.json, made by scripts/fit-leica) that can be assigned to C1–C7.
import type { Lut } from './lut.ts'

type V3 = [number, number, number]
type Fn = (c: V3) => V3

const lum = (c: V3) => 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2]
const clamp = (x: number) => (x < 0 ? 0 : x > 1 ? 1 : x)
const sat = (c: V3, s: number): V3 => { const L = lum(c); return [L + (c[0] - L) * s, L + (c[1] - L) * s, L + (c[2] - L) * s] }
function tone1(x: number, con = 1, lift = 0, roll = 0, gamma = 1, white = 1): number {
  x = Math.pow(clamp(x), gamma)
  const s = x * x * (3 - 2 * x)
  let y = con >= 1 ? x + (s - x) * (con - 1) * 1.6 : x + (0.5 - x) * (1 - con) * 0.6
  const h = Math.max(0, y - 0.7)
  y = y - roll * h * h * 1.5
  return clamp(lift + (white - lift) * y)
}
const tone = (c: V3, con = 1, lift = 0, roll = 0, gamma = 1, white = 1): V3 =>
  [tone1(c[0], con, lift, roll, gamma, white), tone1(c[1], con, lift, roll, gamma, white), tone1(c[2], con, lift, roll, gamma, white)]
function split(c: V3, sh: V3 = [0, 0, 0], hi: V3 = [0, 0, 0], mid: V3 = [0, 0, 0]): V3 {
  const L = lum(c), ws = clamp(1 - L * 2), wh = clamp(L * 2 - 1), wm = 1 - ws - wh
  return [0, 1, 2].map(i => c[i] + ws * sh[i] + wh * hi[i] + wm * mid[i]) as V3
}
const tint = (c: V3, t: V3): V3 => [c[0] + t[0], c[1] + t[1], c[2] + t[2]]
function teal(c: V3, a: number): V3 {
  const cy = clamp(Math.min(c[1], c[2]) - c[0])
  return [c[0], c[1] + a * cy * 0.3, c[2] + a * cy * 0.4]
}
function mono(c: V3, con = 1, lift = 0, roll = 0.2, t: V3 = [0, 0, 0], mix: V3 = [0.25, 0.65, 0.10]): V3 {
  const L = tone1(c[0] * mix[0] + c[1] * mix[1] + c[2] * mix[2], con, lift, roll)
  const k = L * (1 - L) * 4
  return [L + k * t[0], L + k * t[1], L + k * t[2]]
}

export interface LeicaLook { key: string; name: string; group: 'Core' | 'Essential' | 'Artist'; desc: string; fn: Fn }

export const LEICA_LOOKS: LeicaLook[] = [
  { key: 'STD', name: 'LEICA_STANDARD', group: 'Core', desc: 'Реалистичные цвета, умеренный контраст', fn: c => tone(sat(c, 1.0), 1.08, 0, 0.2) },
  { key: 'NAT', name: 'LEICA_NATURAL', group: 'Core', desc: 'Мягкая насыщенность, плавные переходы', fn: c => tone(sat(c, 0.85), 1.0, 0.01, 0.3) },
  { key: 'VIV', name: 'LEICA_VIVID', group: 'Core', desc: 'Яркие цвета, сильный контраст', fn: c => tone(sat(c, 1.3), 1.25, 0, 0.15) },
  { key: 'BWNAT', name: 'LEICA_BW_NATURAL', group: 'Core', desc: 'Ч/б, мягкие градации', fn: c => mono(c, 1.0, 0.01, 0.3) },
  { key: 'BWHC', name: 'LEICA_BW_HC', group: 'Core', desc: 'Ч/б, высокий контраст, драматично', fn: c => mono(c, 1.5, 0, 0.1) },
  { key: 'PURE', name: 'LEICA_PURE', group: 'Essential', desc: 'Чисто, лёгкий контраст, мягкие света', fn: c => tone(sat(c, 0.95), 0.95, 0.015, 0.45) },
  { key: 'CINE', name: 'LEICA_CINE', group: 'Essential', desc: 'Тёплый, плёночный, мягкий контраст', fn: c => split(tone(sat(c, 0.92), 1.0, 0.025, 0.5), [0.01, 0.005, -0.005], [0.03, 0.015, -0.02], [0.015, 0.008, -0.01]) },
  { key: 'SLV', name: 'LEICA_SILVER', group: 'Essential', desc: 'Холодный, стальной, приподнятые тени', fn: c => split(tone(sat(c, 0.75), 1.05, 0.05, 0.2), [-0.01, 0, 0.03], [-0.005, 0.005, 0.02], [-0.01, 0, 0.015]) },
  { key: 'BLE', name: 'LEICA_BLEACH', group: 'Essential', desc: 'Приглушённые цвета, холодный синий', fn: c => split(tone(sat(c, 0.6), 1.18, 0.02, 0.3), [-0.01, 0.01, 0.035], [0, 0.01, 0.02]) },
  { key: 'TEL', name: 'LEICA_TEAL', group: 'Essential', desc: 'Кино, сине-зелёные тона', fn: c => split(teal(tone(sat(c, 0.95), 1.1, 0.01, 0.3), 0.8), [-0.03, 0.01, 0.03], [0.02, 0.01, -0.01]) },
  { key: 'BRS', name: 'LEICA_BRASS', group: 'Essential', desc: 'Тёплое золотое свечение', fn: c => split(tone(sat(c, 0.88), 1.08, 0.02, 0.4), [0.015, 0.008, -0.01], [0.055, 0.032, -0.04], [0.03, 0.018, -0.025]) },
  { key: 'CHR', name: 'LEICA_CHROME', group: 'Essential', desc: 'Приглушённая палитра, тонкий контраст', fn: c => split(tone(sat(c, 0.78), 1.08, 0.02, 0.3), [0, 0.005, 0.02], [0.02, 0.01, -0.01]) },
  { key: 'CLS', name: 'LEICA_CLASSIC', group: 'Essential', desc: 'Аналог, контраст, тёплые блёклые цвета', fn: c => split(tone(sat(c, 0.82), 1.25, 0.06, 0.55, 1, 0.96), [0.005, 0.01, 0], [0.035, 0.02, -0.02], [0.02, 0.012, -0.01]) },
  { key: 'CNT', name: 'LEICA_CONTEMPORARY', group: 'Essential', desc: 'Светлые тени, мягкая кожа, лёгкий красный оттенок', fn: c => tint(tone(sat(c, 0.97), 0.95, 0.06, 0.3, 0.9), [0.012, -0.002, -0.004]) },
  { key: 'SEP', name: 'LEICA_SEPIA', group: 'Essential', desc: 'Сепия, коричнево-жёлтые тона', fn: c => mono(c, 1.05, 0.03, 0.3, [0.09, 0.04, -0.07]) },
  { key: 'BLU', name: 'LEICA_BLUE', group: 'Essential', desc: 'Синие тона, как цианотипия', fn: c => mono(c, 1.1, 0.04, 0.3, [-0.12, -0.02, 0.14]) },
  { key: 'SEL', name: 'LEICA_SELENIUM', group: 'Essential', desc: 'Ч/б с холодным селеновым тоном', fn: c => mono(c, 0.95, 0.02, 0.3, [0.02, -0.015, 0.03]) },
  { key: 'ETN', name: 'LEICA_ETERNAL', group: 'Essential', desc: 'Сильный контраст, насыщенность, маджента', fn: c => tint(tone(sat(c, 1.3), 1.35, 0, 0.15), [0.02, -0.015, 0.015]) },
  { key: 'STV', name: 'LEICA_MCCURRY', group: 'Artist', desc: 'Сочные цвета, документальный стиль (в духе Steve McCurry)', fn: c => split(tone(sat(c, 1.22), 1.12, 0, 0.25), [0, 0, 0.01], [0.02, 0.01, -0.01]) },
  { key: 'WLM', name: 'LEICA_WILLIAMS', group: 'Artist', desc: 'Кинематографичное ч/б, тёплое (в духе Greg Williams)', fn: c => mono(c, 1.3, 0.02, 0.25, [0.025, 0.012, -0.02], [0.3, 0.6, 0.1]) },
]

const cache = new Map<string, Lut>()
export function leicaLut(key: string): Lut {
  const hit = cache.get(key); if (hit) return hit
  const look = LEICA_LOOKS.find(l => l.key === key)!
  const N = 33, d = new Float32Array(N * N * N * 3)
  let i = 0
  for (let b = 0; b < N; b++) for (let g = 0; g < N; g++) for (let r = 0; r < N; r++) {
    const o = look.fn([r / (N - 1), g / (N - 1), b / (N - 1)])
    d[i++] = clamp(o[0]); d[i++] = clamp(o[1]); d[i++] = clamp(o[2])
  }
  const lut: Lut = { size: N, data: d, min: [0, 0, 0], max: [1, 1, 1], title: look.name }
  cache.set(key, lut)
  return lut
}

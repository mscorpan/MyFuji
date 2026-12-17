import { drawReference } from '../src/refimg.ts'
import { fitRecipe } from '../src/lut.ts'
import { LEICA_LOOKS, leicaLut } from '../src/leica.ts'
const ref = drawReference()
const c = document.createElement('canvas'); c.width = ref.width; c.height = ref.height; c.getContext('2d')!.putImageData(ref, 0, 0)
const W = 150, H = Math.round(ref.height * W / ref.width)
const d = document.createElement('canvas'); d.width = W; d.height = H
const x = d.getContext('2d')!; x.drawImage(c, 0, 0, W, H)
const small = x.getImageData(0, 0, W, H)
const out: Record<string, unknown> = {}
for (const l of LEICA_LOOKS) { const t = performance.now(); const r = fitRecipe(small, leicaLut(l.key)); out[l.key] = r; console.log(l.key, r.score, Math.round(performance.now() - t) + 'ms') }
;(window as unknown as { __out: unknown }).__out = out

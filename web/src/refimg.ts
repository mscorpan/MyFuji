// Built-in reference image: a small landscape (sky, sun, hills, meadow, flowers)
// above a reference chart (24 standard colour patches, skin tones, grey ramp).

const CHECKER: [number, number, number][] = [
  [115, 82, 68], [194, 150, 130], [98, 122, 157], [87, 108, 67], [133, 128, 177], [103, 189, 170],
  [214, 126, 44], [80, 91, 166], [193, 90, 99], [94, 60, 108], [157, 188, 64], [224, 163, 46],
  [56, 61, 150], [70, 148, 73], [175, 54, 60], [231, 199, 31], [187, 86, 149], [8, 133, 161],
  [243, 243, 242], [200, 200, 200], [160, 160, 160], [122, 122, 121], [85, 85, 85], [52, 52, 52],
]
const SKIN: [number, number, number][] = [[243, 208, 188], [222, 172, 142], [190, 133, 100], [150, 98, 70], [104, 66, 48]]

export function drawReference(W = 1200, H = 800): ImageData {
  const c = document.createElement('canvas')
  c.width = W; c.height = H
  const x = c.getContext('2d')!
  const sceneH = Math.round(H * 0.58)

  // sky
  let gr = x.createLinearGradient(0, 0, 0, sceneH)
  gr.addColorStop(0, '#2f6fb8'); gr.addColorStop(0.55, '#79aee0'); gr.addColorStop(1, '#d9e8f2')
  x.fillStyle = gr; x.fillRect(0, 0, W, sceneH)
  // sun + glow (bright highlights)
  const sx = W * 0.78, sy = sceneH * 0.3
  gr = x.createRadialGradient(sx, sy, 4, sx, sy, W * 0.22)
  gr.addColorStop(0, 'rgba(255,255,250,1)'); gr.addColorStop(0.12, 'rgba(255,248,225,0.95)'); gr.addColorStop(0.4, 'rgba(255,230,190,0.35)'); gr.addColorStop(1, 'rgba(255,230,190,0)')
  x.fillStyle = gr; x.fillRect(0, 0, W, sceneH)
  // clouds
  x.fillStyle = 'rgba(255,255,255,0.85)'
  for (const [cx, cy, r] of [[0.18, 0.22, 0.05], [0.23, 0.2, 0.065], [0.29, 0.23, 0.045], [0.5, 0.12, 0.035], [0.55, 0.11, 0.05], [0.6, 0.13, 0.035]]) {
    x.beginPath(); x.ellipse(cx * W, cy * sceneH, r * W, r * W * 0.55, 0, 0, Math.PI * 2); x.fill()
  }
  // far hills (haze blue)
  const hill = (base: number, amp: number, freq: number, phase: number, col: string) => {
    x.beginPath(); x.moveTo(0, sceneH)
    for (let i = 0; i <= W; i += 8) x.lineTo(i, base + Math.sin(i / W * Math.PI * freq + phase) * amp + Math.sin(i / W * Math.PI * freq * 2.7) * amp * 0.3)
    x.lineTo(W, sceneH); x.closePath(); x.fillStyle = col; x.fill()
  }
  hill(sceneH * 0.58, sceneH * 0.07, 3, 0.4, '#7e9cb3')
  hill(sceneH * 0.68, sceneH * 0.06, 2.2, 1.7, '#4f7d5a')
  // meadow
  gr = x.createLinearGradient(0, sceneH * 0.75, 0, sceneH)
  gr.addColorStop(0, '#6f9a3c'); gr.addColorStop(1, '#3d6424')
  hill(sceneH * 0.8, sceneH * 0.03, 1.4, 0.2, '#6f9a3c')
  x.fillStyle = gr; x.fillRect(0, sceneH * 0.86, W, sceneH * 0.14)
  // trees (deep shadows)
  for (const [tx, s] of [[0.08, 1], [0.13, 0.8], [0.9, 1.1]]) {
    const bx = tx * W, by = sceneH * 0.86, th = sceneH * 0.32 * s
    x.fillStyle = '#3b2a1e'; x.fillRect(bx - 5 * s, by - th * 0.35, 10 * s, th * 0.35)
    x.fillStyle = '#1f3d1f'; x.beginPath(); x.ellipse(bx, by - th * 0.6, th * 0.28, th * 0.42, 0, 0, Math.PI * 2); x.fill()
    x.fillStyle = 'rgba(120,160,70,0.35)'; x.beginPath(); x.ellipse(bx + th * 0.08, by - th * 0.7, th * 0.15, th * 0.22, 0, 0, Math.PI * 2); x.fill()
  }
  // red house with white wall
  const hx = W * 0.4, hy = sceneH * 0.86
  x.fillStyle = '#f2efe8'; x.fillRect(hx, hy - 70, 120, 70)
  x.fillStyle = '#b3332a'; x.beginPath(); x.moveTo(hx - 10, hy - 70); x.lineTo(hx + 60, hy - 115); x.lineTo(hx + 130, hy - 70); x.closePath(); x.fill()
  x.fillStyle = '#2b4f7a'; x.fillRect(hx + 18, hy - 50, 22, 22); x.fillRect(hx + 80, hy - 50, 22, 22)
  x.fillStyle = '#5a3a24'; x.fillRect(hx + 50, hy - 40, 20, 40)
  // flowers
  const fl = ['#e0302a', '#f2c418', '#f07d1a', '#c23b8f', '#ffffff']
  let s = 7
  for (let i = 0; i < 90; i++) {
    s = (s * 9301 + 49297) % 233280
    const fx = (s / 233280) * W, fy = sceneH * 0.88 + ((i * 37) % 100) / 100 * sceneH * 0.1
    x.fillStyle = fl[i % fl.length]; x.beginPath(); x.arc(fx, fy, 3 + (i % 3), 0, Math.PI * 2); x.fill()
  }

  // chart area
  x.fillStyle = '#2a2a2a'; x.fillRect(0, sceneH, W, H - sceneH)
  const pad = 14, chartW = W * 0.62
  const cw = (chartW - pad * 7) / 6, ch = (H - sceneH - pad * 5 - 34) / 4
  CHECKER.forEach((rgb, i) => {
    const cx = pad + (i % 6) * (cw + pad), cy = sceneH + pad + Math.floor(i / 6) * (ch + pad)
    x.fillStyle = `rgb(${rgb[0]},${rgb[1]},${rgb[2]})`; x.fillRect(cx, cy, cw, ch)
  })
  // skin tones as soft faces
  const sx0 = chartW + pad, sw = W - sx0 - pad
  const fw = (sw - pad * 4) / 5
  SKIN.forEach((rgb, i) => {
    const fx = sx0 + i * (fw + pad) + fw / 2, fy = sceneH + pad + (H - sceneH - 34 - pad * 2) / 2
    const g2 = x.createRadialGradient(fx - fw * 0.15, fy - fw * 0.3, 2, fx, fy, fw * 0.75)
    g2.addColorStop(0, `rgb(${Math.min(255, rgb[0] + 25)},${Math.min(255, rgb[1] + 22)},${Math.min(255, rgb[2] + 20)})`)
    g2.addColorStop(0.7, `rgb(${rgb[0]},${rgb[1]},${rgb[2]})`)
    g2.addColorStop(1, `rgb(${rgb[0] * 0.72 | 0},${rgb[1] * 0.68 | 0},${rgb[2] * 0.66 | 0})`)
    x.fillStyle = g2; x.beginPath(); x.ellipse(fx, fy, fw * 0.46, fw * 0.6, 0, 0, Math.PI * 2); x.fill()
  })
  // grey ramp
  const ry = H - 34 + 6
  for (let i = 0; i < W; i++) { const v = Math.round(i / (W - 1) * 255); x.fillStyle = `rgb(${v},${v},${v})`; x.fillRect(i, ry, 1, 28) }
  return x.getImageData(0, 0, W, H)
}

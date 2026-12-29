// Пресеты X-H2 — библиотека пресетов, просмотр, запись в слоты C1–C7.
// Протокол камеры (ptp/, profile/, util/, preset-url.ts) — из FilmKit (MIT, eggricesoy/filmkit).

import { hasWifi, netApi } from './net.ts'
import { isAndroidApp, isDesktopApp, saveText, saveBytes, lastDiag } from './usb-bridge.ts'
import { FujiCamera, type PresetData, type RawProp } from './ptp/session.ts'
import { USBTransport, type WpdApi } from './ptp/transport.ts'
import { FilmSim, FilmSimLabels, WBMode, MONOCHROME_SIMS, GrainEffect } from './profile/enums.ts'
import { PRESET_DEFAULTS, translatePresetToUI, translateUIToPresetProps, type PresetUIValues } from './profile/preset-translate.ts'
import { patchProfile, type ConversionParams } from './profile/d185.ts'
import { encodePresetUrl } from './preset-url.ts'
import { simulate } from './sim.ts'
import { parseTextPreset } from './parse-text-preset.ts'
import { applyLut, fitRecipe, type Lut } from './lut.ts'
import { LEICA_LOOKS, leicaLut, type LeicaLook } from './leica.ts'
import LEICA_RECIPES from './leica-recipes.json'
import { listLuts, getLut, deleteLuts, importFiles, type LutMeta } from './lutlib.ts'
import { MENU, type MItem } from './menu.ts'
import { drawReference } from './refimg.ts'
import { importSupported, initImporter } from './importer.ts'
import { readFujiRecipe } from './exif.ts'
import { matchPhoto, neutralProxy, refine, describe, small, type PhotoMatch, type Suggestion } from './photofit.ts'
import { initPhotos, getRef, setOwn, makeGlobal, removeOwn, copyOwn } from './photos.ts'

// ---------- данные ----------

interface Preset { id: string; name: string; slot: number; note: string; values: PresetUIValues }
interface SlotBackup { slot: number; name: string; settings: { id: number; bytes: number[] }[] }
interface Backup { id: string; date: string; model: string; slots: SlotBackup[] }

const K_LIB = 'fujipreseturi:lib:v2'
const K_SEL = 'fujipreseturi:sel'
const K_BAK = 'fujipreseturi:backups:v1'

function load<T>(k: string, fb: T): T { try { const s = localStorage.getItem(k); return s ? JSON.parse(s) as T : fb } catch { return fb } }
function save(k: string, v: unknown) { try { localStorage.setItem(k, JSON.stringify(v)) } catch { /* нет хранилища */ } }
const uid = () => Math.random().toString(36).slice(2, 10)
const V = (o: Partial<PresetUIValues>): PresetUIValues => ({ ...PRESET_DEFAULTS, ...o })

// DR: 0 = AUTO (остаётся значение камеры), 1/2/3 = DR100/200/400
const DEFAULTS: Preset[] = [
  { id: 'c1', name: 'ZI PEISAJ', slot: 1, note: '16-55 · день, путешествия, пейзаж. f/5.6–8 · ISO AUTO1 (125–6400, выдержка AUTO) · AF-S, область «Широкая/Слежение», лица ВЫКЛ. · DR100 — ISO 125',
    values: V({ filmSimulation: FilmSim.Provia, dynamicRange: 1, whiteBalance: WBMode.Auto, highlightTone: -1, color: 1, sharpness: 1, noiseReduction: -2, colorChrome: 1, colorChromeFxBlue: 1 }) },
  { id: 'c2', name: 'SEARA INDOOR', slot: 2, note: '16-55 · вечер, помещение, слабый свет. f/2.8 · ISO AUTO1 (125–6400, выдержка AUTO) · AF-S, точка среднего размера, лица/глаза АВТО · DR AUTO',
    values: V({ filmSimulation: FilmSim.Astia, dynamicRange: 0, whiteBalance: WBMode.AmbiencePriority, highlightTone: -1, shadowTone: -1, noiseReduction: -1, colorChrome: 1 }) },
  { id: 'c3', name: 'MISCARE', slot: 3, note: '16-55 · движение, дети, спорт. f/4 · ISO AUTO3 (125–12800, 1/1000) · AF-C, «Зона» или «Широкая/Слежение», AF-C SET 5, лица/глаза АВТО · серия CH · DR100',
    values: V({ filmSimulation: FilmSim.Provia, dynamicRange: 1, whiteBalance: WBMode.Auto, color: 1, sharpness: 1, noiseReduction: -1, colorChrome: 1, colorChromeFxBlue: 1 }) },
  { id: 'c4', name: 'PORTRET ZI', slot: 4, note: '75 · портрет днём, f/1.2–1.4 · ISO AUTO2 (125–12800, 1/250) · затвор M+E (электронный до 1/32000, иначе пересвет на f/1.2) · AF-S, одна точка — самый малый размер, глаза АВТО, приоритет фокуса · DR100',
    values: V({ filmSimulation: FilmSim.Astia, dynamicRange: 1, whiteBalance: WBMode.Auto, highlightTone: -1, shadowTone: -1, sharpness: -1, noiseReduction: -2, smoothSkin: 1 }) },
  { id: 'c5', name: 'PORTRET SEARA', slot: 5, note: '75 · портрет вечером, в помещении, f/1.2 · ISO AUTO2 (125–12800, 1/250) · AF-S, одна точка — самый малый размер, глаза АВТО · DR AUTO',
    values: V({ filmSimulation: FilmSim.ProNegStd, dynamicRange: 0, whiteBalance: WBMode.AmbiencePriority, highlightTone: -1, shadowTone: -1, sharpness: -1, noiseReduction: -1, smoothSkin: 1 }) },
  { id: 'c6', name: 'EXPERIMENT 1', slot: 6, note: 'Эксперимент: тёплая «плёнка» на CLASSIC CHROME. ISO AUTO1. Меняйте свободно.',
    values: V({ filmSimulation: FilmSim.ClassicChrome, dynamicRange: 1, whiteBalance: WBMode.Daylight, wbShiftR: 2, wbShiftB: -4, highlightTone: -1, shadowTone: 1, color: 2, noiseReduction: -4, grainEffect: GrainEffect.WeakSmall, colorChrome: 2, colorChromeFxBlue: 1 }) },
  { id: 'c7', name: 'EXPERIMENT 2', slot: 7, note: 'Эксперимент: контрастное ч/б ACROS. ISO AUTO1. Меняйте свободно.',
    values: V({ filmSimulation: FilmSim.Acros, dynamicRange: 1, whiteBalance: WBMode.Auto, highlightTone: 1, shadowTone: 2, sharpness: 1, noiseReduction: -2, grainEffect: GrainEffect.StrongSmall, colorChrome: 2 }) },
]

const K_SCHEME = 'myfuji:scheme'
const SCHEME = 2
let lib: Preset[] = load<Preset[]>(K_LIB, [])
let schemeOutdated = false
if (!Array.isArray(lib) || lib.length === 0) { lib = structuredClone(DEFAULTS); save(K_SCHEME, SCHEME) }
else schemeOutdated = load<number>(K_SCHEME, 1) < SCHEME
lib.forEach(p => { p.values = { ...PRESET_DEFAULTS, ...p.values }; if (/^0x[0-9a-f]*$/i.test(p.name.trim())) p.name = 'C' + p.slot })
let selId: string = load<string>(K_SEL, lib[0].id)
if (!lib.some(p => p.id === selId)) selId = lib[0].id
const saveLib = () => { save(K_LIB, lib); save(K_SEL, selId) }

// ---------- DOM ----------

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T
const esc = (s: string) => s.replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]!))
const sign = (n: number) => (n > 0 ? '+' : '') + n

// ---------- подписи (как в меню камеры) ----------

const SIM_ORDER = [FilmSim.Provia, FilmSim.Velvia, FilmSim.Astia, FilmSim.ClassicChrome, FilmSim.RealaAce,
  FilmSim.ProNegHi, FilmSim.ProNegStd, FilmSim.ClassicNeg, FilmSim.NostalgicNeg, FilmSim.Eterna, FilmSim.EternaBleach,
  FilmSim.Acros, FilmSim.AcrosYe, FilmSim.AcrosR, FilmSim.AcrosG,
  FilmSim.Monochrome, FilmSim.MonochromeYe, FilmSim.MonochromeR, FilmSim.MonochromeG, FilmSim.Sepia]
const SIM_RU: Record<number, string> = {
  [FilmSim.Provia]: 'PROVIA / Стандарт', [FilmSim.Velvia]: 'Velvia / Яркий', [FilmSim.Astia]: 'ASTIA / Мягкий',
  [FilmSim.ClassicChrome]: 'CLASSIC CHROME', [FilmSim.RealaAce]: 'REALA ACE', [FilmSim.ProNegHi]: 'PRO Neg. Hi',
  [FilmSim.ProNegStd]: 'PRO Neg. Std', [FilmSim.ClassicNeg]: 'CLASSIC Neg.', [FilmSim.NostalgicNeg]: 'NOSTALGIC Neg.',
  [FilmSim.Eterna]: 'ETERNA / Кино', [FilmSim.EternaBleach]: 'ETERNA Bleach Bypass',
  [FilmSim.Acros]: 'ACROS', [FilmSim.AcrosYe]: 'ACROS + Ye фильтр', [FilmSim.AcrosR]: 'ACROS + R фильтр', [FilmSim.AcrosG]: 'ACROS + G фильтр',
  [FilmSim.Monochrome]: 'Монохром', [FilmSim.MonochromeYe]: 'Монохром + Ye', [FilmSim.MonochromeR]: 'Монохром + R',
  [FilmSim.MonochromeG]: 'Монохром + G', [FilmSim.Sepia]: 'Сепия',
}
const WB_OPTS: [number, string][] = [
  [WBMode.Auto, 'AUTO'], [WBMode.AmbiencePriority, 'AUTO — приоритет атмосферы'],
  [WBMode.Daylight, 'Дневной свет'], [WBMode.Shade, 'Тень'],
  [WBMode.Fluorescent1, 'Люминесц. 1'], [WBMode.Fluorescent2, 'Люминесц. 2'], [WBMode.Fluorescent3, 'Люминесц. 3'],
  [WBMode.Incandescent, 'Лампа накаливания'], [WBMode.Underwater, 'Под водой'],
  [WBMode.ColorTemp, 'Цветовая температура (K)'],
]
const DR_OPTS: [number, string][] = [[0, 'AUTO (из камеры)'], [1, 'DR100'], [2, 'DR200'], [3, 'DR400']]
const GRAIN_OPTS: [number, string][] = [
  [GrainEffect.Off, 'ВЫКЛ.'], [GrainEffect.WeakSmall, 'Слабый, мелкий'], [GrainEffect.StrongSmall, 'Сильный, мелкий'],
  [GrainEffect.WeakLarge, 'Слабый, крупный'], [GrainEffect.StrongLarge, 'Сильный, крупный'],
]
const EFF_OPTS: [number, string][] = [[0, 'ВЫКЛ.'], [1, 'Слабый'], [2, 'Сильный']]

const simName = (v: number) => SIM_RU[v] ?? (FilmSimLabels[v] ?? `0x${v.toString(16)}`)
const simShort = (v: number) => simName(v).split(' / ')[0]
const wbName = (v: number) => WB_OPTS.find(o => o[0] === v)?.[1].split(' —')[0] ?? `0x${v.toString(16)}`
function summary(v: PresetUIValues) {
  const parts = [simShort(v.filmSimulation), 'ББ ' + wbName(v.whiteBalance)]
  if (v.dynamicRange) parts.push(DR_OPTS[v.dynamicRange][1])
  parts.push(`Св ${sign(v.highlightTone)} Т ${sign(v.shadowTone)}`)
  if (!MONOCHROME_SIMS.has(v.filmSimulation)) parts.push(`Цв ${sign(v.color)}`)
  return parts.join(' · ')
}

function fillSelect(id: string, opts: [number, string][]) {
  $<HTMLSelectElement>(id).innerHTML = opts.map(([v, l]) => `<option value="${v}">${esc(l)}</option>`).join('')
}
fillSelect('fSim', SIM_ORDER.map(v => [v, simName(v)]))
fillSelect('fWb', WB_OPTS)
fillSelect('fDr', DR_OPTS)
fillSelect('fGrain', GRAIN_OPTS)
for (const id of ['fCC', 'fCCB', 'fSkin']) fillSelect(id, EFF_OPTS)
const slotOpts: [number, string][] = [1, 2, 3, 4, 5, 6, 7].map(n => [n, 'C' + n])
fillSelect('fSlot', slotOpts)
fillSelect('wSlot', slotOpts)

// ---------- библиотека ----------

const cur = () => lib.find(p => p.id === selId)!
/** whose reference photo the preview uses: the collection has its own, shared by all its styles */
const photoKey = () => (collSel ? '__coll__' : selId)

function renderList() {
  $('presetList').innerHTML = [...lib].sort((a, b) => a.slot - b.slot || a.name.localeCompare(b.name)).map(p =>
    `<button class="card${p.id === selId ? ' on' : ''}" data-id="${p.id}"><canvas width="300" height="200" data-th="${p.id}"></canvas><span class="n">${esc(p.name)}<i>C${p.slot}</i></span><span class="d">${esc(simShort(p.values.filmSimulation))}</span></button>`).join('')
  void drawThumbs()
  renderCur()
  if (ready) updatePWrite()
}
let ready = false
function renderCur() {
  if (collSel) { $('curName').textContent = collSel.name; $('curSub').textContent = `Коллекция · ${simShort(collRecipe(collSel).values.filmSimulation)}`; return }
  const p = cur()
  $('curName').textContent = p.name || '—'
  $('curSub').textContent = `C${p.slot} · ${simShort(p.values.filmSimulation)}`
}

// миниатюры: у каждого пресета своё фото (если задано), иначе общий эталон
let thumbSrc: Map<string, ImageData> | null = null
async function thumbFor(id: string): Promise<ImageData> {
  thumbSrc ??= new Map()
  const hit = thumbSrc.get(id); if (hit) return hit
  const r = await getRef(id)
  let img: ImageData
  if (r.blob) { try { const bm = await createImageBitmap(r.blob); img = fitData(bm, bm.width, bm.height, 300) } catch { img = fitData0() } }
  else img = fitData0()
  thumbSrc.set(id, img)
  return img
}
function fitData0(): ImageData {
  refData ??= drawReference()
  const c = document.createElement('canvas'); c.width = refData.width; c.height = refData.height
  c.getContext('2d')!.putImageData(refData, 0, 0)
  return fitData(c, c.width, c.height, 300)
}
async function drawThumbs(only?: string) {
  if (!only && ready) void drawCollThumbs()
  for (const p of lib) {
    if (only && p.id !== only) continue
    const cv = document.querySelector<HTMLCanvasElement>(`canvas[data-th="${p.id}"]`)
    if (!cv) continue
    const src = await thumbFor(p.id)
    cv.width = src.width; cv.height = src.height
    cv.getContext('2d')!.putImageData(simulate(src, p.values), 0, 0)
  }
}
let thumbTimer = 0
const scheduleThumb = () => { clearTimeout(thumbTimer); thumbTimer = window.setTimeout(() => void drawThumbs(selId), 250) }
$('presetList').addEventListener('click', e => {
  const b = (e.target as HTMLElement).closest<HTMLElement>('[data-id]')
  if (!b) return
  collSel = null; document.querySelectorAll('#collList .card').forEach(x => x.classList.remove('on')); $<HTMLButtonElement>('collAssign').disabled = true
  selId = b.dataset.id!; saveLib(); renderList(); renderEditor(); void loadPreviewSource()
})

// вкладки
document.querySelector('.tabs')!.addEventListener('click', e => {
  const b = (e.target as HTMLElement).closest<HTMLElement>('[data-tab]')
  if (!b) return
  showTab(b.dataset.tab!)
})
function showTab(t: string) {
  document.querySelectorAll<HTMLElement>('.tabs [data-tab]').forEach(x => x.classList.toggle('on', x.dataset.tab === t))
  for (const n of ['shoot', 'presets', 'edit', 'camera', 'import']) { $('pane-' + n).classList.toggle('hid', n !== t); document.body.classList.toggle('t-' + n, n === t) }
  if (matchMedia('(max-width:899px)').matches) window.scrollTo(0, 0)
  if (t === 'shoot') enterShoot(); else if (shootMode) leaveShoot()
  syncSrcPreview(t === 'presets')
}

/** «Пресеты» has three sources: own presets, the Leica collection and the LUT library. */
let presSrc: 'mine' | 'leica' | 'lut' | 'photo' = 'mine'
function syncSrcPreview(onPresets: boolean) {
  if (onPresets && presSrc === 'photo') { photoView = ph.view; renderPreview() }
  else if (photoView) { photoView = null; renderPreview() }
  const wasLut = !!lutShown
  if (onPresets && presSrc === 'lut') { void lutRefresh(); if (lutSelId) void getLut(lutSelId).then(l => { lutShown = l; renderPreview() }) }
  else { lutShown = null; if (wasLut) renderPreview() }
}
$('srcSeg').addEventListener('click', e => {
  const b = (e.target as HTMLElement).closest<HTMLElement>('[data-src]')
  if (!b) return
  presSrc = b.dataset.src as typeof presSrc
  document.querySelectorAll<HTMLElement>('#srcSeg [data-src]').forEach(x => x.classList.toggle('on', x === b))
  for (const n of ['mine', 'leica', 'lut', 'photo']) $('src-' + n).classList.toggle('hid', n !== presSrc)
  if (presSrc === 'photo') phRender(); else if (photoView) { photoView = null; renderPreview() }
  if (presSrc !== 'leica' && collSel) { collSel = null; document.querySelectorAll('#collList .card').forEach(x => x.classList.remove('on')); $<HTMLButtonElement>('collAssign').disabled = true; renderPreview() }
  syncSrcPreview(true)
})

type NumKey = keyof PresetUIValues
const RANGES: [string, NumKey][] = [
  ['fWbR', 'wbShiftR'], ['fWbB', 'wbShiftB'], ['fHi', 'highlightTone'], ['fSh', 'shadowTone'], ['fColor', 'color'],
  ['fSharp', 'sharpness'], ['fNr', 'noiseReduction'], ['fClar', 'clarity'], ['fWC', 'monoWC'], ['fMG', 'monoMG'],
]
const SELECTS: [string, NumKey][] = [
  ['fSim', 'filmSimulation'], ['fWb', 'whiteBalance'], ['fDr', 'dynamicRange'], ['fGrain', 'grainEffect'],
  ['fCC', 'colorChrome'], ['fCCB', 'colorChromeFxBlue'], ['fSkin', 'smoothSkin'],
]
function setOut(inp: HTMLInputElement) { inp.parentElement!.querySelector('output')!.textContent = sign(Number(inp.value)) }

function renderEditor() {
  const p = cur()
  $<HTMLInputElement>('fName').value = p.name
  $<HTMLSelectElement>('fSlot').value = String(p.slot)
  $<HTMLSelectElement>('wSlot').value = String(p.slot)
  $<HTMLTextAreaElement>('fNote').value = p.note
  for (const [id, k] of SELECTS) $<HTMLSelectElement>(id).value = String(p.values[k])
  for (const [id, k] of RANGES) { const i = $<HTMLInputElement>(id); i.value = String(p.values[k]); setOut(i) }
  $<HTMLInputElement>('fCt').value = String(p.values.wbColorTemp)
  refreshDeps(); updateLink(); renderCur()
}
function refreshDeps() {
  const v = cur().values
  const mono = MONOCHROME_SIMS.has(v.filmSimulation)
  $('wrapColor').classList.toggle('hid', mono)
  $('wrapWC').classList.toggle('hid', !mono)
  $('wrapMG').classList.toggle('hid', !mono)
  $('wrapCt').classList.toggle('hid', v.whiteBalance !== WBMode.ColorTemp)
}
function updateLink() {
  const p = cur()
  $<HTMLAnchorElement>('fkLink').href = 'https://filmkit.eggrice.soy/#preset=' + encodePresetUrl(p.name, p.values)
}
const cleanName = (s: string) => s.normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^A-Za-z0-9 _\-.]/g, '').slice(0, 25)

$('edPanel').addEventListener('input', e => {
  const t = e.target as HTMLInputElement
  const p = cur()
  if (t.id === 'fName') { const c = cleanName(t.value); if (c !== t.value) t.value = c; p.name = c }
  else if (t.id === 'fNote') p.note = t.value
  else if (t.id === 'fCt') p.values.wbColorTemp = Math.max(2500, Math.min(10000, Number(t.value) || 6500))
  else {
    const r = RANGES.find(x => x[0] === t.id)
    if (r) { (p.values as unknown as Record<string, number>)[r[1]] = Number(t.value); setOut(t) }
  }
  saveLib(); updateLink()
  if (t.id === 'fName') { renderList() }
  else if (t.id !== 'fNote') { schedulePreview(); scheduleThumb() }
})
$('edPanel').addEventListener('change', e => {
  const t = e.target as HTMLSelectElement
  const p = cur()
  if (t.id === 'fSlot') { p.slot = Number(t.value); $<HTMLSelectElement>('wSlot').value = t.value; renderList() }
  const s = SELECTS.find(x => x[0] === t.id)
  if (s) {
    (p.values as unknown as Record<string, number>)[s[1]] = Number(t.value)
    if (s[1] === 'filmSimulation') renderList()
    refreshDeps(); schedulePreview(); scheduleThumb(); renderCur()
  }
  saveLib(); updateLink()
})

$('btnNew').onclick = () => {
  const p: Preset = { id: uid(), name: 'NOU', slot: 7, note: '', values: V({ filmSimulation: FilmSim.Provia, whiteBalance: WBMode.Auto }) }
  lib.push(p); selId = p.id; saveLib(); renderList(); renderEditor(); void loadPreviewSource()
}
$('btnDup').onclick = async () => {
  const s = cur()
  const p: Preset = { ...structuredClone(s), id: uid(), name: cleanName(s.name + ' 2') }
  try { await copyOwn(s.id, p.id) } catch { /* без фото */ }
  lib.push(p); selId = p.id; saveLib(); renderList(); renderEditor(); void loadPreviewSource()
}
const delPreset = async () => {
  if (lib.length < 2) return info('Нельзя удалить', '<p>В библиотеке должен остаться хотя бы один пресет.</p>')
  if (await ask('Удалить пресет?', `<p>«${esc(cur().name)}» будет удалён из библиотеки. Камера не затрагивается.</p>`, 'Удалить')) {
    try { await removeOwn(selId) } catch { /* ok */ }
    lib = lib.filter(p => p.id !== selId); selId = lib[0].id; saveLib(); renderList(); renderEditor(); renderCur(); void loadPreviewSource()
  }
}
$('btnDel').onclick = delPreset
$('pDel').onclick = delPreset
$('pWrite').onclick = () => {
  $<HTMLSelectElement>('wSlot').value = String(cur().slot)
  $('btnWrite').click()
}

// ---------- диалоги ----------

const dlg = $<HTMLDialogElement>('dlg')
function modal(title: string, html: string, btns: { label: string; primary?: boolean; value: string }[]): Promise<string> {
  $('dlgTitle').textContent = title
  $('dlgBody').innerHTML = html
  const box = $('dlgBtns')
  box.innerHTML = btns.map((b, i) => `<button data-i="${i}" class="${b.primary ? 'p' : ''}">${esc(b.label)}</button>`).join('')
  dlg.showModal()
  return new Promise(res => {
    const done = (v: string) => { dlg.close(); res(v) }
    box.onclick = e => { const b = (e.target as HTMLElement).closest<HTMLElement>('[data-i]'); if (b) done(btns[Number(b.dataset.i)].value) }
    dlg.oncancel = () => res('')
  })
}
const ask = async (t: string, h: string, ok: string) => (await modal(t, h, [{ label: 'Отмена', value: '' }, { label: ok, primary: true, value: 'ok' }])) === 'ok'
const info = (t: string, h: string) => modal(t, h, [{ label: 'OK', primary: true, value: 'ok' }])

async function copyText(text: string) { try { await navigator.clipboard.writeText(text); return true } catch { return false } }
function tryDownload(name: string, text: string) {
  if (saveText(name, text)) { info('Файл сохранён', `<p>${esc(name)} — в папке «Загрузки» (Download/MyFuji).</p>`); return }
  try {
    const a = document.createElement('a')
    a.href = URL.createObjectURL(new Blob([text], { type: 'application/json' }))
    a.download = name; document.body.appendChild(a); a.click(); a.remove()
    setTimeout(() => URL.revokeObjectURL(a.href), 60_000)
  } catch { /* недоступно во встроенном окне */ }
}
const stamp = () => { const d = new Date(); const z = (n: number) => String(n).padStart(2, '0'); return `${d.getFullYear()}-${z(d.getMonth() + 1)}-${z(d.getDate())}_${z(d.getHours())}${z(d.getMinutes())}` }

async function exportText(title: string, fname: string, text: string) {
  const r = await modal(title, `<p class="mute">Скопируйте текст или скачайте файл и сохраните в D:\\Claude\\Foto-Fujifilm.</p><textarea readonly>${esc(text)}</textarea>`,
    [{ label: 'Скачать', value: 'dl' }, { label: 'Копировать', value: 'cp' }, { label: 'Закрыть', primary: true, value: '' }])
  if (r === 'cp') await copyText(text)
  if (r === 'dl') tryDownload(fname, text)
}
$('btnExport').onclick = () => exportText('Экспорт библиотеки', `presety-xh2_${stamp()}.json`, JSON.stringify({ app: 'fuji-preseturi', v: 1, presets: lib }, null, 1))
$('btnImport').onclick = async () => {
  const r = await modal('Импорт библиотеки', '<p>Вставьте экспортированный текст или выберите файл .json.</p><textarea id="impTa"></textarea>',
    [{ label: 'Выбрать файл', value: 'file' }, { label: 'Отмена', value: '' }, { label: 'Импорт текста', primary: true, value: 'paste' }])
  if (r === 'paste') importJson(($<HTMLTextAreaElement>('impTa')).value)
  if (r === 'file') $<HTMLInputElement>('fileIn').click()
}
$<HTMLInputElement>('fileIn').onchange = async e => {
  const f = (e.target as HTMLInputElement).files?.[0]
  if (f) importJson(await f.text())
  ;(e.target as HTMLInputElement).value = ''
}
function importJson(text: string) {
  try {
    const d = JSON.parse(text)
    const arr: Preset[] = Array.isArray(d) ? d : d.presets
    if (!Array.isArray(arr) || !arr.length) throw new Error()
    let n = 0
    for (const raw of arr) {
      if (!raw || typeof raw.name !== 'string' || !raw.values) continue
      lib.push({ id: uid(), name: cleanName(raw.name), slot: Number(raw.slot) || 7, note: String(raw.note ?? ''), values: { ...PRESET_DEFAULTS, ...raw.values } }); n++
    }
    saveLib(); renderList(); info('Импорт', `<p>Добавлено пресетов: ${n}.</p>`)
  } catch { info('Ошибка импорта', '<p>Текст не является экспортом этого приложения.</p>') }
}

// ---------- просмотр ----------

const pv = $<HTMLCanvasElement>('pv')
const pctx = pv.getContext('2d', { willReadFrequently: true })!
let refData: ImageData | null = null
let refBig: ImageData | null = null
let srcData: ImageData | null = null      // исходник для приблизительного просмотра
let srcKind: 'ref' | 'photo' = 'ref'
let srcOwn = false
let camBefore: ImageBitmap | null = null  // точный режим: кадр без изменений
let camAfter: ImageBitmap | null = null   // точный режим: кадр с пресетом
let exactMode = false
let afterData: ImageData | null = null
let lutMetas: LutMeta[] = []
let shootMode = false
let collSel: LeicaLook | null = null
let collView: 'cam' | 'lut' = 'cam'
let liveOn = false
let lutSelId: string | null = null
let lutShown: Lut | null = null           // LUT, показанный на большом фото (вкладка LUT)
let pvTimer = 0

/** Preview resolution: sharp on wide and high-DPI screens, capped to keep the simulation fast */
const prevMax = () => Math.round(Math.min(2400, Math.max(1200, ($('pv').parentElement?.clientWidth ?? 1200) * (window.devicePixelRatio || 1))))
function fitData(img: CanvasImageSource, w: number, h: number, maxW = prevMax()): ImageData {
  const s = Math.min(1, maxW / w)
  const W = Math.round(w * s), H = Math.round(h * s)
  const c = document.createElement('canvas'); c.width = W; c.height = H
  const x = c.getContext('2d')!; x.drawImage(img, 0, 0, W, H)
  return x.getImageData(0, 0, W, H)
}

function note() {
  const t = exactMode ? 'Точный просмотр: снимок обработан процессором камеры с настройками пресета.'
    : srcKind === 'photo' ? (srcOwn ? (collSel ? 'Фото для коллекции Leica.' : 'Фото этого пресета.') : 'Общий эталон для всех пресетов.') + ' Приблизительный просмотр: эффект поверх уже готового JPEG; точный результат — кнопка «RAF → в камере».'
      : 'Эталонный снимок. Приблизительный просмотр для сравнения пресетов; точный результат — кнопка «RAF → в камере».'
  $('pvNote').textContent = t
  $('pvTagR').textContent = exactMode ? 'Камера' : 'После (прибл.)'
  $('pvRef').classList.toggle('hid', !srcOwn && !exactMode)
  $('pvRef').textContent = exactMode ? 'Выйти из режима камеры' : collSel ? 'Убрать фото коллекции' : 'Убрать фото пресета'
  $('pvPhoto').textContent = collSel ? 'Фото для коллекции' : 'Фото для пресета'
  $('pvAll').classList.toggle('hid', !srcOwn || exactMode)
}

async function loadPreviewSource() {
  if (exactMode) { schedulePreview(); return }
  const ref = await getRef(photoKey())
  const blob = ref.blob
  srcOwn = ref.own
  if (blob) {
    try { const bm = await createImageBitmap(blob); srcData = fitData(bm, bm.width, bm.height); srcKind = 'photo' }
    catch { srcData = null }
  } else srcData = null
  if (!srcData) { const w = prevMax(); if (!refBig || refBig.width !== w) refBig = w === 1200 ? (refData ??= drawReference()) : drawReference(w, Math.round(w * 2 / 3)); srcData = refBig; srcKind = 'ref' }
  note(); renderPreview()
}

function schedulePreview() {
  clearTimeout(pvTimer)
  pvTimer = window.setTimeout(() => { exactMode ? void renderExact() : renderPreview() }, exactMode ? 500 : 40)
}

/** «Из фото» shows its own pair of images on the big preview */
type PhotoView = { before: ImageData; after: ImageData; l: string; r: string } | null
let photoView: PhotoView = null

function renderPreview() {
  if (photoView && !exactMode) {
    afterData = photoView.after
    $('pvTagR').textContent = photoView.r; $('pvTagL').textContent = photoView.l
    $('pvNote').textContent = ph.mode === 'match' ? 'Из фото: слева — найденный рецепт (приблизительно), справа — образец.' : ph.mode === 'refine' ? 'Сверка: слева — тестовый кадр с камеры, справа — эталон пресета.' : 'Снимок, из которого прочитан рецепт.'
    if (pv.width !== photoView.before.width || pv.height !== photoView.before.height) { pv.width = photoView.before.width; pv.height = photoView.before.height }
    composite(); return
  }
  $('pvTagL').textContent = 'До'
  if (exactMode || !srcData) return
  if (collSel && !lutShown) {
    const r = collRecipe(collSel)
    afterData = collView === 'lut' ? applyLut(srcData, leicaLut(collSel.key)) : simulate(srcData, r.values)
    $('pvTagR').textContent = collView === 'lut' ? `${collSel.name} · LUT` : `${collSel.name} · камера ~${r.score}%`
  } else {
    afterData = lutShown ? applyLut(srcData, lutShown) : simulate(srcData, cur().values)
    $('pvTagR').textContent = lutShown ? 'LUT' : 'После (прибл.)'
  }
  if (pv.width !== srcData.width || pv.height !== srcData.height) { pv.width = srcData.width; pv.height = srcData.height }
  composite()
}

function fitCanvas() {
  // scale the preview to the space it has (up or down), keeping its proportions
  const host = pv.parentElement!
  const cw = host.clientWidth, ch = host.clientHeight
  if (!cw || !ch) return
  const k = Math.min(cw / pv.width, ch / pv.height)
  pv.style.width = `${Math.floor(pv.width * k)}px`; pv.style.height = `${Math.floor(pv.height * k)}px`
}
function composite() {
  fitCanvas()
  const split = Number($<HTMLInputElement>('pvSplit').value) / 100
  const W = pv.width, H = pv.height
  const sx = Math.round(W * split)
  if (exactMode && camBefore && camAfter) {
    // effect on the left of the bar: dragging right reveals more of it
    pctx.drawImage(camBefore, 0, 0, W, H)
    pctx.save(); pctx.beginPath(); pctx.rect(0, 0, sx, H); pctx.clip(); pctx.drawImage(camAfter, 0, 0, W, H); pctx.restore()
  } else if ((photoView?.before ?? srcData) && afterData) {
    pctx.putImageData(photoView?.before ?? srcData!, 0, 0)
    pctx.putImageData(afterData, 0, 0, 0, 0, sx, H)
  }
  const bar = $('pvBar')
  bar.style.left = `${pv.offsetLeft + split * pv.clientWidth - 1}px`
  bar.style.top = `${pv.offsetTop}px`; bar.style.height = `${pv.clientHeight}px`
  const tl = $('pvTagL'), tr = $('pvTagR')
  tl.style.top = tr.style.top = `${pv.offsetTop + 10}px`
  // «После» on the left (effect side), «До» on the right
  tr.style.left = `${pv.offsetLeft + 10}px`; tr.style.right = 'auto'
  tl.style.right = `${box.clientWidth - pv.offsetLeft - pv.clientWidth + 10}px`; tl.style.left = 'auto'
  drawHist()
}
window.addEventListener('resize', () => composite())

// гистограмма результата
const hist = $<HTMLCanvasElement>('hist')
function drawHist() {
  let d: ImageData | null = null
  if (exactMode && camAfter) {
    const c = document.createElement('canvas'); c.width = 320; c.height = Math.round(320 * camAfter.height / camAfter.width)
    const x = c.getContext('2d')!; x.drawImage(camAfter, 0, 0, c.width, c.height); d = x.getImageData(0, 0, c.width, c.height)
  } else d = afterData
  if (!d) return
  const r = new Uint32Array(256), g = new Uint32Array(256), b = new Uint32Array(256)
  const a = d.data, step = Math.max(1, Math.floor(a.length / 4 / 60000)) * 4
  for (let i = 0; i < a.length; i += step) { r[a[i]]++; g[a[i + 1]]++; b[a[i + 2]]++ }
  let mx = 1; for (let i = 2; i < 254; i++) mx = Math.max(mx, r[i], g[i], b[i])
  const W = hist.width = hist.clientWidth * devicePixelRatio || 320, H = hist.height = 64 * devicePixelRatio
  const x = hist.getContext('2d')!
  x.clearRect(0, 0, W, H); x.globalCompositeOperation = 'lighter'
  for (const [arr, col] of [[r, '#d9423a'], [g, '#3fae5a'], [b, '#3b78e0']] as [Uint32Array, string][]) {
    x.beginPath(); x.moveTo(0, H)
    for (let i = 0; i < 256; i++) x.lineTo(i / 255 * W, H - Math.min(1, arr[i] / mx) * H)
    x.lineTo(W, H); x.closePath(); x.fillStyle = col; x.globalAlpha = .55; x.fill()
  }
  x.globalAlpha = 1; x.globalCompositeOperation = 'source-over'
}
$('pvSplit').addEventListener('input', composite)
// перетаскивание границы прямо по снимку
const box = $('pvBox')
const dragTo = (e: PointerEvent) => { const r = pv.getBoundingClientRect(); $<HTMLInputElement>('pvSplit').value = String(Math.round(Math.max(0, Math.min(1, (e.clientX - r.left) / r.width)) * 100)); composite() }
box.addEventListener('pointerdown', e => { if (shootMode) { void shootTap(e); return } box.setPointerCapture(e.pointerId); dragTo(e) })
box.addEventListener('pointermove', e => { if (!shootMode && box.hasPointerCapture(e.pointerId)) dragTo(e) })

$('pvPhoto').onclick = () => $<HTMLInputElement>('photoIn').click()
$<HTMLInputElement>('photoIn').onchange = async e => {
  const f = (e.target as HTMLInputElement).files?.[0]
  ;(e.target as HTMLInputElement).value = ''
  if (!f) return
  try {
    const bm = await createImageBitmap(f)
    const d = fitData(bm, bm.width, bm.height, 1600)
    const c = document.createElement('canvas'); c.width = d.width; c.height = d.height; c.getContext('2d')!.putImageData(d, 0, 0)
    const blob: Blob = await new Promise(r => c.toBlob(b => r(b!), 'image/jpeg', 0.9))
    $('pvNote').textContent = 'Сохранение фото…'
    await setOwn(photoKey(), blob)
    thumbSrc = null; void drawThumbs()
    exactMode = false
    await loadPreviewSource()
  } catch (err) { info('Не удалось сохранить фото', `<p>${String(err).includes('no-assets') ? 'Хранилище фото недоступно в этом окне.' : 'Выберите JPEG или PNG.'}</p>`); note() }
}
$('pvAll').onclick = async () => {
  await makeGlobal(photoKey()); thumbSrc = null; void drawThumbs(); await loadPreviewSource()
  info('Общий эталон', '<p>Это фото теперь показывается у всех пресетов, у которых нет своего фото.</p>')
}
$('pvRef').onclick = async () => {
  if (exactMode) { exactMode = false; await loadPreviewSource(); return }
  await removeOwn(photoKey()); thumbSrc = null; void drawThumbs(); await loadPreviewSource()
}

// ---------- камера ----------

const logLines: string[] = []
const log = (m: string) => { logLines.push(`${new Date().toLocaleTimeString()}  ${m}`); if (logLines.length > 400) logLines.shift() }
const cam = new FujiCamera(log)
let slotData: PresetData[] = []
let busy = false

function updatePWrite() {
  const p = lib.find(x => x.id === selId)
  const btn = $<HTMLButtonElement>('pWrite')
  btn.textContent = p ? `Записать «${p.name}» в C${p.slot}` : 'Записать в камеру'
  btn.disabled = busy || !cam.connected || !slotData.length
  $('pWriteHint').textContent = !cam.connected ? 'Камера не подключена: «Подключить» вверху.' : !slotData.length ? 'Сначала «Прочитать слоты».' : 'Перед записью создаётся резервная копия слотов.'
}
function setBusy(b: boolean, msg?: string) {
  busy = b
  $<HTMLButtonElement>('btnConnect').disabled = b
  $<HTMLButtonElement>('btnRead').disabled = b || !cam.connected
  $<HTMLButtonElement>('btnWrite').disabled = b || !cam.connected || !slotData.length
  $<HTMLButtonElement>('pvRaf').disabled = b || !cam.connected
  updatePWrite()
  $('writeHint').textContent = msg ?? (!cam.connected ? 'Подключите камеру и прочитайте слоты.' : !slotData.length ? 'Перед записью прочитайте слоты.' : 'Перед записью создаётся резервная копия.')
}
let importer: { refresh: () => void } | null = null
let lastConn = false
function camText() {
  if (cam.connected !== lastConn) { lastConn = cam.connected; importer?.refresh() }
  $('camStatus').classList.toggle('on', cam.connected)
  $('camText').textContent = cam.connected ? (cam.modelName || cam.deviceName) : 'Камера не подключена'
  $('btnConnect').textContent = cam.connected ? 'Отключить' : 'Подключить'
  $('btnConnect').classList.toggle('p', !cam.connected)
}

/** One place to choose how the camera is connected. */
function chooseConnection(host: string): Promise<{ mode: '' | 'usb' | 'net' | 'direct'; ip: string }> {
  const html = `<div class="conn">
    <button data-m="usb">USB-кабель<small>Пресеты, меню, съёмка, импорт</small></button>
    <button data-m="net">Wi-Fi: общая сеть<small>Камера и это устройство в одной сети — домашней или точке доступа телефона. Профиль камеры: съёмка с привязкой.</small></button>
    <button data-m="direct">Wi-Fi камеры<small>Подключитесь к сети FUJIFILM-X-H2-… и включите на камере беспроводную связь со смартфоном. Для импорта снимков.</small></button>
  </div>
  <details style="margin-top:10px"><summary class="mute" style="font-size:13px">IP-адрес камеры вручную</summary>
    <input id="wfHost" value="${esc(host)}" placeholder="не обязательно" inputmode="decimal" autocomplete="off" style="margin-top:8px"></details>`
  return new Promise(res => {
    void modal('Подключение камеры', html, [{ label: 'Отмена', value: '' }]).then(v => { if (!v) res({ mode: '', ip: '' }) })
    $('dlgBody').querySelectorAll<HTMLButtonElement>('[data-m]').forEach(b => {
      b.onclick = () => {
        const ip = ($<HTMLInputElement>('wfHost')?.value ?? '').trim()
        res({ mode: b.dataset.m as 'usb' | 'net' | 'direct', ip }); dlg.close()
      }
    })
  })
}

/** Camera's own Wi-Fi (smartphone mode): browse and import pictures. */
async function connectDirect(): Promise<void> {
  setBusy(true, 'Подключение к Wi-Fi камеры… Если камера спросит — подтвердите на ней.')
  const r = await cam.connectWifiImport(netApi()!, '192.168.0.1', () => setBusy(true, 'Подтвердите подключение на экране камеры…'))
    .catch(e => ({ ok: false as const, error: String(e) }))
  camText(); setBusy(false)
  if (!r.ok) return void info('Не удалось подключиться', `<p>${esc(r.error)}</p><p class="mute">Устройство должно быть подключено к сети FUJIFILM-X-H2-…, на камере — беспроводная связь со смартфоном, приложение FUJIFILM XApp закрыто.</p>`)
  showTab('import')
}

$('btnConnect').onclick = async () => {
  if (cam.connected) { liveOn = false; await cam.disconnect(); slotData = []; if (shootMode) shootStatus(); exactMode = false; renderSlots(); camText(); setBusy(false); void loadPreviewSource(); return }
  if (hasWifi()) {
    const K = 'myfuji:wifiHost'
    let host = ''; try { host = localStorage.getItem(K) ?? '' } catch { /* ignore */ }
    const how = await chooseConnection(host)
    let ip = how.ip
    if (!how.mode) return
    if (how.mode === 'direct') return connectDirect()
    const net = netApi()!
    let port = 55740
    const waitCam = async (): Promise<boolean> => {
      setBusy(true, 'Жду камеру… На камере выберите профиль подключения «съёмка с привязкой» по Wi-Fi. Телефон и камера — в одной сети (можно точка доступа телефона).')
      const r = await net.invite!(90_000).catch(e => ({ error: String((e as Error).message ?? e) })) as { ip: string; port: number; name: string; raw?: string } | { error: string }
      setBusy(false)
      if ('error' in r) { void info('Камера не ответила', `<p>${esc(r.error)}</p><p class="mute">Проверьте, что камера подключена к той же сети Wi-Fi и на ней выбран профиль съёмки с привязкой по беспроводной сети.</p>`); return false }
      ip = r.ip; port = r.port || 55740
      log(`Wi-Fi: камера ${r.name || ''} ${ip}:${port}`); if (r.raw) log('Wi-Fi invite: ' + r.raw.replace(/\r?\n/g, ' | '))
      return true
    }
    if (how.mode === 'net' && !ip) {
      if (net.invite) { if (!await waitCam()) return }
      else {
        setBusy(true, 'Поиск камеры в сети…')
        const found = await net.scan(55740, 400).catch(() => [] as string[])
        setBusy(false)
        if (!found.length) return info('Камера не найдена', '<p>В сети нет камеры, принимающей подключение. Проверьте, что камера в режиме беспроводной съёмки с привязкой и подключена к той же сети Wi-Fi.</p>')
        ip = found[0]
        if (!await ask('Найдена камера', `<p>${found.map(esc).join(', ')}</p><p>Подключиться к ${esc(ip)}?</p>`, 'Подключить')) return
      }
    }
    if (how.mode === 'net') {
      if (!/^\d{1,3}(\.\d{1,3}){3}$/.test(ip)) {
        if (net.invite) { if (!await waitCam()) return }
        else return info('Нужен IP-адрес', '<p>Введите IP-адрес камеры или нажмите «Найти камеру».</p>')
      }
      try { localStorage.setItem(K, ip) } catch { /* ignore */ }
      setBusy(true, 'Подключение по Wi-Fi… Если камера спросит — подтвердите на ней.')
      let r = await cam.connectWifi(net, ip, port).catch(e => ({ ok: false as const, error: String(e) }))
      if (!r.ok && /refused|ECONNREFUSED/i.test(r.error) && net.invite) {
        setBusy(false)
        if (await waitCam()) {
          setBusy(true, 'Подключение по Wi-Fi… Если камера спросит — подтвердите на ней.')
          r = await cam.connectWifi(net, ip, port).catch(e => ({ ok: false as const, error: String(e) }))
        }
      }
      camText(); setBusy(false)
      if (!r.ok) return info('Не удалось подключиться по Wi-Fi', `<p>${esc(r.error)}</p><p class="mute">Камера включена, в режиме беспроводной съёмки с привязкой, в той же сети; адрес ${esc(ip)}:${port}.</p><pre style="font-size:11px;white-space:pre-wrap;max-height:30vh;overflow:auto">${esc(logLines.slice(-8).join('\n'))}</pre>`)
      showTab('shoot')
      return
    }
  }
  const wpd = (window as unknown as { MyFujiWpd?: WpdApi }).MyFujiWpd
  if (wpd) {
    setBusy(true, 'Подключение по USB…')
    const r = await cam.connectWpd(wpd).catch(e => ({ ok: false as const, error: String(e) }))
    camText(); setBusy(false)
    if (r.ok) {
      await readSlots()
      if (shootMode) { shootStatus(); if (!liveOn) void liveToggle(true) }
      return
    }
    if (r.error !== 'cancelled') return info('Не удалось подключиться', `<p>${esc(r.error)}</p><p class="mute">Проверьте: камера включена, режим USB RAW CONV./BACKUP RESTORE (или USB TETHER SHOOTING AUTO для съёмки), кабель передачи данных. Закройте X Acquire и X RAW STUDIO.</p>`)
    return info('Камера не найдена', '<p>Windows не видит камеру Fujifilm. Включите камеру, проверьте режим USB (RAW CONV./BACKUP RESTORE или TETHER SHOOTING AUTO) и кабель, затем нажмите «Подключить» снова.</p>')
  }
  if (!USBTransport.isSupported()) {
    info('USB недоступен', `<p>Это окно не даёт доступа к USB (например, MyFuji открыт внутри Claude).</p>
      <p>Камеру подключайте в одной из этих версий:</p>
      <ul><li><b>Windows:</b> <a href="https://github.com/mscorpan/MyFuji/releases/latest/download/MyFuji-Setup.exe" target="_blank" rel="noopener">MyFuji для Windows</a> — USB и Wi-Fi.</li>
      <li><b>Chrome на ПК:</b> <a href="https://mscorpan.github.io/MyFuji/" target="_blank" rel="noopener">mscorpan.github.io/MyFuji</a> — USB.</li>
      <li><b>Android:</b> <a href="https://github.com/mscorpan/MyFuji/releases/latest/download/MyFuji.apk" target="_blank" rel="noopener">MyFuji.apk</a> — USB и Wi-Fi.</li></ul>
      <p class="mute" style="font-size:12px">${esc(`${/Electron\/[\d.]+/.exec(navigator.userAgent)?.[0] ?? 'браузер'} · ${location.protocol}//${location.host} · secure=${isSecureContext} · MyFuji${window.MyFujiApp ? ' / ' + window.MyFujiApp.version() : ''}`)}</p>`)
    return
  }
  setBusy(true, 'Подключение…')
  let r: Awaited<ReturnType<typeof cam.connect>>
  try { r = await cam.connect() } catch (err) { r = { ok: false, error: String(err) } }
  camText(); setBusy(false)
  if (!r.ok) {
    const map: Record<string, string> = {
      security: /Windows/.test(navigator.userAgent) ? 'Windows не отдаёт камеру: её занимает системный драйвер (камера видна в Проводнике как устройство). Пока подключайтесь по Wi-Fi или через планшет; решение для USB на Windows готовится.' : 'Браузер заблокировал USB в этом окне. Откройте приложение прямо в Chrome.',
      'interface-busy': 'Камера занята другой программой (X Acquire, X RAW STUDIO, Fuji X Weekly). Закройте её и переподключите кабель.',
    }
    if (r.error === 'cancelled') {
      if (lastDiag) log(lastDiag)
      info('Камера не найдена', `<p>${isAndroidApp ? 'Планшет не видит камеру по USB.' : 'Камера не выбрана в окне браузера.'}</p>
        <p>1. Камера включена (не в режиме сна).<br>2. Меню камеры: Настройка → Настройка подключения → Настройка соединения USB → <b>USB RAW CONV./BACKUP RESTORE</b> (пресеты) или <b>USB TETHER SHOOTING AUTO</b> (съёмка).<br>3. Кабель USB-C ↔ USB-C, который передаёт данные (не только зарядный).<br>4. Отключите и снова подключите кабель, затем нажмите «Подключить».</p>
        ${lastDiag ? `<p class="mute">${esc(lastDiag)}</p>` : ''}`)
      return
    }
    info('Не удалось подключиться', `<p>${esc(map[r.error] ?? 'Ошибка: ' + r.error)}</p><p class="mute">Проверьте: камера включена, режим USB RAW CONV./BACKUP RESTORE, кабель передачи данных.</p>`)
    return
  }
  await readSlots()
  if (shootMode) { shootStatus(); if (!liveOn) void liveToggle(true) }
}
$('btnRead').onclick = () => readSlots()

async function readSlots() {
  if (busy || !cam.connected) return
  setBusy(true, 'Чтение слотов…')
  try {
    slotData = await cam.scanPresets()
    if (!slotData.length && cam.canTether) { setBusy(false); renderSlots(); showTab('shoot'); return }
    if (!slotData.length) info('Слоты недоступны', '<p>Камера не ответила на чтение пресетов. Пришлите журнал подключения (кнопка под таблицей).</p>')
    else addBackup(slotData)
  } catch (err) { log('Read error: ' + err); info('Ошибка чтения', `<p>${esc(String(err))}</p>`) }
  setBusy(false); renderSlots()
  if (slotData.length) showTab('camera')
}

function renderSlots() {
  if (!slotData.length) {
    $('slots').innerHTML = `<p class="empty">${cam.connected ? 'Нажмите «Прочитать слоты».' : 'Подключите камеру по USB и нажмите «Прочитать слоты». В камере: подключение к ПК → USB RAW CONV./BACKUP RESTORE.'}</p>`
    return
  }
  $('slots').innerHTML = `<div class="scroll"><table><thead><tr><th>Слот</th><th>Название</th><th>Содержимое</th><th></th></tr></thead><tbody>${
    slotData.map(s => `<tr><td class="s">C${s.slot}</td><td>${esc(s.name || '—')}</td><td>${esc(summary(translatePresetToUI(s.settings)))}</td><td><button data-imp="${s.slot}">В библиотеку</button></td></tr>`).join('')
  }</tbody></table></div>`
}
$('slots').addEventListener('click', e => {
  const b = (e.target as HTMLElement).closest<HTMLElement>('[data-imp]')
  if (!b) return
  const s = slotData.find(x => x.slot === Number(b.dataset.imp))!
  const p: Preset = { id: uid(), name: cleanName(s.name) || 'C' + s.slot, slot: s.slot, note: 'Импорт из камеры ' + stamp(), values: translatePresetToUI(s.settings) }
  lib.push(p); selId = p.id; saveLib(); renderList(); renderEditor(); void loadPreviewSource(); (document.querySelector('#srcSeg [data-src=mine]') as HTMLElement).click(); showTab('presets')
})

// точный просмотр: RAF → процессор камеры
$('pvRaf').onclick = () => $<HTMLInputElement>('rafIn').click()
$<HTMLInputElement>('rafIn').onchange = async e => {
  const f = (e.target as HTMLInputElement).files?.[0]
  ;(e.target as HTMLInputElement).value = ''
  if (!f || !cam.connected) return
  setBusy(true, `Загрузка RAF в камеру (${(f.size / 1048576).toFixed(0)} МБ)…`)
  try {
    const jpeg = await cam.loadRaf(await f.arrayBuffer())
    camBefore = await createImageBitmap(new Blob([jpeg as BlobPart], { type: 'image/jpeg' }))
    pv.width = Math.min(1600, camBefore.width); pv.height = Math.round(pv.width * camBefore.height / camBefore.width)
    exactMode = true; note()
    setBusy(false)
    await renderExact()
  } catch (err) { setBusy(false); info('Ошибка RAF', `<p>${esc(String(err))}</p><p class="mute">RAF должен быть снят этой же моделью камеры.</p>`) }
}

function toConv(v: PresetUIValues): ConversionParams {
  const c: ConversionParams = {
    filmSimulation: v.filmSimulation, highlightTone: v.highlightTone, shadowTone: v.shadowTone, sharpness: v.sharpness,
    noiseReduction: v.noiseReduction, clarity: v.clarity, wbShiftR: v.wbShiftR, wbShiftB: v.wbShiftB,
    grainEffect: v.grainEffect, colorChromeEffect: v.colorChrome, colorChromeFxBlue: v.colorChromeFxBlue, smoothSkinEffect: v.smoothSkin,
    whiteBalance: v.whiteBalance,
  }
  if (!MONOCHROME_SIMS.has(v.filmSimulation)) c.color = v.color
  if (v.whiteBalance === WBMode.ColorTemp) c.wbColorTemp = v.wbColorTemp
  if (v.dynamicRange) c.dynamicRange = v.dynamicRange
  return c
}
async function renderExact() {
  if (!exactMode || !cam.rafLoaded) return
  $('pvNote').textContent = 'Камера обрабатывает снимок…'
  try {
    const v = cur().values
    const jpeg = await cam.reconvert(base => patchProfile(base, toConv(v)))
    camAfter = await createImageBitmap(new Blob([jpeg as BlobPart], { type: 'image/jpeg' }))
    note(); composite()
  } catch (err) { if (!String(err).includes('Cancelled')) { log('Render error: ' + err); $('pvNote').textContent = 'Ошибка обработки в камере: ' + err } }
}

// резервные копии
const toBackupSlots = (d: PresetData[]): SlotBackup[] => d.map(s => ({ slot: s.slot, name: s.name, settings: s.settings.map(x => ({ id: x.id, bytes: Array.from(x.bytes) })) }))
function addBackup(d: PresetData[]) {
  const all = load<Backup[]>(K_BAK, [])
  all.unshift({ id: uid(), date: new Date().toLocaleString('ru'), model: cam.modelName || cam.deviceName, slots: toBackupSlots(d) })
  save(K_BAK, all.slice(0, 15))
}
$('btnBackups').onclick = async () => {
  const all = load<Backup[]>(K_BAK, [])
  if (!all.length) { info('Резервные копии', '<p>Пока нет. Копия создаётся автоматически при каждом чтении слотов и перед каждой записью.</p>'); return }
  await modal('Резервные копии', `<p class="mute">Последние ${all.length}. Восстановление записывает обратно все слоты из копии.</p><table><tbody>${
    all.map((b, i) => `<tr><td>${esc(b.date)}<br><span class="mute">${esc(b.model)} · ${b.slots.map(s => esc(s.name)).join(', ')}</span></td><td><button data-b="x${i}">Экспорт</button> <button data-b="r${i}">Восстановить</button></td></tr>`).join('')
  }</tbody></table>`, [{ label: 'Закрыть', primary: true, value: '' }])
}
$('dlgBody').addEventListener('click', async e => {
  const b = (e.target as HTMLElement).closest<HTMLElement>('[data-b]')
  if (!b) return
  const bk = load<Backup[]>(K_BAK, [])[Number(b.dataset.b!.slice(1))]
  dlg.close()
  if (b.dataset.b![0] === 'x') return exportText('Экспорт копии', `backup-sloty-xh2_${stamp()}.json`, JSON.stringify(bk))
  if (!cam.connected) return info('Камера не подключена', '<p>Подключите камеру для восстановления.</p>')
  if (!await ask('Восстановить копию?', `<p>Будут записаны обратно слоты (${bk.slots.length}) от ${esc(bk.date)}.</p>`, 'Восстановить')) return
  setBusy(true, 'Восстановление…')
  const errs: string[] = []
  for (const s of bk.slots) {
    const settings: RawProp[] = s.settings.map(x => ({ id: x.id, name: '', bytes: new Uint8Array(x.bytes), value: 0 }))
    try { const r = await cam.writePreset(s.slot, s.name, settings); if (!r.ok) errs.push(`C${s.slot}: ${r.warnings.join('; ')}`) }
    catch (err) { errs.push(`C${s.slot}: ${err}`) }
  }
  setBusy(false); await readSlots()
  info(errs.length ? 'Частично восстановлено' : 'Восстановлено', errs.length ? `<ul>${errs.map(x => `<li>${esc(x)}</li>`).join('')}</ul>` : '<p>Все слоты записаны и проверены.</p>')
})

// запись
$('btnWrite').onclick = async () => {
  const p = cur()
  const slot = Number($<HTMLSelectElement>('wSlot').value)
  const base = slotData.find(s => s.slot === slot)
  if (!base) return info('Слот не прочитан', '<p>Прочитайте слоты ещё раз.</p>')
  if (!p.name.trim()) return info('Нет названия', '<p>Дайте пресету название.</p>')
  const ok = await ask(`Записать «${p.name}» в C${slot}?`,
    `<p>Сейчас в C${slot}: <b>${esc(base.name)}</b><br><span class="mute">${esc(summary(translatePresetToUI(base.settings)))}</span></p><p>Будет: <b>${esc(p.name)}</b><br><span class="mute">${esc(summary(p.values))}</span></p><p class="mute">Записываются только параметры изображения. Фокус, ISO и режим съёмки в слоте не меняются.</p>`,
    'Записать')
  if (!ok) return
  addBackup(slotData)
  let props = translateUIToPresetProps(p.values, base.settings)
  if (p.values.dynamicRange === 0) {
    const b = base.settings.find(x => x.id === 0xD190)
    props = b ? props.map(x => (x.id === 0xD190 ? { ...x, bytes: b.bytes } : x)) : props.filter(x => x.id !== 0xD190)
  }
  setBusy(true, `Запись в C${slot}…`)
  let res: { ok: boolean; warnings: string[] }
  try { res = await cam.writePreset(slot, p.name.trim(), props) } catch (err) { res = { ok: false, warnings: [String(err)] } }
  setBusy(false); await readSlots()
  if (res.ok) info(`Записано в C${slot}`, `<p>«${esc(p.name)}» записан и проверен.</p>${res.warnings.length ? `<p class="mute">Камера не приняла или изменила эти параметры (остальные записаны):</p><ul>${res.warnings.map(w => `<li>${esc(w)}</li>`).join('')}</ul>` : ''}${res.warnings.some(w => w.includes('DynamicRange')) ? '<p class="mute">DR200/DR400 камера принимает только если ISO в слоте позволяет (DR200 от ISO 250, DR400 от ISO 500) и выключен D-Range Priority. Поставьте DR в самой камере или выберите DR100/AUTO.</p>' : ''}<p>В камере: диск на C${slot}, затем Q — проверить.</p>`)
  else info('Запись не удалась', `<ul>${res.warnings.map(w => `<li>${esc(w)}</li>`).join('')}</ul><p>Прежние слоты сохранены в «Резервные копии».</p>`)
}

$('btnLog').onclick = async () => {
  const text = logLines.join('\n') || '(пусто)'
  const r = await modal('Журнал подключения', `<textarea readonly>${esc(text)}</textarea>`, [{ label: 'Копировать', value: 'cp' }, { label: 'Закрыть', primary: true, value: '' }])
  if (r === 'cp') copyText(text)
}

window.addEventListener('beforeunload', () => cam.emergencyClose())
navigator.usb?.addEventListener?.('disconnect', () => { liveOn = false; if (shootMode) shootStatus(); slotData = []; exactMode = false; void cam.disconnect().finally(() => { camText(); renderSlots(); setBusy(false); void loadPreviewSource() }) })


// ---------- готовые рецепты и LUT ----------

const slotSel = (id: string, v = 7) => `<select id="${id}">${[1, 2, 3, 4, 5, 6, 7].map(n => `<option value="${n}"${n === v ? ' selected' : ''}>C${n}</option>`).join('')}</select>`

$('btnRecipe').onclick = async () => {
  const r = await modal('Готовый рецепт', `<p class="mute">Вставьте текст рецепта (например, из Fuji X Weekly): строки вида «Film Simulation: Classic Chrome», «Highlight: -1», «WB: Auto, +2 Red & -4 Blue».</p>
    <div class="fl">Название<input id="rcName" maxlength="25" placeholder="RECIPE"></div>
    <div class="fl">Слот${slotSel('rcSlot')}</div>
    <textarea id="rcText" placeholder="Film Simulation: Classic Chrome&#10;Dynamic Range: DR200&#10;Highlight: -1&#10;Shadow: +1&#10;Color: +2"></textarea>`,
    [{ label: 'Отмена', value: '' }, { label: 'Добавить', primary: true, value: 'ok' }])
  if (r !== 'ok') return
  const text = ($<HTMLTextAreaElement>('rcText')).value
  const res = parseTextPreset(text)
  if (!Object.keys(res.values).length) return info('Рецепт не распознан', '<p>Не найдено ни одного параметра. Проверьте текст.</p>')
  const p: Preset = { id: uid(), name: cleanName(($<HTMLInputElement>('rcName')).value) || 'RECIPE', slot: Number(($<HTMLSelectElement>('rcSlot')).value), note: 'Готовый рецепт ' + stamp(), values: { ...PRESET_DEFAULTS, whiteBalance: WBMode.Auto, ...res.values } }
  lib.push(p); selId = p.id; saveLib(); renderList(); renderEditor(); void loadPreviewSource()
  info('Рецепт добавлен', `<p>Распознано строк: ${res.recognized.length}${res.unrecognized.length ? `, не распознано: ${res.unrecognized.length}` : ''}.</p>${res.unrecognized.length ? `<ul>${res.unrecognized.slice(0, 8).map(l => `<li>${esc(l)}</li>`).join('')}</ul>` : ''}<p>Пресет «${esc(p.name)}» назначен на C${p.slot}. Записать: вкладка «Настройки» → «Записать в камеру».</p>`)
}


// ---------- съёмка: живой вид, фокус касанием, спуск ----------
let lastShot: { jpeg: Uint8Array; name: string } | null = null
let shotUrl = ''
let liveLoopRunning = false

function shootStatus(t?: string) {
  $('shStatus').textContent = t ?? (!cam.connected ? 'Камера не подключена. Нажмите «Подключить» вверху.'
    : liveOn ? 'Живой вид включён. Нажмите на кадр, чтобы навести фокус.' : 'Живой вид выключен.')
  $('shLive').textContent = liveOn ? 'Выключить живой вид' : 'Включить живой вид'
  $<HTMLButtonElement>('shLive').disabled = !cam.connected
  $<HTMLButtonElement>('shShot').disabled = !cam.connected
}
function enterShoot() {
  shootMode = true
  box.classList.add('shoot')
  for (const id of ['pvTagL', 'pvTagR', 'pvBar', 'pvTools']) $(id).classList.add('hid')
  $('pvNote').textContent = cam.connected ? 'Кадр с камеры.' : 'Подключите камеру, чтобы видеть кадр.'
  shootStatus()
  if (!liveOn) { pv.width = 1200; pv.height = 800; pctx.fillStyle = '#0b0b0d'; pctx.fillRect(0, 0, 1200, 800); drawHist() }
  if (cam.connected && !liveOn) void liveToggle(true)
}
function leaveShoot() {
  shootMode = false
  box.classList.remove('shoot')
  for (const id of ['pvTagL', 'pvTagR', 'pvBar', 'pvTools']) $(id).classList.remove('hid')
  $('pvFocus').classList.add('hid')
  if (liveOn) void liveToggle(false)
  void loadPreviewSource()
}
async function liveToggle(on: boolean) {
  if (!cam.connected) return shootStatus()
  if (!on) { liveOn = false; await cam.liveStop().catch(() => {}); shootStatus(); return }
  shootStatus('Включение живого вида…')
  const err = await cam.liveStart().catch(e => String(e))
  if (err) {
    liveOn = false; shootStatus('Камера не включила живой вид.')
    log('Live view: ' + err)
    info('Живой вид недоступен', `<p>Камера ответила: ${esc(err)}.</p><p>Переключите камеру в режим съёмки с привязкой: Настройка → Настройка подключения → Настройка соединения USB → <b>USB TETHER SHOOTING AUTO</b>. Затем отключите и снова подключите кабель и нажмите «Подключить».</p>`)
    return
  }
  liveOn = true; shootStatus()
  if (!liveLoopRunning) void liveLoop()
}
async function liveLoop() {
  liveLoopRunning = true
  let fails = 0
  while (liveOn && cam.connected) {
    try {
      const f = await cam.liveFrame()
      if (f && shootMode) {
        const bm = await createImageBitmap(new Blob([f as Uint8Array<ArrayBuffer>], { type: 'image/jpeg' }))
        if (pv.width !== bm.width || pv.height !== bm.height) { pv.width = bm.width; pv.height = bm.height }
        pctx.drawImage(bm, 0, 0); bm.close()
        fails = 0
      } else if (!f) { fails++; await new Promise(r => setTimeout(r, 80)) }
    } catch (e) {
      if (String(e).includes('Cancelled')) continue
      fails++; log('Live frame: ' + e)
      await new Promise(r => setTimeout(r, 300))
    }
    if (fails > 60) { liveOn = false; shootStatus('Камера перестала отдавать кадры.'); break }
  }
  liveLoopRunning = false
}
function markFocus(nx: number, ny: number, cls = '') {
  const m = $('pvFocus')
  m.style.left = `${pv.offsetLeft + nx * pv.clientWidth}px`
  m.style.top = `${pv.offsetTop + ny * pv.clientHeight}px`
  m.className = 'fmark' + (cls ? ' ' + cls : '')
}
async function shootTap(e: PointerEvent) {
  const mode = $<HTMLSelectElement>('shTouch').value
  if (mode === 'off' || !cam.connected) return
  const r = pv.getBoundingClientRect()
  const nx = (e.clientX - r.left) / r.width, ny = (e.clientY - r.top) / r.height
  if (nx < 0 || nx > 1 || ny < 0 || ny > 1) return
  markFocus(nx, ny)
  try {
    const res = await cam.focusAt(nx, ny)
    markFocus(nx, ny, res === 'nofocus' ? 'bad' : 'ok')
    if (res === 'nopoint') shootStatus('Камера не приняла точку фокуса — сфокусировано по текущей точке. Проверьте режим фокуса (одна точка, AF-S).')
    else if (res === 'nofocus') shootStatus('Не удалось навести фокус в этой точке.')
    else shootStatus()
    if (mode === 'afshot' && res !== 'nofocus') await doShot()
  } catch (err) { log('Focus: ' + err); markFocus(nx, ny, 'bad') }
}
async function doShot() {
  if (!cam.connected) return
  $<HTMLButtonElement>('shShot').disabled = true
  shootStatus('Съёмка…')
  try {
    const r = await cam.capture()
    if (!r.ok) {
      shootStatus(r.error === 'nofocus' ? 'Камера не смогла сфокусироваться — снимок не сделан.' : 'Камера не сделала снимок: ' + r.error)
      if (r.error !== 'nofocus') info('Снимок не сделан', `<p>${esc(r.error ?? '')}</p><p>Проверьте режим USB TETHER SHOOTING AUTO и что на карте есть место.</p>`)
    } else if (r.jpeg) {
      lastShot = { jpeg: r.jpeg, name: r.files.find(f => /\.jpe?g$/i.test(f)) ?? 'MyFuji.jpg' }
      if (shotUrl) URL.revokeObjectURL(shotUrl)
      shotUrl = URL.createObjectURL(new Blob([r.jpeg as Uint8Array<ArrayBuffer>], { type: 'image/jpeg' }))
      $<HTMLImageElement>('shImg').src = shotUrl
      $('shFile').textContent = r.files.join(', ') + ' — сохранено на карте камеры'
      $('shLast').classList.remove('hid')
      shootStatus()
    } else {
      $('shFile').textContent = r.files.length ? r.files.join(', ') + ' — на карте камеры (только RAW, превью нет)' : 'Снимок сделан'
      $('shLast').classList.toggle('hid', !lastShot)
      shootStatus(r.files.length ? 'Снимок сделан: ' + r.files.join(', ') : 'Снимок сделан.')
    }
  } catch (err) { log('Capture: ' + err); shootStatus('Ошибка съёмки: ' + err) }
  finally { $<HTMLButtonElement>('shShot').disabled = !cam.connected }
}
$('shLive').onclick = () => void liveToggle(!liveOn)
$('shShot').onclick = () => void doShot()
$('shSave').onclick = () => { if (lastShot) saveBinary(lastShot.name, lastShot.jpeg, 'image/jpeg') }
$('shView').onclick = () => { if (shotUrl) info(lastShot?.name ?? 'Снимок', `<img src="${shotUrl}" alt="" style="width:100%;border-radius:6px">`) }
function saveBinary(name: string, data: Uint8Array, mime: string) {
  if (saveBytes(name, data, mime)) { info('Файл сохранён', `<p>${esc(name)} — в папке «Загрузки» (Download/MyFuji).</p>`); return }
  const a = document.createElement('a')
  a.href = URL.createObjectURL(new Blob([data as Uint8Array<ArrayBuffer>], { type: mime }))
  a.download = name; document.body.appendChild(a); a.click(); a.remove()
  setTimeout(() => URL.revokeObjectURL(a.href), 60_000)
}


// ---------- коллекция Leica ----------
type CollRecipe = { values: PresetUIValues; score: number }
function collRecipe(l: LeicaLook): CollRecipe {
  const r = (LEICA_RECIPES as Record<string, CollRecipe>)[l.key]
  return { values: { ...PRESET_DEFAULTS, ...r.values }, score: r.score }
}
function renderColl() {
  $('collList').innerHTML = LEICA_LOOKS.map(l => `<button class="card${collSel?.key === l.key ? ' on' : ''}" data-coll="${l.key}" title="${esc(l.desc)}"><canvas width="300" height="200" data-ct="${l.key}"></canvas><span class="n">${esc(l.name.replace('LEICA_', ''))}<i>~${collRecipe(l).score}%</i></span><span class="d">${esc(l.desc)}</span></button>`).join('')
  $('collSlot').innerHTML = [1, 2, 3, 4, 5, 6, 7].map(n => `<option value="${n}"${n === 6 ? ' selected' : ''}>C${n}</option>`).join('')
  void drawCollThumbs()
}
async function drawCollThumbs() {
  const src = await thumbFor('__coll__')
  for (const l of LEICA_LOOKS) {
    const cv = document.querySelector<HTMLCanvasElement>(`canvas[data-ct="${l.key}"]`); if (!cv) continue
    cv.width = src.width; cv.height = src.height
    cv.getContext('2d')!.putImageData(collView === 'lut' ? applyLut(src, leicaLut(l.key)) : simulate(src, collRecipe(l).values), 0, 0)
    await new Promise(r => setTimeout(r, 0))
  }
}
$('collList').addEventListener('click', e => {
  const b = (e.target as HTMLElement).closest<HTMLElement>('[data-coll]'); if (!b) return
  collSel = LEICA_LOOKS.find(l => l.key === b.dataset.coll) ?? null
  document.querySelectorAll('#collList .card').forEach(x => x.classList.toggle('on', x === b))
  document.querySelectorAll('#presetList .card').forEach(x => x.classList.remove('on'))
  $<HTMLButtonElement>('collAssign').disabled = !collSel
  if (collSel) $('collHint').textContent = `${collSel.desc}. Сходство рецепта Fujifilm с оригиналом ~${collRecipe(collSel).score}%.`
  exactMode = false; renderCur(); void loadPreviewSource()
})
$('collView').addEventListener('click', e => {
  const b = (e.target as HTMLElement).closest<HTMLElement>('[data-v]'); if (!b) return
  collView = b.dataset.v as 'cam' | 'lut'
  $('collView').querySelectorAll('button').forEach(x => x.classList.toggle('on', x === b))
  void drawCollThumbs(); renderPreview()
})
$('collAssign').onclick = async () => {
  if (!collSel) return
  const slot = Number($<HTMLSelectElement>('collSlot').value)
  const r = collRecipe(collSel)
  const np: Preset = { id: uid(), name: cleanName(collSel.name), slot, note: `${collSel.desc}. В духе Leica Looks, сходство ~${r.score}%.`, values: structuredClone(r.values) }
  const same = lib.filter(p => p.slot === slot)
  if (same.length) {
    const how = await modal(`Слот C${slot} занят`, `<p>На C${slot} в библиотеке: ${same.map(p => '«' + esc(p.name) + '»').join(', ')}.</p><p>Заменить или добавить «${esc(np.name)}» рядом?</p>`,
      [{ label: 'Отмена', value: '' }, { label: 'Добавить рядом', value: 'add' }, { label: 'Заменить', primary: true, value: 'rep' }])
    if (!how) return
    if (how === 'rep') lib = lib.filter(p => p.slot !== slot)
  }
  lib.push(np); selId = np.id; collSel = null
  document.querySelectorAll('#collList .card').forEach(x => x.classList.remove('on'))
  $<HTMLButtonElement>('collAssign').disabled = true
  saveLib(); renderList(); renderEditor(); void loadPreviewSource()
  info('Назначено', `<p>«${esc(np.name)}» назначен на C${slot} в библиотеке. Чтобы записать в камеру — красная кнопка «Записать «${esc(np.name)}» в C${slot}».</p>`)
}

// ---------- библиотека LUT ----------
if (isAndroidApp) $('lutAddDir').classList.add('hid')

const lutThumbs = new Map<string, ImageData>()
let lutThumbSrc: ImageData | null = null

async function lutRefresh() {
  try { lutMetas = await listLuts() } catch { lutMetas = [] }
  const cats = [...new Set(lutMetas.map(m => m.cat))]
  const sel = $<HTMLSelectElement>('lutCat'), prev = sel.value
  sel.innerHTML = `<option value="">Все категории (${lutMetas.length})</option>` + cats.map(c => `<option value="${esc(c)}">${esc(c)} (${lutMetas.filter(m => m.cat === c).length})</option>`).join('')
  if (cats.includes(prev)) sel.value = prev
  lutRender()
}
function lutFiltered(): LutMeta[] {
  const c = $<HTMLSelectElement>('lutCat').value, q = $<HTMLInputElement>('lutQ').value.trim().toLowerCase()
  return lutMetas.filter(m => (!c || m.cat === c) && (!q || m.name.toLowerCase().includes(q) || m.cat.toLowerCase().includes(q)))
}
const LUT_PAGE = 60
let lutLimit = LUT_PAGE
function lutRender() {
  const list = lutFiltered()
  $('lutCount').textContent = !lutMetas.length ? 'Библиотека пуста. Добавьте папку с LUT (.cube) или ZIP-архив.' : `Показано ${Math.min(list.length, lutLimit)} из ${list.length}`
  const shown = list.slice(0, lutLimit)
  $('lutList').innerHTML = shown.map(m => `<button class="card${m.id === lutSelId ? ' on' : ''}" data-lut="${m.id}"><canvas width="160" height="107" data-lt="${m.id}"></canvas><span class="n">${esc(m.name)}</span><span class="d">${esc(m.cat)}</span></button>`).join('')
    + (list.length > lutLimit ? '<button id="lutMore" style="grid-column:1/-1">Показать ещё</button>' : '')
  $<HTMLButtonElement>('lutMake').disabled = !lutSelId
  $<HTMLButtonElement>('lutDel').disabled = !lutSelId
  $<HTMLButtonElement>('lutDelCat').disabled = !$<HTMLSelectElement>('lutCat').value
  lutObserve()
}
const lutIO = new IntersectionObserver(es => { for (const e of es) if (e.isIntersecting) { lutIO.unobserve(e.target); void lutThumb(e.target as HTMLCanvasElement) } }, { rootMargin: '200px' })
function lutObserve() { document.querySelectorAll<HTMLCanvasElement>('canvas[data-lt]').forEach(c => lutIO.observe(c)) }
async function lutThumb(cv: HTMLCanvasElement) {
  const id = cv.dataset.lt!
  let d = lutThumbs.get(id)
  if (!d) {
    if (!lutThumbSrc) {
      const src = srcData ?? (refData ??= drawReference())
      const c = document.createElement('canvas'); c.width = src.width; c.height = src.height; c.getContext('2d')!.putImageData(src, 0, 0)
      lutThumbSrc = fitData(c, c.width, c.height, 200)
    }
    const lut = await getLut(id); if (!lut) return
    d = applyLut(lutThumbSrc, lut); lutThumbs.set(id, d)
  }
  cv.width = d.width; cv.height = d.height; cv.getContext('2d')!.putImageData(d, 0, 0)
}
$('lutList').addEventListener('click', async e => {
  if ((e.target as HTMLElement).id === 'lutMore') { lutLimit += LUT_PAGE; lutRender(); return }
  const b = (e.target as HTMLElement).closest<HTMLElement>('[data-lut]'); if (!b) return
  lutSelId = b.dataset.lut!
  document.querySelectorAll('#lutList .card').forEach(x => x.classList.toggle('on', x === b))
  $<HTMLButtonElement>('lutMake').disabled = false; $<HTMLButtonElement>('lutDel').disabled = false
  lutShown = await getLut(lutSelId)
  exactMode = false
  renderPreview()
})
$('lutCat').addEventListener('change', () => { lutLimit = LUT_PAGE; lutRender() })
$('lutQ').addEventListener('input', () => { lutLimit = LUT_PAGE; lutRender() })
$('lutAddDir').onclick = () => $<HTMLInputElement>('lutDirIn').click()
$('lutAddFiles').onclick = () => $<HTMLInputElement>('lutFilesIn').click()
async function lutImport(input: HTMLInputElement) {
  const files = [...(input.files ?? [])]; input.value = ''
  if (!files.length) return
  setBusy(true, 'Добавление LUT…')
  try {
    const r = await importFiles(files, (d, t) => { $('lutCount').textContent = `Добавление LUT: ${d} из ${t}…` })
    await lutRefresh()
    info('LUT добавлены', `<p>Добавлено: <b>${r.added}</b>${r.failed.length ? `, не прочитано: ${r.failed.length}` : ''}. Уже бывшие в библиотеке пропущены.</p>${r.failed.length ? `<ul>${r.failed.slice(0, 8).map(x => `<li>${esc(x)}</li>`).join('')}</ul>` : ''}${!r.added && !r.failed.length ? '<p class="mute">Файлов .cube не найдено.</p>' : ''}`)
  } catch (err) { info('Ошибка', `<p>${esc(String(err))}</p>`) }
  finally { setBusy(false) }
}
$<HTMLInputElement>('lutDirIn').onchange = e => void lutImport(e.target as HTMLInputElement)
$<HTMLInputElement>('lutFilesIn').onchange = e => void lutImport(e.target as HTMLInputElement)
$('lutDel').onclick = async () => {
  const m = lutMetas.find(x => x.id === lutSelId); if (!m) return
  if (!await ask('Удалить LUT?', `<p>«${esc(m.name)}» будет удалён из библиотеки MyFuji. Файл на компьютере не затрагивается.</p>`, 'Удалить')) return
  await deleteLuts([m.id]); lutSelId = null; lutShown = null; renderPreview(); await lutRefresh()
}
$('lutDelCat').onclick = async () => {
  const c = $<HTMLSelectElement>('lutCat').value; if (!c) return
  const ids = lutMetas.filter(m => m.cat === c).map(m => m.id)
  if (!await ask('Удалить категорию?', `<p>«${esc(c)}» — ${ids.length} LUT будут удалены из библиотеки MyFuji.</p>`, 'Удалить')) return
  await deleteLuts(ids); if (lutSelId && ids.includes(lutSelId)) { lutSelId = null; lutShown = null; renderPreview() }
  $<HTMLSelectElement>('lutCat').value = ''; await lutRefresh()
}
$('lutMake').onclick = async () => {
  const m = lutMetas.find(x => x.id === lutSelId); const lut = lutSelId ? await getLut(lutSelId) : null
  if (!m || !lut) return
  refData ??= drawReference()
  const c = document.createElement('canvas'); c.width = refData.width; c.height = refData.height; c.getContext('2d')!.putImageData(refData, 0, 0)
  const small = fitData(c, c.width, c.height, 150)
  setBusy(true, 'Подбор рецепта под LUT…'); await new Promise(r => setTimeout(r, 30))
  const fit = fitRecipe(small, lut)
  setBusy(false)
  const r = await modal('Пресет из LUT', `<p>MyFuji подобрал ближайший рецепт Fujifilm к «${esc(m.name)}».</p>
    <p>Сходство (приблизительно): <b>${fit.score}%</b> · ${esc(summary(fit.values))}</p>
    <div class="fl">Название<input id="lutName" maxlength="25" value="${esc(cleanName(m.name.toUpperCase()) || 'LUT')}"></div>
    <div class="fl">Слот${slotSel('lutSlot')}</div>`,
    [{ label: 'Отмена', value: '' }, { label: 'Добавить пресет', primary: true, value: 'ok' }])
  if (r !== 'ok') return
  const p: Preset = { id: uid(), name: cleanName(($<HTMLInputElement>('lutName')).value) || 'LUT', slot: Number(($<HTMLSelectElement>('lutSlot')).value), note: `Из LUT ${m.cat} / ${m.name}, сходство ~${fit.score}%`, values: fit.values }
  lib.push(p); selId = p.id; saveLib(); renderList(); renderEditor()
  info('Пресет добавлен', `<p>«${esc(p.name)}» добавлен в библиотеку на C${p.slot}. Сравните его с LUT: вкладка «Пресеты». Записать в камеру — красной кнопкой там же.</p>`)
}

// ---------- меню камеры ----------

$('camSeg').addEventListener('click', e => {
  const b = (e.target as HTMLElement).closest<HTMLElement>('[data-sub]')
  if (!b) return
  document.querySelectorAll<HTMLElement>('.seg [data-sub]').forEach(x => x.classList.toggle('on', x === b))
  $('sub-slots').classList.toggle('hid', b.dataset.sub !== 'slots')
  $('sub-menu').classList.toggle('hid', b.dataset.sub !== 'menu')
  if (b.dataset.sub === 'menu') renderMenu()
})
fillSelect('mSlot', slotOpts)
const drafts = new Map<number, PresetUIValues>()
let menuDirty = false
const mSlot = () => Number($<HTMLSelectElement>('mSlot').value)
function draft(): PresetUIValues | null {
  const s = slotData.find(x => x.slot === mSlot())
  if (!s) return null
  if (!drafts.has(s.slot)) drafts.set(s.slot, translatePresetToUI(s.settings))
  return drafts.get(s.slot)!
}
$('mSlot').addEventListener('change', () => renderMenu())

function ctlFor(key: string, v: PresetUIValues | null): string {
  const dis = v ? '' : ' disabled'
  const sel = (k: string, opts: [number, string][]) => `<select data-k="${k}"${dis}>${opts.map(([n, l]) => `<option value="${n}"${v && (v as unknown as Record<string, number>)[k] === n ? ' selected' : ''}>${esc(l)}</option>`).join('')}</select>`
  const rng = (k: string, lab: string, min: number, max: number, st = 1) => { const val = v ? (v as unknown as Record<string, number>)[k] : 0; return `<div class="sl"><span>${lab}</span><input type="range" data-k="${k}" min="${min}" max="${max}" step="${st}" value="${val}"${dis}><output>${sign(val)}</output></div>` }
  switch (key) {
    case 'filmSimulation': return sel(key, SIM_ORDER.map(n => [n, simName(n)]))
    case 'grainEffect': return sel(key, GRAIN_OPTS)
    case 'colorChrome': case 'colorChromeFxBlue': case 'smoothSkin': return sel(key, EFF_OPTS)
    case 'whiteBalance': return sel(key, WB_OPTS) + rng('wbShiftR', 'Сдвиг R', -9, 9) + rng('wbShiftB', 'Сдвиг B', -9, 9)
    case 'dynamicRange': return sel(key, DR_OPTS.slice(1))
    case 'tone': return rng('highlightTone', 'Светлые', -2, 4, 0.5) + rng('shadowTone', 'Тени', -2, 4, 0.5)
    case 'color': return rng('color', 'Цвет', -4, 4)
    case 'sharpness': return rng('sharpness', 'Резкость', -4, 4)
    case 'noiseReduction': return rng('noiseReduction', 'Шумоподавление', -4, 4)
    case 'clarity': return rng('clarity', 'Четкость', -5, 5)
    case 'mono': return rng('monoWC', 'Тёплый/холодный', -9, 9) + rng('monoMG', 'Пурпур/зелёный', -9, 9)
  }
  return ''
}
function itemHtml(it: MItem, v: PresetUIValues | null): string {
  const cam = !it.key
  return `<div class="mi${cam ? ' cam' : ''}"><div class="t"><span>${esc(it.ru)}</span>${cam ? '<i>только в камере</i>' : ''}</div>
    <div class="e">${esc(it.en)}</div>
    ${it.opts ? `<div class="o">${esc(it.opts)}</div>` : ''}
    ${it.rec ? `<div class="r">Рекомендация: <b>${esc(it.rec)}</b></div>` : ''}
    ${it.key ? `<div class="ctl">${ctlFor(it.key, v)}</div>` : ''}
    ${it.sub ? `<div class="sub">${it.sub.map(x => itemHtml(x, v)).join('')}</div>` : ''}</div>`
}
function renderMenu() {
  const v = draft()
  const open = new Set([...document.querySelectorAll<HTMLDetailsElement>('#menuTree details[open]')].map(d => d.dataset.id))
  $('menuTree').innerHTML = MENU.map((g, gi) => `<details data-id="g${gi}"${open.has('g' + gi) || (!open.size && gi === 0) ? ' open' : ''}><summary>${esc(g.ru)}</summary>${
    g.sections.map((sec, si) => `<details data-id="g${gi}s${si}"${open.has(`g${gi}s${si}`) || (!open.size && gi === 0 && si === 0) ? ' open' : ''}><summary>${esc(sec.ru)}</summary>${sec.items.map(it => itemHtml(it, v)).join('')}</details>`).join('')
  }</details>`).join('')
  $('mHint').textContent = !cam.connected ? 'Подключите камеру и прочитайте слоты, чтобы менять параметры из приложения.'
    : !slotData.length ? 'Прочитайте слоты.' : `Параметры слота C${mSlot()} (${slotData.find(x => x.slot === mSlot())?.name ?? ''}). Изменения сохраняются в камеру кнопкой «Записать».`
  $<HTMLButtonElement>('mWrite').textContent = `Записать в C${mSlot()}`
  $<HTMLButtonElement>('mWrite').disabled = busy || !v || !menuDirty
}
$('menuTree').addEventListener('input', e => {
  const t = e.target as HTMLInputElement | HTMLSelectElement
  const k = t.dataset.k; const v = draft()
  if (!k || !v) return
  ;(v as unknown as Record<string, number>)[k] = Number(t.value)
  const o = t.parentElement?.querySelector('output'); if (o) o.textContent = sign(Number(t.value))
  menuDirty = true; $<HTMLButtonElement>('mWrite').disabled = busy
})
$('mWrite').onclick = async () => {
  const slot = mSlot(), base = slotData.find(x => x.slot === slot), v = drafts.get(slot)
  if (!base || !v) return
  if (!await ask(`Записать изменения в C${slot}?`, `<p>${esc(base.name)} → ${esc(summary(v))}</p><p class="mute">Перед записью создаётся резервная копия.</p>`, 'Записать')) return
  addBackup(slotData)
  setBusy(true, `Запись в C${slot}…`)
  let res: { ok: boolean; warnings: string[] }
  try { res = await cam.writePreset(slot, base.name, translateUIToPresetProps(v, base.settings)) } catch (err) { res = { ok: false, warnings: [String(err)] } }
  setBusy(false); drafts.clear(); menuDirty = false
  await readSlots(); showTab('camera'); renderMenu()
  info(res.ok ? `Записано в C${slot}` : 'Запись не удалась', res.warnings.length ? `<ul>${res.warnings.map(w => `<li>${esc(w)}</li>`).join('')}</ul>` : '<p>Слот записан и проверен.</p>')
}

// ---------- старт ----------
ready = true
document.body.classList.add('t-presets')
$('pvToggle').onclick = () => { const m = document.body.classList.toggle('pv-min'); $('pvToggle').textContent = m ? 'Показать фото' : 'Скрыть фото' }
renderColl()
renderList(); renderEditor(); camText(); renderSlots(); setBusy(false)
void loadPreviewSource()
void initPhotos(() => { thumbSrc = null; void drawThumbs(); if (!exactMode) void loadPreviewSource() })
if (isDesktopApp) document.body.classList.add('desktop')
if (isAndroidApp || isDesktopApp) {
  const r = document.createElement('div'); r.className = 'row'
  r.innerHTML = `<button id="btnUpd">Проверить обновления</button>`
  $('sub-slots').appendChild(r)
  const v = document.createElement('p'); v.className = 'mute'; v.style.cssText = 'font-size:12px;margin:10px 0 0'
  v.textContent = (isDesktopApp ? 'MyFuji для Windows, версия ' : 'MyFuji для Android, версия ') + (window.MyFujiApp?.version() ?? '')
  $('sub-slots').appendChild(v)
  $('btnUpd').onclick = () => window.MyFujiApp?.checkUpdates()
  window.addEventListener('myfuji-message', e => { void info('MyFuji', `<p>${esc(String((e as CustomEvent).detail))}</p>`) })
  ;(window as unknown as { __desktopUpdate: () => void }).__desktopUpdate = async () => {
    if (await ask('Обновление готово', '<p>Новая версия MyFuji загружена. Перезапустить сейчас?</p>', 'Перезапустить')) (window.MyFujiApp as unknown as { restartUpdate(): void }).restartUpdate()
  }
} else if ('serviceWorker' in navigator && location.protocol === 'https:' && !location.hostname.endsWith('claude.ai') && !location.hostname.includes('claudeusercontent')) {
  navigator.serviceWorker.register('./sw.js').catch(() => {})
}
if (schemeOutdated) {
  void (async () => {
    const ok = await ask('Новая схема пресетов', `<p>Обновить пресеты C1–C7 по новой схеме?</p><p>16-55: C1 ZI PEISAJ, C2 SEARA INDOOR, C3 MISCARE · 75: C4 PORTRET ZI, C5 PORTRET SEARA · C6–C7 эксперименты.</p><p class="mute">Стандартные пресеты прежней схемы будут заменены, ваши собственные останутся в библиотеке. В камеру ничего не записывается.</p>`, 'Обновить')
    save(K_SCHEME, SCHEME)
    if (!ok) return
    lib = lib.filter(p => !/^c[1-7]$/.test(p.id))
    lib.unshift(...structuredClone(DEFAULTS))
    selId = lib[0].id; saveLib(); thumbSrc = null; renderList(); renderEditor(); void loadPreviewSource()
  })()
}

// ---------- «Из фото»: рецепт из снимка, подбор по фото, сверка с тестовым кадром ----------

type PhMode = 'exif' | 'match' | 'refine'
const ph: {
  mode: PhMode; view: PhotoView
  exif: { name: string; values: PresetUIValues; found: Set<string>; info: string; img: ImageData } | null
  match: { name: string; ref: ImageData; blob: Blob; neutral: ImageData | null; res: PhotoMatch; pick: number } | null
  refine: { test: ImageData; testName: string; ref: ImageData; diffs: ReturnType<typeof refine>['diffs']; sug: Suggestion[]; on: Set<number> } | null
  history: string[]
} = { mode: 'exif', view: null, exif: null, match: null, refine: null, history: [] }

const fmtWb = (v: PresetUIValues) => (v.whiteBalance === WBMode.ColorTemp ? `${v.wbColorTemp}K` : wbName(v.whiteBalance)) + ` R${sign(v.wbShiftR)} B${sign(v.wbShiftB)}`
function recipeRows(v: PresetUIValues, found?: Set<string>): string {
  const mono = MONOCHROME_SIMS.has(v.filmSimulation)
  const rows: [string, string, keyof PresetUIValues][] = [
    ['Плёнка', simShort(v.filmSimulation), 'filmSimulation'],
    ['ДД', DR_OPTS.find(o => o[0] === v.dynamicRange)?.[1].split(' ')[0] ?? '—', 'dynamicRange'],
    ['ББ', fmtWb(v), 'whiteBalance'],
    mono ? ['Тон Ч/Б', `WC ${sign(v.monoWC)} MG ${sign(v.monoMG)}`, 'monoWC'] : ['Цвет', sign(v.color), 'color'],
    ['Светлые', sign(v.highlightTone), 'highlightTone'], ['Тени', sign(v.shadowTone), 'shadowTone'],
    ['Резкость', sign(v.sharpness), 'sharpness'], ['Шумоподав.', sign(v.noiseReduction), 'noiseReduction'],
    ['Чёткость', sign(v.clarity), 'clarity'], ['Зерно', GRAIN_OPTS.find(o => o[0] === v.grainEffect)?.[1] ?? '—', 'grainEffect'],
    ['Color Chrome', EFF_OPTS[v.colorChrome]?.[1] ?? '—', 'colorChrome'], ['FX Blue', EFF_OPTS[v.colorChromeFxBlue]?.[1] ?? '—', 'colorChromeFxBlue'],
  ]
  return `<div class="phrows">${rows.map(([l, t, k]) => {
    const miss = found && !found.has(k)
    return `<div${miss ? ' class="miss"' : ''}><span>${esc(l)}</span><span>${miss ? 'нет в файле' : esc(t)}</span></div>`
  }).join('')}</div>`
}
const phActions = (name: string, slot: number, primary: string) => `<div class="fl" style="margin-top:10px">Название<input id="phName" maxlength="25" value="${esc(cleanName(name) || 'ИЗ ФОТО')}"></div>
  <div class="phact"><button class="p" id="phSave">${esc(primary)}</button>${slotSel('phSlot', slot)}<button class="rec" id="phWrite">Записать</button></div>`

async function phAddPreset(values: PresetUIValues, note: string, photo?: Blob): Promise<Preset> {
  const p: Preset = { id: uid(), name: cleanName($<HTMLInputElement>('phName').value.toUpperCase()) || 'ИЗ ФОТО', slot: Number($<HTMLSelectElement>('phSlot').value), note, values: { ...values } }
  lib.push(p); selId = p.id; saveLib(); renderList(); renderEditor()
  if (photo) await setOwn(p.id, photo).catch(() => {})
  return p
}
async function phFinish(p: Preset, write: boolean) {
  if (write) {
    if (!cam.connected) { info('Камера не подключена', `<p>Пресет «${esc(p.name)}» добавлен в «Мои». Подключите камеру и нажмите «Записать в камеру».</p>`); return }
    $<HTMLSelectElement>('wSlot').value = String(p.slot); $('btnWrite').click()
  } else info('Пресет добавлен', `<p>«${esc(p.name)}» добавлен в «Мои» на C${p.slot}.</p>`)
}

function phPick(): Promise<File | null> {
  const inp = $<HTMLInputElement>('phFile')
  inp.value = ''
  return new Promise(res => { inp.onchange = () => res(inp.files?.[0] ?? null); inp.click() })
}
async function phLoad(f: File): Promise<{ img: ImageData; buf: ArrayBuffer }> {
  const buf = await f.arrayBuffer()
  const bm = await createImageBitmap(new Blob([buf], { type: f.type || 'image/jpeg' }))
  return { img: fitData(bm, bm.width, bm.height), buf }
}
function sameSize(img: ImageData, w: number, h: number): ImageData {
  if (img.width === w && img.height === h) return img
  const t = document.createElement('canvas'); t.width = img.width; t.height = img.height; t.getContext('2d')!.putImageData(img, 0, 0)
  const c = document.createElement('canvas'); c.width = w; c.height = h
  const x = c.getContext('2d')!; x.drawImage(t, 0, 0, w, h); return x.getImageData(0, 0, w, h)
}
function phSetView(v: PhotoView) { ph.view = v; if (presSrc === 'photo') { photoView = v; if (v) renderPreview(); else { renderPreview(); void loadPreviewSource() } } }

function phRender() {
  document.querySelectorAll<HTMLElement>('#phSeg [data-ph]').forEach(b => b.classList.toggle('on', b.dataset.ph === ph.mode))
  const body = $('phBody')
  if (ph.mode === 'exif') {
    const e = ph.exif
    body.innerHTML = e
      ? `<div class="row" style="margin-top:4px;align-items:center"><span class="phchip">Прочитано из EXIF</span><span class="mute" style="font-size:12px;flex:1">${esc(e.info)}</span><button id="phOpen">Другой файл</button></div>
         ${recipeRows(e.values, e.found)}
         <p class="mute" style="font-size:12px;margin:4px 0 0">Приоритет ДД и экспозиция в рецепт не входят — проверьте их в камере.</p>
         ${phActions(e.name, 7, 'В «Мои»')}`
      : `<p class="mute" style="font-size:13px">Выберите JPEG, снятый любой камерой Fujifilm — свой или найденный в сети. MyFuji прочитает из файла настройки, с которыми он снят, и сделает из них пресет. Отредактированные и пересохранённые файлы часто теряют эти данные.</p>
         <div class="row"><button class="p" id="phOpen">Выбрать JPEG</button></div>`
  } else if (ph.mode === 'match') {
    const m = ph.match
    if (!m) {
      body.innerHTML = `<p class="mute" style="font-size:13px">Выберите любое фото, которое нравится, — MyFuji подберёт ближайший рецепт Fujifilm и покажет сходство. Это оценка вида, а не исходные настройки.</p>
        <div class="row"><button class="p" id="phOpen">Выбрать фото</button></div>`
    } else {
      const o = m.res.options[m.pick]
      body.innerHTML = `<div class="row" style="margin-top:4px;align-items:center"><span class="phchip est">${m.res.paired ? 'По паре снимков' : 'Оценка по одному фото'}</span><span class="mute" style="font-size:12px;flex:1">${esc(m.name)}</span><button id="phOpen">Другое фото</button></div>
        <div class="phscore"><div><b>${o.score}%</b><div class="mute" style="font-size:12px">сходство</div></div><div class="phpal">${m.res.stats.palette.map(c => `<span style="background:${c}"></span>`).join('')}</div></div>
        ${recipeRows(o.values)}
        <div class="phopts">${m.res.options.map((x, i) => `<button data-opt="${i}" class="${i === m.pick ? 'on' : ''}">${esc(simShort(x.values.filmSimulation))} ${x.score}%</button>`).join('')}</div>
        <div class="row"><button id="phNeutral">${m.neutral ? 'Заменить нейтральный кадр' : '+ Нейтральная версия того же кадра'}</button></div>
        <p class="mute" style="font-size:12px;margin:4px 0 0">Нейтральная версия — тот же кадр без обработки (например, Provia из того же RAW). С ней подбор точнее.</p>
        ${phActions(m.name.replace(/\.[^.]+$/, '').toUpperCase(), 7, 'В «Мои»')}`
    }
  } else {
    const p = lib.find(x => x.id === selId)
    const r = ph.refine
    const head = `<p class="mute" style="font-size:13px;margin:0 0 8px">Пресет: <b style="color:var(--ink)">${esc(p ? `${p.name} · C${p.slot}` : '—')}</b>. Эталон — фото этого пресета. Тестовый кадр — JPEG, снятый с ним (например, из «Импорт»).</p>`
    if (!r) body.innerHTML = head + `<div class="row"><button class="p" id="phOpen">Выбрать тестовый кадр</button></div>`
    else body.innerHTML = head + `<div class="row" style="align-items:center"><span class="mute" style="font-size:12px;flex:1">${esc(r.testName)}</span><button id="phOpen">Другой кадр</button></div>
      <div class="phdiff">${r.diffs.map(d => `<span>${esc(d.label)}</span><i><b style="left:${d.value < 0 ? 50 + d.value * 50 : 50}%;width:${Math.max(3, Math.abs(d.value) * 50)}%"></b></i><span>${esc(d.note)}</span>`).join('')}</div>
      ${r.sug.length ? `<div class="mute" style="font-size:12px">Предлагаю изменить</div><div class="phsug">${r.sug.map((x, i) => `<label class="${x.strong ? '' : 'weak'}"><input type="checkbox" data-sug="${i}"${r.on.has(i) ? ' checked' : ''}>${esc(x.label)}: ${sign(x.from)} → <b>${sign(x.to)}</b>${x.strong ? '' : ' (слабый признак)'}</label>`).join('')}</div>`
        : '<p style="font-size:13px">Заметных отличий нет — рецепт совпадает с эталоном.</p>'}
      <p class="mute" style="font-size:12px">Сравнивайте одну сцену при похожем свете — иначе разницу даёт освещение, а не рецепт.</p>
      ${ph.history.length ? `<div class="mute" style="font-size:12px">История<br>${ph.history.map(esc).join('<br>')}</div>` : ''}
      <div class="phact"><button class="p" id="phApply"${r.sug.length ? '' : ' disabled'}>Применить</button><button class="rec" id="phApplyWrite"${r.sug.length ? '' : ' disabled'}>И записать</button></div>`
  }
  phWire()
}

function phWire() {
  const on = (id: string, f: () => void) => { const el = document.getElementById(id); if (el) el.onclick = f }
  on('phOpen', () => { void phOpen() })
  if (ph.mode === 'exif' && ph.exif) {
    const e = ph.exif
    on('phSave', async () => phFinish(await phAddPreset(e.values, `Из EXIF ${e.name}`), false))
    on('phWrite', async () => phFinish(await phAddPreset(e.values, `Из EXIF ${e.name}`), true))
  }
  if (ph.mode === 'match' && ph.match) {
    const m = ph.match
    document.querySelectorAll<HTMLButtonElement>('#phBody [data-opt]').forEach(b => { b.onclick = () => { m.pick = Number(b.dataset.opt); phMatchView(); phRender() } })
    on('phNeutral', () => { void phNeutral() })
    const v = () => m.res.options[m.pick]
    on('phSave', async () => phFinish(await phAddPreset(v().values, `Подбор по фото ${m.name}, ~${v().score}%`, m.blob), false))
    on('phWrite', async () => phFinish(await phAddPreset(v().values, `Подбор по фото ${m.name}, ~${v().score}%`, m.blob), true))
  }
  if (ph.mode === 'refine' && ph.refine) {
    const r = ph.refine
    document.querySelectorAll<HTMLInputElement>('#phBody [data-sug]').forEach(c => { c.onchange = () => { const i = Number(c.dataset.sug); c.checked ? r.on.add(i) : r.on.delete(i) } })
    const apply = (write: boolean) => {
      const p = lib.find(x => x.id === selId); if (!p) return
      const ch = r.sug.filter((_, i) => r.on.has(i))
      if (!ch.length) return
      for (const x of ch) (p.values[x.key] as number) = x.to
      ph.history.push(`${ph.history.length + 1} · ${r.testName}: ${ch.map(x => `${x.label} ${sign(x.from)}→${sign(x.to)}`).join(', ')}`)
      saveLib(); renderList(); renderEditor()
      ph.refine = null; phSetView(null); phRender()
      if (write) void phFinish(p, true)
      else info('Пресет обновлён', `<p>«${esc(p.name)}» изменён. Снимите новый тестовый кадр и сверьте ещё раз.</p>`)
    }
    on('phApply', () => apply(false)); on('phApplyWrite', () => apply(true))
  }
}

function phMatchView() {
  const m = ph.match; if (!m) return
  const base = m.neutral ? sameSize(m.neutral, m.ref.width, m.ref.height) : neutralProxy(m.ref, describe(small(m.ref)))
  phSetView({ before: m.ref, after: simulate(base, m.res.options[m.pick].values), l: 'Образец', r: 'Рецепт · прибл.' })
}

async function phOpen() {
  const f = await phPick(); if (!f) return
  try {
    if (ph.mode === 'exif') {
      const { img, buf } = await phLoad(f)
      const r = readFujiRecipe(buf)
      if (!r) { info('Нет данных Fujifilm', '<p>В этом файле нет настроек Fujifilm: снимок сделан другой камерой или данные удалены при редактировании. Попробуйте «Подбор» — он оценит рецепт по виду фото.</p>'); return }
      const i = r.info
      const info2 = [i.model, i.lens, i.fnumber ? `f/${+i.fnumber.toFixed(1)}` : '', i.exposure ? (i.exposure < 1 ? `1/${Math.round(1 / i.exposure)}` : `${i.exposure}s`) : '', i.iso ? `ISO ${i.iso}` : ''].filter(Boolean).join(' · ')
      ph.exif = { name: f.name.replace(/\.[^.]+$/, '').toUpperCase(), values: r.values, found: new Set(r.found), info: info2, img }
      phSetView({ before: img, after: img, l: '', r: f.name })
    } else if (ph.mode === 'match') {
      const { img } = await phLoad(f)
      setBusy(true, 'Подбираю рецепт…'); await new Promise(r => setTimeout(r, 30))
      const res = matchPhoto(img)
      setBusy(false)
      ph.match = { name: f.name, ref: img, blob: f, neutral: null, res, pick: 0 }
      phMatchView()
    } else {
      const p = lib.find(x => x.id === selId)
      if (!p) return
      const { img } = await phLoad(f)
      const ref = (await getRef(p.id)).blob
      let refImg: ImageData
      if (ref) { const bm = await createImageBitmap(ref); refImg = fitData(bm, bm.width, bm.height) }
      else { refData ??= drawReference(); refImg = refData }
      const test = sameSize(img, refImg.width, refImg.height)
      const r = refine(refImg, test, p.values)
      ph.refine = { test, testName: f.name, ref: refImg, diffs: r.diffs, sug: r.suggest, on: new Set(r.suggest.map((x, i) => x.strong ? i : -1).filter(i => i >= 0)) }
      phSetView({ before: refImg, after: test, l: 'Эталон', r: 'Тест · ' + f.name })
    }
  } catch (e) {
    setBusy(false)
    info('Не удалось открыть файл', `<p>${esc(String((e as Error).message ?? e))}</p>`)
  }
  phRender()
}

async function phNeutral() {
  const m = ph.match; if (!m) return
  const f = await phPick(); if (!f) return
  const { img } = await phLoad(f)
  const ar = (a: ImageData) => a.width / a.height
  if (Math.abs(ar(img) - ar(m.ref)) > 0.03) { info('Другой кадр', '<p>Нейтральная версия должна быть тем же кадром, без кадрирования. Пропорции не совпадают.</p>'); return }
  setBusy(true, 'Подбираю рецепт по паре снимков…'); await new Promise(r => setTimeout(r, 30))
  m.neutral = img; m.res = matchPhoto(m.ref, img); m.pick = 0
  setBusy(false); phMatchView(); phRender()
}

$('phSeg').addEventListener('click', e => {
  const b = (e.target as HTMLElement).closest<HTMLElement>('[data-ph]'); if (!b) return
  ph.mode = b.dataset.ph as PhMode
  const v = ph.mode === 'exif' && ph.exif ? { before: ph.exif.img, after: ph.exif.img, l: '', r: ph.exif.name }
    : ph.mode === 'match' && ph.match ? null : ph.mode === 'refine' && ph.refine ? { before: ph.refine.ref, after: ph.refine.test, l: 'Эталон', r: 'Тест · ' + ph.refine.testName } : null
  if (ph.mode === 'match' && ph.match) phMatchView(); else phSetView(v)
  phRender()
})

if (importSupported()) { $('tabImport').classList.remove('hid'); importer = initImporter({ $, cam, log }) }
log('Приложение готово. WebUSB: ' + (USBTransport.isSupported() ? 'доступен' : 'недоступен'))

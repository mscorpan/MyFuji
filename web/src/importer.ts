// Tab «Импорт»: browse the pictures on the connected camera, pick which JPEGs to copy
// into a chosen folder, or let new shots copy themselves (Авто).
// The connection itself is made only by the «Подключить» button in the header.

import type { FujiCamera } from './ptp/session.ts'
import { folderApi } from './folder.ts'

type Ui = {
  $: (id: string) => HTMLElement
  cam: FujiCamera
  log: (m: string) => void
}

const K_DONE = 'myfuji:importDone'
const K_AUTO = 'myfuji:importAuto'
const PAGE = 48

interface Tile { h: number; name: string; date: string; key: string; done: boolean; el: HTMLButtonElement }

export function importSupported(): boolean { return !!folderApi() }

export function initImporter(ui: Ui): { refresh: () => void } {
  const { $, cam, log } = ui
  const fs = folderApi()!
  let done = new Set<string>()
  try { done = new Set(JSON.parse(localStorage.getItem(K_DONE) || '[]')) } catch { /* empty */ }
  const saveDone = () => { try { localStorage.setItem(K_DONE, JSON.stringify([...done].slice(-20000))) } catch { /* full */ } }

  let handles: number[] = []
  let shown = 0
  let tiles: Tile[] = []
  const sel = new Set<number>()
  let inFolder = new Set<string>()
  let busy = false, gen = 0, autoTimer = 0
  let folderName = ''

  const grid = $('imGrid')
  const status = (t: string) => { $('imStatus').textContent = t }
  const bar = (f: number | null) => { const b = $('imBar') as HTMLProgressElement; b.classList.toggle('hid', f === null); if (f !== null) b.value = f }
  const auto = $('imAuto') as HTMLInputElement
  auto.checked = localStorage.getItem(K_AUTO) === '1'

  const updGo = () => {
    const go = $('imGo') as HTMLButtonElement
    go.textContent = sel.size ? `Импорт (${sel.size})` : 'Импорт'
    go.disabled = busy || !sel.size
  }
  const showFolder = async () => {
    folderName = await fs.name()
    $('imFolder').textContent = folderName || 'выбрать…'
    updGo()
  }
  const isDone = (t: { name: string; key: string }) => done.has(t.key) || inFolder.has(t.name)
  function paint(t: Tile) {
    t.el.classList.toggle('sel', sel.has(t.h))
    t.el.classList.toggle('done', t.done)
  }
  function markDone() { for (const t of tiles) { t.done = isDone(t); paint(t) } }

  $('imPick').onclick = async () => { if (busy) return; await fs.pick(); await showFolder(); inFolder = new Set(await fs.list()); markDone() }

  /** Loads info and thumbnails for the next page of pictures (JPEG only). */
  async function loadMore(): Promise<void> {
    const my = gen
    const end = Math.min(handles.length, shown + PAGE)
    $('imMore').classList.add('hid')
    for (let i = shown; i < end; i++) {
      if (my !== gen) return
      const h = handles[i]
      const oi = await cam.objInfo(h).catch(() => null)
      if (my !== gen) return
      if (!oi || !oi.jpeg) continue
      const el = document.createElement('button')
      el.className = 't'
      const label = document.createElement('b'); label.textContent = oi.name.replace(/\.[^.]+$/, '')
      el.append(document.createElement('i'), label)
      const t: Tile = { h, name: oi.name, date: oi.date, key: oi.name + '|' + oi.date, done: false, el }
      t.done = isDone(t)
      el.onclick = () => { if (sel.has(h)) sel.delete(h); else sel.add(h); paint(t); updGo() }
      tiles.push(t); paint(t); grid.appendChild(el)
      if (oi.thumb) {
        const th = await cam.thumb(h).catch(() => null)
        if (th && my === gen) {
          const img = document.createElement('img')
          img.src = URL.createObjectURL(new Blob([th as BlobPart], { type: 'image/jpeg' }))
          el.prepend(img)
        }
      }
    }
    shown = end
    $('imMore').classList.toggle('hid', shown >= handles.length)
    status(`${tiles.length} JPEG · новых: ${tiles.filter(t => !t.done).length}`)
  }

  async function load(): Promise<void> {
    gen++; sel.clear(); tiles = []; shown = 0; grid.innerHTML = ''; updGo()
    status('Читаю карту…')
    inFolder = new Set(await fs.list().catch(() => [] as string[]))
    handles = await cam.listObjects().catch(() => [] as number[])
    if (!handles.length) { status('Нет снимков, доступных по этому подключению.'); return }
    await loadMore()
  }

  async function copy(t: { h: number; name: string; key: string }): Promise<boolean> {
    const tok = await fs.begin(t.name, 'image/jpeg')
    if (!tok) { status('Не удалось создать файл в папке.'); return false }
    let wrote = true
    const ok = await cam.fetchObject(t.h, async (part, got, total) => { if (!await fs.append(tok, part)) wrote = false; bar(got / total) })
    const closed = await fs.end(tok)
    bar(null)
    if (ok && wrote && closed) { done.add(t.key); inFolder.add(t.name); saveDone(); log('Импорт: ' + t.name); return true }
    log('Импорт: не удалось скачать ' + t.name)
    return false
  }

  $('imGo').onclick = async () => {
    if (busy || !sel.size) return
    if (!folderName) { await fs.pick(); await showFolder(); if (!folderName) return }
    busy = true; updGo()
    const list = tiles.filter(t => sel.has(t.h))
    let n = 0
    for (const t of list) {
      status(`Копирую ${t.name} (${n + 1} из ${list.length})…`)
      if (await copy(t)) { n++; t.done = true; sel.delete(t.h); paint(t) }
    }
    busy = false; updGo()
    status(`Скопировано: ${n} из ${list.length}.`)
  }

  for (const b of document.querySelectorAll<HTMLButtonElement>('.imsel button')) {
    b.onclick = () => {
      const m = b.dataset.sel
      sel.clear()
      if (m === 'all') tiles.forEach(t => sel.add(t.h))
      if (m === 'new') tiles.filter(t => !t.done).forEach(t => sel.add(t.h))
      tiles.forEach(paint); updGo()
    }
  }
  $('imMore').onclick = () => { void loadMore() }

  /** Авто: watch for new pictures and copy each new JPEG as soon as it appears. */
  async function autoTick(): Promise<void> {
    if (!auto.checked || !cam.connected || busy || !folderName) return
    const hs = await cam.listObjects().catch(() => null)
    if (!hs) return
    const known = new Set(handles)
    const fresh = hs.filter(h => !known.has(h))
    if (!fresh.length) return
    busy = true; updGo()
    for (const h of fresh.reverse()) {
      const oi = await cam.objInfo(h).catch(() => null)
      if (!oi || !oi.jpeg) continue
      const t = { h, name: oi.name, key: oi.name + '|' + oi.date }
      if (isDone(t)) continue
      status(`Новый снимок: ${oi.name}…`)
      await copy(t)
    }
    busy = false
    await load()
  }
  const setAuto = async () => {
    localStorage.setItem(K_AUTO, auto.checked ? '1' : '0')
    clearInterval(autoTimer)
    if (auto.checked && !folderName) { await fs.pick(); await showFolder(); if (!folderName) { auto.checked = false; return } }
    if (auto.checked && cam.connected) autoTimer = window.setInterval(() => { void autoTick() }, 3000)
  }
  auto.onchange = () => { void setAuto() }

  void showFolder()

  function refresh(): void {
    const on = cam.connected
    $('imOff').classList.toggle('hid', on)
    $('imOn').classList.toggle('hid', !on)
    if (on) { void load(); void setAuto() }
    else { gen++; clearInterval(autoTimer); grid.innerHTML = ''; tiles = []; sel.clear(); handles = [] }
  }
  refresh()
  return { refresh }
}

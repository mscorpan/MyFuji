// Tab «Импорт»: downloads JPEGs from the camera over Wi-Fi into a folder the user chose.
// Works in the MyFuji Android app and the Windows app (both have sockets and file access).

import { FujiCamera } from './ptp/session.ts'
import { netApi } from './net.ts'
import { folderApi } from './folder.ts'

type Ui = {
  $: (id: string) => HTMLElement
  esc: (s: string) => string
  info: (t: string, h: string) => Promise<string>
  modal: (t: string, h: string, b: { label: string; primary?: boolean; value: string }[]) => Promise<string>
  log: (m: string) => void
}

const K_DONE = 'myfuji:importDone'
const K_HOST = 'myfuji:importHost'
const K_WATCH = 'myfuji:importWatch'

export function importSupported(): boolean { return !!netApi() && !!folderApi() }

export function initImporter(ui: Ui): void {
  const { $, esc, info, modal, log } = ui
  const fs = folderApi()!
  const imp = new FujiCamera(log)
  let running = false, stopReq = false
  let done = new Set<string>()
  try { done = new Set(JSON.parse(localStorage.getItem(K_DONE) || '[]')) } catch { /* empty */ }
  const saveDone = () => { try { localStorage.setItem(K_DONE, JSON.stringify([...done].slice(-20000))) } catch { /* full */ } }

  const status = (t: string) => { $('imStatus').textContent = t }
  const bar = (frac: number | null) => {
    const b = $('imBar') as HTMLProgressElement
    b.classList.toggle('hid', frac === null); if (frac !== null) b.value = frac
  }
  const watchBox = $('imWatch') as HTMLInputElement
  watchBox.checked = localStorage.getItem(K_WATCH) !== '0'
  watchBox.onchange = () => localStorage.setItem(K_WATCH, watchBox.checked ? '1' : '0')
  ;($('imHost') as HTMLInputElement).value = localStorage.getItem(K_HOST) || '192.168.0.1'
  const modeSel = $('imMode') as HTMLSelectElement
  modeSel.value = localStorage.getItem('myfuji:importMode') || (netApi()!.invite ? 'ap' : 'direct')
  if (!netApi()!.invite) modeSel.querySelector('option[value=ap]')?.remove()
  const showMode = () => { $('imHostBox').classList.toggle('hid', modeSel.value === 'ap'); localStorage.setItem('myfuji:importMode', modeSel.value) }
  modeSel.onchange = showMode; showMode()

  const showFolder = async () => {
    const n = await fs.name()
    $('imFolder').textContent = n || 'не выбрана'
    $('imGo').toggleAttribute('disabled', !n && !running)
  }
  $('imPick').onclick = async () => { await fs.pick(); await showFolder() }
  void showFolder()

  const setRunning = (r: boolean) => {
    running = r
    $('imGo').textContent = r ? 'Остановить' : 'Подключиться и скачать'
    $('imGo').classList.toggle('rec', !r)
    $('imPick').toggleAttribute('disabled', r)
    ;($('imHost') as HTMLInputElement).disabled = r
    modeSel.disabled = r
  }

  async function download(h: number, name: string, inFolder: Set<string>): Promise<boolean> {
    const tok = await fs.begin(name, 'image/jpeg')
    if (!tok) throw new Error('не удалось создать файл в папке')
    let wrote = true
    const ok = await imp.importGet(h, async (part, got, total) => {
      if (!await fs.append(tok, part)) wrote = false
      bar(got / total)
    })
    const closed = await fs.end(tok)
    if (ok && wrote && closed) { inFolder.add(name); return true }
    return false
  }

  /**
   * Walks the card from the newest picture down and downloads every JPEG not taken yet.
   * Stops after a long run of pictures already downloaded (the older part is done).
   */
  async function pass(total: number, inFolder: Set<string>): Promise<number> {
    let got = 0, seenRun = 0
    for (let h = total; h >= 1 && !stopReq; h--) {
      const oi = await imp.importInfo(h)
      if (!oi) continue
      if (!oi.jpeg) continue
      const key = oi.name + '|' + oi.date
      if (done.has(key) || inFolder.has(oi.name)) { done.add(key); if (++seenRun >= 40) break; continue }
      seenRun = 0
      status(`Скачиваю ${oi.name}…`)
      if (await download(h, oi.name, inFolder)) { done.add(key); saveDone(); got++; log('Импорт: ' + oi.name) }
      else log('Импорт: не удалось скачать ' + oi.name)
      bar(null)
    }
    saveDone()
    return got
  }

  async function markAll(total: number, inFolder: Set<string>): Promise<void> {
    for (let h = total; h >= 1 && !stopReq; h--) {
      const oi = await imp.importInfo(h)
      if (oi) { done.add(oi.name + '|' + oi.date); inFolder.add(oi.name) }
      if (h % 20 === 0) { status(`Отмечаю снимки на карте: ${total - h} из ${total}`); bar((total - h) / total) }
    }
    bar(null); saveDone()
  }

  /** Hotspot / access point: wait for the camera, then copy every new JPEG it reports. */
  async function runAp(): Promise<void> {
    const net = netApi()!
    stopReq = false; setRunning(true)
    status('Жду камеру… На камере выберите профиль «съёмка с привязкой» с точкой доступа телефона.')
    try {
      const inv = await net.invite!(120_000).catch(e => ({ error: String((e as Error).message ?? e) })) as { ip: string; port: number; name: string; raw?: string } | { error: string }
      if (stopReq) return
      if ('error' in inv) { status('Камера не ответила: ' + inv.error); return }
      log(`Импорт: камера ${inv.name} ${inv.ip}:${inv.port}`); if (inv.raw) log('Импорт invite: ' + inv.raw.replace(/\r?\n/g, ' | '))
      status(`Камера найдена (${inv.ip}), подключаюсь…`)
      const r = await imp.connectWifiTether(net, inv.ip, inv.port || 55740)
      if (!r.ok) { status(`[${window.MyFujiApp?.version?.() ?? ''}] Не удалось подключиться: ` + r.error + (inv.raw ? ' · Камера сообщила: ' + inv.raw.replace(/\0/g, '').replace(/\r?\n/g, ' | ') : '')); return }
      const inFolder = new Set(await fs.list())
      const seen = new Set<number>(await imp.tetherHandles())
      let got = 0
      status(`Подключено: ${imp.modelName}. Снимайте — новые JPEG сразу попадут в папку.`)
      while (!stopReq) {
        const hs = await imp.tetherHandles()
        for (const h of hs) {
          if (seen.has(h) || stopReq) continue
          seen.add(h)
          let tok = ''
          const res = await imp.tetherFetch(h, async name => {
            if (inFolder.has(name)) return false
            status(`Скачиваю ${name}…`)
            tok = await fs.begin(name, 'image/jpeg'); return !!tok
          }, async (part, d, t) => { await fs.append(tok, part); bar(d / t) })
          bar(null)
          if (tok) { const closed = await fs.end(tok); if (res?.ok && closed) { got++; inFolder.add(res.name); log('Импорт: ' + res.name) } }
          status(`На связи с камерой. Скачано за сеанс: ${got}.`)
        }
        await new Promise(r => setTimeout(r, 1500))
      }
    } catch (e) {
      log('Импорт: ' + String((e as Error).message ?? e))
      status('Связь с камерой прервалась: ' + String((e as Error).message ?? e))
    } finally {
      bar(null)
      await imp.disconnect().catch(() => {})
      setRunning(false)
    }
  }

  async function run(): Promise<void> {
    const host = ($('imHost') as HTMLInputElement).value.trim() || '192.168.0.1'
    localStorage.setItem(K_HOST, host)
    stopReq = false; setRunning(true)
    status('Подключение… Если камера спросит — подтвердите на ней.')
    try {
      const r = await imp.connectWifiImport(netApi()!, host, () => status('Подтвердите подключение на экране камеры…'))
      if (!r.ok) {
        await info('Не удалось подключиться', `<p>${esc(r.error)}</p><p class="mute">Телефон должен быть подключён к Wi-Fi камеры (сеть FUJIFILM-X-H2-…), камера — в режиме беспроводной связи со смартфоном. Адрес камеры: ${esc(host)}.</p>`)
        return
      }
      const inFolder = new Set(await fs.list())
      let total = await imp.importTotal()
      status(`Подключено: ${imp.modelName}. Снимков на карте: ${total}.`)
      if (!done.size && total > 0) {
        const how = await modal('Первый импорт', `<p>На карте ${total} снимков. Что скачать?</p><p class="mute">Дальше приложение будет скачивать только новые снимки.</p>`,
          [{ label: 'Отмена', value: '' }, { label: 'Только новые', value: 'new' }, { label: 'Все JPEG', primary: true, value: 'all' }])
        if (!how) return
        if (how === 'new') await markAll(total, inFolder)
      }
      let got = await pass(total, inFolder)
      status(got ? `Скачано новых снимков: ${got}.` : 'Новых снимков нет.')
      while (watchBox.checked && !stopReq) {
        await new Promise(r => setTimeout(r, 4000))
        if (stopReq) break
        const t = await imp.importTotal()
        if (t > total || t < total) {
          total = t
          const n = await pass(total, inFolder)
          got += n
        }
        status(`Слежу за новыми снимками. Скачано за сеанс: ${got}.`)
      }
    } catch (e) {
      log('Импорт: ' + String((e as Error).message ?? e))
      status('Связь с камерой прервалась: ' + String((e as Error).message ?? e))
    } finally {
      bar(null)
      await imp.disconnect().catch(() => {})
      setRunning(false)
      if (!stopReq && $('imStatus').textContent?.startsWith('Слежу')) status('Отключено.')
    }
  }

  $('imGo').onclick = () => {
    if (running) { stopReq = true; status('Останавливаю…'); void netApi()!.inviteCancel?.().catch(() => {}); return }
    void (modeSel.value === 'ap' ? runAp() : run())
  }
  $('imReset').onclick = async () => {
    const ok = await modal('Сбросить список скачанного', '<p>Приложение забудет, какие снимки уже скачаны. Файлы в папке не удаляются: снимки с теми же именами всё равно будут пропущены.</p>',
      [{ label: 'Отмена', value: '' }, { label: 'Сбросить', primary: true, value: 'y' }])
    if (ok) { done.clear(); saveDone(); status('Список скачанного очищен.') }
  }
}

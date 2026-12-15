// LUT library: many .cube files kept on this device, grouped by the folders they came from.
// LUTs are resampled to at most 33³ and stored as Uint16 so a large library stays small.
import { unzipSync } from 'fflate'
import { parseCube, type Lut } from './lut.ts'

export interface LutMeta { id: string; name: string; cat: string; size: number; added: number }
interface LutData { size: number; min: number[]; max: number[]; d: Uint16Array }

const DB = 'myfuji-luts'
let dbp: Promise<IDBDatabase> | null = null
function db(): Promise<IDBDatabase> {
  dbp ??= new Promise((res, rej) => {
    const r = indexedDB.open(DB, 1)
    r.onupgradeneeded = () => { r.result.createObjectStore('meta', { keyPath: 'id' }); r.result.createObjectStore('data') }
    r.onsuccess = () => res(r.result)
    r.onerror = () => rej(r.error)
  })
  return dbp
}
function req<T>(q: IDBRequest<T>): Promise<T> {
  return new Promise((res, rej) => { q.onsuccess = () => res(q.result); q.onerror = () => rej(q.error) })
}

export async function listLuts(): Promise<LutMeta[]> {
  const d = await db()
  const all = await req(d.transaction('meta').objectStore('meta').getAll()) as LutMeta[]
  return all.sort((a, b) => a.cat.localeCompare(b.cat) || a.name.localeCompare(b.name))
}

const cache = new Map<string, Lut>()
export async function getLut(id: string): Promise<Lut | null> {
  const hit = cache.get(id); if (hit) return hit
  const d = await db()
  const x = await req(d.transaction('data').objectStore('data').get(id)) as LutData | undefined
  if (!x) return null
  const f = new Float32Array(x.d.length)
  for (let i = 0; i < f.length; i++) f[i] = x.d[i] / 65535
  const lut: Lut = { size: x.size, data: f, min: x.min, max: x.max, title: '' }
  if (cache.size > 40) cache.delete(cache.keys().next().value!)
  cache.set(id, lut)
  return lut
}

export async function deleteLuts(ids: string[]) {
  const d = await db()
  const t = d.transaction(['meta', 'data'], 'readwrite')
  for (const id of ids) { t.objectStore('meta').delete(id); t.objectStore('data').delete(id); cache.delete(id) }
  await new Promise<void>((res, rej) => { t.oncomplete = () => res(); t.onerror = () => rej(t.error) })
}

/** Resample to at most 33 points per axis (trilinear), values packed to Uint16. */
function pack(l: Lut): LutData {
  const N = l.size, M = Math.min(N, 33)
  const out = new Uint16Array(M * M * M * 3)
  const at = (r: number, g: number, b: number, k: number) => l.data[((b * N + g) * N + r) * 3 + k]
  for (let b = 0; b < M; b++) for (let g = 0; g < M; g++) for (let r = 0; r < M; r++) {
    const x = r * (N - 1) / (M - 1), y = g * (N - 1) / (M - 1), z = b * (N - 1) / (M - 1)
    const x0 = Math.floor(x), y0 = Math.floor(y), z0 = Math.floor(z)
    const x1 = Math.min(N - 1, x0 + 1), y1 = Math.min(N - 1, y0 + 1), z1 = Math.min(N - 1, z0 + 1)
    const fx = x - x0, fy = y - y0, fz = z - z0
    for (let k = 0; k < 3; k++) {
      const c00 = at(x0, y0, z0, k) * (1 - fx) + at(x1, y0, z0, k) * fx
      const c10 = at(x0, y1, z0, k) * (1 - fx) + at(x1, y1, z0, k) * fx
      const c01 = at(x0, y0, z1, k) * (1 - fx) + at(x1, y0, z1, k) * fx
      const c11 = at(x0, y1, z1, k) * (1 - fx) + at(x1, y1, z1, k) * fx
      const v = (c00 * (1 - fy) + c10 * fy) * (1 - fz) + (c01 * (1 - fy) + c11 * fy) * fz
      out[((b * M + g) * M + r) * 3 + k] = Math.round(Math.max(0, Math.min(1, v)) * 65535)
    }
  }
  return { size: M, min: l.min, max: l.max, d: out }
}

export interface ImportResult { added: number; failed: string[] }

/** One item to import: its path inside the chosen folder or ZIP decides the category. */
interface Item { path: string; text: () => Promise<string> }

function splitPath(path: string): { cat: string; name: string } {
  const parts = path.replace(/\\/g, '/').split('/').filter(Boolean)
  const file = parts.pop() ?? path
  return { cat: parts.join(' / ') || 'Без категории', name: file.replace(/\.cube$/i, '') }
}

async function importItems(items: Item[], progress: (done: number, total: number) => void): Promise<ImportResult> {
  const d = await db()
  const existing = new Set((await listLuts()).map(m => m.cat + '|' + m.name))
  const res: ImportResult = { added: 0, failed: [] }
  let done = 0
  for (const it of items) {
    const { cat, name } = splitPath(it.path)
    done++
    if (existing.has(cat + '|' + name)) { progress(done, items.length); continue }
    try {
      const lut = parseCube(await it.text())
      const packed = pack(lut)
      const id = 'L' + Date.now().toString(36) + Math.random().toString(36).slice(2, 7)
      const meta: LutMeta = { id, name, cat, size: lut.size, added: Date.now() }
      const t = d.transaction(['meta', 'data'], 'readwrite')
      t.objectStore('meta').put(meta); t.objectStore('data').put(packed, id)
      await new Promise<void>((ok, bad) => { t.oncomplete = () => ok(); t.onerror = () => bad(t.error) })
      existing.add(cat + '|' + name); res.added++
    } catch (e) { res.failed.push(`${it.path}: ${(e as Error).message ?? e}`) }
    if (done % 5 === 0 || done === items.length) { progress(done, items.length); await new Promise(r => setTimeout(r, 0)) }
  }
  return res
}

/** Files from a folder picker (webkitRelativePath), a multi-select, or ZIP archives. */
export async function importFiles(files: File[], progress: (done: number, total: number) => void): Promise<ImportResult> {
  const items: Item[] = []
  for (const f of files) {
    const rel = (f as File & { webkitRelativePath?: string }).webkitRelativePath || f.name
    if (/\.zip$/i.test(f.name)) {
      const z = unzipSync(new Uint8Array(await f.arrayBuffer()), { filter: e => /\.cube$/i.test(e.name) && !/(^|\/)__MACOSX\//.test(e.name) })
      const zipName = f.name.replace(/\.zip$/i, '')
      for (const [path, bytes] of Object.entries(z)) {
        const p = path.includes('/') ? path : zipName + '/' + path
        items.push({ path: p, text: async () => new TextDecoder().decode(bytes) })
      }
    } else if (/\.cube$/i.test(f.name)) {
      items.push({ path: rel, text: () => f.text() })
    }
  }
  // a folder picker includes the chosen folder itself as the first path part; keep it only if it is the only level
  const firsts = new Set(items.map(i => i.path.replace(/\\/g, '/').split('/')[0]))
  if (firsts.size === 1 && items.every(i => i.path.replace(/\\/g, '/').split('/').length > 2)) {
    for (const i of items) i.path = i.path.replace(/\\/g, '/').split('/').slice(1).join('/')
  }
  return importItems(items, progress)
}

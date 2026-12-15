// Reference photos: stored in the artifact's asset storage (synced between devices)
// when available, otherwise in this browser's IndexedDB.
import { getPhoto, setPhoto, delPhoto } from './idb.ts'

interface RefMap { global?: string; presets: Record<string, string> }
type Any = any // eslint-disable-line @typescript-eslint/no-explicit-any

let cloud: { assets: Any; db: Any } | null = null
let map: RefMap = { presets: {} }
const blobCache = new Map<string, Blob>()
let onChange: () => void = () => {}

export async function initPhotos(changed: () => void): Promise<boolean> {
  onChange = changed
  const c = (window as Any).claude
  if (!c?.use) return false
  try {
    const [assets, db] = await Promise.all([c.use('assets'), c.use('db')])
    if (!db) return false
    cloud = { assets, db }
    const doc = db.doc('refs/map')
    doc.onSnapshot((snap: Any) => {
      const d = snap.exists ? snap.data() : null
      map = { global: d?.global, presets: { ...(d?.presets ?? {}) } }
      onChange()
    }, () => {})
    return true
  } catch { return false }
}

export const isCloud = () => !!cloud
export const canUpload = () => !!cloud?.assets || !cloud

async function fetchAsset(id: string): Promise<Blob | undefined> {
  if (blobCache.has(id)) return blobCache.get(id)
  try { const r = await fetch('/_blob/' + id); if (!r.ok) return undefined; const b = await r.blob(); blobCache.set(id, b); return b } catch { return undefined }
}

async function saveMap(next: RefMap) {
  map = next
  const data: Any = { presets: next.presets }
  if (next.global) data.global = next.global
  await cloud!.db.doc('refs/map').set(data)
}

/** own: the preset's own photo; global: shared reference */
export async function getRef(presetId: string): Promise<{ blob?: Blob; own: boolean }> {
  if (cloud) {
    const own = map.presets[presetId]
    if (own) { const b = await fetchAsset(own); if (b) return { blob: b, own: true } }
    if (map.global) { const b = await fetchAsset(map.global); if (b) return { blob: b, own: false } }
    return { own: false }
  }
  const own = await getPhoto(presetId)
  if (own) return { blob: own, own: true }
  const g = await getPhoto('ref:global')
  return { blob: g, own: false }
}

export async function setOwn(presetId: string, blob: Blob) {
  if (cloud) {
    if (!cloud.assets) throw new Error('no-assets')
    const a = await cloud.assets.upload(blob)
    blobCache.set(a.id, blob)
    await saveMap({ ...map, presets: { ...map.presets, [presetId]: a.id } })
  } else await setPhoto(presetId, blob)
}

export async function makeGlobal(presetId: string) {
  if (cloud) {
    const id = map.presets[presetId]; if (!id) return
    const presets = { ...map.presets }; delete presets[presetId]
    await saveMap({ global: id, presets })
  } else {
    const b = await getPhoto(presetId); if (!b) return
    await setPhoto('ref:global', b); await delPhoto(presetId)
  }
}

export async function removeOwn(presetId: string) {
  if (cloud) {
    const presets = { ...map.presets }; delete presets[presetId]
    await saveMap({ ...map, presets })
  } else await delPhoto(presetId)
}

export async function copyOwn(fromId: string, toId: string) {
  if (cloud) { const id = map.presets[fromId]; if (id) await saveMap({ ...map, presets: { ...map.presets, [toId]: id } }) }
  else { const b = await getPhoto(fromId); if (b) await setPhoto(toId, b) }
}

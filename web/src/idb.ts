// Tiny IndexedDB key/value store for per-preset reference photos (Blob).
const DB = 'fujipreseturi', ST = 'photos'
let dbp: Promise<IDBDatabase> | null = null
function db(): Promise<IDBDatabase> {
  if (!dbp) dbp = new Promise((res, rej) => {
    try {
      const r = indexedDB.open(DB, 1)
      r.onupgradeneeded = () => r.result.createObjectStore(ST)
      r.onsuccess = () => res(r.result)
      r.onerror = () => rej(r.error)
    } catch (e) { rej(e) }
  })
  return dbp
}
async function tx<T>(mode: IDBTransactionMode, fn: (s: IDBObjectStore) => IDBRequest<T>): Promise<T | undefined> {
  try {
    const d = await db()
    return await new Promise<T>((res, rej) => { const q = fn(d.transaction(ST, mode).objectStore(ST)); q.onsuccess = () => res(q.result); q.onerror = () => rej(q.error) })
  } catch { return undefined }
}
export const getPhoto = (id: string) => tx<Blob>('readonly', s => s.get(id) as IDBRequest<Blob>)
export const setPhoto = (id: string, b: Blob) => tx('readwrite', s => s.put(b, id))
export const delPhoto = (id: string) => tx('readwrite', s => s.delete(id))

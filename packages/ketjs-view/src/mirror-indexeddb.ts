import type { MirrorKey, MirrorProjection, MirrorStorage } from './mirror.ts'

const storeName = 'projections'

/**
 * Use a dedicated database. Connections live for one operation so other tabs
 * can delete or upgrade the database between requests.
 * @experimental
 */
export function createIndexedDBStorage(options: {
  name: string
  indexedDB?: Pick<IDBFactory, 'open'>
}): MirrorStorage {
  const open = () =>
    new Promise<IDBDatabase>((resolve, reject) => {
      const factory = options.indexedDB ?? globalThis.indexedDB
      const request = factory.open(options.name, 1)
      let blocked = false
      request.onblocked = () => {
        blocked = true
        reject(new Error('Mirror database is blocked'))
      }
      request.onerror = () => reject(request.error)
      request.onupgradeneeded = () => {
        if (blocked) request.transaction?.abort()
        else request.result.createObjectStore(storeName)
      }
      request.onsuccess = () => {
        if (blocked) request.result.close()
        else resolve(request.result)
      }
    })

  const run = async <T>(
    scope: string,
    key: MirrorKey,
    mode: IDBTransactionMode,
    start: (store: IDBObjectStore, id: string) => IDBRequest<T>,
  ): Promise<T> => {
    const db = await open()
    try {
      return await new Promise<T>((resolve, reject) => {
        const transaction = db.transaction(storeName, mode)
        transaction.onabort = () => reject(transaction.error)
        const request = start(transaction.objectStore(storeName), JSON.stringify([scope, key]))
        // A successful request can still be rolled back at commit (for example, quota).
        transaction.oncomplete = () => resolve(request.result)
      })
    } finally {
      db.close()
    }
  }

  return {
    read: (scope, key) =>
      run<MirrorProjection | undefined>(scope, key, 'readonly', (store, id) => store.get(id)),
    async write(scope, key, value) {
      await run(scope, key, 'readwrite', (store, id) => store.put(value, id))
    },
    async remove(scope, key) {
      await run(scope, key, 'readwrite', (store, id) => store.delete(id))
    },
  }
}

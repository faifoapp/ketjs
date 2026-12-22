import type { MirrorKey, MirrorProjection, MirrorStorage } from './mirror.ts'

const storeName = 'projections'

// Extra fields beside the projection, so a row stays readable by releases without limits.
type Row = MirrorProjection & { savedAt?: number; bytes?: number }

/** @experimental */
export type IndexedDBStorageOptions = {
  name: string
  indexedDB?: Pick<IDBFactory, 'open'>
  /** Expire an answer this long after it was saved. Unlimited by default. */
  maxAgeMs?: number
  /** Keep at most this many answers in the database, over all scopes. */
  maxEntries?: number
  /** Keep at most about this many bytes of JSON in the database, over all scopes. */
  maxBytes?: number
}

/**
 * Use a dedicated database. Connections live for one operation so other tabs
 * can delete or upgrade the database between requests.
 *
 * Expired answers are deleted by the next read of that key and by every write. Over a limit, a write
 * deletes the answers saved longest ago; an answer larger than `maxBytes` is refused.
 * @experimental
 */
export function createIndexedDBStorage(options: IndexedDBStorageOptions): MirrorStorage {
  for (const name of ['maxAgeMs', 'maxEntries', 'maxBytes'] as const) {
    const limit = options[name]
    if (limit !== undefined && !(limit > 0)) throw new RangeError(`${name} must be a positive number`)
  }
  const maxAgeMs = options.maxAgeMs ?? Number.POSITIVE_INFINITY
  const maxEntries = options.maxEntries ?? Number.POSITIVE_INFINITY
  const maxBytes = options.maxBytes ?? Number.POSITIVE_INFINITY
  const expires = Number.isFinite(maxAgeMs)
  const counts = Number.isFinite(maxEntries) || Number.isFinite(maxBytes)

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

  const run = async <T>(mode: IDBTransactionMode, start: (store: IDBObjectStore) => () => T): Promise<T> => {
    const db = await open()
    try {
      return await new Promise<T>((resolve, reject) => {
        const transaction = db.transaction(storeName, mode)
        transaction.onabort = () => reject(transaction.error)
        const result = start(transaction.objectStore(storeName))
        // A successful request can still be rolled back at commit (for example, quota).
        transaction.oncomplete = () => resolve(result())
      })
    } finally {
      db.close()
    }
  }

  const idOf = (scope: string, key: MirrorKey) => JSON.stringify([scope, key])

  // A row without a date has an unknown age, and one from the future was saved before the clock moved.
  const expired = (row: Row, now: number): boolean =>
    expires && !(row.savedAt !== undefined && row.savedAt <= now && now - row.savedAt < maxAgeMs)

  const each = (store: IDBObjectStore, visit: (cursor: IDBCursorWithValue) => void, done?: () => void) => {
    const request = store.openCursor()
    request.onsuccess = () => {
      const cursor = request.result
      if (!cursor) return done?.()
      visit(cursor)
      cursor.continue()
    }
  }

  // UTF-8 bytes of the key and the JSON of the projection: an estimate of what the browser stores.
  const sizeOf = (id: string, value: MirrorProjection) =>
    new TextEncoder().encode(id + JSON.stringify(value)).byteLength

  const trim = (store: IDBObjectStore, latest: string, now: number) => {
    const kept: { id: string; savedAt: number; bytes: number }[] = []
    let total = 0
    each(
      store,
      (cursor) => {
        const row = cursor.value as Row
        if (expired(row, now)) return void cursor.delete()
        const id = String(cursor.primaryKey)
        const bytes = row.bytes ?? sizeOf(id, row)
        total += bytes
        // The answer just saved goes last, also when another one carries the same or a later time.
        kept.push({ id, savedAt: id === latest ? Number.POSITIVE_INFINITY : (row.savedAt ?? 0), bytes })
      },
      () => {
        kept.sort((left, right) => left.savedAt - right.savedAt)
        let count = kept.length
        for (const { id, bytes } of kept) {
          if (count <= maxEntries && total <= maxBytes) break
          store.delete(id)
          count--
          total -= bytes
        }
      },
    )
  }

  return {
    read: (scope, key) =>
      run<MirrorProjection | undefined>(expires ? 'readwrite' : 'readonly', (store) => {
        const id = idOf(scope, key)
        const request = store.get(id)
        let found: MirrorProjection | undefined
        request.onsuccess = () => {
          const row = request.result as Row | undefined
          if (!row) return
          if (expired(row, Date.now())) return void store.delete(id)
          const { savedAt: _savedAt, bytes: _bytes, ...projection } = row
          found = projection
        }
        return () => found
      }),
    async write(scope, key, value) {
      const id = idOf(scope, key)
      const bytes = counts ? sizeOf(id, value) : undefined
      if (bytes !== undefined && bytes > maxBytes) {
        // The copy this answer replaces is outdated, so it does not stay either.
        await run('readwrite', (store) => {
          store.delete(id)
          return () => undefined
        })
        throw new RangeError('The answer is larger than maxBytes')
      }
      const now = Date.now()
      const row: Row = { ...value, savedAt: now, ...(bytes === undefined ? {} : { bytes }) }
      await run('readwrite', (store) => {
        const request = store.put(row, id)
        if (expires || counts) request.onsuccess = () => trim(store, id, now)
        return () => undefined
      })
    },
    async remove(scope, key) {
      await run('readwrite', (store) => {
        store.delete(idOf(scope, key))
        return () => undefined
      })
    },
    async clear(scope, select) {
      await run('readwrite', (store) => {
        each(store, (cursor) => {
          const [owner, key] = JSON.parse(String(cursor.primaryKey)) as [string, MirrorKey]
          if (owner !== scope) return
          if (!select || select((cursor.value as Row).tags ?? [], key)) cursor.delete()
        })
        return () => undefined
      })
    },
  }
}

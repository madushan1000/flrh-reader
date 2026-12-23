// Thin promise wrapper over IndexedDB. No dependencies, no schema magic.

export const STORES = {
  feeds: 'feeds',
  items: 'items',
  docs: 'docs',
  books: 'books',
  history: 'history',
  kv: 'kv',
  tr: 'tr',
} as const;

export type StoreName = (typeof STORES)[keyof typeof STORES];

const DB_NAME = 'flrh-reader';
const DB_VERSION = 1;

let dbPromise: Promise<IDBDatabase> | null = null;

export function openDb(): Promise<IDBDatabase> {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORES.feeds)) {
        db.createObjectStore(STORES.feeds, { keyPath: 'id' });
      }
      if (!db.objectStoreNames.contains(STORES.items)) {
        const items = db.createObjectStore(STORES.items, { keyPath: 'id' });
        items.createIndex('feedId', 'feedId');
        items.createIndex('publishedAt', 'publishedAt');
        items.createIndex('status', 'status');
      }
      if (!db.objectStoreNames.contains(STORES.docs)) {
        db.createObjectStore(STORES.docs, { keyPath: 'id' });
      }
      if (!db.objectStoreNames.contains(STORES.books)) {
        db.createObjectStore(STORES.books, { keyPath: 'id' });
      }
      if (!db.objectStoreNames.contains(STORES.history)) {
        const h = db.createObjectStore(STORES.history, { keyPath: 'id' });
        h.createIndex('lastAt', 'lastAt');
      }
      if (!db.objectStoreNames.contains(STORES.kv)) {
        db.createObjectStore(STORES.kv, { keyPath: 'k' });
      }
      if (!db.objectStoreNames.contains(STORES.tr)) {
        const tr = db.createObjectStore(STORES.tr, { keyPath: 'k' });
        tr.createIndex('at', 'at');
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  return dbPromise;
}

function wrap<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

async function store(name: StoreName, mode: IDBTransactionMode): Promise<IDBObjectStore> {
  const db = await openDb();
  return db.transaction(name, mode).objectStore(name);
}

export async function get<T>(name: StoreName, key: IDBValidKey): Promise<T | undefined> {
  return wrap((await store(name, 'readonly')).get(key)) as Promise<T | undefined>;
}

export async function put<T>(name: StoreName, value: T): Promise<void> {
  await wrap((await store(name, 'readwrite')).put(value as unknown as object));
}

export async function putMany<T>(name: StoreName, values: T[]): Promise<void> {
  if (values.length === 0) return;
  const db = await openDb();
  const tx = db.transaction(name, 'readwrite');
  const os = tx.objectStore(name);
  for (const v of values) os.put(v as unknown as object);
  await new Promise<void>((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error);
  });
}

export async function del(name: StoreName, key: IDBValidKey): Promise<void> {
  await wrap((await store(name, 'readwrite')).delete(key));
}

export async function all<T>(name: StoreName): Promise<T[]> {
  return wrap((await store(name, 'readonly')).getAll()) as Promise<T[]>;
}

export async function allBy<T>(name: StoreName, index: string, query: IDBValidKey | IDBKeyRange): Promise<T[]> {
  const os = await store(name, 'readonly');
  return wrap(os.index(index).getAll(query)) as Promise<T[]>;
}

export async function clearStore(name: StoreName): Promise<void> {
  await wrap((await store(name, 'readwrite')).clear());
}

export function uid(prefix = ''): string {
  const bytes = new Uint8Array(8);
  crypto.getRandomValues(bytes);
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
  return prefix + hex;
}

/** Stable, short hash used for cache keys. */
export function hash(str: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193;
  for (let i = 0; i < str.length; i++) {
    const c = str.charCodeAt(i);
    h1 = (h1 ^ c) * 0x01000193;
    h2 = (h2 + c) * 0x85ebca6b;
  }
  return ((h1 >>> 0).toString(16) + (h2 >>> 0).toString(16)).slice(0, 16);
}

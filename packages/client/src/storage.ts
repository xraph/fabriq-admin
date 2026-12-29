import type { WindowRow } from "./window.ts";

export interface CacheEntry<T = Record<string, unknown>> {
  rows: ReadonlyArray<WindowRow<T>>;
  lastEventId: string | null;
  bookmark: string | null;
  updatedAt: number;
}

export interface OfflineCache {
  get<T = Record<string, unknown>>(key: string): Promise<CacheEntry<T> | null>;
  set<T = Record<string, unknown>>(key: string, entry: CacheEntry<T>): Promise<void>;
  delete(key: string): Promise<void>;
  clear(): Promise<void>;
}

/** In-memory OfflineCache suitable for Node, tests, and SSR fallbacks. */
export class MemoryCache implements OfflineCache {
  private readonly entries = new Map<string, CacheEntry<unknown>>();

  async get<T = Record<string, unknown>>(key: string): Promise<CacheEntry<T> | null> {
    const entry = this.entries.get(key);
    if (!entry) return null;
    return structuredClone(entry) as CacheEntry<T>;
  }

  async set<T = Record<string, unknown>>(key: string, entry: CacheEntry<T>): Promise<void> {
    this.entries.set(key, structuredClone(entry));
  }

  async delete(key: string): Promise<void> {
    this.entries.delete(key);
  }

  async clear(): Promise<void> {
    this.entries.clear();
  }
}

export interface IndexedDBCacheOptions {
  dbName?: string;
  storeName?: string;
  idbFactory?: IDBFactory;
}

const DEFAULT_DB_NAME = "fabriq_client_cache";
const DEFAULT_STORE_NAME = "windows";

/** Browser IndexedDB-backed OfflineCache with graceful MemoryCache fallback. */
export class IndexedDBCache implements OfflineCache {
  private readonly dbName: string;
  private readonly storeName: string;
  private readonly idbFactory: IDBFactory | undefined;
  private readonly fallback = new MemoryCache();
  private dbPromise: Promise<IDBDatabase> | null = null;

  constructor(options: IndexedDBCacheOptions = {}) {
    this.dbName = options.dbName ?? DEFAULT_DB_NAME;
    this.storeName = options.storeName ?? DEFAULT_STORE_NAME;
    this.idbFactory =
      options.idbFactory ?? (typeof globalThis.indexedDB !== "undefined" ? globalThis.indexedDB : undefined);
  }

  private openDB(): Promise<IDBDatabase> {
    if (!this.idbFactory) {
      return Promise.reject(new Error("IndexedDB unavailable"));
    }
    if (this.dbPromise) return this.dbPromise;
    const factory = this.idbFactory;
    this.dbPromise = new Promise<IDBDatabase>((resolve, reject) => {
      const req = factory.open(this.dbName, 1);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(this.storeName)) {
          db.createObjectStore(this.storeName);
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error ?? new Error("Failed to open IndexedDB"));
    });
    return this.dbPromise;
  }

  async get<T = Record<string, unknown>>(key: string): Promise<CacheEntry<T> | null> {
    if (!this.idbFactory) return this.fallback.get<T>(key);
    const db = await this.openDB();
    return new Promise<CacheEntry<T> | null>((resolve, reject) => {
      const tx = db.transaction(this.storeName, "readonly");
      const req = tx.objectStore(this.storeName).get(key);
      req.onsuccess = () => resolve((req.result as CacheEntry<T> | undefined) ?? null);
      req.onerror = () => reject(req.error ?? new Error("IndexedDB get failed"));
    });
  }

  async set<T = Record<string, unknown>>(key: string, entry: CacheEntry<T>): Promise<void> {
    if (!this.idbFactory) return this.fallback.set(key, entry);
    const db = await this.openDB();
    return new Promise<void>((resolve, reject) => {
      const tx = db.transaction(this.storeName, "readwrite");
      tx.objectStore(this.storeName).put(structuredClone(entry), key);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error ?? new Error("IndexedDB set failed"));
    });
  }

  async delete(key: string): Promise<void> {
    if (!this.idbFactory) return this.fallback.delete(key);
    const db = await this.openDB();
    return new Promise<void>((resolve, reject) => {
      const tx = db.transaction(this.storeName, "readwrite");
      tx.objectStore(this.storeName).delete(key);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error ?? new Error("IndexedDB delete failed"));
    });
  }

  async clear(): Promise<void> {
    if (!this.idbFactory) return this.fallback.clear();
    const db = await this.openDB();
    return new Promise<void>((resolve, reject) => {
      const tx = db.transaction(this.storeName, "readwrite");
      tx.objectStore(this.storeName).clear();
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error ?? new Error("IndexedDB clear failed"));
    });
  }
}

/** Creates an IndexedDBCache in browsers or a MemoryCache when IndexedDB is absent. */
export function createDefaultCache(options?: IndexedDBCacheOptions): OfflineCache {
  if (typeof globalThis.indexedDB !== "undefined") {
    return new IndexedDBCache(options);
  }
  return new MemoryCache();
}

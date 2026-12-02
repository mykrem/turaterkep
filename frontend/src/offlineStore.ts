import { sha256 } from '@noble/hashes/sha256.js';

export type OfflinePackageMeta = {
  code: string;
  sizeBytes: number;
  sha256: string;
  chunkSize: number;
  totalChunks: number;
  downloadedChunks: number[];
  completed: boolean;
  updatedAt: number;
};

export type RouteCacheBounds = {
  south: number;
  west: number;
  north: number;
  east: number;
};

type RouteCacheEntry = {
  id: string;
  bounds: RouteCacheBounds;
  data: GeoJSON.FeatureCollection<GeoJSON.Geometry, GeoJSON.GeoJsonProperties>;
  savedAt: number;
  byteLength: number;
};
type CountryRouteEntry = { code: string; sha256: string; data: GeoJSON.FeatureCollection<GeoJSON.Geometry, GeoJSON.GeoJsonProperties>; savedAt: number; byteLength: number };

const DB_NAME = 'turaterkep-offline';
const DB_VERSION = 3;
const CHUNK_SIZE = 4 * 1024 * 1024;
const MAX_ROUTE_CACHE_ENTRIES = 40;
const MAX_ROUTE_CACHE_BYTES = 32 * 1024 * 1024;
const MAX_SINGLE_ROUTE_CACHE_BYTES = 8 * 1024 * 1024;

function openDatabase(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, DB_VERSION);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains('packages')) db.createObjectStore('packages', { keyPath: 'code' });
      if (!db.objectStoreNames.contains('chunks')) db.createObjectStore('chunks', { keyPath: ['code', 'index'] });
      if (!db.objectStoreNames.contains('route-cache')) db.createObjectStore('route-cache', { keyPath: 'id' });
      if (!db.objectStoreNames.contains('country-routes')) db.createObjectStore('country-routes', { keyPath: 'code' });
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error('Nem sikerült megnyitni az offline tárhelyet.'));
  });
}

async function transaction<T>(stores: string | string[], mode: IDBTransactionMode, action: (tx: IDBTransaction) => IDBRequest<T>): Promise<T> {
  const db = await openDatabase();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(stores, mode);
    const request = action(tx);
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error('IndexedDB művelet sikertelen.'));
    tx.onabort = () => reject(tx.error ?? new Error('IndexedDB tranzakció megszakadt.'));
    tx.oncomplete = () => db.close();
  });
}

async function readChunk(code: string, index: number): Promise<Blob | undefined> {
  const record = await transaction<{ data: Blob } | undefined>(
    'chunks',
    'readonly',
    tx => tx.objectStore('chunks').get([code, index]),
  );
  return record?.data;
}

function toHex(bytes: Uint8Array): string {
  return Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('');
}

async function verifyPackage(meta: OfflinePackageMeta): Promise<boolean> {
  const hash = sha256.create();
  for (let index = 0; index < meta.totalChunks; index += 1) {
    const chunk = await readChunk(meta.code, index);
    if (!chunk) return false;
    hash.update(new Uint8Array(await chunk.arrayBuffer()));
  }
  return toHex(hash.digest()) === meta.sha256.toLowerCase();
}

export async function saveCountryRoutes(
  code: string,
  expectedSha256: string,
  raw: ArrayBuffer,
): Promise<GeoJSON.FeatureCollection<GeoJSON.Geometry, GeoJSON.GeoJsonProperties>> {
  const digest = toHex(sha256(new Uint8Array(raw)));
  if (digest !== expectedSha256.toLowerCase()) throw new Error('Az offline útvonalcsomag SHA-256 ellenőrzése sikertelen.');
  const data = JSON.parse(new TextDecoder().decode(raw)) as GeoJSON.FeatureCollection<GeoJSON.Geometry, GeoJSON.GeoJsonProperties>;
  if (data.type !== 'FeatureCollection' || !Array.isArray(data.features)) throw new Error('Az offline útvonalcsomag GeoJSON formátuma érvénytelen.');
  const byteLength = raw.byteLength;
  await transaction('country-routes', 'readwrite', tx => tx.objectStore('country-routes').put({
    code, sha256: digest, data, savedAt: Date.now(), byteLength,
  } satisfies CountryRouteEntry));
  return data;
}

export async function getCountryRoutes(
  code: string,
  expectedSha256?: string,
): Promise<GeoJSON.FeatureCollection<GeoJSON.Geometry, GeoJSON.GeoJsonProperties> | null> {
  const entry = await transaction<CountryRouteEntry | undefined>(
    'country-routes', 'readonly', tx => tx.objectStore('country-routes').get(code),
  );
  if (!entry || entry.data.type !== 'FeatureCollection' || !Array.isArray(entry.data.features)) return null;
  if (expectedSha256 && entry.sha256 !== expectedSha256.toLowerCase()) return null;
  return entry.data;
}

export async function listOfflinePackages(): Promise<OfflinePackageMeta[]> {
  return await transaction('packages', 'readonly', tx => tx.objectStore('packages').getAll());
}

function routeCacheId(bounds: RouteCacheBounds): string {
  return [bounds.south, bounds.west, bounds.north, bounds.east].map(value => value.toFixed(3)).join(':');
}

export async function saveRouteCache(
  bounds: RouteCacheBounds,
  data: GeoJSON.FeatureCollection<GeoJSON.Geometry, GeoJSON.GeoJsonProperties>,
): Promise<void> {
  const byteLength = new Blob([JSON.stringify(data)]).size;
  if (byteLength > MAX_SINGLE_ROUTE_CACHE_BYTES) return;
  const entry: RouteCacheEntry = { id: routeCacheId(bounds), bounds, data, savedAt: Date.now(), byteLength };
  await transaction('route-cache', 'readwrite', tx => tx.objectStore('route-cache').put(entry));
  const entries = await transaction<RouteCacheEntry[]>('route-cache', 'readonly', tx => tx.objectStore('route-cache').getAll());
  let totalBytes = entries.reduce((sum, item) => sum + item.byteLength, 0);
  const ordered = entries.sort((a, b) => a.savedAt - b.savedAt);
  const remove: RouteCacheEntry[] = [];
  while (ordered.length - remove.length > MAX_ROUTE_CACHE_ENTRIES || totalBytes > MAX_ROUTE_CACHE_BYTES) {
    const oldest = ordered[remove.length];
    if (!oldest) break;
    remove.push(oldest);
    totalBytes -= oldest.byteLength;
  }
  if (remove.length > 0) {
    const db = await openDatabase();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction('route-cache', 'readwrite');
      for (const item of remove) tx.objectStore('route-cache').delete(item.id);
      tx.oncomplete = () => { db.close(); resolve(); };
      tx.onerror = () => { db.close(); reject(tx.error); };
    });
  }
}

export async function getCachedRoutes(
  bounds: RouteCacheBounds,
): Promise<GeoJSON.FeatureCollection<GeoJSON.Geometry, GeoJSON.GeoJsonProperties> | null> {
  const entries = await transaction<RouteCacheEntry[]>('route-cache', 'readonly', tx => tx.objectStore('route-cache').getAll());
  const covering = entries
    .filter(entry =>
      entry.bounds.south <= bounds.south &&
      entry.bounds.west <= bounds.west &&
      entry.bounds.north >= bounds.north &&
      entry.bounds.east >= bounds.east,
    )
    .sort((a, b) => a.data.features.length - b.data.features.length || b.savedAt - a.savedAt);
  const match = covering[0];
  if (!match) return null;
  // Refresh recency on read so frequently reused views stay in the bounded LRU cache.
  // The cached data remains usable even when the browser temporarily rejects writes.
  try {
    await transaction('route-cache', 'readwrite', tx =>
      tx.objectStore('route-cache').put({ ...match, savedAt: Date.now() }),
    );
  } catch {
    // Best-effort LRU metadata update; do not fail an offline cache hit.
  }
  return match.data;
}

export async function downloadCountryPackage(
  code: string,
  sizeBytes: number,
  expectedSha256: string,
  downloadUrl: string,
  onProgress: (received: number, total: number) => void,
  signal: AbortSignal,
): Promise<void> {
  if (!/^[a-f0-9]{64}$/i.test(expectedSha256)) {
    throw new Error('A szerver nem adott érvényes SHA-256 ellenőrzőösszeget ehhez a térképhez.');
  }

  const existing = (await listOfflinePackages()).find(item => item.code === code);
  let meta: OfflinePackageMeta;
  if (existing && existing.sizeBytes === sizeBytes && existing.sha256 === expectedSha256.toLowerCase()) {
    meta = existing;
  } else {
    if (existing) await deleteOfflinePackage(code);
    meta = {
      code, sizeBytes, sha256: expectedSha256.toLowerCase(),
      chunkSize: CHUNK_SIZE, totalChunks: Math.ceil(sizeBytes / CHUNK_SIZE),
      downloadedChunks: [], completed: false, updatedAt: Date.now(),
    };
  }

  if (meta.completed) {
    if (await verifyPackage(meta)) {
      onProgress(sizeBytes, sizeBytes);
      return;
    }
    await deleteOfflinePackage(code);
    throw new Error('A korábban telepített térképcsomag sérült. Töröltem; indítsd újra a letöltést.');
  }

  await transaction('packages', 'readwrite', tx => tx.objectStore('packages').put(meta));
  let received = meta.downloadedChunks.reduce((sum, index) => sum + Math.min(CHUNK_SIZE, sizeBytes - index * CHUNK_SIZE), 0);
  onProgress(received, sizeBytes);

  for (let index = 0; index < meta.totalChunks; index += 1) {
    if (signal.aborted) throw new DOMException('A letöltés megszakítva.', 'AbortError');
    if (meta.downloadedChunks.includes(index)) continue;
    const start = index * CHUNK_SIZE;
    const end = Math.min(sizeBytes - 1, start + CHUNK_SIZE - 1);
    const response = await fetch(downloadUrl, {
      headers: { Range: `bytes=${start}-${end}` },
      signal,
      cache: 'no-store',
    });
    if (response.status !== 206) {
      throw new Error(response.status === 200
        ? 'A szerver nem támogatja a folytatható Range letöltést.'
        : `Letöltési hiba: HTTP ${response.status}`);
    }
    const contentRange = response.headers.get('Content-Range');
    if (!contentRange?.startsWith(`bytes ${start}-${end}/${sizeBytes}`)) {
      throw new Error('A szerver hibás Content-Range választ adott, vagy a csomag időközben megváltozott.');
    }
    const chunk = await response.blob();
    if (chunk.size !== end - start + 1) throw new Error('A letöltött adatblokk mérete hibás.');
    await transaction('chunks', 'readwrite', tx => tx.objectStore('chunks').put({ code, index, data: chunk }));
    meta.downloadedChunks.push(index);
    meta.updatedAt = Date.now();
    await transaction('packages', 'readwrite', tx => tx.objectStore('packages').put(meta));
    received += chunk.size;
    onProgress(received, sizeBytes);
  }

  if (meta.downloadedChunks.length !== meta.totalChunks) throw new Error('A csomag letöltése nem teljes.');
  if (!(await verifyPackage(meta))) {
    await deleteOfflinePackage(code);
    throw new Error('A letöltött térképcsomag SHA-256 ellenőrzése sikertelen. A hibás csomagot töröltem.');
  }

  meta.completed = true;
  meta.updatedAt = Date.now();
  await transaction('packages', 'readwrite', tx => tx.objectStore('packages').put(meta));
}

export async function deleteOfflinePackage(code: string): Promise<void> {
  const db = await openDatabase();
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(['packages', 'chunks', 'country-routes'], 'readwrite');
    tx.objectStore('packages').delete(code);
    tx.objectStore('country-routes').delete(code);
    const cursor = tx.objectStore('chunks').openCursor();
    cursor.onsuccess = () => {
      const item = cursor.result;
      if (!item) return;
      if ((item.value as { code: string }).code === code) item.delete();
      item.continue();
    };
    tx.oncomplete = () => { db.close(); resolve(); };
    tx.onerror = () => { db.close(); reject(tx.error); };
  });
}

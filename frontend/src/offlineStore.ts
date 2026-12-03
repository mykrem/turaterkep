import { sha256 } from '@noble/hashes/sha256.js';

export type TrackPoint = {
  longitude: number;
  latitude: number;
  timestamp: number;
  altitude: number | null;
  accuracy: number;
};

export type SavedTrack = {
  id: string;
  name: string;
  startedAt: number;
  endedAt: number | null;
  status: 'recording' | 'paused' | 'completed';
  pointCount: number;
  distanceMeters: number;
  updatedAt: number;
  lastPoint?: TrackPoint;
};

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

export type RouteChunkDescriptor = {
  id: string;
  file: string;
  west: number;
  south: number;
  east: number;
  north: number;
  size_bytes: number;
  sha256: string;
  feature_count?: number;
};

export type CountryRouteIndex = {
  format: 'tura-route-grid-v1';
  country: string;
  directory: string;
  grid_degrees: number;
  route_count: number;
  chunk_count: number;
  chunks: RouteChunkDescriptor[];
};

type RouteIndexEntry = { code: string; sha256: string; data: Blob; savedAt: number; byteLength: number };
type RouteChunkEntry = { countryCode: string; chunkId: string; sha256: string; data: Blob; savedAt: number; byteLength: number };

const DB_NAME = 'turaterkep-offline';
const DB_VERSION = 5;
const CHUNK_SIZE = 4 * 1024 * 1024;
const MAX_ROUTE_CACHE_ENTRIES = 40;
const MAX_ROUTE_CACHE_BYTES = 32 * 1024 * 1024;
const MAX_SINGLE_ROUTE_CACHE_BYTES = 8 * 1024 * 1024;
const MAX_ROUTE_INDEX_BYTES = 5 * 1024 * 1024;
const MAX_ROUTE_CHUNK_ENTRIES = 2000;
const MAX_ROUTE_CHUNK_BYTES = 600 * 1024 * 1024;
const MAX_SINGLE_ROUTE_CHUNK_BYTES = 64 * 1024 * 1024;
const countryDownloadFallbackLocks = new Map<string, Promise<void>>();

async function withCountryDownloadLock<T>(code: string, action: () => Promise<T>): Promise<T> {
  if (typeof navigator !== 'undefined' && navigator.locks) {
    return navigator.locks.request('turaterkep:offline-download:' + code, action);
  }

  const previous = countryDownloadFallbackLocks.get(code) ?? Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>(resolve => { release = resolve; });
  countryDownloadFallbackLocks.set(code, current);
  await previous;
  try {
    return await action();
  } finally {
    release();
    if (countryDownloadFallbackLocks.get(code) === current) countryDownloadFallbackLocks.delete(code);
  }
}


function openDatabase(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, DB_VERSION);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains('packages')) db.createObjectStore('packages', { keyPath: 'code' });
      if (!db.objectStoreNames.contains('chunks')) db.createObjectStore('chunks', { keyPath: ['code', 'index'] });
      if (!db.objectStoreNames.contains('route-cache')) db.createObjectStore('route-cache', { keyPath: 'id' });
      if (!db.objectStoreNames.contains('country-routes')) db.createObjectStore('country-routes', { keyPath: 'code' });
      if (!db.objectStoreNames.contains('route-indexes')) db.createObjectStore('route-indexes', { keyPath: 'code' });
      if (!db.objectStoreNames.contains('route-chunks')) db.createObjectStore('route-chunks', { keyPath: ['countryCode', 'chunkId', 'sha256'] });
      if (!db.objectStoreNames.contains('tracks')) db.createObjectStore('tracks', { keyPath: 'id' });
      if (!db.objectStoreNames.contains('track-points')) {
        const points = db.createObjectStore('track-points', { keyPath: ['trackId', 'sequence'] });
        points.createIndex('trackId', 'trackId', { unique: false });
      }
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

 
function distanceBetween(first: TrackPoint, second: TrackPoint): number {
  const radians = (value: number) => value * Math.PI / 180;
  const latitudeDelta = radians(second.latitude - first.latitude);
  const longitudeDelta = radians(second.longitude - first.longitude);
  const a = Math.sin(latitudeDelta / 2) ** 2 +
    Math.cos(radians(first.latitude)) * Math.cos(radians(second.latitude)) *
    Math.sin(longitudeDelta / 2) ** 2;
  return 6371000 * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

export async function listTracks(): Promise<SavedTrack[]> {
  return transaction('tracks', 'readonly', tx => tx.objectStore('tracks').getAll());
}

export async function createTrack(name: string): Promise<SavedTrack> {
  const now = Date.now();
  const track: SavedTrack = {
    id: crypto.randomUUID(), name, startedAt: now, endedAt: null,
    status: 'recording', pointCount: 0, distanceMeters: 0, updatedAt: now,
  };
  await transaction('tracks', 'readwrite', tx => tx.objectStore('tracks').put(track));
  return track;
}

export async function updateTrack(track: SavedTrack): Promise<void> {
  await transaction('tracks', 'readwrite', tx => tx.objectStore('tracks').put({ ...track, updatedAt: Date.now() }));
}

export async function appendTrackPoint(trackId: string, point: TrackPoint): Promise<SavedTrack> {
  const db = await openDatabase();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(['tracks', 'track-points'], 'readwrite');
    const tracks = tx.objectStore('tracks');
    const request = tracks.get(trackId);
    let updated: SavedTrack | null = null;
    request.onsuccess = () => {
      const current = request.result as SavedTrack | undefined;
      if (!current) {
        tx.abort();
        reject(new Error('A rögzített túra már nem található.'));
        return;
      }
      const distance = current.lastPoint ? distanceBetween(current.lastPoint, point) : 0;
      updated = {
        ...current,
        pointCount: current.pointCount + 1,
        distanceMeters: current.distanceMeters + distance,
        lastPoint: point,
        updatedAt: Date.now(),
      };
      tx.objectStore('track-points').put({ trackId, sequence: current.pointCount, ...point });
      tracks.put(updated);
    };
    request.onerror = () => reject(request.error ?? new Error('A túra betöltése nem sikerült.'));
    tx.oncomplete = () => { db.close(); if (updated) resolve(updated); else reject(new Error('A GPS-pont mentése nem sikerült.')); };
    tx.onerror = () => { db.close(); reject(tx.error ?? new Error('A GPS-pont mentése nem sikerült.')); };
    tx.onabort = () => { db.close(); reject(tx.error ?? new Error('A GPS-pont mentése megszakadt.')); };
  });
}

export async function getTrackPoints(trackId: string): Promise<TrackPoint[]> {
  const db = await openDatabase();
  return new Promise((resolve, reject) => {
    const tx = db.transaction('track-points', 'readonly');
    const request = tx.objectStore('track-points').index('trackId').getAll(IDBKeyRange.only(trackId));
    request.onsuccess = () => {
      const points = (request.result as Array<{ trackId: string; sequence: number } & TrackPoint>)
        .sort((a, b) => a.sequence - b.sequence)
        .map(({ longitude, latitude, timestamp, altitude, accuracy }) => ({ longitude, latitude, timestamp, altitude, accuracy }));
      db.close();
      resolve(points);
    };
    request.onerror = () => { db.close(); reject(request.error); };
  });
}

export async function deleteTrack(trackId: string): Promise<void> {
  const db = await openDatabase();
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(['tracks', 'track-points'], 'readwrite');
    tx.objectStore('tracks').delete(trackId);
    const cursor = tx.objectStore('track-points').index('trackId').openCursor(IDBKeyRange.only(trackId));
    cursor.onsuccess = () => {
      const item = cursor.result;
      if (!item) return;
      item.delete();
      item.continue();
    };
    tx.oncomplete = () => { db.close(); resolve(); };
    tx.onerror = () => { db.close(); reject(tx.error); };
  });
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

export async function saveRouteIndex(
  code: string,
  expectedSha256: string,
  raw: ArrayBuffer,
): Promise<CountryRouteIndex> {
  const digest = toHex(sha256(new Uint8Array(raw)));
  if (digest !== expectedSha256.toLowerCase()) {
    throw new Error('Az útvonal-index SHA-256 ellenőrzése sikertelen.');
  }
  const index = JSON.parse(new TextDecoder().decode(raw)) as CountryRouteIndex;
  if (index.format !== 'tura-route-grid-v1' || !Array.isArray(index.chunks)) {
    throw new Error('Az útvonal-index formátuma érvénytelen.');
  }
  for (const chunk of index.chunks) {
    if (
      typeof chunk.id !== 'string' || typeof chunk.file !== 'string' ||
      !/^[a-f0-9]{64}$/i.test(chunk.sha256) ||
      ![chunk.west, chunk.south, chunk.east, chunk.north, chunk.size_bytes].every(Number.isFinite) ||
      chunk.west >= chunk.east || chunk.south >= chunk.north || chunk.size_bytes < 0
    ) {
      throw new Error('Az útvonal-index érvénytelen chunk-bejegyzést tartalmaz.');
    }
  }
  if (raw.byteLength <= MAX_ROUTE_INDEX_BYTES) {
    try {
      await transaction('route-indexes', 'readwrite', tx => tx.objectStore('route-indexes').put({
        code, sha256: digest, data: new Blob([raw], { type: 'application/json' }),
        savedAt: Date.now(), byteLength: raw.byteLength,
      } satisfies RouteIndexEntry));
    } catch {
      // The verified index remains usable for this session when persistent storage is full.
    }
  }
  return index;
}

export async function getCachedRouteIndex(
  code: string,
  expectedSha256?: string,
): Promise<{ index: CountryRouteIndex; sha256: string } | null> {
  let entry: RouteIndexEntry | undefined;
  try {
    entry = await transaction<RouteIndexEntry | undefined>(
      'route-indexes', 'readonly', tx => tx.objectStore('route-indexes').get(code),
    );
  } catch {
    return null;
  }
  if (!entry || (expectedSha256 && entry.sha256 !== expectedSha256.toLowerCase())) return null;
  let raw: ArrayBuffer;
  try {
    raw = await entry.data.arrayBuffer();
  } catch {
    return null;
  }
  if (raw.byteLength !== entry.byteLength || toHex(sha256(new Uint8Array(raw))) !== entry.sha256) {
    try {
      await transaction('route-indexes', 'readwrite', tx => tx.objectStore('route-indexes').delete(code));
    } catch {
      // Ignore a failed cleanup; the corrupted index is never returned.
    }
    return null;
  }
  let index: CountryRouteIndex;
  try {
    index = JSON.parse(new TextDecoder().decode(raw)) as CountryRouteIndex;
    if (index.format !== 'tura-route-grid-v1' || !Array.isArray(index.chunks)) return null;
  } catch {
    return null;
  }
  try {
    await transaction('route-indexes', 'readwrite', tx =>
      tx.objectStore('route-indexes').put({ ...entry, savedAt: Date.now() }),
    );
  } catch {
    // Recency updates must never prevent an offline index hit.
  }
  return { index, sha256: entry.sha256 };
}

function isFeatureCollection(
  value: unknown,
): value is GeoJSON.FeatureCollection<GeoJSON.Geometry, GeoJSON.GeoJsonProperties> {
  if (!value || typeof value !== 'object') return false;
  const collection = value as { type?: unknown; features?: unknown };
  return collection.type === 'FeatureCollection' && Array.isArray(collection.features);
}

async function evictRouteChunkCache(): Promise<void> {
  const entries = await transaction<RouteChunkEntry[]>(
    'route-chunks', 'readonly', tx => tx.objectStore('route-chunks').getAll(),
  );
  let totalBytes = entries.reduce((sum, item) => sum + item.byteLength, 0);
  const ordered = entries.sort((a, b) => a.savedAt - b.savedAt);
  const remove: RouteChunkEntry[] = [];
  while (ordered.length - remove.length > MAX_ROUTE_CHUNK_ENTRIES || totalBytes > MAX_ROUTE_CHUNK_BYTES) {
    const oldest = ordered[remove.length];
    if (!oldest) break;
    remove.push(oldest);
    totalBytes -= oldest.byteLength;
  }
  if (remove.length === 0) return;
  await transaction('route-chunks', 'readwrite', tx => {
    const store = tx.objectStore('route-chunks');
    for (const entry of remove) store.delete([entry.countryCode, entry.chunkId, entry.sha256]);
    return store.getAllKeys();
  });
}

export async function saveRouteChunk(
  countryCode: string,
  chunkId: string,
  expectedSha256: string,
  raw: ArrayBuffer,
): Promise<GeoJSON.FeatureCollection<GeoJSON.Geometry, GeoJSON.GeoJsonProperties>> {
  const digest = toHex(sha256(new Uint8Array(raw)));
  if (digest !== expectedSha256.toLowerCase()) {
    throw new Error(`Az útvonal-chunk SHA-256 ellenőrzése sikertelen: ${chunkId}`);
  }
  const parsed: unknown = JSON.parse(new TextDecoder().decode(raw));
  if (!isFeatureCollection(parsed)) throw new Error(`Az útvonal-chunk GeoJSON formátuma érvénytelen: ${chunkId}`);
  if (raw.byteLength <= MAX_SINGLE_ROUTE_CHUNK_BYTES) {
    try {
      await transaction('route-chunks', 'readwrite', tx => tx.objectStore('route-chunks').put({
        countryCode, chunkId, sha256: digest,
        data: new Blob([raw], { type: 'application/geo+json' }),
        savedAt: Date.now(), byteLength: raw.byteLength,
      } satisfies RouteChunkEntry));
      try {
        await evictRouteChunkCache();
      } catch {
        // A downloaded response remains usable if LRU cleanup is blocked.
      }
    } catch {
      // Do not discard a valid in-memory response when persistent storage is full.
    }
  }
  return parsed;
}

export async function getCachedRouteChunk(
  countryCode: string,
  chunkId: string,
  expectedSha256: string,
): Promise<GeoJSON.FeatureCollection<GeoJSON.Geometry, GeoJSON.GeoJsonProperties> | null> {
  let entry: RouteChunkEntry | undefined;
  try {
    entry = await transaction<RouteChunkEntry | undefined>(
      'route-chunks', 'readonly',
      tx => tx.objectStore('route-chunks').get([countryCode, chunkId, expectedSha256.toLowerCase()]),
    );
  } catch {
    return null;
  }
  if (!entry) return null;
  try {
    await transaction('route-chunks', 'readwrite', tx =>
      tx.objectStore('route-chunks').put({ ...entry, savedAt: Date.now() }),
    );
  } catch {
    // The local chunk is still valid when the recency write fails.
  }
  const raw = await entry.data.arrayBuffer();
  if (raw.byteLength !== entry.byteLength || toHex(sha256(new Uint8Array(raw))) !== expectedSha256.toLowerCase()) {
    try {
      await transaction('route-chunks', 'readwrite', tx =>
        tx.objectStore('route-chunks').delete([countryCode, chunkId, expectedSha256.toLowerCase()]),
      );
    } catch {
      // A stale or corrupted entry is ignored even if deletion is temporarily unavailable.
    }
    return null;
  }
  try {
    const parsed: unknown = JSON.parse(new TextDecoder().decode(raw));
    return isFeatureCollection(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

async function downloadCountryPackageUnlocked(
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

export async function downloadCountryPackage(
  code: string,
  sizeBytes: number,
  expectedSha256: string,
  downloadUrl: string,
  onProgress: (received: number, total: number) => void,
  signal: AbortSignal,
): Promise<void> {
  return withCountryDownloadLock(code, () =>
    downloadCountryPackageUnlocked(code, sizeBytes, expectedSha256, downloadUrl, onProgress, signal),
  );
}

export async function deleteOfflinePackage(code: string): Promise<void> {
  const db = await openDatabase();
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(['packages', 'chunks', 'country-routes', 'route-indexes', 'route-chunks'], 'readwrite');
    tx.objectStore('packages').delete(code);
    tx.objectStore('country-routes').delete(code);
    tx.objectStore('route-indexes').delete(code);
    const cursor = tx.objectStore('chunks').openCursor();
    cursor.onsuccess = () => {
      const item = cursor.result;
      if (!item) return;
      if ((item.value as { code: string }).code === code) item.delete();
      item.continue();
    };
    const routeCursor = tx.objectStore('route-chunks').openCursor();
    routeCursor.onsuccess = () => {
      const item = routeCursor.result;
      if (!item) return;
      if ((item.value as RouteChunkEntry).countryCode === code) item.delete();
      item.continue();
    };
    tx.oncomplete = () => { db.close(); resolve(); };
    tx.onerror = () => { db.close(); reject(tx.error); };
  });
}


/** Reads a byte range of an installed package directly from IndexedDB. */
export async function readPackageRange(meta: OfflinePackageMeta, start: number, length: number): Promise<ArrayBuffer> {
  const end = Math.min(start + length, meta.sizeBytes);
  const parts: Blob[] = [];
  for (let index = Math.floor(start / meta.chunkSize); index * meta.chunkSize < end; index += 1) {
    const chunk = await readChunk(meta.code, index);
    if (!chunk) throw new Error('Az offline térkép egy része hiányzik; töltsd le újra.');
    const chunkStart = index * meta.chunkSize;
    parts.push(chunk.slice(Math.max(0, start - chunkStart), Math.min(chunk.size, end - chunkStart)));
  }
  return new Blob(parts).arrayBuffer();
}

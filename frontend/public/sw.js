const CACHE = 'turaterkep-shell-v2';
const SHELL = ['/', '/manifest.webmanifest', '/icons/icon.svg'];
const DB_NAME = 'turaterkep-offline';
const DB_VERSION = 5;

function openOfflineDb() {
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
    request.onerror = () => reject(request.error);
  });
}

async function readStore(storeName, key) {
  const db = await openOfflineDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(storeName, 'readonly');
    const request = tx.objectStore(storeName).get(key);
    request.onsuccess = () => { db.close(); resolve(request.result); };
    request.onerror = () => { db.close(); reject(request.error); };
  });
}

async function offlinePackageResponse(request, code) {
  const meta = await readStore('packages', code);
  if (!meta || !meta.completed) return new Response('Offline package is not installed', { status: 404 });
  const size = meta.sizeBytes;
  const range = request.headers.get('Range');
  let start = 0;
  let end = size - 1;
  let status = 200;

  if (range) {
    const match = /^bytes=(\d*)-(\d*)$/.exec(range);
    if (!match) return new Response(null, { status: 416, headers: { 'Content-Range': `bytes */${size}` } });
    if (match[1] === '') {
      const suffix = Number(match[2]);
      start = Math.max(0, size - suffix);
    } else {
      start = Number(match[1]);
      if (match[2] !== '') end = Number(match[2]);
    }
    if (start > end || start >= size) {
      return new Response(null, { status: 416, headers: { 'Content-Range': `bytes */${size}` } });
    }
    end = Math.min(end, size - 1);
    status = 206;
  }

  const firstChunk = Math.floor(start / meta.chunkSize);
  const lastChunk = Math.floor(end / meta.chunkSize);
  const parts = [];
  for (let index = firstChunk; index <= lastChunk; index += 1) {
    const chunk = await readStore('chunks', [code, index]);
    if (!chunk || !chunk.data) return new Response('Offline package chunk missing', { status: 503 });
    const data = await chunk.data.arrayBuffer();
    const chunkStart = index * meta.chunkSize;
    const from = Math.max(0, start - chunkStart);
    const to = Math.min(data.byteLength, end - chunkStart + 1);
    parts.push(new Uint8Array(data, from, to - from));
  }
  const body = new Uint8Array(end - start + 1);
  let offset = 0;
  for (const part of parts) { body.set(part, offset); offset += part.byteLength; }
  const headers = {
    'Accept-Ranges': 'bytes',
    'Content-Type': 'application/vnd.pmtiles',
    'Content-Length': String(body.byteLength),
    'Cache-Control': 'no-store',
    'ETag': `\"${meta.sha256}\"`,
  };
  if (status === 206) headers['Content-Range'] = `bytes ${start}-${end}/${size}`;
  return new Response(body, { status, headers });
}

self.addEventListener('install', event => event.waitUntil(
  caches.open(CACHE).then(cache => cache.addAll(SHELL)).then(() => self.skipWaiting())
));
self.addEventListener('activate', event => event.waitUntil(
  caches.keys()
    .then(keys => Promise.all(keys.filter(key => key.startsWith('turaterkep-shell-') && key !== CACHE).map(key => caches.delete(key))))
    .then(() => self.clients.claim())
));
self.addEventListener('fetch', event => {
  const url = new URL(event.request.url);
  if (event.request.method !== 'GET' || url.origin !== self.location.origin) return;

  const offlineMatch = /^\/offline-packages\/([a-z]{2})\.pmtiles$/.exec(url.pathname);
  if (offlineMatch) {
    event.respondWith(offlinePackageResponse(event.request, offlineMatch[1]).catch(() =>
      new Response('Offline package could not be read', { status: 500 })
    ));
    return;
  }

  event.respondWith(caches.match(event.request).then(cached => cached || fetch(event.request).then(response => {
    if (response.ok && (url.pathname === '/' || url.pathname.startsWith('/assets/'))) {
      const copy = response.clone();
      caches.open(CACHE).then(cache => cache.put(event.request, copy));
    }
    return response;
  })));
});

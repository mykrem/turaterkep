const CACHE = 'turaterkep-shell-v4';
const SHELL = ['/manifest.webmanifest', '/icons/icon.svg', '/icons/icon-192.png'];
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

// Store index.html only together with every build asset it references, so the
// cached shell is always startable offline; then drop assets of older builds.
async function updateShell(response) {
  const html = await response.clone().text();
  const assets = [...new Set([...html.matchAll(/(?:src|href)="(\/assets\/[^"]+)"/g)].map(match => match[1]))];
  const cache = await caches.open(CACHE);
  for (const asset of assets) {
    if (!(await cache.match(asset))) await cache.add(asset);
  }
  await cache.put('/', response);
  for (const request of await cache.keys()) {
    const path = new URL(request.url).pathname;
    if (path.startsWith('/assets/') && !assets.includes(path)) await cache.delete(request);
  }
}

async function navigationResponse(event) {
  const network = fetch(event.request).then(response => {
    if (response.ok && !response.redirected && new URL(event.request.url).pathname === '/') {
      event.waitUntil(updateShell(response.clone()).catch(() => undefined));
    }
    return response;
  });
  event.waitUntil(network.catch(() => undefined));
  const cached = await caches.match('/');
  if (!cached) return network;
  // Network first, so new releases arrive; weak mobile signal must not block start-up.
  const timeout = new Promise(resolve => setTimeout(() => resolve(cached), 4000));
  return Promise.race([network.then(response => response.status >= 500 ? cached : response, () => cached), timeout]);
}

self.addEventListener('install', event => event.waitUntil((async () => {
  const cache = await caches.open(CACHE);
  await cache.addAll(SHELL);
  const response = await fetch('/', { cache: 'no-store' });
  if (!response.ok) throw new Error('App shell is not available');
  await updateShell(response);
  await self.skipWaiting();
})()));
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
  if (url.pathname.startsWith('/api/')) return;
  if (event.request.mode === 'navigate' && url.pathname === '/') {
    event.respondWith(navigationResponse(event));
    return;
  }
  event.respondWith(caches.match(event.request).then(cached => cached || fetch(event.request)));
});

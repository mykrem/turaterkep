import {
  deleteOfflinePackage,
  downloadCountryPackage,
  getCachedRouteChunk,
  getCachedRouteIndex,
  saveRouteChunk,
  saveRouteIndex,
} from './offlineStore';

const result = document.querySelector<HTMLPreElement>('#result')!;
const setResult = (value: unknown) => { result.textContent = JSON.stringify(value); };
const encoder = new TextEncoder();
const hex = (bytes: ArrayBuffer) => [...new Uint8Array(bytes)].map(value => value.toString(16).padStart(2, '0')).join('');
const digest = async (bytes: ArrayBuffer) => hex(await crypto.subtle.digest('SHA-256', bytes));
const routeChunk = {
  type: 'FeatureCollection',
  features: [{
    type: 'Feature',
    id: 'integration-route-1',
    properties: { relation_id: 1, official: false },
    geometry: { type: 'MultiLineString', coordinates: [[[17, 47], [17.1, 47.1]]] },
  }],
};

async function prepareRoutes() {
  const chunkBytes = encoder.encode(JSON.stringify(routeChunk)).buffer;
  const chunkHash = await digest(chunkBytes);
  const index = {
    format: 'tura-route-grid-v1',
    country: 'hu',
    directory: 'hu.routes.integration.d',
    grid_degrees: 1,
    route_count: 1,
    chunk_count: 1,
    chunks: [{
      id: '18:47', file: '18_47.geojson', west: 17, south: 47,
      east: 18, north: 48, size_bytes: chunkBytes.byteLength, sha256: chunkHash,
    }],
  };
  const indexBytes = encoder.encode(JSON.stringify(index)).buffer;
  const indexHash = await digest(indexBytes);
  await saveRouteIndex('hu', indexHash, indexBytes);
  await saveRouteChunk('hu', '18:47', chunkHash, chunkBytes);
  setResult({ saved: true, indexHash, chunkHash });
}

async function verifyRoutes() {
  const cachedIndex = await getCachedRouteIndex('hu');
  const descriptor = cachedIndex?.index.chunks[0];
  const cachedChunk = descriptor
    ? await getCachedRouteChunk('hu', descriptor.id, descriptor.sha256)
    : null;
  setResult({
    indexRestored: Boolean(cachedIndex),
    chunkRestored: Boolean(cachedChunk),
    featureCount: cachedChunk?.features.length ?? 0,
    indexHash: cachedIndex?.sha256 ?? null,
  });
}

async function preparePackage() {
  const fixture = await fetch('/__fixtures__/hu.pmtiles');
  if (!fixture.ok) throw new Error('A teszt PMTiles fixture nem érhető el.');
  const bytes = await fixture.arrayBuffer();
  const checksum = await digest(bytes);
  const ranges: string[] = [];
  const originalFetch = window.fetch.bind(window);
  window.fetch = (input, init) => {
    if (typeof input === 'string' && input === '/__fixtures__/hu.pmtiles') {
      ranges.push(new Headers(init?.headers).get('Range') ?? '');
    }
    return originalFetch(input, init);
  };
  let interrupted = false;
  const firstController = new AbortController();
  try {
    try {
      await downloadCountryPackage(
        'hu', bytes.byteLength, checksum, '/__fixtures__/hu.pmtiles',
        received => { if (received > 0) firstController.abort(); },
        firstController.signal,
      );
    } catch (error) {
      if (!(error instanceof DOMException) || error.name !== 'AbortError') throw error;
      interrupted = true;
    }
    const beforeResume = ranges.length;
    await downloadCountryPackage(
      'hu', bytes.byteLength, checksum, '/__fixtures__/hu.pmtiles',
      () => undefined, new AbortController().signal,
    );
    const resumedRanges = ranges.slice(beforeResume);
    setResult({ downloaded: true, interrupted, resumed: true, size: bytes.byteLength, checksum, ranges, resumedRanges });
  } finally {
    window.fetch = originalFetch;
  }
}


async function prepareConcurrentPackage() {
  const fixture = await fetch('/__fixtures__/hu.pmtiles');
  if (!fixture.ok) throw new Error('A teszt PMTiles fixture nem érhető el.');
  const bytes = await fixture.arrayBuffer();
  const checksum = await digest(bytes);
  const download = (signal: AbortSignal) => downloadCountryPackage(
    'hu', bytes.byteLength, checksum, '/__fixtures__/hu.pmtiles', () => undefined, signal,
  );
  await Promise.all([download(new AbortController().signal), download(new AbortController().signal)]);
  setResult({ concurrentDownloads: true, packageSize: bytes.byteLength });
}

async function registerServiceWorker() {
  if (!('serviceWorker' in navigator)) throw new Error('A böngésző nem támogatja a service workert.');
  await navigator.serviceWorker.register('/sw.js');
  await navigator.serviceWorker.ready;
  setResult({ registered: true, controlled: Boolean(navigator.serviceWorker.controller) });
}

document.querySelector('#prepare-routes')!.addEventListener('click', () => void prepareRoutes().catch(error => setResult({ error: String(error) })));
document.querySelector('#verify-routes')!.addEventListener('click', () => void verifyRoutes().catch(error => setResult({ error: String(error) })));
document.querySelector('#prepare-package')!.addEventListener('click', () => void preparePackage().catch(error => setResult({ error: String(error) })));
document.querySelector('#concurrent-package')!.addEventListener('click', () => void prepareConcurrentPackage().catch(error => setResult({ error: String(error) })));
document.querySelector('#register-sw')!.addEventListener('click', () => void registerServiceWorker().catch(error => setResult({ error: String(error) })));
document.querySelector('#delete-package')!.addEventListener('click', () => void deleteOfflinePackage('hu').then(() => setResult({ deleted: true })).catch(error => setResult({ error: String(error) })));

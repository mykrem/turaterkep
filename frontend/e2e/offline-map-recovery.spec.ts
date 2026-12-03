import { test, expect } from '@playwright/test';
import { createHash } from 'node:crypto';

const sha = (value: Buffer) => createHash('sha256').update(value).digest('hex');

function pmtilesFixture() {
  const bytes = Buffer.alloc(130);
  bytes.write('PMTiles', 0, 'ascii');
  bytes.writeUInt8(3, 7);
  bytes.writeBigUInt64LE(127n, 8);
  bytes.writeBigUInt64LE(1n, 16);
  bytes.writeBigUInt64LE(128n, 24);
  bytes.writeBigUInt64LE(2n, 32);
  bytes.writeBigUInt64LE(130n, 40);
  bytes.writeBigUInt64LE(0n, 48);
  bytes.writeBigUInt64LE(130n, 56);
  bytes.writeBigUInt64LE(0n, 64);
  bytes.writeBigUInt64LE(0n, 72);
  bytes.writeBigUInt64LE(0n, 80);
  bytes.writeBigUInt64LE(0n, 88);
  bytes.writeUInt8(1, 96);
  bytes.writeUInt8(1, 97);
  bytes.writeUInt8(1, 98);
  bytes.writeUInt8(1, 99);
  bytes.writeUInt8(0, 100);
  bytes.writeUInt8(14, 101);
  bytes.writeInt32LE(160000000, 102);
  bytes.writeInt32LE(450000000, 106);
  bytes.writeInt32LE(220000000, 110);
  bytes.writeInt32LE(500000000, 114);
  bytes.writeUInt8(6, 118);
  bytes.writeInt32LE(190400000, 119);
  bytes.writeInt32LE(475000000, 123);
  bytes[127] = 0;
  bytes.write('{}', 128, 'utf8');
  return bytes;
}

test('offline country map recovers from a stale route index and loads the new chunk', async ({ page, context }) => {
  const archive = pmtilesFixture();
  const archiveSha = sha(archive);
  const oldChunk = Buffer.from(JSON.stringify({ type: 'FeatureCollection', features: [] }));
  const newChunk = Buffer.from(JSON.stringify({
    type: 'FeatureCollection',
    features: [{
      type: 'Feature',
      id: 'relation-9001',
      properties: {
        relation_id: 9001, name: 'Verziófrissített próbaútvonal', ref: 'HU-9001',
        network: 'lwn', operator: '', osmc_symbol: '', distance: '8',
        official: false, official_source: '', official_verified_at: '',
      },
      geometry: { type: 'MultiLineString', coordinates: [[[19.0, 47.4], [19.2, 47.6]]] },
    }],
  }));
  const oldIndex = Buffer.from(JSON.stringify({
    format: 'tura-route-grid-v1', country: 'hu', directory: 'hu.routes.old.d',
    grid_degrees: 1, route_count: 0, chunk_count: 1,
    chunks: [{ id: '19:47', file: '19_47.geojson', west: 18, south: 46, east: 20, north: 49, size_bytes: oldChunk.length, sha256: sha(oldChunk) }],
  }));
  const newIndex = Buffer.from(JSON.stringify({
    format: 'tura-route-grid-v1', country: 'hu', directory: 'hu.routes.new.d',
    grid_degrees: 1, route_count: 1, chunk_count: 1,
    chunks: [{ id: '19:47', file: '19_47.geojson', west: 18, south: 46, east: 20, north: 49, size_bytes: newChunk.length, sha256: sha(newChunk) }],
  }));
  const oldIndexSha = sha(oldIndex);
  const newIndexSha = sha(newIndex);
  let catalogRequests = 0;
  let oldChunkRequests = 0;
  let newChunkRequests = 0;
  let simulatedNetworkFailures = 0;

  await page.route('**/offline-packages/hu.pmtiles', async route => {
    const range = route.request().headers().range;
    if (!range) {
      await route.fulfill({ status: 200, body: archive, headers: { 'Content-Type': 'application/vnd.pmtiles' } });
      return;
    }
    const match = /^bytes=(\d+)-(\d+)$/.exec(range);
    if (!match) {
      await route.fulfill({ status: 416, headers: { 'Content-Range': `bytes */${archive.length}` } });
      return;
    }
    const start = Number(match[1]);
    const end = Math.min(Number(match[2]), archive.length - 1);
    await route.fulfill({
      status: 206,
      body: archive.subarray(start, end + 1),
      headers: {
        'Accept-Ranges': 'bytes',
        'Content-Range': `bytes ${start}-${end}/${archive.length}`,
        'Content-Length': String(end - start + 1),
        'Content-Type': 'application/vnd.pmtiles',
      },
    });
  });

  await page.route('**/api/offline/countries', async route => {
    catalogRequests += 1;
    const digest = catalogRequests <= 2 ? oldIndexSha : newIndexSha;
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        count: 1,
        packages: [{
          code: 'hu', name: 'HU', format: 'pmtiles', size_bytes: archive.length,
          sha256: archiveSha, download_url: '/api/offline/countries/hu/download',
          routes_size_bytes: newIndex.length, routes_sha256: digest,
          routes_version: digest, routes_download_url: null, routes_indexed: true,
        }],
      }),
    });
  });

  await page.route('**/api/offline/countries/hu/route-index', route => route.fulfill({
    status: 200,
    body: catalogRequests <= 2 ? oldIndex : newIndex,
    headers: { 'Content-Type': 'application/json', 'X-Content-SHA256': catalogRequests <= 2 ? oldIndexSha : newIndexSha },
  }));

  await page.route('**/api/offline/countries/hu/route-chunks/**', async route => {
    const url = new URL(route.request().url());
    const requestedVersion = url.searchParams.get('index_sha256');
    if (requestedVersion === oldIndexSha) {
      oldChunkRequests += 1;
      await route.fulfill({ status: 409, body: 'Old route index snapshot has expired' });
      return;
    }
    newChunkRequests += 1;
    if (simulatedNetworkFailures === 0) {
      simulatedNetworkFailures += 1;
      await context.setOffline(true);
      await route.abort('internetdisconnected');
      return;
    }
    await route.fulfill({
      status: 200,
      body: newChunk,
      headers: { 'Content-Type': 'application/geo+json', 'X-Content-SHA256': sha(newChunk) },
    });
  });

  await page.route(/waymarkedtrails|openfreemap|mapterhorn/, route => route.abort());
  await page.goto('/');
  await page.evaluate(async ({ archiveBytes, archiveDigest }) => {
    await new Promise<void>((resolve, reject) => {
      const request = indexedDB.deleteDatabase('turaterkep-offline');
      request.onsuccess = () => resolve();
      request.onerror = () => reject(request.error);
    });
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open('turaterkep-offline', 5);
      request.onupgradeneeded = () => {
        const database = request.result;
        database.createObjectStore('packages', { keyPath: 'code' });
        database.createObjectStore('chunks', { keyPath: ['code', 'index'] });
        database.createObjectStore('route-cache', { keyPath: 'id' });
        database.createObjectStore('country-routes', { keyPath: 'code' });
        database.createObjectStore('route-indexes', { keyPath: 'code' });
        database.createObjectStore('route-chunks', { keyPath: ['countryCode', 'chunkId', 'sha256'] });
        database.createObjectStore('tracks', { keyPath: 'id' });
        const trackPoints = database.createObjectStore('track-points', { keyPath: ['trackId', 'sequence'] });
        trackPoints.createIndex('trackId', 'trackId', { unique: false });
      };
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(['packages', 'chunks'], 'readwrite');
      tx.objectStore('packages').put({
        code: 'hu', sizeBytes: archiveBytes.length, sha256: archiveDigest,
        chunkSize: 4 * 1024 * 1024, totalChunks: 1, downloadedChunks: [0],
        completed: true, updatedAt: Date.now(),
      });
      tx.objectStore('chunks').put({ code: 'hu', index: 0, data: new Blob([new Uint8Array(archiveBytes)]) });
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
    db.close();
  }, { archiveBytes: [...archive], archiveDigest: archiveSha });

  await page.reload();
  await page.getByRole('button', { name: /Offline térképek/ }).click();
  const installed = page.locator('.package-row').filter({ hasText: 'Magyarország' });
  await expect(installed).toBeVisible();
  await installed.getByRole('button', { name: 'Megnyitás' }).click();
  await expect(page.locator('.statusbar')).toContainText('Offline térkép:', { timeout: 15_000 });

  await page.getByRole('button', { name: 'Rétegek' }).click();
  await page.getByRole('button', { name: 'Útvonalak betöltése ezen a területen' }).click();
  await expect(page.locator('.statusbar')).toContainText('Részleges offline útvonalnézet: 0 útvonal • 1 chunk hiányzik', { timeout: 20_000 });
  expect(simulatedNetworkFailures).toBe(1);

  // A transient disconnect must not poison the cached index; retrying after reconnect
  // should request the still-missing chunk and complete the viewport.
  await context.setOffline(false);
  await page.getByRole('button', { name: 'Útvonalak betöltése ezen a területen' }).click();
  await expect(page.locator('.statusbar')).toContainText('Térképrész útvonalai: 1 útvonal', { timeout: 20_000 });
  await expect.poll(() => catalogRequests).toBeGreaterThanOrEqual(2);
  expect(oldChunkRequests).toBeGreaterThan(0);
  expect(newChunkRequests).toBeGreaterThan(1);
});

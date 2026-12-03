import { test, expect } from '@playwright/test';
import { createHash } from 'node:crypto';
import { deflateSync } from 'node:zlib';

const packageSize = 4 * 1024 * 1024 + 128;
const packageBytes = Buffer.alloc(packageSize);
for (let index = 0; index < packageBytes.length; index += 1) packageBytes[index] = index % 251;
const packageSha256 = createHash('sha256').update(packageBytes).digest('hex');
function crc32(bytes: Buffer): number {
  let crc = 0xffffffff;
  for (const byte of bytes) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit += 1) crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Buffer): Buffer {
  const name = Buffer.from(type, 'ascii');
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  const checksum = Buffer.alloc(4);
  checksum.writeUInt32BE(crc32(Buffer.concat([name, data])));
  return Buffer.concat([length, name, data, checksum]);
}

function transparentPng(): Buffer {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(1, 0);
  header.writeUInt32BE(1, 4);
  header[8] = 8;
  header[9] = 6;
  const pixel = Buffer.from([0, 0, 0, 0, 0]);
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    pngChunk('IHDR', header),
    pngChunk('IDAT', deflateSync(pixel)),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

const blankTile = transparentPng();

test('offline route data persists and PMTiles ranges work without network', async ({ page, context }) => {
  await page.route('**/__fixtures__/hu.pmtiles', async route => {
    const range = route.request().headers().range;
    if (!range) {
      await route.fulfill({ status: 200, body: packageBytes });
      return;
    }
    const match = /^bytes=(\d+)-(\d+)$/.exec(range);
    if (!match) {
      await route.fulfill({ status: 416, headers: { 'Content-Range': `bytes */${packageSize}` } });
      return;
    }
    const start = Number(match[1]);
    const end = Math.min(Number(match[2]), packageSize - 1);
    await route.fulfill({
      status: 206,
      body: packageBytes.subarray(start, end + 1),
      headers: {
        'Accept-Ranges': 'bytes',
        'Content-Range': `bytes ${start}-${end}/${packageSize}`,
        'Content-Length': String(end - start + 1),
        'Content-Type': 'application/vnd.pmtiles',
      },
    });
  });

  await page.goto('/offline-test.html');
  await page.evaluate(async () => {
    await new Promise<void>((resolve, reject) => {
      const request = indexedDB.deleteDatabase('turaterkep-offline');
      request.onsuccess = () => resolve();
      request.onerror = () => reject(request.error);
      request.onblocked = () => reject(new Error('Offline DB deletion blocked'));
    });
    await navigator.serviceWorker.getRegistrations().then(registrations =>
      Promise.all(registrations.map(registration => registration.unregister())),
    );
  });
  await page.reload();

  await page.getByRole('button', { name: 'Útvonal-index és chunk mentése' }).click();
  await expect(page.locator('#result')).toContainText('"saved":true');
  await page.reload();
  await page.getByRole('button', { name: 'Mentett útvonaladatok ellenőrzése' }).click();
  await expect(page.locator('#result')).toContainText('"indexRestored":true');
  await expect(page.locator('#result')).toContainText('"chunkRestored":true');
  await expect(page.locator('#result')).toContainText('"featureCount":1');

  await page.getByRole('button', { name: 'PMTiles csomag letöltése' }).click();
  await expect(page.locator('#result')).toContainText('"downloaded":true');
  await expect(page.locator('#result')).toContainText('"interrupted":true');
  await expect(page.locator('#result')).toContainText('"resumed":true');
  await expect(page.locator('#result')).toContainText('"size":4194432');
  await expect(page.locator('#result')).toContainText('"resumedRanges":["bytes=4194304-4194431"]');

  await page.getByRole('button', { name: 'Service worker regisztrálása' }).click();
  await expect(page.locator('#result')).toContainText('"registered":true');
  await page.reload();
  await page.evaluate(async () => {
    await navigator.serviceWorker.ready;
    if (!navigator.serviceWorker.controller) {
      await new Promise<void>(resolve => navigator.serviceWorker.addEventListener('controllerchange', () => resolve(), { once: true }));
    }
  });

  await context.setOffline(true);
  const offlineRange = await page.evaluate(async () => {
    const response = await fetch('/offline-packages/hu.pmtiles', {
      headers: { Range: 'bytes=4194300-4194310' },
    });
    return {
      status: response.status,
      contentRange: response.headers.get('Content-Range'),
      bytes: [...new Uint8Array(await response.arrayBuffer())],
    };
  });
  expect(offlineRange.status).toBe(206);
  expect(offlineRange.contentRange).toBe('bytes 4194300-4194310/4194432');
  expect(offlineRange.bytes).toEqual(Array.from({ length: 11 }, (_, index) => (4194300 + index) % 251));
  await context.setOffline(false);
});


test('main map loads hiking routes through the API and exposes layer controls', async ({ page }) => {
  await page.route('https://tile.openstreetmap.org/**', route => route.fulfill({ status: 200, contentType: 'image/png', body: blankTile }));
  await page.route('**/api/routes?*', route => route.fulfill({
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify({
      type: 'FeatureCollection',
      features: [{
        type: 'Feature',
        id: 'relation-123',
        properties: {
          relation_id: 123,
          name: 'Teszt körtúra',
          ref: 'TEST-1',
          network: 'lwn',
          operator: '',
          osmc_symbol: '',
          distance: '12',
          official: false,
          official_source: '',
          official_verified_at: '',
        },
        geometry: {
          type: 'MultiLineString',
          coordinates: [[[19.0, 47.5], [19.1, 47.6]]],
        },
      }],
    }),
  }));

  await page.route(/waymarkedtrails|openfreemap|mapterhorn/, route => route.abort());
  await page.goto('/');
  await page.getByRole('button', { name: 'Rétegek' }).click();
  const loadRoutes = page.getByRole('button', { name: 'Útvonalak betöltése ezen a területen' });
  await expect(loadRoutes).toBeEnabled({ timeout: 15_000 });
  await loadRoutes.click();
  await expect(page.locator('.statusbar')).toContainText('Betöltve: 1 útvonal');
  await expect(page.locator('.statusbar')).toContainText('offline mentés frissítve');
  await expect(page.getByText('Egyéb OSM túraútvonalak')).toBeVisible();
  await expect(page.getByText('Hivatalos útvonalak')).toBeVisible();
});

test('offline panel lists server packages and blocks packages without checksums', async ({ page }) => {
  await page.route('https://tile.openstreetmap.org/**', route => route.abort());
  await page.route('**/api/offline/countries', route => route.fulfill({
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify({
      count: 1,
      packages: [{
        code: 'hu',
        name: 'HU',
        format: 'pmtiles',
        size_bytes: 2 * 1024 * 1024,
        sha256: null,
        download_url: '/api/offline/countries/hu/download',
        routes_size_bytes: null,
        routes_sha256: null,
        routes_version: null,
        routes_download_url: null,
        routes_indexed: false,
      }],
    }),
  }));

  await page.route(/waymarkedtrails|openfreemap|mapterhorn/, route => route.abort());
  await page.goto('/');
  await page.getByRole('button', { name: /Offline térképek/ }).click();
  const packageRow = page.locator('.package-row').filter({ hasText: 'HU' });
  await expect(packageRow).toBeVisible();
  await expect(packageRow).toContainText('Hiányzó SHA-256');
  await expect(packageRow.getByRole('button', { name: 'Nem ellenőrzött' })).toBeDisabled();
});

test('parallel requests for the same offline package are serialized', async ({ page }) => {
  let activeRequests = 0;
  let maximumActiveRequests = 0;
  await page.route('**/__fixtures__/hu.pmtiles', async route => {
    const range = route.request().headers().range;
    if (!range) {
      await route.fulfill({ status: 200, body: packageBytes });
      return;
    }
    const match = /^bytes=(\d+)-(\d+)$/.exec(range);
    if (!match) {
      await route.fulfill({ status: 416, headers: { 'Content-Range': 'bytes */' + packageSize } });
      return;
    }
    activeRequests += 1;
    maximumActiveRequests = Math.max(maximumActiveRequests, activeRequests);
    await new Promise(resolve => setTimeout(resolve, 40));
    const start = Number(match[1]);
    const end = Math.min(Number(match[2]), packageSize - 1);
    activeRequests -= 1;
    await route.fulfill({
      status: 206,
      body: packageBytes.subarray(start, end + 1),
      headers: {
        'Accept-Ranges': 'bytes',
        'Content-Range': 'bytes ' + start + '-' + end + '/' + packageSize,
        'Content-Length': String(end - start + 1),
        'Content-Type': 'application/vnd.pmtiles',
      },
    });
  });

  await page.goto('/offline-test.html');
  await page.evaluate(async () => {
    await new Promise<void>((resolve, reject) => {
      const request = indexedDB.deleteDatabase('turaterkep-offline');
      request.onsuccess = () => resolve();
      request.onerror = () => reject(request.error);
    });
  });
  await page.reload();
  await page.getByRole('button', { name: 'Párhuzamos PMTiles letöltések tesztje' }).click();
  await expect(page.locator('#result')).toContainText('"concurrentDownloads":true');
  expect(maximumActiveRequests).toBe(1);
});

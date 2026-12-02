import { test, expect } from '@playwright/test';
import { createHash } from 'node:crypto';

const packageSize = 4 * 1024 * 1024 + 128;
const packageBytes = Buffer.alloc(packageSize);
for (let index = 0; index < packageBytes.length; index += 1) packageBytes[index] = index % 251;
const packageSha256 = createHash('sha256').update(packageBytes).digest('hex');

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

import { test, expect } from '@playwright/test';
import type { Page } from '@playwright/test';

const noTiles = (page: Page) => page.route('https://tile.openstreetmap.org/**', route => route.abort());

test('place search lists results, moves the map and reports outages', async ({ page }) => {
  await noTiles(page);
  let fail = false;
  await page.route('**/api/search?*', route => fail ? route.fulfill({ status: 502, body: '{}' }) : route.fulfill({
    json: { results: [{ name: 'Kékestető, Mátra', type: 'peak', lat: 47.87, lon: 20.01, bounds: [20.0, 47.86, 20.02, 47.88] }] },
  }));
  const routeRequests: URL[] = [];
  await page.route('**/api/routes?*', route => {
    routeRequests.push(new URL(route.request().url()));
    return route.fulfill({ json: { type: 'FeatureCollection', features: [] } });
  });
  await page.goto('/');
  await page.getByRole('button', { name: 'Rétegek' }).click();
  await page.getByRole('button', { name: 'Útvonalak betöltése ezen a területen' }).click();
  await expect(page.locator('.statusbar')).toContainText('Betöltve: 0');
  await page.getByRole('button', { name: '×' }).click();

  const input = page.getByLabel('Hely keresése');
  await input.fill('kékes');
  await input.press('Enter');
  await page.locator('.search-results button').filter({ hasText: 'Kékestető' }).click();
  await expect(page.locator('.search-results')).toHaveCount(0);
  await expect.poll(() => Number(routeRequests[routeRequests.length - 1].searchParams.get('west')), { timeout: 15_000 }).toBeGreaterThan(19.8);

  fail = true;
  await input.fill('galya');
  await input.press('Enter');
  await expect(page.locator('.search-results')).toContainText('nem érhető el');
});

test('recording survives a temporary GPS signal loss', async ({ page }) => {
  await noTiles(page);
  await page.addInitScript(() => {
    let success: PositionCallback;
    let failure: PositionErrorCallback;
    const fix = (latitude: number) => success({
      coords: { latitude, longitude: 19, accuracy: 5, altitude: null, altitudeAccuracy: null, heading: null, speed: null },
      timestamp: Date.now(),
    } as GeolocationPosition);
    Object.defineProperty(navigator, 'geolocation', { configurable: true, value: {
      watchPosition(ok: PositionCallback, error: PositionErrorCallback) { success = ok; failure = error; fix(47.5); return 1; },
      clearWatch() { success = () => undefined; },
    } });
    Object.assign(window, {
      __fix: fix,
      __timeout: () => failure({ code: 3, message: '', PERMISSION_DENIED: 1, POSITION_UNAVAILABLE: 2, TIMEOUT: 3 }),
    });
  });
  await page.goto('/');
  await page.getByRole('button', { name: /Túra rögzítése/ }).click();
  await page.getByRole('button', { name: 'Túra rögzítésének indítása' }).click();
  await expect(page.locator('.statusbar')).toContainText('1 GPS-pont');
  await page.evaluate(() => (window as unknown as { __timeout: () => void }).__timeout());
  await expect(page.locator('.statusbar')).toContainText('Nincs GPS-jel');
  await expect(page.locator('.track-stats')).toContainText('Rögzítés folyamatban');
  await page.evaluate(() => (window as unknown as { __fix: (latitude: number) => void }).__fix(47.501));
  await expect(page.locator('.statusbar')).toContainText('2 GPS-pont');
});

test('an outdated installed package is offered as an update', async ({ page }) => {
  await noTiles(page);
  await page.route('**/api/offline/countries', route => route.fulfill({ json: { count: 1, packages: [{
    code: 'hu', name: 'HU', format: 'pmtiles', size_bytes: 100, sha256: 'b'.repeat(64), download_url: '/x',
    routes_size_bytes: null, routes_sha256: null, routes_download_url: null,
  }] } }));
  await page.goto('/offline-test.html');
  await page.evaluate(async () => {
    const modulePath = '/src/offlineStore.ts';
    const store = await import(/* @vite-ignore */ modulePath);
    await store.listOfflinePackages();
    const db = await new Promise<IDBDatabase>(resolve => {
      const request = indexedDB.open('turaterkep-offline');
      request.onsuccess = () => resolve(request.result);
    });
    await new Promise<void>(resolve => {
      const tx = db.transaction('packages', 'readwrite');
      tx.objectStore('packages').put({ code: 'hu', sizeBytes: 90, sha256: 'a'.repeat(64), chunkSize: 4194304, totalChunks: 1, downloadedChunks: [0], completed: true, updatedAt: 1 });
      tx.oncomplete = () => resolve();
    });
    db.close();
  });
  await page.goto('/');
  await page.getByRole('button', { name: /Offline térképek/ }).click();
  await expect(page.getByRole('button', { name: 'Frissítés' })).toBeEnabled();
});

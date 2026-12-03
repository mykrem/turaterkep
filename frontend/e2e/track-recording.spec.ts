import { test, expect } from '@playwright/test';

test('records GPS points offline, recovers a paused track and exports GPX', async ({ page, context }) => {
  await page.addInitScript(() => {
    let nextId = 1;
    const watchers = new Map<number, PositionCallback>();
    let current = { latitude: 47.5, longitude: 19, accuracy: 8 };
    const position = (): GeolocationPosition => ({
      coords: {
        latitude: current.latitude, longitude: current.longitude, accuracy: current.accuracy,
        altitude: null, altitudeAccuracy: null, heading: null, speed: null,
      },
      timestamp: Date.now(),
    });
    Object.defineProperty(navigator, 'geolocation', {
      configurable: true,
      value: {
        watchPosition(success: PositionCallback) {
          const id = nextId++;
          watchers.set(id, success);
          success(position());
          return id;
        },
        clearWatch(id: number) { watchers.delete(id); },
        getCurrentPosition(success: PositionCallback) { success(position()); },
      },
    });
    (window as typeof window & { __setMockLocation?: (value: typeof current) => void }).__setMockLocation = value => {
      current = value;
      watchers.forEach(callback => callback(position()));
    };
  });
  await page.route('https://tile.openstreetmap.org/**', route => route.abort());

  await page.route(/waymarkedtrails|openfreemap|mapterhorn/, route => route.abort());
  await page.goto('/');
  await page.getByRole('button', { name: /Túra rögzítése/ }).click();
  await context.setOffline(true);
  await page.getByRole('button', { name: 'Túra rögzítésének indítása' }).click();
  await expect(page.locator('.statusbar')).toContainText('1 GPS-pont', { timeout: 15_000 });

  await page.evaluate(() => (window as typeof window & { __setMockLocation: (value: { latitude: number; longitude: number; accuracy: number }) => void }).__setMockLocation({ latitude: 47.5001, longitude: 19.0001, accuracy: 8 }));
  await expect(page.locator('.statusbar')).toContainText('2 GPS-pont', { timeout: 15_000 });
  await page.getByRole('button', { name: 'Rögzítés szüneteltetése' }).click();
  await expect(page.locator('.track-stats')).toContainText('Szüneteltetve');

  await context.setOffline(false);
  await page.reload();
  await page.getByRole('button', { name: /Túra rögzítése/ }).click();
  await expect(page.locator('.track-stats')).toContainText('Szüneteltetve', { timeout: 15_000 });
  await expect(page.locator('.track-stats')).toContainText('2 GPS-pont');

  await page.getByRole('button', { name: 'Rögzítés folytatása' }).click();
  await expect(page.locator('.statusbar')).toContainText('3 GPS-pont', { timeout: 15_000 });
  await page.evaluate(() => (window as typeof window & { __setMockLocation: (value: { latitude: number; longitude: number; accuracy: number }) => void }).__setMockLocation({ latitude: 47.5002, longitude: 19.0002, accuracy: 8 }));
  await expect(page.locator('.statusbar')).toContainText('4 GPS-pont', { timeout: 15_000 });
  await page.getByRole('button', { name: 'Túra befejezése és mentése' }).click();
  await expect(page.locator('.track-stats')).toContainText('Befejezve');

  const downloadPromise = page.waitForEvent('download');
  await page.getByRole('button', { name: 'GPX exportálása' }).click();
  const download = await downloadPromise;
  expect(download.suggestedFilename()).toMatch(/\.gpx$/);
});

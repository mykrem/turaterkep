import { test, expect } from '@playwright/test';

test('records GPS points offline, recovers a paused track and exports GPX', async ({ page, context }) => {
  await context.grantPermissions(['geolocation']);
  await context.setGeolocation({ latitude: 47.5000, longitude: 19.0000, accuracy: 8 });
  await page.route('https://tile.openstreetmap.org/**', route => route.abort());

  await page.goto('/');
  await page.getByRole('button', { name: /Túra rögzítése/ }).click();
  await page.getByRole('button', { name: 'Túra rögzítésének indítása' }).click();
  await expect(page.locator('.statusbar')).toContainText('1 GPS-pont', { timeout: 15_000 });

  await context.setGeolocation({ latitude: 47.5001, longitude: 19.0001, accuracy: 8 });
  await expect(page.locator('.statusbar')).toContainText('2 GPS-pont', { timeout: 15_000 });
  await page.getByRole('button', { name: 'Rögzítés szüneteltetése' }).click();
  await expect(page.locator('.track-stats')).toContainText('Szüneteltetve');

  await page.reload();
  await page.getByRole('button', { name: /Túra rögzítése/ }).click();
  await expect(page.locator('.track-stats')).toContainText('Szüneteltetve', { timeout: 15_000 });
  await expect(page.locator('.track-stats')).toContainText('2 GPS-pont');

  await page.getByRole('button', { name: 'Rögzítés folytatása' }).click();
  await context.setGeolocation({ latitude: 47.5002, longitude: 19.0002, accuracy: 8 });
  await expect(page.locator('.statusbar')).toContainText('3 GPS-pont', { timeout: 15_000 });
  await page.getByRole('button', { name: 'Túra befejezése és mentése' }).click();
  await expect(page.locator('.track-stats')).toContainText('Befejezve');

  const downloadPromise = page.waitForEvent('download');
  await page.getByRole('button', { name: 'GPX exportálása' }).click();
  const download = await downloadPromise;
  expect(download.suggestedFilename()).toMatch(/\.gpx$/);
});

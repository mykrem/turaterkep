import { test, expect } from '@playwright/test';
import { matchPositionToRoute } from '../src/navigation';

test('matches GPS fixes to LineString and MultiLineString route geometry', () => {
  const line: GeoJSON.LineString = {
    type: 'LineString',
    coordinates: [[19, 47], [19.01, 47]],
  };
  const onRoute = matchPositionToRoute(line, [19.005, 47.0001]);
  expect(onRoute).not.toBeNull();
  expect(onRoute!.distanceFromRoute).toBeLessThan(12);
  expect(onRoute!.progressMeters).toBeGreaterThan(300);
  expect(onRoute!.remainingMeters).toBeGreaterThan(300);

  const multi: GeoJSON.MultiLineString = {
    type: 'MultiLineString',
    coordinates: [
      [[19, 47], [19.005, 47]],
      [[19.01, 47], [19.015, 47]],
    ],
  };
  const laterPart = matchPositionToRoute(multi, [19.0125, 47]);
  expect(laterPart).not.toBeNull();
  expect(laterPart!.progressMeters).toBeGreaterThan(500);
  expect(laterPart!.distanceFromRoute).toBeLessThan(1);
});

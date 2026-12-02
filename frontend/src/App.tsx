import { useEffect, useRef, useState } from 'react';
import maplibregl, { Map as MapLibreMap, StyleSpecification } from 'maplibre-gl';
import { PMTiles, Protocol } from 'pmtiles';
import {
  deleteOfflinePackage,
  downloadCountryPackage,
  listOfflinePackages,
  getCachedRoutes,
  saveRouteCache,
  getCachedRouteIndex,
  saveRouteIndex,
  getCachedRouteChunk,
  saveRouteChunk,
  CountryRouteIndex,
  RouteChunkDescriptor,
  OfflinePackageMeta,
} from './offlineStore';

type RouteProperties = {
  relation_id: number;
  name: string;
  ref: string;
  network: string;
  operator: string;
  osmc_symbol: string;
  distance: string;
  official: boolean;
  official_source: string;
  official_verified_at: string;
};
type CountryPackage = { code: string; name: string; format: string; size_bytes: number; sha256: string | null; download_url: string; routes_size_bytes: number | null; routes_sha256: string | null; routes_version?: string | null; routes_download_url: string | null; routes_indexed?: boolean };
type DownloadState = { received: number; total: number; active: boolean };

const countryNames = new Intl.DisplayNames(['hu'], { type: 'region' });
const pmtilesProtocol = new Protocol();
const formatBytes = (bytes: number) => bytes >= 1024 ** 3
  ? (bytes / 1024 ** 3).toFixed(1) + ' GB'
  : (bytes / 1024 ** 2).toFixed(0) + ' MB';

type RouteBounds = { south: number; west: number; north: number; east: number };

function clipRouteLine(coordinates: number[][], bounds: RouteBounds): number[][][] {
  const parts: number[][][] = [];
  let current: number[][] = [];
  for (let index = 0; index < coordinates.length - 1; index += 1) {
    const first = coordinates[index];
    const second = coordinates[index + 1];
    const x0 = first[0], y0 = first[1];
    const x1 = second[0], y1 = second[1];
    const dx = x1 - x0, dy = y1 - y0;
    let lower = 0, upper = 1;
    for (const [p, q] of [
      [-dx, x0 - bounds.west],
      [dx, bounds.east - x0],
      [-dy, y0 - bounds.south],
      [dy, bounds.north - y0],
    ]) {
      if (p === 0) {
        if (q < 0) { lower = 1; upper = 0; break; }
        continue;
      }
      const ratio = q / p;
      if (p < 0) lower = Math.max(lower, ratio);
      else upper = Math.min(upper, ratio);
      if (lower > upper) break;
    }
    if (lower > upper) {
      if (current.length >= 2) parts.push(current);
      current = [];
      continue;
    }
    const start = [x0 + lower * dx, y0 + lower * dy];
    const end = [x0 + upper * dx, y0 + upper * dy];
    if (current.length > 0 && (current[current.length - 1][0] !== start[0] || current[current.length - 1][1] !== start[1])) {
      if (current.length >= 2) parts.push(current);
      current = [];
    }
    if (current.length === 0) current.push(start);
    if (current[current.length - 1][0] !== end[0] || current[current.length - 1][1] !== end[1]) current.push(end);
  }
  if (current.length >= 2) parts.push(current);
  return parts;
}

function clipRouteFeatures(
  features: GeoJSON.Feature<GeoJSON.Geometry, RouteProperties>[],
  bounds: RouteBounds,
): GeoJSON.FeatureCollection<GeoJSON.Geometry, RouteProperties> {
  const byId = new Map<string, GeoJSON.Feature<GeoJSON.Geometry, RouteProperties>>();
  for (const feature of features) {
    const geometry = feature.geometry;
    if (!geometry) continue;
    const lines: number[][][] = geometry.type === 'MultiLineString'
      ? geometry.coordinates as number[][][]
      : geometry.type === 'LineString'
        ? [geometry.coordinates as number[][]]
        : [];
    const clipped = lines.flatMap(line => clipRouteLine(line, bounds));
    if (clipped.length === 0) continue;
    const id = String(feature.id ?? feature.properties?.relation_id ?? '');
    if (!id) continue;
    byId.set(id, {
      ...feature,
      geometry: { type: 'MultiLineString', coordinates: clipped } as GeoJSON.MultiLineString,
    });
  }
  return { type: 'FeatureCollection', features: [...byId.values()] };
}

async function mapWithConcurrency<T, R>(
  items: T[],
  concurrency: number,
  worker: (item: T) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let nextIndex = 0;
  const workers = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (true) {
      const index = nextIndex++;
      if (index >= items.length) return;
      results[index] = await worker(items[index]);
    }
  });
  await Promise.all(workers);
  return results;
}

const onlineStyle: StyleSpecification = {
  version: 8,
  sources: {
    osm: {
      type: 'raster',
      tiles: ['https://tile.openstreetmap.org/{z}/{x}/{y}.png'],
      tileSize: 256,
      attribution: '© <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> közreműködők',
    },
  },
  layers: [{ id: 'osm', type: 'raster', source: 'osm' }],
};

function offlineStyle(archiveUrl: string): StyleSpecification {
  return {
    version: 8,
    sources: {
      offline: {
        type: 'vector',
        url: `pmtiles://${archiveUrl}`,
        attribution: '© OpenStreetMap közreműködők',
      },
    },
    layers: [
      { id: 'background', type: 'background', paint: { 'background-color': '#edf0e8' } },
      { id: 'water', type: 'fill', source: 'offline', 'source-layer': 'water', filter: ['==', '$type', 'Polygon'], paint: { 'fill-color': '#a9cddd' } },
      { id: 'landcover', type: 'fill', source: 'offline', 'source-layer': 'landcover', paint: { 'fill-color': '#dce8d1', 'fill-opacity': 0.8 } },
      { id: 'landuse', type: 'fill', source: 'offline', 'source-layer': 'landuse', paint: { 'fill-color': '#e5e5d6', 'fill-opacity': 0.45 } },
      { id: 'park', type: 'fill', source: 'offline', 'source-layer': 'park', paint: { 'fill-color': '#b9d7a8', 'fill-opacity': 0.75 } },
      { id: 'waterway', type: 'line', source: 'offline', 'source-layer': 'waterway', paint: { 'line-color': '#80b9d0', 'line-width': 1.4 } },
      { id: 'transportation-casing', type: 'line', source: 'offline', 'source-layer': 'transportation', paint: { 'line-color': '#c4bcae', 'line-width': ['interpolate', ['linear'], ['zoom'], 5, 0.5, 14, 5] } },
      { id: 'transportation', type: 'line', source: 'offline', 'source-layer': 'transportation', paint: { 'line-color': '#fffdf8', 'line-width': ['interpolate', ['linear'], ['zoom'], 5, 0.25, 14, 3] } },
      { id: 'building', type: 'fill', source: 'offline', 'source-layer': 'building', minzoom: 13, paint: { 'fill-color': '#d2cfc5', 'fill-outline-color': '#c1beb4' } },
      { id: 'boundary', type: 'line', source: 'offline', 'source-layer': 'boundary', paint: { 'line-color': '#9d9a8f', 'line-dasharray': [2, 2], 'line-width': 1 } },
    ],
  };
}

export default function App() {
  const mapNode = useRef<HTMLDivElement>(null);
  const mapRef = useRef<MapLibreMap | null>(null);
  const routeDataRef = useRef<GeoJSON.FeatureCollection<GeoJSON.Geometry, RouteProperties>>({ type: 'FeatureCollection', features: [] });
  const downloadControllers = useRef<Record<string, AbortController>>({});
  const routeRequestRef = useRef<AbortController | null>(null);
  const routeRequestIdRef = useRef(0);
  const routeDebounceRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const routeLoadEnabledRef = useRef(false);
  const offlineCountryRef = useRef<string | null>(null);
  const mapReadyRef = useRef(false);
  const routeCatalogRef = useRef<{ fetchedAt: number; packages: CountryPackage[] } | null>(null);
  const [mapReady, setMapReady] = useState(false);
  const [routesVisible, setRoutesVisible] = useState(true);
  const [officialVisible, setOfficialVisible] = useState(true);
  const [status, setStatus] = useState('Térkép betöltése…');
  const [panel, setPanel] = useState<'layers' | 'offline' | null>(null);
  const [packages, setPackages] = useState<CountryPackage[]>([]);
  const [installed, setInstalled] = useState<OfflinePackageMeta[]>([]);
  const [downloads, setDownloads] = useState<Record<string, DownloadState>>({});
  const [packagesLoading, setPackagesLoading] = useState(false);
  const [packageError, setPackageError] = useState('');
  const [offlineCountry, setOfflineCountry] = useState<string | null>(null);
  offlineCountryRef.current = offlineCountry;
  mapReadyRef.current = mapReady;

  function cancelRouteLoad() {
    if (routeDebounceRef.current !== null) {
      clearTimeout(routeDebounceRef.current);
      routeDebounceRef.current = null;
    }
    routeRequestIdRef.current += 1;
    routeRequestRef.current?.abort();
    routeRequestRef.current = null;
  }

  function scheduleRouteLoad(delay = 280) {
    if (!routeLoadEnabledRef.current) return;
    if (routeDebounceRef.current !== null) clearTimeout(routeDebounceRef.current);
    routeRequestIdRef.current += 1;
    routeRequestRef.current?.abort();
    routeRequestRef.current = null;
    routeDebounceRef.current = setTimeout(() => {
      routeDebounceRef.current = null;
      void loadRoutes(false);
    }, delay);
  }

  function addRouteLayers(map: MapLibreMap) {
    if (!map.getSource('hiking-routes')) {
      map.addSource('hiking-routes', { type: 'geojson', data: routeDataRef.current });
    }
    if (!map.getLayer('hiking-routes-line')) {
      map.addLayer({
        id: 'hiking-routes-line', type: 'line', source: 'hiking-routes',
        filter: ['==', ['get', 'official'], false],
        paint: { 'line-color': '#647b65', 'line-width': 2.5, 'line-opacity': 0.9 },
      });
    }
    if (!map.getLayer('official-routes-line')) {
      map.addLayer({
        id: 'official-routes-line', type: 'line', source: 'hiking-routes',
        filter: ['==', ['get', 'official'], true],
        paint: { 'line-color': '#e27b36', 'line-width': 4, 'line-opacity': 1 },
      });
    }
    map.setLayoutProperty('hiking-routes-line', 'visibility', routesVisible ? 'visible' : 'none');
    map.setLayoutProperty('official-routes-line', 'visibility', officialVisible ? 'visible' : 'none');
  }

  useEffect(() => {
    if (!mapNode.current || mapRef.current) return;
    maplibregl.addProtocol('pmtiles', pmtilesProtocol.tile);
    const map = new maplibregl.Map({
      container: mapNode.current,
      center: [19.04, 47.5],
      zoom: 6,
      minZoom: 3,
      style: onlineStyle,
    });
    mapRef.current = map;
    map.addControl(new maplibregl.NavigationControl(), 'top-right');
    map.addControl(new maplibregl.ScaleControl({ unit: 'metric' }), 'bottom-left');
    map.on('style.load', () => {
      addRouteLayers(map);
      setMapReady(true);
    });
    map.on('error', event => {
      if (event.error) setStatus('Térképhiba: ' + event.error.message);
    });
    map.on('moveend', () => scheduleRouteLoad());
    return () => {
      cancelRouteLoad();
      map.remove();
      maplibregl.removeProtocol('pmtiles');
      mapRef.current = null;
    };
  }, []);

  useEffect(() => {
    const map = mapRef.current;
    if (!map || !mapReady) return;
    if (map.getLayer('hiking-routes-line')) map.setLayoutProperty('hiking-routes-line', 'visibility', routesVisible ? 'visible' : 'none');
    if (map.getLayer('official-routes-line')) map.setLayoutProperty('official-routes-line', 'visibility', officialVisible ? 'visible' : 'none');
  }, [routesVisible, officialVisible, mapReady]);

  useEffect(() => {
    if (panel !== 'offline') return;
    let active = true;
    setPackagesLoading(true);
    setPackageError('');
    Promise.all([
      fetch('/api/offline/countries').then(response => {
        if (!response.ok) throw new Error('HTTP ' + response.status);
        return response.json();
      }),
      listOfflinePackages(),
    ]).then(([data, local]) => {
      if (!active) return;
      setPackages(data.packages ?? []);
      setInstalled(local);
    }).catch(error => {
      if (active) setPackageError(error instanceof Error ? error.message : 'Ismeretlen hiba');
      listOfflinePackages().then(local => { if (active) setInstalled(local); }).catch(() => undefined);
    }).finally(() => { if (active) setPackagesLoading(false); });
    return () => { active = false; };
  }, [panel]);

  async function refreshInstalled() {
    setInstalled(await listOfflinePackages());
  }

  async function startDownload(item: CountryPackage) {
    const controller = new AbortController();
    downloadControllers.current[item.code] = controller;
    setDownloads(current => ({ ...current, [item.code]: { received: current[item.code]?.received ?? 0, total: item.size_bytes, active: true } }));
    try {
      await navigator.storage?.persist?.();
      await downloadCountryPackage(
        item.code,
        item.size_bytes,
        item.sha256 ?? '',
        item.download_url,
        (received, total) => setDownloads(current => ({ ...current, [item.code]: { received, total, active: true } })),
        controller.signal,
      );
      await refreshInstalled();
      setStatus(`${countryNames.of(item.code.toUpperCase()) ?? item.name} offline térképe elérhető.`);
    } catch (error) {
      if (error instanceof DOMException && error.name === 'AbortError') {
        setStatus('Letöltés megszakítva. A már letöltött részek megmaradtak.');
      } else {
        setPackageError(error instanceof Error ? error.message : 'A letöltés nem sikerült.');
      }
    } finally {
      delete downloadControllers.current[item.code];
      setDownloads(current => ({ ...current, [item.code]: { ...current[item.code], active: false, total: item.size_bytes, received: current[item.code]?.received ?? 0 } }));
      await refreshInstalled();
    }
  }

  async function removePackage(code: string) {
    await deleteOfflinePackage(code);
    await refreshInstalled();
    if (offlineCountry === code) restoreOnlineMap();
  }

  async function useOfflineMap(code: string) {
    const map = mapRef.current;
    if (!map) return;
    try {
      cancelRouteLoad();
      routeDataRef.current = { type: 'FeatureCollection', features: [] };
      const archiveUrl = new URL(`/offline-packages/${code}.pmtiles`, window.location.origin).toString();
      const archive = new PMTiles(archiveUrl);
      pmtilesProtocol.add(archive);
      const header = await archive.getHeader();
      const routeMessage = 'Az útvonalak nézetenként, igény szerint töltődnek be; a korábban megnyitott területek offline gyorsítótárból is elérhetők.';
      map.setStyle(offlineStyle(archiveUrl));
      map.once('style.load', () => map.flyTo({ center: [header.centerLon, header.centerLat], zoom: Math.max(5, Math.min(9, header.maxZoom - 3)) }));
      offlineCountryRef.current = code;
      setOfflineCountry(code);
      setPanel(null);
      setStatus(`Offline térkép: ${countryNames.of(code.toUpperCase()) ?? code.toUpperCase()} • ${routeMessage}`);
    } catch (error) {
      setStatus('Az offline térkép nem nyitható meg: ' + (error instanceof Error ? error.message : 'ismeretlen hiba'));
    }
  }

  function restoreOnlineMap() {
    const map = mapRef.current;
    if (!map) return;
    cancelRouteLoad();
    routeDataRef.current = { type: 'FeatureCollection', features: [] };
    offlineCountryRef.current = null;
    setOfflineCountry(null);
    map.setStyle(onlineStyle);
    if (routeLoadEnabledRef.current) {
      map.once('style.load', () => scheduleRouteLoad(120));
    }
    setStatus('Online térkép • OpenStreetMap');
  }

  async function loadRoutes(manual = true, retryStaleIndex = false) {
    if (manual) routeLoadEnabledRef.current = true;
    const map = mapRef.current;
    if (!map || !mapReadyRef.current) return;

    const requestId = ++routeRequestIdRef.current;
    routeRequestRef.current?.abort();
    const controller = new AbortController();
    routeRequestRef.current = controller;
    const isCurrent = () => requestId === routeRequestIdRef.current && !controller.signal.aborted;
    const country = offlineCountryRef.current;
    const b = map.getBounds();
    const bounds = {
      south: b.getSouth(),
      west: b.getWest(),
      north: b.getNorth(),
      east: b.getEast(),
    };
    const params = new URLSearchParams({
      south: bounds.south.toFixed(5),
      west: bounds.west.toFixed(5),
      north: bounds.north.toFixed(5),
      east: bounds.east.toFixed(5),
    });

    try {
      if (country) {
        setStatus('Offline útvonal-chunkok ellenőrzése…');
        try {
          let packageInfo: CountryPackage | undefined;
          const catalogCache = routeCatalogRef.current;
          if (catalogCache && Date.now() - catalogCache.fetchedAt < 60_000) {
            packageInfo = catalogCache.packages.find(item => item.code === country);
          } else {
            try {
              const catalogResponse = await fetch('/api/offline/countries', { signal: controller.signal });
              if (catalogResponse.ok) {
                const catalogData = await catalogResponse.json() as { packages?: CountryPackage[] };
                const catalogPackages = catalogData.packages ?? [];
                routeCatalogRef.current = { fetchedAt: Date.now(), packages: catalogPackages };
                packageInfo = catalogPackages.find(item => item.code === country);
              }
            } catch (error) {
              if (controller.signal.aborted) throw error;
              // Continue with the last locally verified index when the catalogue is offline.
            }
          }
          if (!isCurrent()) return;

          let routeIndex: CountryRouteIndex | null = null;
          let routeIndexSha256: string | null = packageInfo?.routes_sha256 ?? null;
          if (packageInfo?.routes_indexed && packageInfo.routes_sha256) {
            const cachedIndex = await getCachedRouteIndex(country, packageInfo.routes_sha256);
            if (cachedIndex) {
              routeIndex = cachedIndex.index;
              routeIndexSha256 = cachedIndex.sha256;
            } else {
              const indexResponse = await fetch(`/api/offline/countries/${country}/route-index`, {
                signal: controller.signal,
                cache: 'no-store',
              });
              if (!indexResponse.ok) throw new Error('HTTP ' + indexResponse.status);
              const responseDigest = indexResponse.headers.get('X-Content-SHA256');
              if (responseDigest && responseDigest.toLowerCase() !== packageInfo.routes_sha256.toLowerCase()) {
                throw new Error('Az útvonal-index eltér a katalógusban megadott verziótól.');
              }
              routeIndex = await saveRouteIndex(country, packageInfo.routes_sha256, await indexResponse.arrayBuffer());
              routeIndexSha256 = packageInfo.routes_sha256;
            }
          } else if (!packageInfo) {
            // No network catalogue: try the last locally verified index for offline use.
            const cachedIndex = await getCachedRouteIndex(country);
            routeIndex = cachedIndex?.index ?? null;
            routeIndexSha256 = cachedIndex?.sha256 ?? null;
          }

          if (routeIndex) {
            const selectedChunks = routeIndex.chunks.filter(chunk =>
              chunk.west < bounds.east && chunk.east > bounds.west &&
              chunk.south < bounds.north && chunk.north > bounds.south,
            );
            let cacheHits = 0;
            let networkHits = 0;
            let staleIndexDetected = false;
            const loadedCollections = await mapWithConcurrency(selectedChunks, 4, async (chunk: RouteChunkDescriptor) => {
              const cachedChunk = await getCachedRouteChunk(country, chunk.id, chunk.sha256);
              if (cachedChunk) {
                cacheHits += 1;
                return cachedChunk;
              }
              if (!isCurrent()) return null;
              try {
                const chunkResponse = await fetch(
                  `/api/offline/countries/${country}/route-chunks/${encodeURIComponent(chunk.id)}?index_sha256=${encodeURIComponent(routeIndexSha256 ?? '')}`,
                  { signal: controller.signal, cache: 'no-store' },
                );
                if (chunkResponse.status === 409 || chunkResponse.status === 404) {
                  staleIndexDetected = true;
                  return null;
                }
                if (!chunkResponse.ok) throw new Error('HTTP ' + chunkResponse.status);
                const raw = await chunkResponse.arrayBuffer();
                const responseDigest = chunkResponse.headers.get('X-Content-SHA256');
                if (responseDigest && responseDigest.toLowerCase() !== chunk.sha256.toLowerCase()) {
                  throw new Error('A chunk ellenőrzőösszege eltér az indexben megadott értéktől.');
                }
                const data = await saveRouteChunk(country, chunk.id, chunk.sha256, raw);
                networkHits += 1;
                return data;
              } catch (error) {
                if (controller.signal.aborted) throw error;
                return null;
              }
            });
            if (!isCurrent()) return;
            if (staleIndexDetected && !retryStaleIndex) {
              // A retained immutable snapshot may have expired between index and chunk requests.
              // Bypass the in-memory catalogue and restart once against the active index.
              routeCatalogRef.current = null;
              setStatus('Az offline útvonalcsomag frissült; az aktuális index újratöltése…');
              void loadRoutes(false, true);
              return;
            }
            const features = loadedCollections.flatMap(collection => collection?.features ?? []) as GeoJSON.Feature<GeoJSON.Geometry, RouteProperties>[];
            const data = clipRouteFeatures(features, bounds);
            routeDataRef.current = data;
            const missing = selectedChunks.length - cacheHits - networkHits;
            let viewCacheSaved = false;
            if (missing === 0) {
              try {
                await saveRouteCache(bounds, data);
                viewCacheSaved = true;
              } catch {
                viewCacheSaved = false;
              }
            }
            if (!isCurrent()) return;
            const source = map.getSource('hiking-routes') as maplibregl.GeoJSONSource | undefined;
            source?.setData(data);
            const cacheLabel = `${cacheHits} helyi / ${networkHits} hálózati chunk`;
            setStatus(missing === 0
              ? `Térképrész útvonalai: ${data.features.length} útvonal • ${cacheLabel}${viewCacheSaved ? ' • nézet mentve' : ''}`
              : `Részleges offline útvonalnézet: ${data.features.length} útvonal • ${missing} chunk hiányzik${retryStaleIndex ? ' • az indexfrissítés után sem volt minden chunk elérhető' : ''}`);
            return;
          }

          // Older country packages without a spatial index keep using the legacy viewport endpoint.
          const response = await fetch(`/api/offline/countries/${country}/routes?${params.toString()}`, {
            signal: controller.signal,
          });
          if (!response.ok) throw new Error('HTTP ' + response.status);
          const data = await response.json() as GeoJSON.FeatureCollection<GeoJSON.Geometry, RouteProperties>;
          if (!isCurrent()) return;
          routeDataRef.current = data;
          let cacheSaved = true;
          try {
            await saveRouteCache(bounds, data);
          } catch {
            cacheSaved = false;
          }
          if (!isCurrent()) return;
          const source = map.getSource('hiking-routes') as maplibregl.GeoJSONSource | undefined;
          source?.setData(data);
          setStatus(`Offline országútvonalak: ${data.features.length} útvonal a látható területen${cacheSaved ? ' • nézet mentve' : ''}`);
        } catch {
          if (!isCurrent()) return;
          const cached = await getCachedRoutes(bounds);
          if (!isCurrent()) return;
          if (cached) {
            routeDataRef.current = cached as GeoJSON.FeatureCollection<GeoJSON.Geometry, RouteProperties>;
            const source = map.getSource('hiking-routes') as maplibregl.GeoJSONSource | undefined;
            source?.setData(routeDataRef.current);
            setStatus(`Mentett offline útvonalnézet: ${cached.features.length} útvonal`);
          } else {
            setStatus('Ehhez a térképterülethez nincs elérhető útvonaladat. Az új chunkok először internetkapcsolattal tölthetők le.');
          }
        }
        return;
      }

      setStatus('Túraútvonalak lekérése a saját API-ról…');
      try {
        const response = await fetch('/api/routes?' + params.toString(), {
          signal: controller.signal,
        });
        if (!response.ok) {
          const detail = await response.json().catch(() => null);
          throw new Error(detail?.detail ?? 'HTTP ' + response.status);
        }
        const data = await response.json() as GeoJSON.FeatureCollection<GeoJSON.Geometry, RouteProperties>;
        if (!isCurrent()) return;
        routeDataRef.current = data;
        let cacheSaved = true;
        try {
          await saveRouteCache(bounds, data);
        } catch {
          cacheSaved = false;
        }
        if (!isCurrent()) return;
        const source = map.getSource('hiking-routes') as maplibregl.GeoJSONSource | undefined;
        source?.setData(data);
        const officialCount = data.features.filter(feature => feature.properties?.official).length;
        setStatus(cacheSaved
          ? `Betöltve: ${data.features.length} útvonal, ebből ${officialCount} hivatalos • offline mentés frissítve`
          : `Betöltve: ${data.features.length} útvonal, ebből ${officialCount} hivatalos • offline mentés tárhelyhiány miatt kimaradt`);
      } catch {
        if (!isCurrent()) return;
        const cached = await getCachedRoutes(bounds);
        if (!isCurrent()) return;
        if (cached) {
          routeDataRef.current = cached as GeoJSON.FeatureCollection<GeoJSON.Geometry, RouteProperties>;
          const source = map.getSource('hiking-routes') as maplibregl.GeoJSONSource | undefined;
          source?.setData(routeDataRef.current);
          const officialCount = routeDataRef.current.features.filter(feature => feature.properties?.official).length;
          setStatus(`Offline útvonaladatok: ${routeDataRef.current.features.length} útvonal, ebből ${officialCount} hivatalos • mentett nézet`);
        } else {
          setStatus('Az útvonalak nem érhetők el ehhez a nézethez offline módban. Korábban töltsd be ezt a területet internetkapcsolattal.');
        }
      }
    } finally {
      if (routeRequestRef.current === controller) routeRequestRef.current = null;
    }
  }

  return <main className="app-shell">
    <header className="topbar">
      <a className="brand" href="/" aria-label="Túratérkép főoldal"><span className="brand-mark">⌁</span><span>TÚRATÉRKÉP<small>EURÓPAI ÚTVONALTERVEZŐ</small></span></a>
      <div className="header-actions">
        <button className="icon-button" onClick={() => setPanel(panel === 'layers' ? null : 'layers')} aria-label="Rétegek">☷</button>
        <button className="offline-button" onClick={() => setPanel(panel === 'offline' ? null : 'offline')}>↓ <span>Offline térképek</span></button>
      </div>
    </header>
    <section className="map-wrap"><div ref={mapNode} className="map" />
      <div className="map-search"><span>⌕</span><input aria-label="Hely keresése" placeholder="Hely, hegy vagy útvonal keresése" /></div>
      <button className="locate" title="Saját pozíció" onClick={() => navigator.geolocation?.getCurrentPosition(p => mapRef.current?.flyTo({ center: [p.coords.longitude, p.coords.latitude], zoom: 14 }), () => setStatus('A helymeghatározás nem engedélyezett.'))}>◎</button>
      {offlineCountry && <button className="online-map-button" onClick={restoreOnlineMap}>Vissza az online térképhez</button>}
      {panel && <aside className="side-panel"><div className="panel-heading"><strong>{panel === 'layers' ? 'Térképrétegek' : 'Offline térképek'}</strong><button onClick={() => setPanel(null)}>×</button></div>
        {panel === 'layers' ? <div className="panel-content">
          <label className="toggle-row"><span><b>Egyéb OSM túraútvonalak</b><small>Nem hitelesített route=hiking relációk</small></span><input type="checkbox" checked={routesVisible} onChange={e => setRoutesVisible(e.target.checked)} /></label>
          <label className="toggle-row"><span><b>Hivatalos útvonalak</b><small>Forrással igazolt útvonalak</small></span><input type="checkbox" checked={officialVisible} onChange={e => setOfficialVisible(e.target.checked)} /></label>
          <button className="primary-button" onClick={() => loadRoutes()} disabled={!mapReady}>Útvonalak betöltése ezen a területen</button>
          <p className="note">A hivatalos réteg csak a backend hitelesített útvonal-nyilvántartásában szereplő OSM-relációkat emeli ki. A nyilvántartás kezdetben üres.</p>
        </div> : <div className="panel-content">
          <div className="offline-icon">⇩</div><b>Letöltött országcsomagok</b>
          {installed.length === 0 && <p>Még nincs offline térképed.</p>}
          {installed.filter(item => item.completed).map(item => <div className="package-row" key={item.code}>
            <span><b>{countryNames.of(item.code.toUpperCase()) ?? item.code.toUpperCase()}</b><small>{formatBytes(item.sizeBytes)} · offline kész</small></span>
            <div className="package-actions"><button className="download-link" onClick={() => useOfflineMap(item.code)}>Megnyitás</button><button className="text-button" onClick={() => removePackage(item.code)}>Törlés</button></div>
          </div>)}
          <b className="section-label">Elérhető szervercsomagok</b>
          {packagesLoading && <p>Csomaglista betöltése…</p>}
          {packageError && <p className="error-text">{packageError}</p>}
          {!packagesLoading && packages.length === 0 && <p>Jelenleg nincs közzétett országcsomag a szerveren.</p>}
          {packages.filter(item => !installed.some(local => local.code === item.code && local.completed)).map(item => {
            const progress = downloads[item.code];
            const local = installed.find(entry => entry.code === item.code);
            const percent = progress?.total ? Math.floor(progress.received / progress.total * 100) : local ? Math.floor(local.downloadedChunks.length / local.totalChunks * 100) : 0;
            return <div className="package-row" key={item.code}>
              <span><b>{countryNames.of(item.code.toUpperCase()) ?? item.name}</b><small>{item.code.toUpperCase()} · {formatBytes(item.size_bytes)} · PMTiles · {item.sha256 ? 'SHA-256 ellenőrzéssel' : 'Hiányzó SHA-256'}</small>
                {(percent > 0 || progress?.active) && <span className="download-progress"><i style={{ width: percent + '%' }} /></span>}
                {percent > 0 && <small>{percent}% letöltve</small>}
              </span>
              {progress?.active
                ? <button className="download-link" onClick={() => downloadControllers.current[item.code]?.abort()}>Megállítás</button>
                : <button className="download-link" disabled={!item.sha256} title={!item.sha256 ? 'A szerveren nincs SHA-256 ellenőrzőösszeg ehhez a csomaghoz.' : undefined} onClick={() => startDownload(item)}>{!item.sha256 ? 'Nem ellenőrzött' : percent > 0 ? 'Folytatás' : 'Letöltés'}</button>}
            </div>;
          })}
          <p className="note">A letöltések 4 MB-os blokkokban, IndexedDB-be kerülnek. A telepítés előtt a teljes fájl SHA-256 ellenőrzése megtörténik; ellenőrzőösszeg nélküli csomag nem tölthető le. Megszakítás után a már letöltött részek megmaradnak. Az offline megjelenítés PMTiles-en keresztül, helyi Range-kérésekkel történik. A térképcsomagoknak OpenMapTiles-kompatibilis vektorcsempe-sémát kell használniuk.</p>
        </div>}
      </aside>}
    </section>
    <footer className="statusbar"><span className="status-dot" />{status}<span className="status-right">{offlineCountry ? 'Helyi PMTiles' : 'OpenStreetMap adatok'}</span></footer>
  </main>;
}

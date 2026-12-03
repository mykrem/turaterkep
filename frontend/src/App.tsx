import { useEffect, useRef, useState } from 'react';
import maplibregl, { Map as MapLibreMap, StyleSpecification } from 'maplibre-gl';
import { PMTiles, Protocol, Source } from 'pmtiles';
import InstallPrompt from './InstallPrompt';
import { labelPaint, POI_PAINT, protomapsStyle, ROUTE_COLOR } from './mapStyles';
import { poiPopupContent } from './poi';
import { ArrivalState, connectRouteSegments, reverseRouteGeometry, INITIAL_ARRIVAL_STATE, INITIAL_OFF_ROUTE_STATE, matchPositionToRoute, OffRouteState, RouteMatch, updateArrivalState, updateOffRouteState } from './navigation';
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
  TrackPoint,
  SavedTrack,
  appendTrackPoint,
  createTrack,
  deleteTrack,
  getTrackPoints,
  listTracks,
  updateTrack,
  readPackageRange,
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
type SearchPlace = { name: string; type: string; lat: number; lon: number; bounds: [number, number, number, number] | null };
type DownloadState = { received: number; total: number; active: boolean };

const AUTO_ROUTE_ZOOM = 10;
const POI_ZOOM = 13;
const POI_LAYERS = ['poi-dot', 'offline-poi'];
const ROUTE_HIT_LAYERS = ['official-routes-hit', 'hiking-routes-hit'];
const EMPTY_COLLECTION: GeoJSON.FeatureCollection = { type: 'FeatureCollection', features: [] };
const OFFLINE_COUNTRY_KEY = 'turaterkep-offline-country';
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
      { id: 'paths', type: 'line', source: 'offline', 'source-layer': 'transportation', minzoom: 11, filter: ['in', 'class', 'path', 'track'], paint: { 'line-color': '#9a7b55', 'line-width': 1.2, 'line-dasharray': [3, 2] } },
      { id: 'building', type: 'fill', source: 'offline', 'source-layer': 'building', minzoom: 13, paint: { 'fill-color': '#d2cfc5', 'fill-outline-color': '#c1beb4' } },
      { id: 'boundary', type: 'line', source: 'offline', 'source-layer': 'boundary', paint: { 'line-color': '#9d9a8f', 'line-dasharray': [2, 2], 'line-width': 1 } },
      // No glyphs URL: MapLibre draws the text with local fonts, so labels work offline.
      { id: 'road-label', type: 'symbol', source: 'offline', 'source-layer': 'transportation_name', minzoom: 13, layout: { 'symbol-placement': 'line', 'text-field': ['get', 'name'], 'text-font': ['sans-serif'], 'text-size': 11 }, paint: { 'text-color': '#6b6256', 'text-halo-color': '#ffffff', 'text-halo-width': 1.2 } },
      { id: 'water-label', type: 'symbol', source: 'offline', 'source-layer': 'water_name', layout: { 'text-field': ['get', 'name'], 'text-font': ['sans-serif'], 'text-size': 11 }, paint: { 'text-color': '#3c7391', 'text-halo-color': '#ffffff', 'text-halo-width': 1.2 } },
      { id: 'peak-label', type: 'symbol', source: 'offline', 'source-layer': 'mountain_peak', minzoom: 10, layout: { 'text-field': ['concat', '▲ ', ['coalesce', ['get', 'name'], ''], ['case', ['has', 'ele'], ['concat', ' ', ['to-string', ['get', 'ele']], ' m'], '']], 'text-font': ['sans-serif'], 'text-size': 11 }, paint: { 'text-color': '#6b4a2b', 'text-halo-color': '#ffffff', 'text-halo-width': 1.2 } },
      { id: 'offline-poi', type: 'circle', source: 'offline', 'source-layer': 'poi', minzoom: 13, paint: POI_PAINT },
      { id: 'place-label', type: 'symbol', source: 'offline', 'source-layer': 'place', layout: { 'text-field': ['get', 'name'], 'text-font': ['sans-serif'], 'text-size': ['match', ['get', 'class'], 'country', 16, 'city', 15, 'town', 13, 11], 'symbol-sort-key': ['coalesce', ['get', 'rank'], 99] }, paint: { 'text-color': '#2b332d', 'text-halo-color': '#ffffff', 'text-halo-width': 1.5 } },
    ],
  };
}

/** Byte source over the installed package; needs no service worker or secure context. */
class InstalledPackageSource implements Source {
  constructor(private key: string, private meta: OfflinePackageMeta) {}
  getKey() { return this.key; }
  async getBytes(offset: number, length: number) {
    return { data: await readPackageRange(this.meta, offset, length), etag: this.meta.sha256 };
  }
}

export default function App() {
  const mapNode = useRef<HTMLDivElement>(null);
  const mapRef = useRef<MapLibreMap | null>(null);
  const routeDataRef = useRef<GeoJSON.FeatureCollection<GeoJSON.Geometry, RouteProperties>>({ type: 'FeatureCollection', features: [] });
  const fullRouteDataRef = useRef<Map<string, GeoJSON.Feature<GeoJSON.Geometry, RouteProperties>>>(new Map());
  const downloadControllers = useRef<Record<string, AbortController>>({});
  const routeRequestRef = useRef<AbortController | null>(null);
  const geolocationWatchRef = useRef<number | null>(null);
  const navigationWatchRef = useRef<number | null>(null);
  const offRouteStateRef = useRef<OffRouteState>(INITIAL_OFF_ROUTE_STATE);
  const arrivalStateRef = useRef<ArrivalState>(INITIAL_ARRIVAL_STATE);
  const followLocationRef = useRef(true);
  const trackPointsRef = useRef<TrackPoint[]>([]);
  const lastTrackPointRef = useRef<TrackPoint | null>(null);
  const livePositionRef = useRef<TrackPoint | null>(null);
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
  const [panel, setPanel] = useState<'layers' | 'offline' | 'track' | 'navigation' | null>(null);
  const [packages, setPackages] = useState<CountryPackage[]>([]);
  const [installed, setInstalled] = useState<OfflinePackageMeta[]>([]);
  const [downloads, setDownloads] = useState<Record<string, DownloadState>>({});
  const [packagesLoading, setPackagesLoading] = useState(false);
  const [packageError, setPackageError] = useState('');
  const [offlineCountry, setOfflineCountry] = useState<string | null>(null);
  const [currentTrack, setCurrentTrack] = useState<SavedTrack | null>(null);
  const [savedTracks, setSavedTracks] = useState<SavedTrack[]>([]);
  const [trackPoints, setTrackPoints] = useState<TrackPoint[]>([]);
  const [trackPanelLoading, setTrackPanelLoading] = useState(false);
  const [selectedRoute, setSelectedRoute] = useState<GeoJSON.Feature<GeoJSON.Geometry, RouteProperties> | null>(null);
  const selectedRouteRef = useRef<GeoJSON.Feature<GeoJSON.Geometry, RouteProperties> | null>(null);
  const [navigationActive, setNavigationActive] = useState(false);
  const [navigationDirection, setNavigationDirection] = useState<'forward' | 'reverse'>('forward');
  const [navigationMatch, setNavigationMatch] = useState<RouteMatch | null>(null);
  const [navigationOffRoute, setNavigationOffRoute] = useState(false);
  const [navigationStartedAt, setNavigationStartedAt] = useState<number | null>(null);
  const [navigationArrivedAt, setNavigationArrivedAt] = useState<number | null>(null);
  const [followLocation, setFollowLocation] = useState(true);
  const [searchText, setSearchText] = useState('');
  const [searchPlaces, setSearchPlaces] = useState<SearchPlace[]>([]);
  const [searchRoutes, setSearchRoutes] = useState<GeoJSON.Feature<GeoJSON.Geometry, RouteProperties>[]>([]);
  const [searchMessage, setSearchMessage] = useState('');
  const searchRequestRef = useRef<AbortController | null>(null);
  const [overlayVisible, setOverlayVisible] = useState(true);
  const [poisVisible, setPoisVisible] = useState(true);
  const overlayVisibleRef = useRef(overlayVisible);
  const poisVisibleRef = useRef(poisVisible);
  overlayVisibleRef.current = overlayVisible;
  poisVisibleRef.current = poisVisible;
  const poiDataRef = useRef<GeoJSON.FeatureCollection>(EMPTY_COLLECTION);
  const poiRequestRef = useRef<AbortController | null>(null);
  const poiDebounceRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const routesVisibleRef = useRef(routesVisible);
  const officialVisibleRef = useRef(officialVisible);
  routesVisibleRef.current = routesVisible;
  officialVisibleRef.current = officialVisible;
  followLocationRef.current = followLocation;
  selectedRouteRef.current = selectedRoute;
  offlineCountryRef.current = offlineCountry;
  mapReadyRef.current = mapReady;

 
  function haversineDistance(first: TrackPoint, second: TrackPoint): number {
    const radians = (value: number) => value * Math.PI / 180;
    const dLat = radians(second.latitude - first.latitude);
    const dLon = radians(second.longitude - first.longitude);
    const a = Math.sin(dLat / 2) ** 2 +
      Math.cos(radians(first.latitude)) * Math.cos(radians(second.latitude)) *
      Math.sin(dLon / 2) ** 2;
    return 6371000 * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  }

  function addTrackLayers(map: MapLibreMap) {
    if (!map.getSource('recorded-track')) {
      map.addSource('recorded-track', {
        type: 'geojson',
        data: {
          type: 'Feature',
          properties: {},
          geometry: { type: 'LineString', coordinates: trackPointsRef.current.map(point => [point.longitude, point.latitude]) },
        },
      });
    }
    if (!map.getLayer('recorded-track-line')) {
      map.addLayer({
        id: 'recorded-track-line', type: 'line', source: 'recorded-track',
        paint: { 'line-color': '#d65b35', 'line-width': 4, 'line-opacity': 0.95 },
      });
    }
    if (!map.getSource('live-position')) {
      map.addSource('live-position', {
        type: 'geojson',
        data: {
          type: 'FeatureCollection',
          features: livePositionRef.current ? [{
            type: 'Feature', properties: {},
            geometry: { type: 'Point', coordinates: [livePositionRef.current.longitude, livePositionRef.current.latitude] },
          }] : [],
        },
      });
    }
    if (!map.getLayer('live-position-dot')) {
      map.addLayer({
        id: 'live-position-dot', type: 'circle', source: 'live-position',
        paint: { 'circle-radius': 7, 'circle-color': '#2878d0', 'circle-stroke-color': '#ffffff', 'circle-stroke-width': 2 },
      });
    }
  }

  function refreshTrackMap() {
    const map = mapRef.current;
    if (!map) return;
    const line = map.getSource('recorded-track') as maplibregl.GeoJSONSource | undefined;
    line?.setData({
      type: 'Feature',
      properties: {},
      geometry: { type: 'LineString', coordinates: trackPointsRef.current.map(point => [point.longitude, point.latitude]) },
    });
    const position = map.getSource('live-position') as maplibregl.GeoJSONSource | undefined;
    position?.setData({
      type: 'FeatureCollection',
      features: livePositionRef.current ? [{
        type: 'Feature', properties: {},
        geometry: { type: 'Point', coordinates: [livePositionRef.current.longitude, livePositionRef.current.latitude] },
      }] : [],
    });
  }

  function stopGpsWatch() {
    if (geolocationWatchRef.current !== null) {
      navigator.geolocation.clearWatch(geolocationWatchRef.current);
      geolocationWatchRef.current = null;
    }
  }

  async function reloadSavedTracks() {
    const tracks = await listTracks();
    setSavedTracks(tracks.sort((a, b) => b.startedAt - a.startedAt));
  }

  function startGpsWatch(trackId: string) {
    if (!navigator.geolocation) {
      setStatus('A böngésző nem támogatja a GPS-helymeghatározást.');
      return;
    }
    stopGpsWatch();
    geolocationWatchRef.current = navigator.geolocation.watchPosition(async position => {
      const point: TrackPoint = {
        longitude: position.coords.longitude,
        latitude: position.coords.latitude,
        timestamp: position.timestamp || Date.now(),
        altitude: position.coords.altitude,
        accuracy: position.coords.accuracy,
      };
      livePositionRef.current = point;
      refreshTrackMap();
      if (point.accuracy > 50) {
        setStatus(`GPS-jel gyenge (±${Math.round(point.accuracy)} m); a pontot nem mentettem.`);
        return;
      }
      const previous = lastTrackPointRef.current;
      if (previous && point.timestamp - previous.timestamp < 5000 && haversineDistance(previous, point) < 3) return;
      lastTrackPointRef.current = point;
      try {
        const updated = await appendTrackPoint(trackId, point);
        trackPointsRef.current = [...trackPointsRef.current, point];
        setTrackPoints(trackPointsRef.current);
        setCurrentTrack(updated);
        refreshTrackMap();
        setStatus(`Túra rögzítése • ${updated.pointCount} GPS-pont • ${(updated.distanceMeters / 1000).toFixed(2)} km`);
      } catch (error) {
        setStatus('A GPS-pont mentése nem sikerült: ' + (error instanceof Error ? error.message : 'ismeretlen hiba'));
      }
    }, async error => {
      if (error.code !== error.PERMISSION_DENIED) {
        // Temporary signal loss (forest, gorge): the watch keeps reporting later fixes.
        setStatus('Nincs GPS-jel; a rögzítés automatikusan folytatódik, amint újra elérhető.');
        return;
      }
      stopGpsWatch();
      const tracks = await listTracks();
      const track = tracks.find(item => item.id === trackId);
      if (track) {
        const paused = { ...track, status: 'paused' as const, updatedAt: Date.now() };
        await updateTrack(paused);
        setCurrentTrack(paused);
        await reloadSavedTracks();
      }
      setStatus('A helymeghatározási engedélyt megtagadtad; a túra szünetel.');
    }, { enableHighAccuracy: true, maximumAge: 1000, timeout: 15000 });
  }

  async function beginTrack() {
    if (!navigator.geolocation) {
      setStatus('A böngésző nem támogatja a GPS-helymeghatározást.');
      return;
    }
    try {
      const now = new Date();
      const name = `Túra ${now.toLocaleDateString('hu-HU')} ${now.toLocaleTimeString('hu-HU', { hour: '2-digit', minute: '2-digit' })}`;
      const track = await createTrack(name);
      trackPointsRef.current = [];
      lastTrackPointRef.current = null;
      livePositionRef.current = null;
      setTrackPoints([]);
      setCurrentTrack(track);
      startGpsWatch(track.id);
      setStatus('Túra rögzítése elindult. A GPS-engedély szükséges.');
    } catch (error) {
      setStatus('A túra indítása nem sikerült: ' + (error instanceof Error ? error.message : 'ismeretlen hiba'));
    }
  }

  async function pauseTrack() {
    if (!currentTrack) return;
    stopGpsWatch();
    const paused = { ...currentTrack, status: 'paused' as const, updatedAt: Date.now() };
    await updateTrack(paused);
    setCurrentTrack(paused);
    await reloadSavedTracks();
    setStatus('Túra szüneteltetve. A rögzített pontok helyben elmentve.');
  }

  async function resumeTrack() {
    if (!currentTrack) return;
    const recording = { ...currentTrack, status: 'recording' as const, updatedAt: Date.now() };
    await updateTrack(recording);
    setCurrentTrack(recording);
    startGpsWatch(recording.id);
    setStatus('Túra rögzítése folytatódik.');
  }

  async function finishTrack() {
    if (!currentTrack) return;
    stopGpsWatch();
    const completed = { ...currentTrack, status: 'completed' as const, endedAt: Date.now(), updatedAt: Date.now() };
    await updateTrack(completed);
    setCurrentTrack(completed);
    await reloadSavedTracks();
    setStatus(`Túra mentve • ${completed.pointCount} GPS-pont • ${(completed.distanceMeters / 1000).toFixed(2)} km`);
  }

  async function exportTrack(track: SavedTrack) {
    const points = await getTrackPoints(track.id);
    const xmlReplacements: Record<string, string> = {
      '<': '&lt;', '>': '&gt;', '&': '&amp;', "'": '&apos;', '"': '&quot;',
    };
    const escapeXml = (value: string) => value.replace(/[<>&'"]/g, character => xmlReplacements[character] ?? character);
    const coordinates = points.map(point =>
      `<trkpt lat="${point.latitude}" lon="${point.longitude}">${point.altitude === null ? '' : `<ele>${point.altitude}</ele>`}<time>${new Date(point.timestamp).toISOString()}</time></trkpt>`,
    ).join('');
    const gpx = `<?xml version="1.0" encoding="UTF-8"?><gpx version="1.1" creator="Túratérkép" xmlns="http://www.topografix.com/GPX/1/1"><trk><name>${escapeXml(track.name)}</name><trkseg>${coordinates}</trkseg></trk></gpx>`;
    const url = URL.createObjectURL(new Blob([gpx], { type: 'application/gpx+xml' }));
    const anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = `${track.name.replace(/[^a-z0-9-_]+/gi, '-')}.gpx`;
    anchor.click();
    URL.revokeObjectURL(url);
  }

  async function showTrack(track: SavedTrack) {
    if (currentTrack?.status === 'recording') await pauseTrack();
    else stopGpsWatch();
    const tracks = await listTracks();
    const selectedTrack = tracks.find(item => item.id === track.id) ?? track;
    const points = await getTrackPoints(track.id);
    trackPointsRef.current = points;
    lastTrackPointRef.current = points[points.length - 1] ?? null;
    setTrackPoints(points);
    setCurrentTrack(selectedTrack);
    refreshTrackMap();
    if (points.length > 0) mapRef.current?.flyTo({ center: [points[0].longitude, points[0].latitude], zoom: 13 });
  }

  async function removeTrack(trackId: string) {
    if (!window.confirm('Véglegesen törlöd ezt a túrát?')) return;
    if (currentTrack?.id === trackId && currentTrack.status === 'recording') stopGpsWatch();
    await deleteTrack(trackId);
    if (currentTrack?.id === trackId) {
      setCurrentTrack(null);
      trackPointsRef.current = [];
      lastTrackPointRef.current = null;
      setTrackPoints([]);
      refreshTrackMap();
    }
    await reloadSavedTracks();
  }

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
    if (!routeLoadEnabledRef.current && (mapRef.current?.getZoom() ?? 0) < AUTO_ROUTE_ZOOM) return;
    if (routeDebounceRef.current !== null) clearTimeout(routeDebounceRef.current);
    routeRequestIdRef.current += 1;
    routeRequestRef.current?.abort();
    routeRequestRef.current = null;
    routeDebounceRef.current = setTimeout(() => {
      routeDebounceRef.current = null;
      void loadRoutes(false);
    }, delay);
  }

  function schedulePoiLoad() {
    if (poiDebounceRef.current !== null) clearTimeout(poiDebounceRef.current);
    poiRequestRef.current?.abort();
    poiDebounceRef.current = setTimeout(() => void loadPois(), 400);
  }

  async function loadPois() {
    const map = mapRef.current;
    // Offline maps carry their own POIs in the vector tiles.
    if (!map || offlineCountryRef.current || !poisVisibleRef.current || map.getZoom() < POI_ZOOM) return;
    const controller = new AbortController();
    poiRequestRef.current = controller;
    const bounds = map.getBounds();
    const params = new URLSearchParams({
      south: bounds.getSouth().toFixed(5), west: bounds.getWest().toFixed(5),
      north: bounds.getNorth().toFixed(5), east: bounds.getEast().toFixed(5),
    });
    try {
      const response = await fetch('/api/pois?' + params, { signal: controller.signal });
      if (!response.ok) return;
      const data = await response.json() as GeoJSON.FeatureCollection;
      if (controller.signal.aborted) return;
      poiDataRef.current = data;
      (map.getSource('pois') as maplibregl.GeoJSONSource | undefined)?.setData(data);
    } catch {
      // POIs are supplementary; keep the ones already shown.
    }
  }

  function applyLayerVisibility(map: MapLibreMap) {
    const set = (layer: string, visible: boolean) => {
      if (map.getLayer(layer)) map.setLayoutProperty(layer, 'visibility', visible ? 'visible' : 'none');
    };
    set('hiking-overlay', overlayVisibleRef.current);
    for (const layer of ['poi-dot', 'poi-label', 'offline-poi', 'offline-poi-label']) set(layer, poisVisibleRef.current);
    for (const layer of ['hiking-routes-line', 'hiking-routes-hit']) set(layer, routesVisibleRef.current);
    for (const layer of ['official-routes-line', 'official-routes-hit']) set(layer, officialVisibleRef.current);
  }

  function addPoiLayers(map: MapLibreMap) {
    if (offlineCountryRef.current || map.getSource('pois')) return;
    map.addSource('pois', { type: 'geojson', data: poiDataRef.current });
    map.addLayer({ id: 'poi-dot', type: 'circle', source: 'pois', minzoom: POI_ZOOM, paint: POI_PAINT });
    map.addLayer({
      id: 'poi-label', type: 'symbol', source: 'pois', minzoom: 14,
      layout: { 'text-field': ['get', 'name'], 'text-font': ['sans-serif'], 'text-size': 11, 'text-anchor': 'top', 'text-offset': [0, 0.7] },
      paint: labelPaint('#4a4036'),
    });
  }

  function featureAt(map: MapLibreMap, point: maplibregl.Point, layers: string[], radius: number) {
    const present = layers.filter(layer => map.getLayer(layer));
    if (present.length === 0) return undefined;
    return map.queryRenderedFeatures([[point.x - radius, point.y - radius], [point.x + radius, point.y + radius]], { layers: present })[0];
  }

  function handleMapClick(event: maplibregl.MapMouseEvent) {
    const map = event.target;
    const poi = featureAt(map, event.point, POI_LAYERS, 8);
    if (poi) {
      const position = poi.geometry.type === 'Point' ? poi.geometry.coordinates as [number, number] : event.lngLat;
      new maplibregl.Popup({ maxWidth: '260px' }).setLngLat(position).setDOMContent(poiPopupContent(poi.properties)).addTo(map);
      return;
    }
    const route = featureAt(map, event.point, ROUTE_HIT_LAYERS, 2);
    if (route) void selectRouteById(String(route.properties?.relation_id ?? route.id ?? ''));
  }

  function addRouteLayers(map: MapLibreMap) {
    if (!offlineCountryRef.current && !map.getSource('hiking-overlay')) {
      map.addSource('hiking-overlay', {
        type: 'raster', tiles: ['https://tile.waymarkedtrails.org/hiking/{z}/{x}/{y}.png'], tileSize: 256, maxzoom: 18,
        attribution: 'Túrajelzések: <a href="https://hiking.waymarkedtrails.org">Waymarked Trails</a> (CC BY-SA)',
      });
      map.addLayer({ id: 'hiking-overlay', type: 'raster', source: 'hiking-overlay' });
    }
    if (!map.getSource('hiking-routes')) {
      map.addSource('hiking-routes', { type: 'geojson', data: routeDataRef.current });
    }
    if (!map.getLayer('hiking-routes-line')) {
      map.addLayer({
        id: 'hiking-routes-line', type: 'line', source: 'hiking-routes',
        filter: ['==', ['get', 'official'], false],
        paint: { 'line-color': ROUTE_COLOR, 'line-width': 3, 'line-opacity': 0.9 },
      });
    }
    if (!map.getLayer('official-routes-line')) {
      map.addLayer({
        id: 'official-routes-line', type: 'line', source: 'hiking-routes',
        filter: ['==', ['get', 'official'], true],
        paint: { 'line-color': '#e27b36', 'line-width': 4, 'line-opacity': 1 },
      });
    }
    if (!map.getSource('selected-route')) {
      map.addSource('selected-route', { type: 'geojson', data: selectedRouteRef.current ?? { type: 'FeatureCollection', features: [] } });
    }
    if (!map.getLayer('selected-route-line')) {
      map.addLayer({
        id: 'selected-route-line', type: 'line', source: 'selected-route',
        paint: { 'line-color': '#2878d0', 'line-width': 6, 'line-opacity': 1 },
      });
    }
    // Wide invisible lines make thin routes tappable on phones.
    for (const [id, official] of [['hiking-routes-hit', false], ['official-routes-hit', true]] as const) {
      if (!map.getLayer(id)) map.addLayer({
        id, type: 'line', source: 'hiking-routes', filter: ['==', ['get', 'official'], official],
        paint: { 'line-width': 18, 'line-opacity': 0 },
      });
    }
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
      attributionControl: { compact: true },
    });
    mapRef.current = map;
    map.addControl(new maplibregl.NavigationControl(), 'top-right');
    map.addControl(new maplibregl.ScaleControl({ unit: 'metric' }), 'bottom-left');
    map.on('style.load', () => {
      addRouteLayers(map);
      addTrackLayers(map);
      addPoiLayers(map);
      applyLayerVisibility(map);
      setMapReady(true);
      setStatus(current => current === 'Térkép betöltése…' ? 'Nagyíts rá egy területre: az útvonalak automatikusan betöltődnek.' : current);
    });
    // Show the attribution first, then fold it into its info button.
    map.on('style.load', () => setTimeout(() => {
      map.getContainer().querySelector('.maplibregl-ctrl-attrib.maplibregl-compact-show')?.classList.remove('maplibregl-compact-show');
      map.getContainer().querySelector('details.maplibregl-ctrl-attrib')?.removeAttribute('open');
    }, 5000));
    map.on('click', handleMapClick);
    map.on('mousemove', event => {
      const hit = featureAt(map, event.point, POI_LAYERS, 8) ?? featureAt(map, event.point, ROUTE_HIT_LAYERS, 2);
      map.getCanvas().style.cursor = hit ? 'pointer' : '';
    });
    map.on('error', event => {
      if (!event.error) return;
      const message = event.error.message || '';
      // Raster basemap requests can fail intentionally while offline or in
      // GPS-recording tests. They must not overwrite application workflow status.
      if (message.includes('tile.openstreetmap.org') || message.includes('tile.waymarkedtrails.org') || message.includes('AJAXError: Failed to fetch')) return;
      setStatus('Térképhiba: ' + message);
    });
    map.on('moveend', () => {
      // GPS camera-follow movement must not trigger a fresh Overpass/chunk load on every fix.
      if (navigationWatchRef.current !== null && followLocationRef.current) return;
      scheduleRouteLoad();
      schedulePoiLoad();
    });
    return () => {
      cancelRouteLoad();
      if (poiDebounceRef.current !== null) clearTimeout(poiDebounceRef.current);
      poiRequestRef.current?.abort();
      stopGpsWatch();
      stopNavigation();
      map.remove();
      maplibregl.removeProtocol('pmtiles');
      mapRef.current = null;
    };
  }, []);

  async function selectRouteById(relationId: string) {
    const listed = routeDataRef.current.features.find(feature => String(feature.properties?.relation_id ?? feature.id ?? '') === relationId);
    const id = String(listed?.id ?? listed?.properties?.relation_id ?? '');
    const visibleRoute = routeDataRef.current.features.find(feature =>
      String(feature.id ?? feature.properties?.relation_id ?? '') === id,
    );
    if (!visibleRoute) return;

    setSelectedRoute(visibleRoute);
    setNavigationMatch(null);
    setNavigationOffRoute(false);
    setNavigationDirection('forward');
    arrivalStateRef.current = INITIAL_ARRIVAL_STATE;
    setNavigationStartedAt(null);
    setNavigationArrivedAt(null);
    setPanel('navigation');
    setStatus('A teljes túraútvonal geometriájának betöltése…');

    // A slow response for an earlier selection must not replace a newer one.
    const isSelected = () => {
      const current = selectedRouteRef.current;
      return String(current?.properties?.relation_id ?? current?.id ?? '') === relationId;
    };
    const cachedFullRoute = fullRouteDataRef.current.get(id);
    if (cachedFullRoute) {
      const connectedRoute = { ...cachedFullRoute, geometry: connectRouteSegments(cachedFullRoute.geometry) };
      setSelectedRoute(connectedRoute);
      setStatus('Teljes útvonal betöltve: ' + (cachedFullRoute.properties?.name || 'Névtelen túraútvonal'));
      return;
    }

    if (offlineCountryRef.current) {
      setStatus('Csak a korábban letöltött térképrész útvonalgeometriája érhető el offline.');
      return;
    }

    try {
      const response = await fetch('/api/routes/' + encodeURIComponent(relationId));
      if (!response.ok) throw new Error('HTTP ' + response.status);
      const collection = await response.json() as GeoJSON.FeatureCollection<GeoJSON.Geometry, RouteProperties>;
      const fullRoute = collection.features.find(feature =>
        String(feature.properties?.relation_id ?? feature.id ?? '') === relationId,
      );
      if (!fullRoute?.geometry) throw new Error('A teljes útvonalgeometria hiányzik.');
      fullRouteDataRef.current.set(id, fullRoute);
      if (!isSelected()) return;
      const connectedRoute = { ...fullRoute, geometry: connectRouteSegments(fullRoute.geometry) };
      setSelectedRoute(connectedRoute);
      setStatus('Teljes útvonal betöltve: ' + (fullRoute.properties?.name || 'Névtelen túraútvonal'));
    } catch {
      if (!isSelected()) return;
      setStatus('A teljes útvonal nem tölthető be; a látható térképrészlet marad kijelölve.');
    }
  }

  useEffect(() => {
    const source = mapRef.current?.getSource('selected-route') as maplibregl.GeoJSONSource | undefined;
    source?.setData(selectedRoute ?? { type: 'FeatureCollection', features: [] });
  }, [selectedRoute, mapReady]);

  function stopNavigation() {
    if (navigationWatchRef.current !== null && navigator.geolocation) {
      navigator.geolocation.clearWatch(navigationWatchRef.current);
      navigationWatchRef.current = null;
    }
    setNavigationActive(false);
    setNavigationOffRoute(false);
    offRouteStateRef.current = INITIAL_OFF_ROUTE_STATE;
    arrivalStateRef.current = INITIAL_ARRIVAL_STATE;
  }

  function startNavigation() {
    if (!selectedRoute?.geometry) {
      setStatus('Előbb válassz ki egy túraútvonalat a térképen.');
      return;
    }
    if (!navigator.geolocation) {
      setStatus('A böngésző nem támogatja a GPS-helymeghatározást.');
      return;
    }
    stopNavigation();
    offRouteStateRef.current = INITIAL_OFF_ROUTE_STATE;
    setNavigationMatch(null);
    setNavigationOffRoute(false);
    arrivalStateRef.current = INITIAL_ARRIVAL_STATE;
    setNavigationStartedAt(Date.now());
    setNavigationArrivedAt(null);
    setNavigationActive(true);
    navigationWatchRef.current = navigator.geolocation.watchPosition(position => {
      const point: TrackPoint = {
        longitude: position.coords.longitude,
        latitude: position.coords.latitude,
        timestamp: position.timestamp || Date.now(),
        altitude: position.coords.altitude,
        accuracy: position.coords.accuracy,
      };
      livePositionRef.current = point;
      refreshTrackMap();
      if (followLocationRef.current) {
        mapRef.current?.easeTo({ center: [point.longitude, point.latitude], duration: 350 });
      }
      if (point.accuracy > 50) return;
      const navigationGeometry = navigationDirection === 'reverse' ? reverseRouteGeometry(selectedRoute.geometry!) : selectedRoute.geometry!;
      const match = matchPositionToRoute(navigationGeometry, [point.longitude, point.latitude]);
      if (!match) return;
      setNavigationMatch(match);
      const wasAtLoadedEndpoint = arrivalStateRef.current.arrived;
      if (match.componentCount === 1) {
        arrivalStateRef.current = updateArrivalState(
          arrivalStateRef.current,
          match.remainingMeters,
          match.distanceFromRoute,
        );
      } else {
        // A disconnected relation has no reliable single endpoint; never
        // report arrival at the end of one arbitrary component.
        arrivalStateRef.current = INITIAL_ARRIVAL_STATE;
      }
      if (arrivalStateRef.current.arrived) {
        if (!wasAtLoadedEndpoint) {
          setNavigationArrivedAt(Date.now());
          setStatus('Elérted a jelenleg betöltött útvonalgeometria végét. Ez nem feltétlenül a teljes túra végpontja.');
        }
        return;
      }
      offRouteStateRef.current = updateOffRouteState(offRouteStateRef.current, match.distanceFromRoute);
      const isOffRoute = offRouteStateRef.current.isOffRoute;
      setNavigationOffRoute(isOffRoute);
      if (isOffRoute) {
        setStatus('Letértél a kiválasztott útvonalról • ' + Math.round(match.distanceFromRoute) + ' m eltérés');
      } else {
        setStatus('Útvonalon vagy • ' + Math.round(match.remainingMeters) + ' m van hátra');
      }
    }, error => {
      if (error.code !== error.PERMISSION_DENIED) {
        setStatus('Nincs GPS-jel; a navigáció automatikusan folytatódik, amint újra elérhető.');
        return;
      }
      stopNavigation();
      setStatus('A navigációhoz szükséges helymeghatározási engedély nem érhető el.');
    }, { enableHighAccuracy: true, maximumAge: 1000, timeout: 15000 });
  }

  useEffect(() => {
    const map = mapRef.current;
    if (!map || !mapReady) return;
    applyLayerVisibility(map);
    if (poisVisible) schedulePoiLoad();
  }, [routesVisible, officialVisible, overlayVisible, poisVisible, mapReady]);

 
  useEffect(() => {
    let active = true;
    listTracks().then(async tracks => {
      if (!active) return;
      const ordered = tracks.sort((a, b) => b.startedAt - a.startedAt);
      setSavedTracks(ordered);
      const unfinished = ordered.find(track => track.status !== 'completed');
      if (unfinished) {
        const paused = { ...unfinished, status: 'paused' as const, updatedAt: Date.now() };
        await updateTrack(paused);
        const points = await getTrackPoints(paused.id);
        if (!active) return;
        setCurrentTrack(paused);
        trackPointsRef.current = points;
        lastTrackPointRef.current = points[points.length - 1] ?? null;
        setTrackPoints(points);
        setSavedTracks(ordered.map(track => track.id === paused.id ? paused : track));
      }
    }).catch(error => setStatus('A mentett túrák betöltése nem sikerült: ' + (error instanceof Error ? error.message : 'ismeretlen hiba')));
    return () => { active = false; };
  }, []);

  useEffect(() => {
    if (mapReady) refreshTrackMap();
  }, [mapReady, trackPoints]);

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

  // Browsers suspend GPS when the screen locks, so keep it awake while in use.
  const keepAwake = navigationActive || currentTrack?.status === 'recording';
  useEffect(() => {
    if (!keepAwake || !('wakeLock' in navigator)) return;
    let active = true;
    let lock: WakeLockSentinel | null = null;
    const acquire = async () => {
      if (document.visibilityState !== 'visible' || (lock && !lock.released)) return;
      try {
        const acquired = await navigator.wakeLock.request('screen');
        if (active) lock = acquired;
        else void acquired.release();
      } catch {
        // Best effort, e.g. refused in battery saver mode.
      }
    };
    const onVisibility = () => void acquire();
    void acquire();
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      active = false;
      document.removeEventListener('visibilitychange', onVisibility);
      void lock?.release();
    };
  }, [keepAwake]);

  // Reopen the offline map used last, so the app starts usable without a network.
  const offlineRestoredRef = useRef(false);
  useEffect(() => {
    if (!mapReady || offlineRestoredRef.current) return;
    offlineRestoredRef.current = true;
    const code = localStorage.getItem(OFFLINE_COUNTRY_KEY);
    if (!code) return;
    listOfflinePackages().then(local => {
      if (local.some(item => item.code === code && item.completed)) void useOfflineMap(code);
      else localStorage.removeItem(OFFLINE_COUNTRY_KEY);
    }).catch(() => undefined);
  }, [mapReady]);

  function closeSearch() {
    searchRequestRef.current?.abort();
    searchRequestRef.current = null;
    setSearchPlaces([]);
    setSearchRoutes([]);
    setSearchMessage('');
  }

  async function runSearch() {
    const query = searchText.trim();
    closeSearch();
    if (query.length < 2) return;
    const needle = query.toLocaleLowerCase('hu');
    const routes = routeDataRef.current.features.filter(feature =>
      `${feature.properties?.name ?? ''} ${feature.properties?.ref ?? ''}`.toLocaleLowerCase('hu').includes(needle),
    ).slice(0, 5);
    setSearchRoutes(routes);
    setSearchMessage('Keresés…');
    const controller = new AbortController();
    searchRequestRef.current = controller;
    try {
      const response = await fetch('/api/search?' + new URLSearchParams({ q: query }), { signal: controller.signal });
      if (!response.ok) throw new Error('HTTP ' + response.status);
      const data = await response.json() as { results: SearchPlace[] };
      if (controller.signal.aborted) return;
      setSearchPlaces(data.results);
      setSearchMessage(data.results.length + routes.length === 0 ? 'Nincs találat.' : '');
    } catch {
      if (controller.signal.aborted) return;
      setSearchMessage('A helykeresés most nem érhető el; csak a betöltött útvonalak között kerestem.');
    }
  }

  function openPlace(place: SearchPlace) {
    closeSearch();
    if (place.bounds) mapRef.current?.fitBounds(place.bounds, { maxZoom: 14, padding: 40 });
    else mapRef.current?.flyTo({ center: [place.lon, place.lat], zoom: 13 });
  }

  function openRoute(feature: GeoJSON.Feature<GeoJSON.Geometry, RouteProperties>) {
    closeSearch();
    const bounds = new maplibregl.LngLatBounds();
    const geometry = feature.geometry;
    const lines = geometry.type === 'MultiLineString' ? geometry.coordinates : geometry.type === 'LineString' ? [geometry.coordinates] : [];
    for (const line of lines) for (const point of line) bounds.extend([point[0], point[1]]);
    void selectRouteById(String(feature.properties?.relation_id ?? feature.id ?? ''));
    if (!bounds.isEmpty()) mapRef.current?.fitBounds(bounds, { maxZoom: 14, padding: 40 });
  }

  async function refreshInstalled() {
    setInstalled(await listOfflinePackages());
  }

  /** Stores every route chunk of a country, so routes work offline everywhere. */
  async function downloadCountryRoutes(item: CountryPackage, signal: AbortSignal): Promise<number> {
    if (!item.routes_indexed || !item.routes_sha256) return 0;
    const response = await fetch(`/api/offline/countries/${item.code}/route-index`, { signal, cache: 'no-store' });
    if (!response.ok) throw new Error('HTTP ' + response.status);
    const index = await saveRouteIndex(item.code, item.routes_sha256, await response.arrayBuffer());
    let done = 0;
    let missing = 0;
    await mapWithConcurrency(index.chunks, 3, async chunk => {
      try {
        if (!await getCachedRouteChunk(item.code, chunk.id, chunk.sha256)) {
          const chunkResponse = await fetch(`/api/offline/countries/${item.code}/route-chunks/${encodeURIComponent(chunk.id)}?index_sha256=${item.routes_sha256}`, { signal, cache: 'no-store' });
          if (!chunkResponse.ok) throw new Error('HTTP ' + chunkResponse.status);
          await saveRouteChunk(item.code, chunk.id, chunk.sha256, await chunkResponse.arrayBuffer());
          if (!await getCachedRouteChunk(item.code, chunk.id, chunk.sha256)) missing += 1;
        }
      } catch (error) {
        if (signal.aborted) throw error;
        missing += 1;
      }
      done += 1;
      setStatus(`Offline túraútvonalak letöltése: ${done}/${index.chunks.length}`);
    });
    return missing;
  }

  async function startDownload(item: CountryPackage) {
    const previous = installed.find(local => local.code === item.code);
    if (previous?.completed && !window.confirm('A frissítés a telepített térkép helyére kerül; a letöltés végéig ez az ország offline nem használható. Folytatod?')) return;
    setPackageError('');
    const estimate = await navigator.storage?.estimate?.().catch(() => undefined);
    if (estimate?.quota !== undefined && estimate.usage !== undefined) {
      const reusable = previous ? Math.min(previous.sizeBytes, previous.downloadedChunks.length * previous.chunkSize) : 0;
      const free = estimate.quota - estimate.usage + reusable;
      if (free < item.size_bytes) {
        setPackageError(`Nincs elég tárhely: ${formatBytes(item.size_bytes)} szükséges, ${formatBytes(Math.max(0, free))} szabad.`);
        return;
      }
    }
    if (previous?.completed && offlineCountry === item.code) restoreOnlineMap();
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
      const missing = await downloadCountryRoutes(item, controller.signal).catch(error => {
        if (controller.signal.aborted) throw error;
        return -1;
      });
      await refreshInstalled();
      setStatus(missing !== 0 ? 'A térkép elérhető, de a túraútvonalak letöltése hiányos; a hiányzók online megnyitáskor pótlódnak.' : `${countryNames.of(item.code.toUpperCase()) ?? item.name} offline térképe és útvonalai elérhetők.`);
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
    if (!window.confirm('Törlöd ezt az offline térképet?')) return;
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
      const meta = (await listOfflinePackages()).find(item => item.code === code && item.completed);
      if (!meta) throw new Error('a csomag nincs letöltve');
      const archive = new PMTiles(new InstalledPackageSource(archiveUrl, meta));
      pmtilesProtocol.add(archive);
      const header = await archive.getHeader();
      const routeMessage = 'Az útvonalak nézetenként, igény szerint töltődnek be; a korábban megnyitott területek offline gyorsítótárból is elérhetők.';
      const metadata = await archive.getMetadata().catch(() => null) as { vector_layers?: { id: string }[] } | null;
      const isProtomaps = metadata?.vector_layers?.some(layer => layer.id === 'roads') ?? false;
      offlineCountryRef.current = code;
      map.setStyle(isProtomaps ? protomapsStyle(archiveUrl) : offlineStyle(archiveUrl), { diff: false });
      map.once('style.load', () => map.flyTo({ center: [header.centerLon, header.centerLat], zoom: Math.max(5, Math.min(9, header.maxZoom - 3)) }));
      setOfflineCountry(code);
      localStorage.setItem(OFFLINE_COUNTRY_KEY, code);
      setPanel(null);
      setStatus(`Offline térkép: ${countryNames.of(code.toUpperCase()) ?? code.toUpperCase()} • ${routeMessage}`);
    } catch (error) {
      setStatus('Az offline térkép nem nyitható meg: ' + (error instanceof Error ? error.message : 'ismeretlen hiba'));
    }
  }

  function restoreOnlineMap() {
    stopNavigation();
    const map = mapRef.current;
    if (!map) return;
    cancelRouteLoad();
    routeDataRef.current = { type: 'FeatureCollection', features: [] };
    offlineCountryRef.current = null;
    localStorage.removeItem(OFFLINE_COUNTRY_KEY);
    setOfflineCountry(null);
    map.setStyle(onlineStyle, { diff: false });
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
            for (const feature of features) {
              const id = String(feature.id ?? feature.properties?.relation_id ?? '');
              if (id && feature.geometry) fullRouteDataRef.current.set(id, feature);
            }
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
        <button className="track-button" aria-label="Túra rögzítése" title="Túra rögzítése" onClick={() => { setPanel(panel === 'track' ? null : 'track'); void reloadSavedTracks(); }}>● <span>Túra rögzítése</span></button>
        <button className="track-button" aria-label="Navigáció" title="Navigáció" onClick={() => setPanel(panel === 'navigation' ? null : 'navigation')}>➤ <span>Navigáció</span></button>
        <button className="offline-button" aria-label="Offline térképek" title="Offline térképek" onClick={() => setPanel(panel === 'offline' ? null : 'offline')}>↓ <span>Offline térképek</span></button>
      </div>
    </header>
    <section className="map-wrap"><div ref={mapNode} className="map" />
      <form className="map-search" role="search" onSubmit={event => { event.preventDefault(); void runSearch(); }}>
        <button type="submit" aria-label="Keresés">⌕</button>
        <input aria-label="Hely keresése" placeholder="Hely, hegy vagy útvonal keresése" maxLength={120} value={searchText} onChange={event => { setSearchText(event.target.value); closeSearch(); }} onKeyDown={event => { if (event.key === 'Escape') closeSearch(); }} />
        {(searchMessage || searchPlaces.length > 0 || searchRoutes.length > 0) && <div className="search-results">
          {searchRoutes.map(feature => <button type="button" key={'route-' + (feature.properties?.relation_id ?? feature.id)} onClick={() => openRoute(feature)}><b>{feature.properties?.name}</b><small>Túraútvonal{feature.properties?.ref ? ' · ' + feature.properties.ref : ''}</small></button>)}
          {searchPlaces.map((place, index) => <button type="button" key={index} onClick={() => openPlace(place)}><b>{place.name.split(',')[0]}</b><small>{place.name}</small></button>)}
          {searchMessage && <p role="status">{searchMessage}</p>}
        </div>}
      </form>
      <button className="locate" title="Saját pozíció" aria-label="Saját pozíció" onClick={() => navigator.geolocation?.getCurrentPosition(p => { livePositionRef.current = { longitude: p.coords.longitude, latitude: p.coords.latitude, timestamp: p.timestamp, altitude: p.coords.altitude, accuracy: p.coords.accuracy }; refreshTrackMap(); mapRef.current?.flyTo({ center: [p.coords.longitude, p.coords.latitude], zoom: 14 }); }, () => setStatus('A helymeghatározás nem engedélyezett.'))}>◎</button>
      <InstallPrompt />
      {offlineCountry && <button className="online-map-button" onClick={restoreOnlineMap}>Vissza az online térképhez</button>}
      {panel && <aside className="side-panel"><div className="panel-heading"><strong>{panel === 'layers' ? 'Térképrétegek' : panel === 'track' ? 'Túra rögzítése' : panel === 'navigation' ? 'Útvonal-navigáció' : 'Offline térképek'}</strong><button onClick={() => setPanel(null)}>×</button></div>
        {panel === 'navigation' ? <div className="panel-content">
          <b>Kiválasztott túraútvonal</b>
          {selectedRoute ? <>
            <p>{selectedRoute.properties?.name || 'Névtelen túraútvonal'}{selectedRoute.properties?.ref ? ' · ' + selectedRoute.properties.ref : ''}</p>
            <button className="secondary-button" disabled={navigationActive} onClick={() => { setNavigationDirection(value => value === 'forward' ? 'reverse' : 'forward'); setNavigationMatch(null); arrivalStateRef.current = INITIAL_ARRIVAL_STATE; setNavigationArrivedAt(null); }}>{navigationDirection === 'forward' ? 'Irány: A → B (fordítás)' : 'Irány: B → A (fordítás)'}</button>
            <p className="note">Az irányt te választod ki. Az A és B a betöltött geometria két végpontját jelenti, nem hivatalosan megadott túrakezdő- vagy célpontot.</p>
            {navigationMatch && <div className="track-stats">
              <strong>{(navigationMatch.remainingMeters / 1000).toFixed(2)} km</strong><span>{navigationMatch.componentCount === 1 ? 'Hátralévő geometriai távolság' : 'Hátralévő távolság ezen a szakaszon'}</span>
              <strong>{Math.round(navigationMatch.distanceFromRoute)} m</strong><span>Távolság az útvonaltól</span>
              <span>{Math.round(navigationMatch.progressMeters / Math.max(1, navigationMatch.totalMeters) * 100)}% {navigationMatch.componentCount === 1 ? 'geometriai előrehaladás' : 'szakaszon belüli előrehaladás'}</span>
            </div>}
            {navigationMatch && navigationMatch.componentCount > 1 && <p className="navigation-warning">Ez az OSM útvonal több különálló geometriai részből áll. A hátralévő távolság csak az aktuális részre vonatkozik; végponti érkezést nem jelzünk.</p>}
            {navigationArrivedAt !== null && <div className="navigation-arrival">
              <b>A betöltött szakasz végpontjához értél</b>
              <span>Navigációs idő: {Math.max(0, Math.round((navigationArrivedAt - (navigationStartedAt ?? navigationArrivedAt)) / 60000))} perc</span>
              <span>Betöltött geometria: {((navigationMatch?.progressMeters ?? 0) / 1000).toFixed(2)} km</span>
            </div>}
            {navigationOffRoute && <p className="navigation-warning">Eltértél a kijelölt útvonaltól. Ellenőrizd a térképet!</p>}
            {navigationActive && <button className="secondary-button" onClick={() => setFollowLocation(value => !value)}>{followLocation ? 'GPS-követés kikapcsolása' : 'GPS-követés bekapcsolása'}</button>}
            {navigationActive
              ? <button className="primary-button" onClick={stopNavigation}>Navigáció leállítása</button>
              : <button className="primary-button" onClick={startNavigation}>Navigáció indítása</button>}
            <button className="secondary-button" onClick={() => { stopNavigation(); setSelectedRoute(null); setNavigationMatch(null); }}>Útvonal kijelölésének törlése</button>
          </> : <p>Kattints egy betöltött túraútvonalra a térképen a navigáció indításához.</p>}
          <p className="note">A helyzetillesztés a kiválasztott OSM-vonalhoz és a kézzel választott A→B vagy B→A irányhoz viszonyít. A betöltött geometria utolsó pontjának közelségét három, attól legfeljebb 30 méterre és a vonaltól legfeljebb 35 méterre mért GPS-fix jelzi. Mivel a térképadat viewport szerint vágott lehet, ez nem igazolja a teljes túra végét. 50 méternél nagyobb eltérés három egymást követő GPS-fix után jelez; a figyelmeztetés két, 35 méteren belüli fix után oldódik fel. A GPS-követés a térképet a helyzetedhez igazítja, és kikapcsolható. A navigáció a már betöltött útvonaladatokkal internet nélkül is működhet. Fordulóutas utasításokat és biztos célbaérkezés-felismerést a rendszer nem generál, mert az OSM-relációk tagjainak sorrendje és iránya nem minden esetben alkalmas erre.</p>
        </div> : panel === 'track' ? <div className="panel-content">
          <b>GPS-alapú túranapló</b>
          {currentTrack ? <>
            <p>{currentTrack.name}</p>
            <div className="track-stats"><strong>{(currentTrack.distanceMeters / 1000).toFixed(2)} km</strong><span>{currentTrack.pointCount} GPS-pont</span><span>{currentTrack.status === 'recording' ? 'Rögzítés folyamatban' : currentTrack.status === 'paused' ? 'Szüneteltetve' : 'Befejezve'}</span></div>
            {currentTrack.status === 'recording' && <button className="primary-button" onClick={() => void pauseTrack()}>Rögzítés szüneteltetése</button>}
            {currentTrack.status === 'paused' && <button className="primary-button" onClick={() => void resumeTrack()}>Rögzítés folytatása</button>}
            {currentTrack.status !== 'completed' && <button className="secondary-button" onClick={() => void finishTrack()}>Túra befejezése és mentése</button>}
            {currentTrack.status === 'completed' && <button className="primary-button" onClick={() => void beginTrack()}>Új túra rögzítése</button>}
            {currentTrack.pointCount > 0 && <button className="secondary-button" onClick={() => void exportTrack(currentTrack)}>GPX exportálása</button>}
          </> : <>
            <p>Indíts GPS-rögzítést. A pontok automatikusan az eszközön tárolódnak, internetkapcsolat nélkül is.</p>
            <button className="primary-button" onClick={() => void beginTrack()}>Túra rögzítésének indítása</button>
          </>}
          <b className="section-label">Korábbi túrák</b>
          {savedTracks.length === 0 && <p>Még nincs mentett túra.</p>}
          {savedTracks.map(track => <div className="package-row" key={track.id}>
            <span><b>{track.name}</b><small>{(track.distanceMeters / 1000).toFixed(2)} km · {track.pointCount} pont · {new Date(track.startedAt).toLocaleDateString('hu-HU')}</small></span>
            <div className="package-actions"><button className="download-link" onClick={() => void showTrack(track)}>Megnyitás</button><button className="text-button" onClick={() => void exportTrack(track)} disabled={track.pointCount === 0}>GPX</button><button className="text-button" onClick={() => void removeTrack(track.id)}>Törlés</button></div>
          </div>)}
          <p className="note">A GPS-helymeghatározás HTTPS-kapcsolatot és böngészőengedélyt igényel. A gyenge, 50 méternél pontatlanabb GPS-fixeket a rendszer kihagyja. A rögzített túrák helyben maradnak; feltöltés nem történik.</p>
        </div> : panel === 'layers' ? <div className="panel-content">
          <label className="toggle-row"><span><b>Egyéb OSM túraútvonalak</b><small>Nem hitelesített route=hiking relációk</small></span><input type="checkbox" checked={routesVisible} onChange={e => setRoutesVisible(e.target.checked)} /></label>
          <label className="toggle-row"><span><b>Hivatalos útvonalak</b><small>Forrással igazolt útvonalak</small></span><input type="checkbox" checked={officialVisible} onChange={e => setOfficialVisible(e.target.checked)} /></label>
          <label className="toggle-row"><span><b>Turistajelzések</b><small>Waymarked Trails réteg (online)</small></span><input type="checkbox" checked={overlayVisible} onChange={e => setOverlayVisible(e.target.checked)} /></label>
          <label className="toggle-row"><span><b>Érdekes pontok</b><small>Források, csúcsok, szállások… közelre nagyítva</small></span><input type="checkbox" checked={poisVisible} onChange={e => setPoisVisible(e.target.checked)} /></label>
          <button className="primary-button" onClick={() => loadRoutes()} disabled={!mapReady}>Útvonalak betöltése ezen a területen</button>
          <p className="note">A hivatalos réteg csak a backend hitelesített útvonal-nyilvántartásában szereplő OSM-relációkat emeli ki. A nyilvántartás kezdetben üres. Az útvonalak nagyításkor automatikusan betöltődnek; egy útvonalra vagy pontra koppintva megnyílnak a részletei.</p>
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
          {packages.filter(item => !installed.some(local => local.code === item.code && local.completed && (!item.sha256 || local.sha256 === item.sha256.toLowerCase()))).map(item => {
            const progress = downloads[item.code];
            const local = installed.find(entry => entry.code === item.code && entry.sha256 === item.sha256?.toLowerCase());
            const isUpdate = installed.some(entry => entry.code === item.code && entry.completed);
            const percent = progress?.total ? Math.floor(progress.received / progress.total * 100) : local ? Math.floor(local.downloadedChunks.length / local.totalChunks * 100) : 0;
            return <div className="package-row" key={item.code}>
              <span><b>{countryNames.of(item.code.toUpperCase()) ?? item.name}</b><small>{item.code.toUpperCase()} · {formatBytes(item.size_bytes)} · PMTiles · {item.sha256 ? 'SHA-256 ellenőrzéssel' : 'Hiányzó SHA-256'}</small>
                {(percent > 0 || progress?.active) && <span className="download-progress"><i style={{ width: percent + '%' }} /></span>}
                {percent > 0 && <small>{percent}% letöltve</small>}
              </span>
              {progress?.active
                ? <button className="download-link" onClick={() => downloadControllers.current[item.code]?.abort()}>Megállítás</button>
                : <button className="download-link" disabled={!item.sha256} title={!item.sha256 ? 'A szerveren nincs SHA-256 ellenőrzőösszeg ehhez a csomaghoz.' : undefined} onClick={() => void startDownload(item)}>{!item.sha256 ? 'Nem ellenőrzött' : isUpdate ? 'Frissítés' : percent > 0 ? 'Folytatás' : 'Letöltés'}</button>}
            </div>;
          })}
          <p className="note">A letöltések 4 MB-os blokkokban, IndexedDB-be kerülnek. A telepítés előtt a teljes fájl SHA-256 ellenőrzése megtörténik; ellenőrzőösszeg nélküli csomag nem tölthető le. Megszakítás után a már letöltött részek megmaradnak. Az offline megjelenítés PMTiles-en keresztül, helyi Range-kérésekkel történik. A térképcsomagoknak OpenMapTiles-kompatibilis vektorcsempe-sémát kell használniuk.</p>
        </div>}
      </aside>}
    </section>
    <footer className="statusbar"><span className="status-dot" />{status}<span className="status-right">{offlineCountry ? 'Helyi PMTiles' : 'OpenStreetMap adatok'}</span></footer>
  </main>;
}

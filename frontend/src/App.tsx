import { useEffect, useRef, useState } from 'react';
import maplibregl, { Map as MapLibreMap } from 'maplibre-gl';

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
type RouteFeature = GeoJSON.Feature<GeoJSON.LineString, RouteProperties>;
type CountryPackage = { code: string; name: string; format: string; size_bytes: number; download_url: string };

const countryNames = new Intl.DisplayNames(['hu'], { type: 'region' });
const formatBytes = (bytes: number) => bytes >= 1024 ** 3
  ? (bytes / 1024 ** 3).toFixed(1) + ' GB'
  : (bytes / 1024 ** 2).toFixed(0) + ' MB';

export default function App() {
  const mapNode = useRef<HTMLDivElement>(null);
  const mapRef = useRef<MapLibreMap | null>(null);
  const [mapReady, setMapReady] = useState(false);
  const [routesVisible, setRoutesVisible] = useState(true);
  const [officialVisible, setOfficialVisible] = useState(true);
  const [status, setStatus] = useState('Térkép betöltése…');
  const [panel, setPanel] = useState<'layers' | 'offline' | null>(null);
  const [packages, setPackages] = useState<CountryPackage[]>([]);
  const [packagesLoading, setPackagesLoading] = useState(false);
  const [packageError, setPackageError] = useState('');

  useEffect(() => {
    if (!mapNode.current || mapRef.current) return;
    const map = new maplibregl.Map({
      container: mapNode.current,
      center: [19.04, 47.5],
      zoom: 6,
      minZoom: 3,
      style: {
        version: 8,
        sources: {
          osm: {
            type: 'raster',
            tiles: ['https://tile.openstreetmap.org/{z}/{x}/{y}.png'],
            tileSize: 256,
            attribution: '© <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> közreműködők'
          }
        },
        layers: [{ id: 'osm', type: 'raster', source: 'osm' }]
      }
    });
    mapRef.current = map;
    map.addControl(new maplibregl.NavigationControl(), 'top-right');
    map.addControl(new maplibregl.ScaleControl({ unit: 'metric' }), 'bottom-left');
    map.on('load', () => {
      map.addSource('hiking-routes', { type: 'geojson', data: { type: 'FeatureCollection', features: [] } });
      map.addLayer({
        id: 'hiking-routes-line', type: 'line', source: 'hiking-routes',
        filter: ['==', ['get', 'official'], false],
        paint: { 'line-color': '#647b65', 'line-width': 2.5, 'line-opacity': 0.9 }
      });
      map.addLayer({
        id: 'official-routes-line', type: 'line', source: 'hiking-routes',
        filter: ['==', ['get', 'official'], true],
        paint: { 'line-color': '#e27b36', 'line-width': 4, 'line-opacity': 1 }
      });
      setMapReady(true);
      setStatus('Online térkép • Európa');
    });
    map.on('error', event => {
      if (event.error) setStatus('Térképhiba: ' + event.error.message);
    });
    return () => { map.remove(); mapRef.current = null; };
  }, []);

  useEffect(() => {
    const map = mapRef.current;
    if (!map || !mapReady) return;
    map.setLayoutProperty('hiking-routes-line', 'visibility', routesVisible ? 'visible' : 'none');
    map.setLayoutProperty('official-routes-line', 'visibility', officialVisible ? 'visible' : 'none');
  }, [routesVisible, officialVisible, mapReady]);

  useEffect(() => {
    if (panel !== 'offline') return;
    let active = true;
    setPackagesLoading(true);
    setPackageError('');
    fetch('/api/offline/countries')
      .then(response => {
        if (!response.ok) throw new Error('HTTP ' + response.status);
        return response.json();
      })
      .then(data => { if (active) setPackages(data.packages ?? []); })
      .catch(error => { if (active) setPackageError(error instanceof Error ? error.message : 'Ismeretlen hiba'); })
      .finally(() => { if (active) setPackagesLoading(false); });
    return () => { active = false; };
  }, [panel]);

  async function loadRoutes() {
    const map = mapRef.current;
    if (!map || !mapReady) return;
    const b = map.getBounds();
    const params = new URLSearchParams({
      south: b.getSouth().toFixed(5),
      west: b.getWest().toFixed(5),
      north: b.getNorth().toFixed(5),
      east: b.getEast().toFixed(5)
    });
    setStatus('Túraútvonalak lekérése a saját API-ról…');
    try {
      const response = await fetch('/api/routes?' + params.toString());
      if (!response.ok) {
        const detail = await response.json().catch(() => null);
        throw new Error(detail?.detail ?? 'HTTP ' + response.status);
      }
      const data = await response.json() as GeoJSON.FeatureCollection<GeoJSON.LineString, RouteProperties>;
      const source = map.getSource('hiking-routes') as maplibregl.GeoJSONSource | undefined;
      source?.setData(data);
      const officialCount = data.features.filter(feature => feature.properties?.official).length;
      setStatus(`Betöltve: ${data.features.length} szakasz, ebből ${officialCount} hivatalos • OSM`);
    } catch (error) {
      setStatus('Az útvonalak nem érhetők el: ' + (error instanceof Error ? error.message : 'ismeretlen hiba'));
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
      {panel && <aside className="side-panel"><div className="panel-heading"><strong>{panel === 'layers' ? 'Térképrétegek' : 'Offline térképek'}</strong><button onClick={() => setPanel(null)}>×</button></div>
        {panel === 'layers' ? <div className="panel-content">
          <label className="toggle-row"><span><b>Egyéb OSM túraútvonalak</b><small>Nem hitelesített route=hiking relációk</small></span><input type="checkbox" checked={routesVisible} onChange={e => setRoutesVisible(e.target.checked)} /></label>
          <label className="toggle-row"><span><b>Hivatalos útvonalak</b><small>Forrással igazolt útvonalak</small></span><input type="checkbox" checked={officialVisible} onChange={e => setOfficialVisible(e.target.checked)} /></label>
          <button className="primary-button" onClick={loadRoutes} disabled={!mapReady}>Útvonalak betöltése ezen a területen</button>
          <p className="note">A hivatalos réteg csak a backend hitelesített útvonal-nyilvántartásában szereplő OSM-relációkat emeli ki. A nyilvántartás kezdetben üres.</p>
        </div> : <div className="panel-content">
          <div className="offline-icon">⇩</div><b>Országonként letölthető térképek</b>
          {packagesLoading && <p>Csomaglista betöltése…</p>}
          {packageError && <p className="error-text">Nem sikerült lekérni a csomagokat: {packageError}</p>}
          {!packagesLoading && !packageError && packages.length === 0 && <p>Jelenleg nincs közzétett országcsomag.</p>}
          {packages.map(item => <div className="package-row" key={item.code}>
            <span><b>{countryNames.of(item.code.toUpperCase()) ?? item.name}</b><small>{item.code.toUpperCase()} · {formatBytes(item.size_bytes)} · PMTiles</small></span>
            <a className="download-link" href={item.download_url} download>Letöltés ↓</a>
          </div>)}
          <p className="note">A letöltési API csak a szerveren ténylegesen meglévő országcsomagokat listázza. A böngészős offline térképtár és a PMTiles helyi megjelenítése külön fejlesztési lépés; a letöltött fájl jelenleg fájlként menthető.</p>
        </div>}
      </aside>}
    </section>
    <footer className="statusbar"><span className="status-dot" />{status}<span className="status-right">OpenStreetMap adatok</span></footer>
  </main>;
}

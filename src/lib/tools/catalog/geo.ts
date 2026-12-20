import type { ToolDef } from '../../../types';
import { B, I, N, O, S, fail, fnv1a, oneOf, optNumber, reqNumber, reqString, round } from '../util';

const EARTH_RADIUS_KM = 6371.0088;
const toRad = (d: number) => (d * Math.PI) / 180;
const toDeg = (r: number) => (r * 180) / Math.PI;

function lat(input: Record<string, unknown>, key: string) { return reqNumber(input, key, { min: -90, max: 90 }); }
function lon(input: Record<string, unknown>, key: string) { return reqNumber(input, key, { min: -180, max: 180 }); }

const GEOHASH = '0123456789bcdefghjkmnpqrstuvwxyz';

/** Approximate city centres for the simulated geocoder. */
const CITIES: Record<string, [number, number, string]> = {
  chennai: [13.0827, 80.2707, 'Chennai, Tamil Nadu, India'],
  bengaluru: [12.9716, 77.5946, 'Bengaluru, Karnataka, India'],
  bangalore: [12.9716, 77.5946, 'Bengaluru, Karnataka, India'],
  mumbai: [19.076, 72.8777, 'Mumbai, Maharashtra, India'],
  delhi: [28.6139, 77.209, 'New Delhi, Delhi, India'],
  hyderabad: [17.385, 78.4867, 'Hyderabad, Telangana, India'],
  pune: [18.5204, 73.8567, 'Pune, Maharashtra, India'],
  kolkata: [22.5726, 88.3639, 'Kolkata, West Bengal, India'],
  london: [51.5074, -0.1278, 'London, United Kingdom'],
  'new york': [40.7128, -74.006, 'New York, NY, United States'],
  'san francisco': [37.7749, -122.4194, 'San Francisco, CA, United States'],
  singapore: [1.3521, 103.8198, 'Singapore'],
  tokyo: [35.6762, 139.6503, 'Tokyo, Japan'],
  sydney: [-33.8688, 151.2093, 'Sydney, NSW, Australia'],
  dubai: [25.2048, 55.2708, 'Dubai, United Arab Emirates'],
  berlin: [52.52, 13.405, 'Berlin, Germany'],
  paris: [48.8566, 2.3522, 'Paris, France'],
};

function dms(value: number, pos: string, neg: string): string {
  const dir = value >= 0 ? pos : neg;
  const a = Math.abs(value);
  let d = Math.floor(a);
  let m = Math.floor((a - d) * 60);
  let s = round(((a - d) * 60 - m) * 60, 1);
  if (s >= 60) { s = 0; m++; }
  if (m >= 60) { m = 0; d++; }
  return `${d}°${m}'${s.toFixed(1)}"${dir}`;
}

export const geoTools: ToolDef[] = [
  {
    id: 'geo-haversine-distance',
    name: 'Distance Between Coordinates',
    description: 'Computes the great-circle (haversine) distance and initial bearing between two latitude/longitude points in km, miles or nautical miles. Use it to compare locations, estimate travel or find the nearest site.',
    category: 'geo', risk: 'low', mode: 'local',
    input: O({
      lat1: N('Start latitude'), lon1: N('Start longitude'), lat2: N('End latitude'), lon2: N('End longitude'),
      unit: S('Distance unit', { enum: ['km', 'mi', 'nmi'], default: 'km' }),
    }, ['lat1', 'lon1', 'lat2', 'lon2']),
    output: O({ distance: N('Distance'), unit: S('Unit'), bearing: N('Initial bearing in degrees (0 = north)') }),
    examples: [
      { input: { lat1: 13.0827, lon1: 80.2707, lat2: 12.9716, lon2: 77.5946 }, output: { distance: 290.17, unit: 'km', bearing: 267.9 } },
      { input: { lat1: 51.5074, lon1: -0.1278, lat2: 40.7128, lon2: -74.006, unit: 'mi' }, output: { distance: 3461.18, unit: 'mi', bearing: 288.3 } },
    ],
    run: (input) => {
      const [a1, o1, a2, o2] = [lat(input, 'lat1'), lon(input, 'lon1'), lat(input, 'lat2'), lon(input, 'lon2')];
      const unit = oneOf(input, 'unit', ['km', 'mi', 'nmi'] as const, 'km');
      const dLat = toRad(a2 - a1);
      const dLon = toRad(o2 - o1);
      const h = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(a1)) * Math.cos(toRad(a2)) * Math.sin(dLon / 2) ** 2;
      const km = 2 * EARTH_RADIUS_KM * Math.asin(Math.min(1, Math.sqrt(h)));
      const y = Math.sin(dLon) * Math.cos(toRad(a2));
      const x = Math.cos(toRad(a1)) * Math.sin(toRad(a2)) - Math.sin(toRad(a1)) * Math.cos(toRad(a2)) * Math.cos(dLon);
      const bearing = (toDeg(Math.atan2(y, x)) + 360) % 360;
      const factor = unit === 'km' ? 1 : unit === 'mi' ? 1 / 1.609344 : 1 / 1.852;
      return { distance: round(km * factor, 2), unit, bearing: round(bearing, 1) };
    },
  },
  {
    id: 'geo-geohash-encode',
    name: 'Geohash Encode',
    description: 'Encodes a latitude/longitude into a geohash string of the given precision and returns its bounding box. Use it for proximity grouping, map tiles or location-based cache keys.',
    category: 'geo', risk: 'low', mode: 'local',
    input: O({ lat: N('Latitude'), lon: N('Longitude'), precision: I('Characters (1-12)', { default: 9 }) }, ['lat', 'lon']),
    output: O({ geohash: S('Geohash'), bounds: O({ minLat: N('Min lat'), maxLat: N('Max lat'), minLon: N('Min lon'), maxLon: N('Max lon') }) }),
    examples: [
      { input: { lat: 57.64911, lon: 10.40744, precision: 11 }, output: { geohash: 'u4pruydqqvj', bounds: { minLat: 57.64911, maxLat: 57.649111, minLon: 10.407439, maxLon: 10.40744 } } },
    ],
    run: (input) => {
      const la = lat(input, 'lat');
      const lo = lon(input, 'lon');
      const precision = optNumber(input, 'precision', 9, { min: 1, max: 12, integer: true });
      const latR = [-90, 90];
      const lonR = [-180, 180];
      let hash = '';
      let bit = 0;
      let ch = 0;
      let even = true;
      while (hash.length < precision) {
        const r = even ? lonR : latR;
        const v = even ? lo : la;
        const mid = (r[0] + r[1]) / 2;
        if (v >= mid) { ch = (ch << 1) | 1; r[0] = mid; } else { ch <<= 1; r[1] = mid; }
        even = !even;
        if (++bit === 5) { hash += GEOHASH[ch]; bit = 0; ch = 0; }
      }
      return { geohash: hash, bounds: { minLat: round(latR[0], 6), maxLat: round(latR[1], 6), minLon: round(lonR[0], 6), maxLon: round(lonR[1], 6) } };
    },
  },
  {
    id: 'geo-bounding-box',
    name: 'Bounding Box Around Point',
    description: 'Computes the latitude/longitude bounding box that covers a radius around a point. Use it to build "within N km" map or database queries.',
    category: 'geo', risk: 'low', mode: 'local',
    input: O({ lat: N('Centre latitude'), lon: N('Centre longitude'), radiusKm: N('Radius in km') }, ['lat', 'lon', 'radiusKm']),
    output: O({ minLat: N('South'), maxLat: N('North'), minLon: N('West'), maxLon: N('East') }),
    examples: [
      { input: { lat: 13.0827, lon: 80.2707, radiusKm: 10 }, output: { minLat: 12.992768, maxLat: 13.172632, minLon: 80.178372, maxLon: 80.363028 } },
    ],
    run: (input) => {
      const la = lat(input, 'lat');
      const lo = lon(input, 'lon');
      const r = reqNumber(input, 'radiusKm', { min: 0, max: 20000 });
      const dLat = toDeg(r / EARTH_RADIUS_KM);
      const cos = Math.cos(toRad(la));
      const dLon = cos < 1e-12 ? 180 : toDeg(r / (EARTH_RADIUS_KM * cos));
      return {
        minLat: round(Math.max(-90, la - dLat), 6), maxLat: round(Math.min(90, la + dLat), 6),
        minLon: round(Math.max(-180, lo - dLon), 6), maxLon: round(Math.min(180, lo + dLon), 6),
      };
    },
  },
  {
    id: 'geo-coordinate-format',
    name: 'Coordinate Format (DMS)',
    description: 'Converts decimal-degree coordinates to degrees-minutes-seconds notation and back-checks the hemisphere. Use it when writing coordinates for people, maps or reports.',
    category: 'geo', risk: 'low', mode: 'local',
    input: O({ lat: N('Latitude'), lon: N('Longitude') }, ['lat', 'lon']),
    output: O({ dms: S('Combined DMS string'), latitude: S('Latitude DMS'), longitude: S('Longitude DMS'), decimal: S('Decimal string') }),
    examples: [
      { input: { lat: 13.0827, lon: 80.2707 }, output: { dms: '13°4\'57.7"N 80°16\'14.5"E', latitude: '13°4\'57.7"N', longitude: '80°16\'14.5"E', decimal: '13.0827, 80.2707' } },
      { input: { lat: -33.8688, lon: -70.5 }, output: { dms: '33°52\'7.7"S 70°30\'0.0"W', latitude: '33°52\'7.7"S', longitude: '70°30\'0.0"W', decimal: '-33.8688, -70.5' } },
    ],
    run: (input) => {
      const la = lat(input, 'lat');
      const lo = lon(input, 'lon');
      const latitude = dms(la, 'N', 'S');
      const longitude = dms(lo, 'E', 'W');
      return { dms: `${latitude} ${longitude}`, latitude, longitude, decimal: `${la}, ${lo}` };
    },
  },
  {
    id: 'geo-geocode',
    name: 'Geocode Address',
    description: 'Turns an address or place name into latitude/longitude (simulated: known major cities resolve to their centres; other text gets a deterministic placeholder with low confidence). Use it before distance or map calculations.',
    category: 'geo', risk: 'low', mode: 'simulated',
    input: O({ address: S('Address or place name') }, ['address']),
    output: O({ query: S('Input'), lat: N('Latitude'), lon: N('Longitude'), formatted: S('Resolved place'), confidence: N('0..1'), matched: B('Whether a known place matched'), simulated: B('Always true') }),
    examples: [
      { input: { address: 'Tidel Park, Taramani, Chennai' }, output: { query: 'Tidel Park, Taramani, Chennai', lat: 13.0827, lon: 80.2707, formatted: 'Chennai, Tamil Nadu, India', confidence: 0.6, matched: true, simulated: true } },
    ],
    run: (input) => {
      const query = reqString(input, 'address', { max: 500 }).trim();
      const q = query.toLowerCase();
      const hit = Object.keys(CITIES).find((c) => new RegExp(`\\b${c}\\b`).test(q));
      if (hit) {
        const [la, lo, formatted] = CITIES[hit];
        return { query, lat: la, lon: lo, formatted, confidence: q === hit ? 0.95 : 0.6, matched: true, simulated: true };
      }
      if (!/[a-z]/i.test(q)) fail('"address" must contain a place name');
      const h = fnv1a(q);
      return {
        query, lat: round(((h % 1_400_000) / 10_000) - 70, 4), lon: round((((h >>> 7) % 3_600_000) / 10_000) - 180, 4),
        formatted: query, confidence: 0.1, matched: false, simulated: true,
      };
    },
  },
];

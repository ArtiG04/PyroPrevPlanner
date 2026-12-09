// Geographic helpers (WGS84 sphere, Web Mercator normalised to 0..1).

const R = 6371000;
const rad = (d) => d * Math.PI / 180;
const deg = (r) => r * 180 / Math.PI;

export function distM(la1, lo1, la2, lo2) {
  const p1 = rad(la1), p2 = rad(la2), dp = rad(la2 - la1), dl = rad(lo2 - lo1);
  const h = Math.sin(dp / 2) ** 2 + Math.cos(p1) * Math.cos(p2) * Math.sin(dl / 2) ** 2;
  return 2 * R * Math.atan2(Math.sqrt(h), Math.sqrt(1 - h));
}

export function bearing(la1, lo1, la2, lo2) {
  const p1 = rad(la1), p2 = rad(la2), dl = rad(lo2 - lo1);
  const y = Math.sin(dl) * Math.cos(p2);
  const x = Math.cos(p1) * Math.sin(p2) - Math.sin(p1) * Math.cos(p2) * Math.cos(dl);
  return (deg(Math.atan2(y, x)) + 360) % 360;
}

export function offset(lat, lon, distance, brg) {
  const d = distance / R, b = rad(brg), p1 = rad(lat), l1 = rad(lon);
  const p2 = Math.asin(Math.sin(p1) * Math.cos(d) + Math.cos(p1) * Math.sin(d) * Math.cos(b));
  const l2 = l1 + Math.atan2(Math.sin(b) * Math.sin(d) * Math.cos(p1), Math.cos(d) - Math.sin(p1) * Math.sin(p2));
  return { lat: deg(p2), lon: deg(l2) };
}

export function mercX(lon) { return (lon + 180) / 360; }
export function mercY(lat) {
  const p = rad(Math.max(-85.05, Math.min(85.05, lat)));
  return (1 - Math.log(Math.tan(p) + 1 / Math.cos(p)) / Math.PI) / 2;
}
export function invMerc(x, y) {
  const lon = x * 360 - 180;
  const lat = deg(Math.atan(Math.sinh(Math.PI * (1 - 2 * y))));
  return { lat, lon };
}
// metres per normalised Mercator unit at a latitude
export function mPerUnit(lat) { return 40075016.686 * Math.cos(rad(lat)); }

export function compass(brg) {
  return ["N", "NE", "E", "SE", "S", "SW", "W", "NW"][Math.round(brg / 45) % 8];
}

export function fmtDist(m) {
  if (m == null || !isFinite(m)) return "—";
  return m < 1000 ? `${m.toFixed(m < 10 ? 1 : 0)} m` : `${(m / 1000).toFixed(2)} km`;
}

// standard normal sample (Box–Muller)
export function gauss() {
  let u = 0, v = 0;
  while (u === 0) u = Math.random();
  while (v === 0) v = Math.random();
  return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
}

// weighted mean of GPS fixes (weight 1/accuracy²)
export function meanFix(fixes) {
  if (!fixes.length) return null;
  let sw = 0, la = 0, lo = 0;
  for (const f of fixes) {
    const w = 1 / Math.max(1, f.acc) ** 2;
    sw += w; la += f.lat * w; lo += f.lon * w;
  }
  const lat = la / sw, lon = lo / sw;
  // accuracy of the mean: best accuracy / sqrt(n), not better than 1 m
  const best = Math.min(...fixes.map((f) => f.acc));
  const spread = Math.sqrt(fixes.reduce((s, f) => s + distM(lat, lon, f.lat, f.lon) ** 2, 0) / fixes.length);
  return { lat, lon, acc: Math.max(1, Math.max(best / Math.sqrt(fixes.length), spread / Math.sqrt(fixes.length))) };
}

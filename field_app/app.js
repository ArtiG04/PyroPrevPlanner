// PyroPrev Field — guided installation of a PyroPrev network.
//
// One device at a time, in order: go to its planned spot, pair with the
// device (QR + Bluetooth), average the GPS, write its configuration, test its
// links against the plan, confirm. Everything works offline: the field
// package (.pyrofield, exported by PyroPrev Monitor) carries the plan, the
// predicted signals and a base map; the log stays in the phone until it is
// exported (.pyroinstall) and imported in the Monitor.

import { BleLink, SimLink, fmtMac, normMac } from "./link.js";
import { bearing, compass, distM, fmtDist, gauss, invMerc, meanFix, mPerUnit, mercX, mercY, offset } from "./geo.js";

const APP_VERSION = "1.0.0";
const LOG_FORMAT = "pyroprev-install-log";
const FIELD_FORMAT = "pyroprev-field-package";

const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
// local time, like the Monitor's records (no time zone suffix)
const nowIso = () => { const d = new Date(); return new Date(d - d.getTimezoneOffset() * 60000).toISOString().slice(0, 19); };
const f1 = (v) => (v == null ? "—" : v.toFixed(1));

// ---------------------------------------------------------------------------
// Storage (IndexedDB key-value: survives reloads and has room for photos)
// ---------------------------------------------------------------------------
const store = {
  db: null,
  open() {
    return new Promise((res, rej) => {
      const rq = indexedDB.open("pyroprev-field", 1);
      rq.onupgradeneeded = () => rq.result.createObjectStore("kv");
      rq.onsuccess = () => { this.db = rq.result; res(); };
      rq.onerror = () => rej(rq.error);
    });
  },
  tx(mode, fn) {
    return new Promise((res, rej) => {
      const t = this.db.transaction("kv", mode);
      const rq = fn(t.objectStore("kv"));
      t.oncomplete = () => res(rq && rq.result);
      t.onerror = () => rej(t.error);
    });
  },
  get(k) { return this.tx("readonly", (s) => s.get(k)); },
  set(k, v) { return this.tx("readwrite", (s) => s.put(v, k)); },
  del(k) { return this.tx("readwrite", (s) => s.delete(k)); },
};

// ---------------------------------------------------------------------------
// App state
// ---------------------------------------------------------------------------
const app = {
  pkg: null,
  records: {},                 // order -> record (Monitor InstallRecord format)
  settings: { team: "A", operator: "", link: "sim", gps: "real", tol: 15, margin: 6, avg: 30 },
  cur: null,                   // the device being installed
  link: null,
  gps: null,                   // {lat, lon, acc, t}
  heading: null,
  basemap: null,               // Image
  pred: new Map(),
  devs: new Map(),

  devByOrder(k) { return this.devs.get(+k) || null; },
  predicted(a, b) { const v = this.pred.get(`${a}-${b}`); return v == null ? null : v; },
  team() { return (this.pkg?.teams || []).find((t) => t.name === this.settings.team) || this.pkg?.teams?.[0]; },
  sens() { return this.pkg.radio.sensitivity_dbm; },
  onLinkLost() {
    if (app.cur && ["cfg", "test", "done"].includes(app.cur.step)) {
      app.cur.linked = false;
      toast("Bluetooth connection lost: reconnect to the device");
      render();
    }
  },
};

async function saveRecords() { if (app.pkg) await store.set(`rec:${app.pkg.id}`, app.records); }
async function saveSettings() { await store.set("settings", app.settings); }
async function saveCur() { await store.set("cur", app.cur ? { ...app.cur, linked: false } : null); }

function setPackage(pkg) {
  app.pkg = pkg;
  app.pred = new Map();
  for (const [a, b, v] of pkg.links || []) { app.pred.set(`${a}-${b}`, v); app.pred.set(`${b}-${a}`, v); }
  app.devs = new Map(pkg.devices.map((d) => [d.order, d]));
  app.basemap = null;
  if (pkg.basemap && pkg.basemap.image) {
    const img = new Image();
    img.onload = () => { app.basemap = img; draw(); };
    img.src = pkg.basemap.image;
  }
  $("title").textContent = pkg.title || "PyroPrev Field";
  mapFit();
}

// ---------------------------------------------------------------------------
// GPS and compass
// ---------------------------------------------------------------------------
let gpsWatch = null, simTimer = null, simPos = null;

function startGps() {
  stopGps();
  document.body.classList.toggle("gps-sim", app.settings.gps === "sim");
  if (app.settings.gps === "sim") {
    if (!simPos && app.pkg) simPos = { lat: app.pkg.monitor.lat, lon: app.pkg.monitor.lon };
    simTimer = setInterval(() => {
      if (!simPos) return;
      const acc = 3 + Math.random() * 3;
      const p = offset(simPos.lat, simPos.lon, Math.abs(gauss()) * acc / 2, Math.random() * 360);
      onFix({ lat: p.lat, lon: p.lon, acc, t: Date.now() });
    }, 1000);
    setPill("pill-gps", "GPS sim", "sim");
    return;
  }
  if (!navigator.geolocation) { setPill("pill-gps", "No GPS", "fail"); return; }
  gpsWatch = navigator.geolocation.watchPosition(
    (p) => onFix({ lat: p.coords.latitude, lon: p.coords.longitude, acc: p.coords.accuracy, t: Date.now() }),
    (e) => setPill("pill-gps", e.code === 1 ? "GPS denied" : "No GPS fix", "fail"),
    { enableHighAccuracy: true, maximumAge: 0, timeout: 30000 });
  setPill("pill-gps", "GPS…", "");
}

function stopGps() {
  if (gpsWatch != null) navigator.geolocation.clearWatch(gpsWatch);
  if (simTimer) clearInterval(simTimer);
  gpsWatch = null; simTimer = null;
}

function onFix(fx) {
  app.gps = fx;
  if (app.settings.gps !== "sim") {
    setPill("pill-gps", `GPS ±${Math.round(fx.acc)} m`, fx.acc <= 10 ? "ok" : fx.acc <= 25 ? "warn" : "fail");
  }
  if (app.cur && app.cur.step === "pos" && app.cur.averaging) {
    app.cur.fixes.push({ lat: fx.lat, lon: fx.lon, acc: fx.acc });
  }
  draw();
  if (app.cur && (app.cur.step === "go" || app.cur.step === "pos")) updateLive();
}

function startCompass() {
  const h = (e) => {
    let hd = null;
    if (e.webkitCompassHeading != null) hd = e.webkitCompassHeading;
    else if (e.absolute && e.alpha != null) hd = (360 - e.alpha) % 360;
    if (hd != null) { app.heading = hd; if (app.cur?.step === "go") updateLive(); }
  };
  if ("ondeviceorientationabsolute" in window) window.addEventListener("deviceorientationabsolute", h);
  else window.addEventListener("deviceorientation", h);
}

let wakeLock = null;
async function keepAwake() {
  try { if ("wakeLock" in navigator && !wakeLock) wakeLock = await navigator.wakeLock.request("screen"); }
  catch { /* not allowed */ }
}
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible") { wakeLock = null; if (app.cur) keepAwake(); }
});

// ---------------------------------------------------------------------------
// Map (canvas, Web Mercator)
// ---------------------------------------------------------------------------
const view = { cx: 0.5, cy: 0.5, scale: 1000 };      // scale: px per Mercator unit
const canvas = $("map"), ctx = canvas.getContext("2d");
let drawPending = false;

function toScreen(lat, lon) {
  return [(mercX(lon) - view.cx) * view.scale + canvas.clientWidth / 2,
          (mercY(lat) - view.cy) * view.scale + canvas.clientHeight / 2];
}
function fromScreen(x, y) {
  return invMerc((x - canvas.clientWidth / 2) / view.scale + view.cx,
                 (y - canvas.clientHeight / 2) / view.scale + view.cy);
}

function mapFit() {
  if (!app.pkg) return;
  const pts = app.pkg.region.points.map(([la, lo]) => [la, lo]).concat(app.pkg.devices.map((d) => [d.lat, d.lon]));
  pts.push([app.pkg.monitor.lat, app.pkg.monitor.lon]);
  const xs = pts.map((p) => mercX(p[1])), ys = pts.map((p) => mercY(p[0]));
  const x0 = Math.min(...xs), x1 = Math.max(...xs), y0 = Math.min(...ys), y1 = Math.max(...ys);
  view.cx = (x0 + x1) / 2; view.cy = (y0 + y1) / 2;
  const w = canvas.clientWidth || 300, h = canvas.clientHeight || 300;
  view.scale = Math.min(w / Math.max(1e-9, x1 - x0), h / Math.max(1e-9, y1 - y0)) * 0.88;
  draw();
}

function mapCenter(lat, lon, minScaleM) {
  view.cx = mercX(lon); view.cy = mercY(lat);
  if (minScaleM) {
    const want = Math.min(canvas.clientWidth, canvas.clientHeight) / (minScaleM / mPerUnit(lat));
    if (view.scale < want) view.scale = want;
  }
  draw();
}

function draw() {
  if (drawPending) return;
  drawPending = true;
  requestAnimationFrame(() => { drawPending = false; paint(); });
}

function paint() {
  const dpr = window.devicePixelRatio || 1;
  const W = canvas.clientWidth, H = canvas.clientHeight;
  if (canvas.width !== Math.round(W * dpr) || canvas.height !== Math.round(H * dpr)) {
    canvas.width = Math.round(W * dpr); canvas.height = Math.round(H * dpr);
  }
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.fillStyle = "#dfe3e8"; ctx.fillRect(0, 0, W, H);
  const pkg = app.pkg;
  if (!pkg) {
    ctx.fillStyle = "#6b7684"; ctx.font = "15px system-ui"; ctx.textAlign = "center";
    ctx.fillText("Open a field package (☰)", W / 2, H / 2);
    return;
  }
  const bm = pkg.basemap;
  if (bm && app.basemap) {
    const [x0, y0] = toScreen(bm.north, bm.west), [x1, y1] = toScreen(bm.south, bm.east);
    ctx.drawImage(app.basemap, x0, y0, x1 - x0, y1 - y0);
  }
  const sat = bm && bm.style === "satellite";
  // region
  ctx.beginPath();
  pkg.region.points.forEach(([la, lo], i) => { const [x, y] = toScreen(la, lo); i ? ctx.lineTo(x, y) : ctx.moveTo(x, y); });
  if (pkg.region.kind !== "path") ctx.closePath();
  ctx.setLineDash([8, 5]); ctx.lineWidth = 2; ctx.strokeStyle = "#e8822a"; ctx.stroke(); ctx.setLineDash([]);

  const pos = (o) => {
    if (o === 0) return toScreen(pkg.monitor.lat, pkg.monitor.lon);
    const r = app.records[o];
    if (r && r.lat != null && r.status === "installed") return toScreen(r.lat, r.lon);
    const d = app.devByOrder(o); return d ? toScreen(d.lat, d.lon) : null;
  };
  const sens = app.sens();
  // measured links of the installed devices
  for (const r of Object.values(app.records)) {
    if (r.status !== "installed" || !r.links) continue;
    const a = pos(r.order);
    for (const l of r.links) {
      if (l.peer > r.order && app.records[l.peer]?.status === "installed") continue;   // drawn by the other
      const b = pos(l.peer); if (!a || !b) continue;
      const w = Math.min(...[l.up, l.down].filter((v) => v != null));
      ctx.strokeStyle = !isFinite(w) ? "#8a919c" : w >= -110 ? "#3cba6b" : w >= -122 ? "#e0b030" : "#e5484d";
      ctx.globalAlpha = 0.8; ctx.lineWidth = 2.2;
      ctx.beginPath(); ctx.moveTo(a[0], a[1]); ctx.lineTo(b[0], b[1]); ctx.stroke();
    }
  }
  ctx.globalAlpha = 1;
  // links being tested
  if (app.cur?.test?.links && app.cur.pos) {
    const a = toScreen(app.cur.pos.lat, app.cur.pos.lon);
    for (const l of app.cur.test.links) {
      const b = pos(l.peer); if (!b) continue;
      ctx.strokeStyle = "#2c74d6"; ctx.lineWidth = 2; ctx.setLineDash([5, 4]);
      ctx.beginPath(); ctx.moveTo(a[0], a[1]); ctx.lineTo(b[0], b[1]); ctx.stroke(); ctx.setLineDash([]);
    }
  }
  // devices
  const target = app.cur?.order;
  ctx.textAlign = "center"; ctx.textBaseline = "middle";
  for (const d of pkg.devices) {
    const r = app.records[d.order];
    const [px, py] = toScreen(d.lat, d.lon);
    let fill = sat ? "rgba(255,255,255,.85)" : "#ffffff", stroke = "#59636e", txt = "#1b2430", rad = 9;
    if (r?.status === "installed") {
      fill = { ok: "#2f9e5b", warn: "#d9951c", fail: "#d93f45" }[r.verdict] || "#2f9e5b"; stroke = "#fff"; txt = "#fff";
      if (r.lat != null) {
        const [rx, ry] = toScreen(r.lat, r.lon);
        if (Math.hypot(rx - px, ry - py) > 3) {
          ctx.strokeStyle = sat ? "#fff" : "#333"; ctx.lineWidth = 1.2; ctx.setLineDash([3, 3]);
          ctx.beginPath(); ctx.moveTo(px, py); ctx.lineTo(rx, ry); ctx.stroke(); ctx.setLineDash([]);
          ctx.beginPath(); ctx.arc(px, py, 3, 0, 7); ctx.stroke();
        }
        dot(rx, ry, rad, fill, stroke, String(d.order), txt);
        continue;
      }
    } else if (r?.status === "skipped") {
      fill = "#555"; txt = "#fff"; stroke = "#fff";
    }
    if (d.order === target) { fill = "#e8822a"; stroke = "#fff"; txt = "#fff"; rad = 13; }
    dot(px, py, rad, fill, stroke, String(d.order), txt);
  }
  // monitor
  const [mx, my] = toScreen(pkg.monitor.lat, pkg.monitor.lon);
  ctx.fillStyle = "#1d2733"; ctx.strokeStyle = "#fff"; ctx.lineWidth = 2;
  ctx.fillRect(mx - 11, my - 11, 22, 22); ctx.strokeRect(mx - 11, my - 11, 22, 22);
  ctx.fillStyle = "#fff"; ctx.font = "bold 12px system-ui"; ctx.fillText("M", mx, my + 0.5);
  // position being averaged
  if (app.cur?.pos && app.cur.step !== "go") {
    const [x, y] = toScreen(app.cur.pos.lat, app.cur.pos.lon);
    ctx.strokeStyle = "#2c74d6"; ctx.lineWidth = 3;
    ctx.beginPath(); ctx.moveTo(x - 8, y - 8); ctx.lineTo(x + 8, y + 8); ctx.moveTo(x + 8, y - 8); ctx.lineTo(x - 8, y + 8); ctx.stroke();
  }
  // me
  if (app.gps) {
    const [x, y] = toScreen(app.gps.lat, app.gps.lon);
    const rpx = app.gps.acc / mPerUnit(app.gps.lat) * view.scale;
    ctx.fillStyle = "rgba(44,116,214,.15)"; ctx.beginPath(); ctx.arc(x, y, Math.max(rpx, 8), 0, 7); ctx.fill();
    if (app.heading != null) {
      ctx.save(); ctx.translate(x, y); ctx.rotate(app.heading * Math.PI / 180);
      ctx.fillStyle = "rgba(44,116,214,.45)"; ctx.beginPath(); ctx.moveTo(0, 0);
      ctx.arc(0, 0, 28, -Math.PI / 2 - 0.45, -Math.PI / 2 + 0.45); ctx.closePath(); ctx.fill(); ctx.restore();
    }
    ctx.fillStyle = "#2c74d6"; ctx.strokeStyle = "#fff"; ctx.lineWidth = 3;
    ctx.beginPath(); ctx.arc(x, y, 7, 0, 7); ctx.fill(); ctx.stroke();
  }
  // scale bar
  const lat = invMerc(view.cx, view.cy).lat;
  const mpp = mPerUnit(lat) / view.scale;
  let len = 10 ** Math.floor(Math.log10(mpp * 110));
  for (const k of [5, 2, 1]) if (k * len / mpp <= 110) { len *= k; break; }
  const bw = len / mpp;
  ctx.fillStyle = "rgba(255,255,255,.85)"; ctx.fillRect(8, H - 24, bw + 50, 18);
  ctx.fillStyle = "#1b2430"; ctx.fillRect(12, H - 12, bw, 3);
  ctx.font = "11px system-ui"; ctx.textAlign = "left"; ctx.fillText(fmtDist(len), bw + 16, H - 14);
  if (bm && app.basemap) {
    ctx.textAlign = "right"; ctx.font = "9px system-ui"; ctx.fillStyle = sat ? "#fff" : "#333";
    ctx.fillText(bm.attribution || "", W - 4, H - 4);
  }
}

function dot(x, y, r, fill, stroke, label, txt) {
  ctx.beginPath(); ctx.arc(x, y, r, 0, 7);
  ctx.fillStyle = fill; ctx.fill(); ctx.lineWidth = 2; ctx.strokeStyle = stroke; ctx.stroke();
  ctx.fillStyle = txt; ctx.font = `bold ${r > 10 ? 12 : 10}px system-ui`; ctx.fillText(label, x, y + 0.5);
}

// pan / pinch / tap
const pointers = new Map();
let gesture = null;
canvas.addEventListener("pointerdown", (e) => {
  canvas.setPointerCapture(e.pointerId);
  pointers.set(e.pointerId, { x: e.offsetX, y: e.offsetY });
  gesture = { start: Date.now(), moved: 0, cx: view.cx, cy: view.cy, scale: view.scale,
              pts: [...pointers.values()].map((p) => ({ ...p })) };
});
canvas.addEventListener("pointermove", (e) => {
  if (!pointers.has(e.pointerId) || !gesture) return;
  pointers.set(e.pointerId, { x: e.offsetX, y: e.offsetY });
  const pts = [...pointers.values()];
  if (pts.length === 1 && gesture.pts.length === 1) {
    const dx = pts[0].x - gesture.pts[0].x, dy = pts[0].y - gesture.pts[0].y;
    gesture.moved = Math.max(gesture.moved, Math.hypot(dx, dy));
    view.cx = gesture.cx - dx / view.scale; view.cy = gesture.cy - dy / view.scale;
  } else if (pts.length >= 2 && gesture.pts.length >= 2) {
    const d0 = Math.hypot(gesture.pts[0].x - gesture.pts[1].x, gesture.pts[0].y - gesture.pts[1].y);
    const d1 = Math.hypot(pts[0].x - pts[1].x, pts[0].y - pts[1].y);
    const m0 = { x: (gesture.pts[0].x + gesture.pts[1].x) / 2, y: (gesture.pts[0].y + gesture.pts[1].y) / 2 };
    const m1 = { x: (pts[0].x + pts[1].x) / 2, y: (pts[0].y + pts[1].y) / 2 };
    const s = gesture.scale * d1 / Math.max(1, d0);
    const wx = (m0.x - canvas.clientWidth / 2) / gesture.scale + gesture.cx;
    const wy = (m0.y - canvas.clientHeight / 2) / gesture.scale + gesture.cy;
    view.scale = s; view.cx = wx - (m1.x - canvas.clientWidth / 2) / s; view.cy = wy - (m1.y - canvas.clientHeight / 2) / s;
    gesture.moved = 99;
  } else {
    gesture = { start: gesture.start, moved: 99, cx: view.cx, cy: view.cy, scale: view.scale, pts: pts.map((p) => ({ ...p })) };
  }
  draw();
});
const endPointer = (e) => {
  const p = pointers.get(e.pointerId);
  pointers.delete(e.pointerId);
  if (gesture && pointers.size === 0) {
    if (gesture.moved < 6 && Date.now() - gesture.start < 500 && p) onTap(p.x, p.y);
    gesture = null;
  } else if (gesture) {
    gesture = { start: gesture.start, moved: 99, cx: view.cx, cy: view.cy, scale: view.scale,
                pts: [...pointers.values()].map((q) => ({ ...q })) };
  }
};
canvas.addEventListener("pointerup", endPointer);
canvas.addEventListener("pointercancel", endPointer);
canvas.addEventListener("wheel", (e) => {
  e.preventDefault();
  const k = Math.exp(-e.deltaY * 0.0015);
  const wx = (e.offsetX - canvas.clientWidth / 2) / view.scale + view.cx;
  const wy = (e.offsetY - canvas.clientHeight / 2) / view.scale + view.cy;
  view.scale *= k;
  view.cx = wx - (e.offsetX - canvas.clientWidth / 2) / view.scale;
  view.cy = wy - (e.offsetY - canvas.clientHeight / 2) / view.scale;
  draw();
}, { passive: false });
window.addEventListener("resize", draw);

function onTap(x, y) {
  if (!app.pkg) return;
  if (app.settings.gps === "sim") {
    simPos = fromScreen(x, y);
    onFix({ ...simPos, acc: 4, t: Date.now() });
    return;
  }
  let best = null, bd = 22;
  for (const d of app.pkg.devices) {
    const [px, py] = toScreen(d.lat, d.lon), dd = Math.hypot(px - x, py - y);
    if (dd < bd) { bd = dd; best = d; }
  }
  if (best) {
    const r = app.records[best.order];
    const g = app.gps ? ` · ${fmtDist(distM(app.gps.lat, app.gps.lon, best.lat, best.lon))} from you` : "";
    toast(`N${best.order}: ${r ? r.status : "pending"}${g}`);
  }
}

// ---------------------------------------------------------------------------
// Installation flow
// ---------------------------------------------------------------------------
function teamOrders() {
  const t = app.team();
  return app.pkg.devices.map((d) => d.order).filter((o) => !t || (o >= t.first && o <= t.last));
}
function nextPending() {
  return teamOrders().find((o) => !app.records[o] || !["installed", "skipped"].includes(app.records[o].status)) ?? null;
}

function newCur(order) {
  return { order, step: "go", mac: "", info: null, fixes: [], pos: null, averaging: false,
           avgStart: 0, warnings: [], test: null, replace: false, replaced_mac: "", wipe: false,
           notes: "", photo: "", linked: false, idcheck: null, configured: false };
}

async function startDevice(order) {
  if (app.link) { await app.link.disconnect(); app.link = null; }
  app.cur = newCur(order);
  await saveCur();
  keepAwake();
  render();
  const d = app.devByOrder(order);
  if (d) mapCenter(d.lat, d.lon, 600);
}

function makeLink() {
  return app.settings.link === "ble" ? new BleLink(app) : new SimLink(app);
}

function render() {
  const p = $("panel");
  setPill("pill-link", app.settings.link === "ble" ? (app.cur?.linked ? "BLE ✓" : "BLE") : "Sim device",
          app.settings.link === "ble" ? (app.cur?.linked ? "ok" : "") : "sim");
  $("map-hint").textContent = app.settings.gps === "sim" ? "Simulated GPS: tap the map to place yourself" : "";
  if (!app.pkg) {
    p.innerHTML = `<h2>Welcome</h2><p>Open the field package exported by PyroPrev Monitor
      (Network planner ▸ Export ▸ Field package).</p>
      <button class="btn wide primary" id="b-open">Open a field package</button>`;
    $("b-open").onclick = openHome;
    return;
  }
  const c = app.cur;
  if (!c) {
    const nxt = nextPending();
    const inst = teamOrders().filter((o) => app.records[o]?.status === "installed").length;
    const t = app.team();
    p.innerHTML = `<div class="step">Team ${esc(t?.name || "")} · N${t?.first}–N${t?.last}</div>
      <h2>${inst} of ${teamOrders().length} installed</h2>
      ${nxt != null ? `<button class="btn wide primary" id="b-next">Install N${nxt}</button>`
                    : `<p class="ok"><b>Every device of the team is done.</b> Export the log (☰).</p>`}
      <button class="btn wide" id="b-list">Device list</button>`;
    if (nxt != null) $("b-next").onclick = () => startDevice(nxt);
    $("b-list").onclick = openList;
    return;
  }
  ({ go: renderGo, pair: renderPair, pos: renderPos, cfg: renderCfg, test: renderTest, done: renderDone })[c.step]();
  draw();
}

function header(stepNo, title) {
  const c = app.cur;
  return `<div class="step">N${c.order} · step ${stepNo} of 6 — ${title}</div>`;
}

function cancelBtn() {
  return `<button class="btn wide" id="b-cancel">Leave N${app.cur.order} for later</button>`;
}
function bindCancel() {
  const b = $("b-cancel");
  if (b) b.onclick = async () => {
    if (!confirm(`Stop installing N${app.cur.order}? Nothing is recorded for it.`)) return;
    if (app.link) await app.link.disconnect();
    app.link = null; app.cur = null; await saveCur(); render();
  };
}

// 1. Go to the planned spot ---------------------------------------------------
function renderGo() {
  const c = app.cur, k = c.order, prev = k - 1;
  const pr = prev >= 1 ? app.records[prev] : null;
  const prevTxt = prev < 1 ? "N1 must hear the monitor directly." :
    pr?.status === "installed" ? `<span class="ok">Previous N${prev} installed ✓</span>` :
    `<span class="warn">N${prev} is not installed in this phone: the chain N${prev} → N${k} cannot be checked.</span>`;
  $("panel").innerHTML = `${header(1, "go to its planned spot")}
    <div class="nav">
      <svg class="arrow" viewBox="-50 -50 100 100"><circle r="47" fill="#eef1f4" stroke="#c9d0d7"/>
        <g id="arrow-g"><path d="M0,-38 L16,10 L0,2 L-16,10 Z" fill="#e8822a"/></g>
        <text id="arrow-n" x="0" y="-36" font-size="11" text-anchor="middle" fill="#6b7684"></text></svg>
      <div><div class="huge" id="go-dist">—</div><div id="go-brg" class="muted"></div><div id="go-acc" class="small muted"></div></div>
    </div>
    <p class="small">${prevTxt}</p>
    <button class="btn wide go" id="b-here">I'm here</button>
    <div class="btns"><button class="btn" id="b-skip">Skip…</button><button class="btn" id="b-other">Another device…</button></div>
    ${cancelBtn()}`;
  $("b-here").onclick = () => {
    const d = targetDist();
    if (d == null) { if (!confirm("No GPS position yet. Continue anyway?")) return; }
    else if (d > app.settings.tol) {
      const why = prompt(`You are ${fmtDist(d)} from the planned spot (max ${app.settings.tol} m). ` +
                         "Why is it installed here? (e.g. no tree there, rock, access)");
      if (why == null) return;
      c.warnings.push(`installed ${Math.round(d)} m from the planned spot: ${why || "no reason given"}`);
    }
    c.step = "pair"; saveCur(); render();
  };
  $("b-skip").onclick = async () => {
    const why = prompt(`Skip N${k}? It will be marked as not installed. Reason:`);
    if (why == null) return;
    app.records[k] = { order: k, status: "skipped", time: nowIso(), team: app.settings.team,
                       operator: app.settings.operator, notes: why, links: [], warnings: [] };
    await saveRecords();
    app.cur = null; await saveCur(); render(); toast(`N${k} skipped`);
  };
  $("b-other").onclick = openList;
  bindCancel();
  updateLive();
}

function targetDist() {
  const d = app.devByOrder(app.cur.order);
  return app.gps && d ? distM(app.gps.lat, app.gps.lon, d.lat, d.lon) : null;
}

function updateLive() {
  const c = app.cur; if (!c) return;
  const d = app.devByOrder(c.order);
  if (c.step === "go" && $("go-dist")) {
    if (!app.gps) { $("go-dist").textContent = "—"; $("go-brg").textContent = "waiting for the GPS…"; return; }
    const dist = distM(app.gps.lat, app.gps.lon, d.lat, d.lon), brg = bearing(app.gps.lat, app.gps.lon, d.lat, d.lon);
    $("go-dist").textContent = fmtDist(dist);
    $("go-dist").className = "huge " + (dist <= app.settings.tol ? "ok" : "");
    $("go-brg").textContent = `${compass(brg)} · ${Math.round(brg)}°`;
    $("go-acc").textContent = `GPS ±${Math.round(app.gps.acc)} m` + (app.heading == null ? " · arrow: north up" : "");
    const rot = app.heading == null ? brg : brg - app.heading;
    $("arrow-g").setAttribute("transform", `rotate(${rot})`);
    $("arrow-n").textContent = app.heading == null ? "N" : "";
    $("b-here").textContent = dist <= app.settings.tol ? "I'm here" : `I'm here (${fmtDist(dist)} away)`;
  }
  if (c.step === "pos") renderPosLive();
}

// 2. Pair with the device --------------------------------------------------------
function renderPair() {
  const c = app.cur, ble = app.settings.link === "ble";
  $("panel").innerHTML = `${header(2, "pair with the device")}
    <p>Power the device and press its button: the LED blinks (maintenance mode).</p>
    ${c.mac ? `<p>QR label: <b>${fmtMac(c.mac)}</b></p>` : ""}
    <div class="btns"><button class="btn" id="b-qr">Scan the QR label</button><button class="btn" id="b-mac">Type the MAC</button></div>
    <button class="btn wide primary" id="b-connect">${ble ? "Connect by Bluetooth" : "Use a simulated device"}</button>
    <div id="pair-msg"></div>
    ${cancelBtn()}`;
  $("b-qr").onclick = () => scanQr((mac) => { c.mac = mac; render(); });
  $("b-mac").onclick = () => {
    const m = normMac(prompt("MAC of the device (12 hexadecimal digits):", c.mac) || "");
    if (m) { c.mac = m; render(); } else toast("Not a valid MAC");
  };
  $("b-connect").onclick = () => connectDevice();
  bindCancel();
}

async function connectDevice() {
  const c = app.cur, msg = $("pair-msg");
  try {
    msg.innerHTML = `<p class="muted">Connecting…</p>`;
    app.link = makeLink();
    const info = await app.link.connect(app.settings.link === "sim" ? (c.mac || undefined) : undefined);
    if (c.mac && info.mac && c.mac !== info.mac) {
      await app.link.disconnect();
      msg.innerHTML = `<p class="fail">This is device ${fmtMac(info.mac)}, but the QR label says ${fmtMac(c.mac)}.
        Connect to the device of the label (switch the others off).</p>`;
      return;
    }
    c.mac = info.mac; c.info = info; c.linked = true;
    // barrier 1: the factory identity
    const other = Object.values(app.records).find((r) => r.mac === c.mac && r.order !== c.order && r.status === "installed");
    if (other) {
      if (!confirm(`This device is already installed as N${other.order}. ` +
                   `Move it to N${c.order}? N${other.order} will be marked as not installed.`)) {
        await app.link.disconnect(); c.linked = false;
        msg.innerHTML = `<p class="fail">Use another device for N${c.order}.</p>`; return;
      }
      delete app.records[other.order]; await saveRecords();
      c.wipe = true;
    } else if (info.configured && info.order != null && info.order !== c.order) {
      if (!confirm(`The device is configured as N${info.order}. Erase that configuration and use it as N${c.order}?`)) {
        await app.link.disconnect(); c.linked = false; return;
      }
      c.wipe = true;
    }
    const mine = app.records[c.order];
    if (mine && mine.status === "installed" && mine.mac && mine.mac !== c.mac) {
      if (!confirm(`N${c.order} is already installed with device ${fmtMac(mine.mac)}. Replace it with this one (e.g. damaged)?`)) {
        await app.link.disconnect(); c.linked = false; return;
      }
      c.replace = true; c.replaced_mac = mine.mac;
    }
    c.step = "pos"; c.fixes = []; c.averaging = true; c.avgStart = Date.now();
    await saveCur(); render();
  } catch (e) {
    c.linked = false;
    msg.innerHTML = `<p class="fail">${esc(e.message || e)}</p>`;
  }
}

// 3. Real position ----------------------------------------------------------------
function renderPos() {
  $("panel").innerHTML = `${header(3, "measure its real position")}
    <p class="small">Hold the phone next to the device, still. The GPS is averaged for ${app.settings.avg} s.</p>
    <div class="progress"><div id="pos-bar"></div></div>
    <div class="kv" id="pos-kv"></div>
    <div class="btns"><button class="btn" id="b-restart">Restart</button><button class="btn go" id="b-use" disabled>Use this position</button></div>
    ${cancelBtn()}`;
  $("b-restart").onclick = () => { const c = app.cur; c.fixes = []; c.averaging = true; c.avgStart = Date.now(); renderPosLive(); };
  $("b-use").onclick = usePosition;
  bindCancel();
  renderPosLive();
  clearInterval(renderPos.timer);
  renderPos.timer = setInterval(() => { if (app.cur?.step === "pos") renderPosLive(); else clearInterval(renderPos.timer); }, 1000);
}

function renderPosLive() {
  const c = app.cur; if (!$("pos-bar")) return;
  const el = (Date.now() - c.avgStart) / 1000, frac = Math.min(1, el / app.settings.avg);
  if (frac >= 1) c.averaging = false;
  $("pos-bar").style.width = `${Math.round(frac * 100)}%`;
  const good = c.fixes.filter((f) => f.acc <= 30);
  const m = meanFix(good.length >= 3 ? good : c.fixes);
  c.pos = m;
  const d = app.devByOrder(c.order);
  let dev = "—";
  if (m && d) {
    const dd = distM(d.lat, d.lon, m.lat, m.lon), bb = bearing(d.lat, d.lon, m.lat, m.lon);
    dev = `<span class="${dd > app.settings.tol ? "warn" : "ok"}">${fmtDist(dd)} ${compass(bb)} of the planned spot</span>`;
  }
  $("pos-kv").innerHTML = `<b>Fixes</b><span>${c.fixes.length}${c.averaging ? " (averaging…)" : ""}</span>
    <b>Position</b><span>${m ? `${m.lat.toFixed(6)}, ${m.lon.toFixed(6)}` : "—"}</span>
    <b>Accuracy</b><span>${m ? `±${m.acc.toFixed(1)} m` : "—"}</span><b>Deviation</b><span>${dev}</span>`;
  $("b-use").disabled = !(m && c.fixes.length >= 3);
  $("b-use").textContent = c.averaging ? "Use it now" : "Use this position";
  draw();
}

async function usePosition() {
  const c = app.cur, d = app.devByOrder(c.order);
  c.averaging = false;
  const dd = distM(d.lat, d.lon, c.pos.lat, c.pos.lon);
  // the measured position replaces the estimate of step 1
  const old = c.warnings.find((w) => w.startsWith("installed "));
  const oldWhy = old ? old.slice(old.indexOf(": ") + 2) : "";
  if (dd > app.settings.tol) {
    const why = prompt(`The device is ${fmtDist(dd)} from its planned spot (max ${app.settings.tol} m). Reason:`, oldWhy);
    if (why == null) return;
    c.warnings = c.warnings.filter((w) => !w.startsWith("installed "));
    c.warnings.push(`installed ${Math.round(dd)} m from the planned spot: ${why || "no reason given"}`);
  } else {
    c.warnings = c.warnings.filter((w) => !w.startsWith("installed "));
  }
  c.step = "cfg"; c.idcheck = null; c.configured = false;
  await saveCur(); render();
}

// 4. Configuration ----------------------------------------------------------------
function deviceConfig() {
  const c = app.cur, pkg = app.pkg, r = pkg.radio;
  const id = `${c.order}_${c.pos.lat.toFixed(5)}_${c.pos.lon.toFixed(5)}`;
  return { order: c.order, id, lat: +c.pos.lat.toFixed(6), lon: +c.pos.lon.toFixed(6),
           sf: r.sf, bw_khz: r.bw_khz, txp: r.node_tx_dbm, freq_hz: r.freq_hz,
           network_size: pkg.devices.length, firmware: pkg.firmware, team: app.settings.team,
           t: Math.floor(Date.now() / 1000), replace: c.replace, replaced_mac: c.replaced_mac, wipe: c.wipe };
}

function renderCfg() {
  const c = app.cur, cfg = deviceConfig(), r = app.pkg.radio;
  const chk = c.idcheck == null ? `<span class="muted">checking over the air…</span>` :
    c.idcheck.free ? `<span class="ok">N${c.order} is free ✓</span>` :
    `<span class="fail">N${c.order} answered from device ${fmtMac(c.idcheck.mac)}</span>`;
  $("panel").innerHTML = `${header(4, "write its configuration")}
    <div class="kv"><b>Device ID</b><span>${esc(cfg.id)}</span>
      <b>Radio</b><span>SF${r.sf} · ${r.bw_khz} kHz · ${r.node_tx_dbm} dBm</span>
      <b>Network</b><span>${app.pkg.devices.length} devices · key ${esc(app.pkg.key)}</span>
      <b>Number</b><span>${chk}</span></div>
    ${reconnectHtml()}
    <button class="btn wide primary" id="b-write" ${c.idcheck?.free || c.replace ? "" : "disabled"}>Write the configuration</button>
    <button class="btn wide" id="b-back">Measure the position again</button>
    ${cancelBtn()}`;
  bindReconnect();
  $("b-back").onclick = () => { c.step = "pos"; c.fixes = []; c.averaging = true; c.avgStart = Date.now(); render(); };
  $("b-write").onclick = async () => {
    try {
      $("b-write").disabled = true; $("b-write").textContent = "Writing…";
      await app.link.configure(cfg);
      c.configured = true; c.step = "test"; c.test = null;
      await saveCur(); render(); runTest();
    } catch (e) { toast(e.message || String(e)); render(); }
  };
  bindCancel();
  if (c.idcheck == null && c.linked) {
    app.link.idCheck(c.order).then((res) => {
      c.idcheck = res;
      if (!res.free && !c.replace) toast(`Another device already has N${c.order}: check the device list`);
      if (app.cur === c && c.step === "cfg") render();
    }).catch((e) => { c.idcheck = { free: true, note: String(e.message || e) }; render(); });
  }
}

function reconnectHtml() {
  return app.cur.linked ? "" : `<p class="warn">Not connected to the device.</p>
    <button class="btn wide primary" id="b-reconnect">Reconnect</button>`;
}
function bindReconnect() {
  const b = $("b-reconnect"); if (!b) return;
  b.onclick = async () => {
    try {
      app.link = makeLink();
      const info = await app.link.connect(app.settings.link === "sim" ? app.cur.mac : undefined);
      if (info.mac !== app.cur.mac) { toast(`That is ${fmtMac(info.mac)}, not ${fmtMac(app.cur.mac)}`); await app.link.disconnect(); return; }
      app.cur.linked = true;
      if (app.cur.step !== "cfg" && !info.configured) { app.cur.step = "cfg"; app.cur.idcheck = null; }
      render();
    } catch (e) { toast(e.message || String(e)); }
  };
}

// 5. Link test ------------------------------------------------------------------
async function runTest() {
  const c = app.cur;
  c.test = { running: true, round: 0, rounds: 3, live: {}, links: null, route: null, events: [] };
  render();
  try {
    const res = await app.link.runTest((m) => {
      if (m.ev === "round") c.test.round = m.i;
      if (m.ev === "tsr") {
        const l = c.test.live[m.j] || (c.test.live[m.j] = { peer: m.j, up: [], down: [] });
        if (m.up != null) l.up.push(m.up);
        if (m.down != null) l.down.push(m.down);
      }
      if (m.ev === "trc") c.test.events.push(`Report sent to the monitor through ${m.via === 0 ? "the monitor directly" : "N" + m.via}…`);
      if (m.ev === "tra") c.test.events.push(m.st === "ok" ? `Monitor answered ✓ (${m.hops} hop${m.hops > 1 ? "s" : ""})` : `Monitor answered: ${m.st}`);
      if (app.cur === c && c.step === "test") renderTest();
    }, c.test.rounds);
    const sens = app.sens();
    c.test.links = res.links.map((l) => ({ ...l, predicted: app.predicted(c.order, l.peer) }))
      .sort((a, b) => (Math.min(b.up ?? -999, b.down ?? -999)) - (Math.min(a.up ?? -999, a.down ?? -999)));
    c.test.route = res.route;
    c.test.running = false;
    c.test.result = evaluate(c, sens);
  } catch (e) {
    c.test.running = false; c.test.error = e.message || String(e);
  }
  await saveCur();
  if (app.cur === c) render();
}

function evaluate(c, sens) {
  const links = c.test.links || [], route = c.test.route || {};
  const worst = (l) => Math.min(...[l.up, l.down].filter((v) => v != null));
  const best = links.length ? Math.max(...links.map(worst)) : null;
  const margin = best == null || !isFinite(best) ? null : best - sens;
  const prevO = c.order - 1 >= 1 ? c.order - 1 : 0;
  const prevKnown = prevO === 0 || app.records[prevO]?.status === "installed";
  const pl = links.find((l) => l.peer === prevO);
  const hearsPrev = prevKnown ? !!(pl && pl.down != null && pl.down >= sens) : null;
  const d = app.devByOrder(c.order);
  const dev = c.pos && d ? distM(d.lat, d.lon, c.pos.lat, c.pos.lon) : null;
  const tips = [];
  let v = "ok";
  if (!route.ok) {
    v = "fail";
    if (route.st === "dup") tips.push(`The monitor says N${c.order} is already another device. Check the device list and the label.`);
    else if (route.st === "mac") tips.push("The monitor has this device under another number.");
    else tips.push("No installed device heard it in both directions, so it has no way to the monitor.");
  }
  if (hearsPrev === false) {
    v = "fail";
    const pd = prevO === 0 ? app.pkg.monitor : (app.records[prevO]?.lat != null ? app.records[prevO] : app.devByOrder(prevO));
    const brg = c.pos ? bearing(c.pos.lat, c.pos.lon, pd.lat, pd.lon) : 0;
    tips.push(`It does not hear ${prevO === 0 ? "the monitor" : "N" + prevO} (anchoring chain). ` +
              `Raise the antenna or move it towards ${prevO === 0 ? "the monitor" : "N" + prevO} (${compass(brg)}).`);
  }
  if (margin != null && margin < 0) v = "fail";
  if (margin == null) { v = "fail"; tips.push("It heard nothing. Check the antenna and its connector."); }
  else if (margin < app.settings.margin) {
    if (v === "ok") v = "warn";
    tips.push(`Its best link is only ${margin.toFixed(1)} dB above the sensitivity (aim for ${app.settings.margin} dB): ` +
              "raise the antenna or move a few metres to clear the trees or rocks around it.");
  }
  if (dev != null && dev > app.settings.tol && v === "ok") v = "warn";
  const deltas = [];
  for (const l of links) if (l.predicted != null) for (const x of [l.up, l.down]) if (x != null) deltas.push(x - l.predicted);
  const delta = deltas.length ? deltas.reduce((s, x) => s + x, 0) / deltas.length : null;
  if (delta != null && delta < -10) tips.push(`The signals are ${(-delta).toFixed(0)} dB below the prediction: check the antenna and what is around it.`);
  if (hearsPrev === null && prevO >= 1) tips.push(`N${prevO} is not installed in this phone: the anchoring chain was not checked.`);
  return { verdict: v, margin, hearsPrev, delta, tips, deviation: dev };
}

function renderTest() {
  const c = app.cur, t = c.test || {}, sens = app.sens();
  let rows = "";
  const src = t.links || Object.values(t.live || {}).map((l) => ({
    peer: l.peer, up: l.up.length ? l.up.reduce((s, v) => s + v, 0) / l.up.length : null,
    down: l.down.length ? l.down.reduce((s, v) => s + v, 0) / l.down.length : null,
    predicted: app.predicted(c.order, l.peer) }));
  for (const l of src) {
    const w = Math.min(...[l.up, l.down].filter((v) => v != null));
    const m = isFinite(w) ? w - sens : null;
    const cls = m == null ? "" : m < 0 ? "fail" : m < app.settings.margin ? "warn" : "ok";
    rows += `<tr><td>${l.peer === 0 ? "Monitor" : "N" + l.peer}${l.peer === c.order - 1 ? " ←" : ""}</td>
      <td>${f1(l.predicted)}</td><td>${f1(l.up)}</td><td>${f1(l.down)}</td><td class="${cls}">${m == null ? "—" : m.toFixed(1)}</td></tr>`;
  }
  const res = t.result;
  let verdict = "";
  if (res) {
    const title = { ok: "Links OK", warn: "Works, with warnings", fail: "Not good enough" }[res.verdict];
    verdict = `<div class="verdict ${res.verdict}">${title}${res.tips.length ? `<ul>${res.tips.map((x) => `<li>${esc(x)}</li>`).join("")}</ul>` : ""}</div>`;
  }
  $("panel").innerHTML = `${header(5, "test its links")}
    ${t.running ? `<p>Round ${t.round || 1} of ${t.rounds || 3}…</p><div class="progress"><div style="width:${Math.round(100 * (t.round || 0) / (t.rounds || 3))}%"></div></div>` : ""}
    ${t.error ? `<p class="fail">${esc(t.error)}</p>` : ""}
    <table class="links"><tr><th>With</th><th>Plan</th><th>It hears me</th><th>I hear it</th><th>Margin</th></tr>${rows ||
      `<tr><td colspan="5" class="muted">${t.running ? "listening…" : "no answers"}</td></tr>`}</table>
    <div class="small muted">${(t.events || []).map(esc).join("<br>")}</div>
    ${verdict}
    ${reconnectHtml()}
    <div class="btns"><button class="btn" id="b-repeat" ${t.running ? "disabled" : ""}>Repeat the test</button>
      <button class="btn ${res?.verdict === "fail" ? "" : "go"}" id="b-accept" ${t.running || !res ? "disabled" : ""}>${res?.verdict === "fail" ? "Accept anyway…" : "Accept"}</button></div>
    <button class="btn wide" id="b-move">Move the device and measure again</button>
    ${cancelBtn()}`;
  bindReconnect();
  $("b-repeat").onclick = () => runTest();
  $("b-move").onclick = () => { c.step = "pos"; c.fixes = []; c.averaging = true; c.avgStart = Date.now(); c.test = null; render(); };
  $("b-accept").onclick = async () => {
    if (res.verdict === "fail") {
      const why = prompt("The test failed. Why is it accepted? (e.g. a device planned later will link it)");
      if (why == null) return;
      c.warnings.push(`accepted with a failed link test: ${why || "no reason given"}`);
    }
    c.step = "done"; await saveCur(); render();
  };
  bindCancel();
  draw();
}

// 6. Confirm ----------------------------------------------------------------------
function renderDone() {
  const c = app.cur;
  $("panel").innerHTML = `${header(6, "confirm")}
    <div class="kv"><b>Device</b><span>${fmtMac(c.mac)}</span>
      <b>Position</b><span>${c.pos.lat.toFixed(6)}, ${c.pos.lon.toFixed(6)} (±${c.pos.acc.toFixed(1)} m)</span>
      <b>Result</b><span class="${c.test?.result?.verdict}">${{ ok: "Links OK", warn: "With warnings", fail: "Failed (accepted)" }[c.test?.result?.verdict] || "—"}</span></div>
    ${c.warnings.length ? `<ul class="small warn">${c.warnings.map((w) => `<li>${esc(w)}</li>`).join("")}</ul>` : ""}
    <textarea id="t-notes" rows="2" placeholder="Notes (optional): tree, height, access…">${esc(c.notes)}</textarea>
    <label class="btn wide">📷 ${c.photo ? "Change the photo" : "Add a photo (optional)"}
      <input id="f-photo" type="file" accept="image/*" capture="environment" hidden></label>
    ${c.photo ? `<img class="photo" src="${c.photo}">` : ""}
    ${reconnectHtml()}
    <button class="btn wide go" id="b-finish">Finish N${c.order}</button>
    <button class="btn wide" id="b-back2">Back to the test</button>`;
  bindReconnect();
  $("t-notes").oninput = (e) => { c.notes = e.target.value; };
  $("f-photo").onchange = async (e) => {
    const f = e.target.files[0]; if (!f) return;
    c.photo = await shrinkPhoto(f, 800); await saveCur(); render();
  };
  $("b-back2").onclick = () => { c.step = "test"; render(); };
  $("b-finish").onclick = finishDevice;
}

async function finishDevice() {
  const c = app.cur, res = c.test?.result || {};
  try { if (c.linked) await app.link.confirm(); }
  catch (e) { if (!confirm(`The device did not confirm (${e.message || e}). Record it anyway?`)) return; }
  app.records[c.order] = {
    order: c.order, mac: c.mac, lat: +c.pos.lat.toFixed(7), lon: +c.pos.lon.toFixed(7),
    accuracy_m: +c.pos.acc.toFixed(1), status: "installed", time: nowIso(), team: app.settings.team,
    operator: app.settings.operator,
    links: (c.test?.links || []).map((l) => ({ peer: l.peer, up: l.up, down: l.down, snr: l.snr ?? null, predicted: l.predicted })),
    route_ok: !!c.test?.route?.ok, hops: c.test?.route?.hops ?? null, via: c.test?.route?.via ?? null,
    verdict: res.verdict || "", warnings: c.warnings, notes: c.notes, replaced_mac: c.replaced_mac || "",
    photo: c.photo || "", id: deviceConfig().id, source: "log",
  };
  await saveRecords();
  if (app.link) await app.link.disconnect();
  app.link = null;
  const done = c.order;
  app.cur = null; await saveCur();
  toast(`N${done} installed ✓`);
  const nxt = nextPending();
  if (nxt != null) startDevice(nxt); else render();
}

function shrinkPhoto(file, max) {
  return new Promise((res) => {
    const img = new Image();
    img.onload = () => {
      const k = Math.min(1, max / Math.max(img.width, img.height));
      const cv = document.createElement("canvas");
      cv.width = Math.round(img.width * k); cv.height = Math.round(img.height * k);
      cv.getContext("2d").drawImage(img, 0, 0, cv.width, cv.height);
      URL.revokeObjectURL(img.src);
      res(cv.toDataURL("image/jpeg", 0.72));
    };
    img.src = URL.createObjectURL(file);
  });
}

// ---------------------------------------------------------------------------
// QR scanner (BarcodeDetector: Chrome on Android)
// ---------------------------------------------------------------------------
async function scanQr(onMac) {
  if (!("BarcodeDetector" in window)) { toast("This browser cannot read QR codes: type the MAC"); return; }
  const sheet = $("scanner"), video = $("video");
  let stream = null, stop = false;
  const close = () => { stop = true; if (stream) stream.getTracks().forEach((t) => t.stop()); sheet.classList.add("hidden"); };
  $("btn-close-scan").onclick = close;
  try {
    stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: "environment" } });
  } catch (e) { toast("No camera: " + (e.message || e)); return; }
  sheet.classList.remove("hidden");
  video.srcObject = stream; await video.play();
  const det = new BarcodeDetector({ formats: ["qr_code"] });
  const loop = async () => {
    if (stop) return;
    try {
      const codes = await det.detect(video);
      for (const cd of codes) {
        const m = (cd.rawValue.match(/[0-9A-Fa-f]{2}(?:[:-]?[0-9A-Fa-f]{2}){5}/) || [])[0];
        if (m && normMac(m)) { close(); onMac(normMac(m)); return; }
      }
    } catch { /* keep trying */ }
    setTimeout(loop, 250);
  };
  loop();
}

// ---------------------------------------------------------------------------
// Home, list, log export / merge
// ---------------------------------------------------------------------------
function openHome() {
  $("app-ver").textContent = "v" + APP_VERSION;
  const pkg = app.pkg;
  $("home-more").classList.toggle("hidden", !pkg);
  if (pkg) {
    const inst = Object.values(app.records).filter((r) => r.status === "installed").length;
    $("home-pkg").innerHTML = `<div class="card"><h3>${esc(pkg.title)}</h3>
      <div class="kv"><b>Devices</b><span>${pkg.devices.length}</span><b>Installed here</b><span>${inst}</span>
      <b>Radio</b><span>SF${pkg.radio.sf} · ${pkg.radio.bw_khz} kHz · ${pkg.radio.node_tx_dbm} dBm</span>
      <b>Base map</b><span>${pkg.basemap ? "yes (offline)" : "none"}</span><b>Exported</b><span>${esc(pkg.created)}</span></div></div>`;
    $("sel-team").innerHTML = pkg.teams.map((t) => `<option value="${esc(t.name)}">Team ${esc(t.name)} · N${t.first}–N${t.last}</option>`).join("");
    $("sel-team").value = app.settings.team;
    $("in-operator").value = app.settings.operator;
    $("sel-link").value = app.settings.link;
    $("sel-gps").value = app.settings.gps;
    $("in-tol").value = app.settings.tol; $("in-margin").value = app.settings.margin; $("in-avg").value = app.settings.avg;
    $("log-info").innerHTML = `<p class="small">${Object.keys(app.records).length} record(s) in this phone.</p>`;
  } else $("home-pkg").innerHTML = "";
  $("home").classList.remove("hidden");
}

async function closeHome() {
  if (app.pkg) {
    const s = app.settings, gpsWas = s.gps;
    s.team = $("sel-team").value || s.team; s.operator = $("in-operator").value.trim();
    s.link = $("sel-link").value; s.gps = $("sel-gps").value;
    const num = (id, old, min) => { const v = parseFloat($(id).value); return isFinite(v) ? Math.max(min, v) : old; };
    s.tol = num("in-tol", s.tol, 1); s.margin = num("in-margin", s.margin, 0); s.avg = num("in-avg", s.avg, 5);
    if (s.link === "ble" && !BleLink.available()) toast("This browser has no Bluetooth: use Chrome on Android");
    await saveSettings();
    if (gpsWas !== s.gps) startGps();
  }
  $("home").classList.add("hidden");
  render();
}

function openList() {
  const t = app.team();
  $("list-body").innerHTML = app.pkg.devices.map((d) => {
    const r = app.records[d.order];
    const cls = !r ? "" : r.status === "skipped" ? "skip" : r.verdict || "ok";
    const mine = !t || (d.order >= t.first && d.order <= t.last);
    return `<div class="devrow" data-o="${d.order}"><span class="dot ${cls}"></span><span class="n">N${d.order}</span>
      <span class="small muted" style="flex:1">${r ? `${r.status}${r.mac ? " · " + fmtMac(r.mac) : ""}` : mine ? "pending" : "other team"}</span>
      <button class="btn">Go</button></div>`;
  }).join("");
  $("list-body").querySelectorAll(".devrow button").forEach((b) => {
    b.onclick = () => {
      const o = +b.parentElement.dataset.o, nxt = nextPending();
      if (nxt != null && o > nxt && !confirm(`N${nxt} is not done yet. The anchoring chain goes in order: install N${o} anyway?`)) return;
      $("list").classList.add("hidden");
      startDevice(o);
    };
  });
  $("list").classList.remove("hidden");
}

function logData() {
  return { format: LOG_FORMAT, version: 1, app: APP_VERSION, package_id: app.pkg.id,
           package_title: app.pkg.title, team: app.settings.team, operator: app.settings.operator,
           exported: nowIso(), records: Object.values(app.records).sort((a, b) => a.order - b.order) };
}
function logName() {
  const safe = (app.pkg.title || "plan").replace(/[^A-Za-z0-9_-]+/g, "_");
  return `install_${safe}_team${app.settings.team}_${nowIso().replace(/[:T]/g, "-").slice(0, 16)}.pyroinstall`;
}

function exportLog() {
  const blob = new Blob([JSON.stringify(logData())], { type: "application/json" });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob); a.download = logName();
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 4000);
  toast("Log saved in Downloads");
}

async function shareLog() {
  const file = new File([JSON.stringify(logData())], logName(), { type: "application/json" });
  if (navigator.canShare && navigator.canShare({ files: [file] })) {
    try { await navigator.share({ files: [file], title: "PyroPrev installation log" }); } catch { /* cancelled */ }
  } else exportLog();
}

async function mergeLog(text) {
  const d = JSON.parse(text);
  if (d.format !== LOG_FORMAT) throw new Error("not an installation log");
  if (d.package_id !== app.pkg.id && !confirm("This log is from another field package. Merge it anyway?")) return;
  let n = 0;
  for (const r of d.records || []) {
    const old = app.records[r.order];
    if (!old || (r.time || "") > (old.time || "")) { app.records[r.order] = { ...r, source: "merged" }; n++; }
  }
  await saveRecords(); toast(`${n} record(s) merged`); openHome(); draw();
}

async function loadPackageText(text) {
  const pkg = JSON.parse(text);
  if (pkg.format !== FIELD_FORMAT) throw new Error("not a PyroPrev field package");
  await store.set("pkg", pkg);
  setPackage(pkg);
  app.records = (await store.get(`rec:${pkg.id}`)) || {};
  const tl = pkg.tolerances || {};
  Object.assign(app.settings, { tol: tl.distance_m ?? app.settings.tol, margin: tl.min_margin_db ?? app.settings.margin,
                                avg: tl.gps_avg_s ?? app.settings.avg });
  if (!pkg.teams.some((t) => t.name === app.settings.team)) app.settings.team = pkg.teams[0].name;
  await saveSettings();
  if (app.cur && !app.devByOrder(app.cur.order)) { app.cur = null; await saveCur(); }
  simPos = { lat: pkg.monitor.lat, lon: pkg.monitor.lon };
  startGps();
  toast(`${pkg.devices.length} devices loaded`);
}

function readFile(input, fn) {
  const f = input.files[0]; if (!f) return;
  const rd = new FileReader();
  rd.onload = async () => { try { await fn(rd.result); } catch (e) { toast(e.message || String(e)); } input.value = ""; };
  rd.readAsText(f);
}

// ---------------------------------------------------------------------------
// UI helpers
// ---------------------------------------------------------------------------
function setPill(id, text, cls) { const p = $(id); p.textContent = text; p.className = "pill " + (cls || ""); }
let toastTimer = null;
function toast(text) {
  const t = $("toast"); t.textContent = text; t.classList.remove("hidden");
  clearTimeout(toastTimer); toastTimer = setTimeout(() => t.classList.add("hidden"), 3200);
}

// ---------------------------------------------------------------------------
// Start
// ---------------------------------------------------------------------------
async function main() {
  $("btn-home").onclick = openHome;
  $("btn-close-home").onclick = closeHome;
  $("btn-close-list").onclick = () => $("list").classList.add("hidden");
  $("btn-continue").onclick = async () => { await closeHome(); if (!app.cur) { const n = nextPending(); if (n != null) startDevice(n); } };
  $("btn-list").onclick = async () => { await closeHome(); openList(); };
  $("btn-export").onclick = exportLog;
  $("btn-share").onclick = shareLog;
  $("btn-clear").onclick = async () => {
    if (!confirm("Delete every record of this phone for this package? Export the log first.")) return;
    if (prompt('Type DELETE to confirm') !== "DELETE") return;
    app.records = {}; await saveRecords(); app.cur = null; await saveCur(); openHome(); draw();
  };
  $("file-pkg").onchange = (e) => readFile(e.target, async (t) => { await loadPackageText(t); openHome(); });
  $("file-merge").onchange = (e) => readFile(e.target, mergeLog);
  $("btn-me").onclick = () => app.gps ? mapCenter(app.gps.lat, app.gps.lon, 300) : toast("No GPS position yet");
  $("btn-target").onclick = () => { const d = app.cur && app.devByOrder(app.cur.order); if (d) mapCenter(d.lat, d.lon, 300); };
  $("btn-fit").onclick = mapFit;
  $("btn-jump").onclick = () => {
    const d = app.cur && app.devByOrder(app.cur.order); if (!d) return;
    simPos = offset(d.lat, d.lon, Math.random() * 8, Math.random() * 360);
    onFix({ ...simPos, acc: 4, t: Date.now() });
  };
  await store.open();
  const s = await store.get("settings"); if (s) Object.assign(app.settings, s);
  const pkg = await store.get("pkg");
  if (pkg) {
    setPackage(pkg);
    app.records = (await store.get(`rec:${pkg.id}`)) || {};
    app.cur = await store.get("cur");
    if (app.cur) { app.cur.linked = false; if (app.cur.step === "test" && app.cur.test) app.cur.test.running = false; }
    simPos = { lat: pkg.monitor.lat, lon: pkg.monitor.lon };
    startGps();
  }
  startCompass();
  render();
  setTimeout(mapFit, 50);
  if ("serviceWorker" in navigator) navigator.serviceWorker.register("sw.js").catch(() => {});
  window.pyroprevField = app;     // for debugging in the browser console
  app.simGoto = (lat, lon) => { simPos = { lat, lon }; onFix({ lat, lon, acc: 4, t: Date.now() }); };
}

main();

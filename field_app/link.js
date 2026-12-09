// Link between the app and the device in front of it.
//
// Both links have the same interface, so the rest of the app does not know
// whether it talks to a real node (Bluetooth LE, INSTALACION_CAMPO.md §12) or
// to the simulated one:
//
//   connect(hint)       -> {mac, fw, configured, order, battery}
//   idCheck(order)      -> {free: bool, mac?}        over the air (TID / TIDR)
//   configure(cfg)      -> {ok: true} | throws
//   runTest(onEvent)    -> {links: [...], route: {ok, st, via, hops}}
//                          onEvent({ev: "round"|"tsr"|"trc"|"tra", ...})
//   confirm()           -> leaves installation mode, listens (WAIT_START)
//   disconnect()

import { distM, gauss } from "./geo.js";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------------------------------------------------------------------------
// Simulated device: answers like a node would, with the planner's predicted
// RSSI corrected for the real positions and random fading (σ 3 dB).
// ---------------------------------------------------------------------------
export class SimLink {
  constructor(app) {
    this.app = app;
    this.kind = "sim";
    this.mac = "";
    this.cfg = null;
    this.connected = false;
  }

  label() { return "Simulated device"; }

  async connect(hint) {
    await sleep(400);
    this.mac = hint || randomMac();
    this.connected = true;
    // a simulated device already installed elsewhere keeps its number
    const rec = Object.values(this.app.records).find((r) => r.mac === this.mac && r.status === "installed");
    return { mac: this.mac, fw: "sim-1", configured: !!rec, order: rec ? rec.order : null, battery: 100 };
  }

  async idCheck(order) {
    await sleep(700);
    const rec = this.app.records[order];
    if (rec && rec.status === "installed" && rec.mac && rec.mac !== this.mac) {
      return { free: false, mac: rec.mac };
    }
    return { free: true };
  }

  async configure(cfg) {
    await sleep(600);
    this.cfg = cfg;
    return { ok: true };
  }

  // Peers: the monitor and every installed device (real position).
  async runTest(onEvent, rounds = 3) {
    const app = this.app, pkg = app.pkg, r = pkg.radio, k = this.cfg.order;
    const me = { lat: this.cfg.lat, lon: this.cfg.lon };
    const peers = [{ order: 0, lat: pkg.monitor.lat, lon: pkg.monitor.lon, hops: 0 }];
    for (const rec of Object.values(app.records)) {
      if (rec.status === "installed" && rec.order !== k && rec.lat != null) {
        peers.push({ order: rec.order, lat: rec.lat, lon: rec.lon, hops: rec.hops ?? 1 });
      }
    }
    const planned = app.devByOrder(k);
    const acc = {};
    for (let round = 1; round <= rounds; round++) {
      onEvent({ ev: "round", i: round, n: rounds });
      for (const p of peers) {
        const mean = this.meanRssi(k, planned, me, p);
        const a = acc[p.order] || (acc[p.order] = { up: [], down: [], hops: p.hops });
        // 5 TST: the peer answers with the mean of the ones it heard
        const heard = [];
        for (let i = 0; i < 5; i++) {
          const v = mean.up + gauss() * 3;
          if (v >= r.sensitivity_dbm) heard.push(v);
        }
        if (!heard.length) continue;
        const up = heard.reduce((s, v) => s + v, 0) / heard.length;
        const down = mean.down + gauss() * 3;
        a.up.push(up);
        if (down >= r.sensitivity_dbm) a.down.push(down);
        await sleep(60 + Math.random() * 90);
        onEvent({ ev: "tsr", j: p.order, up: round1(up), down: down >= r.sensitivity_dbm ? round1(down) : null,
                  snr: round1((down - r.sensitivity_dbm) / 2 - 2), hops: p.hops });
      }
      await sleep(250);
    }
    const links = [];
    for (const [j, a] of Object.entries(acc)) {
      if (!a.up.length && !a.down.length) continue;
      links.push({ peer: +j, up: a.up.length ? round1(avg(a.up)) : null,
                   down: a.down.length ? round1(avg(a.down)) : null, hops: a.hops });
    }
    // route: the neighbour with the fewest hops among the links heard both ways
    const usable = links.filter((l) => l.up != null && l.down != null &&
                                       Math.min(l.up, l.down) >= r.sensitivity_dbm + 3);
    usable.sort((a, b) => (a.hops - b.hops) || (Math.min(b.up, b.down) - Math.min(a.up, a.down)));
    let route = { ok: false, st: "noroute", via: null, hops: null };
    if (usable.length) {
      const via = usable[0];
      onEvent({ ev: "trc", via: via.peer });
      await sleep(500 + 250 * via.hops);
      // the simulated monitor checks the number and the MAC
      let st = "ok";
      for (const rec of Object.values(app.records)) {
        if (rec.status !== "installed") continue;
        if (rec.order === k && rec.mac && rec.mac !== this.mac && !this.cfg.replace) st = "dup";
        if (rec.order !== k && rec.mac === this.mac) st = "mac";
      }
      route = { ok: st === "ok", st, via: via.peer, hops: via.hops + 1 };
      onEvent({ ev: "tra", ...route });
    }
    return { links: links.map(({ hops, ...l }) => l), route };
  }

  meanRssi(k, planned, me, p) {
    const pkg = this.app.pkg, r = pkg.radio;
    let base = this.app.predicted(k, p.order);
    const n = r.path_exponent || 3.5;
    const dReal = Math.max(1, distM(me.lat, me.lon, p.lat, p.lon));
    if (base == null) {
      // not in the package (too weak to be kept): flat model
      base = r.node_tx_dbm + 2 * (r.antenna_gain_dbi ?? 2) - (35 + 10 * n * Math.log10(dReal));
    } else if (planned) {
      const pp = p.order === 0 ? pkg.monitor : this.app.devByOrder(p.order) || p;
      const dPlan = Math.max(1, distM(planned.lat, planned.lon, pp.lat, pp.lon));
      base -= 10 * n * Math.log10(dReal / dPlan);
    }
    const monBoost = p.order === 0 ? (r.monitor_tx_dbm - r.node_tx_dbm) : 0;
    return { up: base, down: base + monBoost };
  }

  async confirm() { await sleep(300); return { ok: true }; }
  async disconnect() { this.connected = false; }
}

// ---------------------------------------------------------------------------
// Real device over Bluetooth LE (Web Bluetooth: Chrome on Android / desktop).
// JSON messages terminated by "\n", written in chunks to CTRL and received as
// notifications of EVT (INSTALACION_CAMPO.md §12).
// ---------------------------------------------------------------------------
export class BleLink {
  constructor(app) {
    this.app = app;
    this.kind = "ble";
    this.dev = null; this.ctrl = null; this.evt = null; this.info = null;
    this.rx = ""; this.waiters = []; this.listener = null;
  }

  label() { return this.dev ? this.dev.name : "Bluetooth"; }

  static available() { return !!(navigator.bluetooth && navigator.bluetooth.requestDevice); }

  async connect() {
    if (!BleLink.available()) throw new Error("This browser has no Bluetooth (use Chrome on Android)");
    const ble = this.app.pkg.ble;
    this.dev = await navigator.bluetooth.requestDevice({
      filters: [{ namePrefix: ble.name_prefix || "PyroPrev-" }], optionalServices: [ble.service] });
    this.dev.addEventListener("gattserverdisconnected", () => this.app.onLinkLost && this.app.onLinkLost());
    const server = await this.dev.gatt.connect();
    const svc = await server.getPrimaryService(ble.service);
    this.ctrl = await svc.getCharacteristic(ble.ctrl);
    this.evt = await svc.getCharacteristic(ble.evt);
    const infoCh = await svc.getCharacteristic(ble.info);
    await this.evt.startNotifications();
    this.evt.addEventListener("characteristicvaluechanged", (e) => this.onChunk(e.target.value));
    const raw = new TextDecoder().decode(await infoCh.readValue());
    this.info = JSON.parse(raw);
    return { mac: normMac(this.info.mac), fw: this.info.fw, configured: !!this.info.configured,
             order: this.info.order ?? null, battery: this.info.bat };
  }

  onChunk(dv) {
    this.rx += new TextDecoder().decode(dv);
    let i;
    while ((i = this.rx.indexOf("\n")) >= 0) {
      const line = this.rx.slice(0, i); this.rx = this.rx.slice(i + 1);
      let msg; try { msg = JSON.parse(line); } catch { continue; }
      if (this.listener) this.listener(msg);
      this.waiters = this.waiters.filter((w) => {
        if (msg.ev === "error" || w.evs.includes(msg.ev)) {
          clearTimeout(w.timer);
          msg.ev === "error" ? w.reject(new Error(msg.msg || msg.code || "device error")) : w.resolve(msg);
          return false;
        }
        return true;
      });
    }
  }

  wait(evs, ms) {
    return new Promise((resolve, reject) => {
      const w = { evs, resolve, reject };
      w.timer = setTimeout(() => {
        this.waiters = this.waiters.filter((x) => x !== w);
        reject(new Error(`no answer from the device (${evs.join("/")})`));
      }, ms);
      this.waiters.push(w);
    });
  }

  async send(obj) {
    const data = new TextEncoder().encode(JSON.stringify({ key: this.app.pkg.key, ...obj }) + "\n");
    for (let i = 0; i < data.length; i += 180) {
      const chunk = data.slice(i, i + 180);
      if (this.ctrl.writeValueWithResponse) await this.ctrl.writeValueWithResponse(chunk);
      else await this.ctrl.writeValue(chunk);
    }
  }

  async idCheck(order) {
    const p = this.wait(["idcheck"], 10000);
    await this.send({ op: "idcheck", order });
    const m = await p;
    return { free: !!m.free, mac: m.mac ? normMac(m.mac) : undefined };
  }

  async configure(cfg) {
    const p = this.wait(["cfg"], 10000);
    await this.send({ op: "config", ...cfg });
    const m = await p;
    if (!m.ok) throw new Error(m.msg || "the device refused the configuration");
    return { ok: true };
  }

  async runTest(onEvent, rounds = 3) {
    const links = {};
    let route = { ok: false, st: "noroute", via: null, hops: null };
    this.listener = (m) => {
      if (m.ev === "tsr") {
        const l = links[m.j] || (links[m.j] = { peer: m.j, up: [], down: [], snr: [] });
        if (m.up != null) l.up.push(m.up);
        if (m.down != null) l.down.push(m.down);
        if (m.snr != null) l.snr.push(m.snr);
      } else if (m.ev === "tra") {
        route = { ok: m.st === "ok", st: m.st, via: m.via ?? null, hops: m.hops ?? null };
      }
      if (["round", "tsr", "trc", "tra"].includes(m.ev)) onEvent(m);
    };
    const done = this.wait(["test_done"], 20000 + rounds * 15000);
    await this.send({ op: "test", rounds });
    try { await done; } finally { this.listener = null; }
    return {
      links: Object.values(links).map((l) => ({
        peer: +l.peer, up: l.up.length ? round1(avg(l.up)) : null,
        down: l.down.length ? round1(avg(l.down)) : null, snr: l.snr.length ? round1(avg(l.snr)) : null })),
      route,
    };
  }

  async confirm() {
    const p = this.wait(["confirmed"], 10000);
    await this.send({ op: "confirm" });
    return p;
  }

  async disconnect() {
    try { if (this.dev && this.dev.gatt.connected) this.dev.gatt.disconnect(); } catch { /* */ }
  }
}

export function normMac(s) {
  const h = String(s || "").replace(/[^0-9a-f]/gi, "").toUpperCase();
  return h.length === 12 ? h : "";
}

export function fmtMac(s) {
  const m = normMac(s);
  return m ? m.match(/../g).join(":") : (s || "");
}

function randomMac() {
  // 24:0A:C4 is an Espressif prefix: looks like a real ESP32
  let s = "240AC4";
  for (let i = 0; i < 6; i++) s += "0123456789ABCDEF"[Math.floor(Math.random() * 16)];
  return s;
}

const avg = (a) => a.reduce((s, v) => s + v, 0) / a.length;
const round1 = (v) => Math.round(v * 10) / 10;

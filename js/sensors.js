// Live data: Bluetooth heart-rate strap, Bluetooth smart trainer (FTMS or
// Cycling Power), phone GPS, and a demo mode that fakes all of them.
// Web Bluetooth needs Chrome (Android, Mac, Windows) and an https page.

export const bluetoothAvailable = () => !!(navigator.bluetooth && window.isSecureContext);

// Keeps a Bluetooth device connected: reconnects after drop-outs.
class BleLink {
  constructor(label, onStatus) {
    this.label = label; this.onStatus = onStatus; this.device = null; this.wanted = false; this.busy = false;
  }
  status(s) { this.state = s; this.onStatus?.(s); }
  async open(options, setup) {
    this.device = await navigator.bluetooth.requestDevice(options);
    this.setup = setup;
    this.wanted = true;
    this.device.addEventListener('gattserverdisconnected', () => this.reconnect());
    // one loop at a time: a drop during setup is this loop's to retry, not a second one's
    this.busy = true;
    try { await this.connect(); }
    catch (e) { this.wanted = false; throw e; }
    finally { this.busy = false; }
  }
  // Android often fails the first GATT connection ("GATT operation failed for
  // unknown reason"); a short pause and a fresh try usually works.
  async connect(tries = 4) {
    this.status('connecting');
    let err;
    for (let i = 0; i < tries; i++) {
      try {
        const server = await this.device.gatt.connect();
        await this.setup(server);
        if (server.connected === false) throw new Error('disconnected during setup');
        this.status('connected');
        return;
      } catch (e) {
        err = e;
        try { this.device.gatt.disconnect(); } catch (e2) { /* */ }
        await new Promise(r => setTimeout(r, 800 + 700 * i));
      }
    }
    throw err;
  }
  async reconnect() {
    if (!this.wanted || this.busy) return;
    this.busy = true;
    try {
      this.status('reconnecting');
      for (let i = 0; i < 20 && this.wanted; i++) {
        await new Promise(r => setTimeout(r, Math.min(1000 * 2 ** i, 8000)));
        if (!this.wanted) return;
        try { await this.connect(); return; } catch (e) { /* try again */ }
      }
      this.status('lost');
    } finally { this.busy = false; }
  }
  close() { this.wanted = false; try { this.device?.gatt.disconnect(); } catch (e) { /* */ } this.status('off'); }
  get name() { return this.device?.name || this.label; }
}

// ------------------------------------------------------------ heart rate

export function parseHeartRate(dv) {
  const flags = dv.getUint8(0);
  const hr = flags & 1 ? dv.getUint16(1, true) : dv.getUint8(1);
  let p = flags & 1 ? 3 : 2;
  if (flags & 0x08) p += 2;                      // energy expended
  const rr = [];
  if (flags & 0x10) for (; p + 1 < dv.byteLength; p += 2) rr.push(dv.getUint16(p, true) / 1024);
  // bit 2 = strap reports skin contact, bit 1 = contact detected
  const contact = flags & 0x04 ? !!(flags & 0x02) : null;
  return { hr, rr, contact };
}

// Polar measurement data (PMD) service: the H10 streams its raw ECG here.
export const PMD_SERVICE = 'fb005c80-02e7-f387-1cad-8acd2d8df0c8';
export const PMD_CONTROL = 'fb005c81-02e7-f387-1cad-8acd2d8df0c8';
export const PMD_DATA = 'fb005c82-02e7-f387-1cad-8acd2d8df0c8';
// start ECG: measurement 0, setting 0 (sample rate) = 130 Hz, setting 1 (resolution) = 14 bit
export const PMD_START_ECG = [0x02, 0x00, 0x00, 0x01, 0x82, 0x00, 0x01, 0x01, 0x0E, 0x00];
const PMD_EPOCH_MS = Date.UTC(2000, 0, 1);

// One PMD data frame. ECG (type 0): byte 0 type, bytes 1-8 timestamp of the
// LAST sample (uint64 LE, ns since 2000-01-01), byte 9 frame type 0, then
// 3-byte signed little-endian samples in microvolts. Returns null for other types.
export function parseEcgFrame(dv) {
  if (dv.byteLength < 13 || dv.getUint8(0) !== 0 || dv.getUint8(9) !== 0) return null;
  const tsNs = dv.getBigUint64(1, true);
  const samples = [];
  for (let p = 10; p + 2 < dv.byteLength; p += 3) {
    let v = dv.getUint8(p) | (dv.getUint8(p + 1) << 8) | (dv.getUint8(p + 2) << 16);
    if (v & 0x800000) v -= 0x1000000;
    samples.push(v);
  }
  return { tEnd: PMD_EPOCH_MS + Number(tsNs / 1000n) / 1000, samples };   // tEnd: ms since 1970 (strap clock)
}

// A normal strap keeps working as before. A Polar H10 additionally streams ECG
// (onEcg({tEnd, samples, rate})). The H9 has no PMD streaming: R-R only.
export async function connectHeartRate(onData, onStatus, showAll = false, onEcg = null) {
  const link = new BleLink('HR strap', onStatus);
  await link.open(showAll ? { acceptAllDevices: true, optionalServices: ['heart_rate', PMD_SERVICE] }
    : { filters: [{ services: ['heart_rate'] }, { namePrefix: 'HRM' }, { namePrefix: 'Polar' }], optionalServices: ['heart_rate', PMD_SERVICE] }, async server => {
    const ch = await (await server.getPrimaryService('heart_rate')).getCharacteristic('heart_rate_measurement');
    ch.addEventListener('characteristicvaluechanged', e => onData(parseHeartRate(e.target.value)));
    await ch.startNotifications();
    link.ecg = false; link.protocol = 'Heart Rate service';
    if (!onEcg) return;
    try {
      const svc = await server.getPrimaryService(PMD_SERVICE);
      const cp = await svc.getCharacteristic(PMD_CONTROL), data = await svc.getCharacteristic(PMD_DATA);
      await cp.startNotifications();                  // indications first, then data
      data.addEventListener('characteristicvaluechanged', e => {
        const f = parseEcgFrame(e.target.value);
        if (f) onEcg(f);
      });
      await data.startNotifications();
      await cp.writeValueWithResponse(new Uint8Array(PMD_START_ECG));
      link.ecg = true; link.protocol = 'Polar PMD ECG';
    } catch (e) { /* no PMD service (H9, HRM straps): R-R only */ }
  });
  return link;
}

// ------------------------------------------------------------ cadence sensor

// Cycling Speed and Cadence (0x1816), measurement 0x2A5B: cumulative crank
// revolutions + time of the last crank event (1/1024 s). Cadence from the
// difference between two events; 0 when no new revolution for 3 s.
// (Dual sensors like the CYCPLUS send ANT+ and Bluetooth at the same time:
// the watch reads ANT+, the phone Bluetooth.)
export function makeCscParser() {
  let lastRevs = null, lastTime = null, lastChange = 0, rpm = 0;
  return dv => {
    const f = dv.getUint8(0);
    let p = 1;
    const out = {};
    if (f & 0x01) { out.wheel = true; p += 6; }                 // wheel data: sensor is in speed mode
    if (f & 0x02) {
      out.crank = true;
      const revs = dv.getUint16(p, true), time = dv.getUint16(p + 2, true), now = Date.now();
      if (lastRevs !== null) {
        const dr = (revs - lastRevs + 65536) % 65536, dt = ((time - lastTime + 65536) % 65536) / 1024;
        if (dr > 0 && dt > 0 && dr < 20) { rpm = 60 * dr / dt; lastChange = now; }
        else if (now - lastChange > 3000) rpm = 0;
      }
      if (lastRevs === null || revs !== lastRevs) { lastRevs = revs; lastTime = time; }
      out.cadence = Math.round(Math.min(220, rpm));
    }
    return out;
  };
}

export async function connectCadence(onData, onStatus, showAll = false) {
  const link = new BleLink('Cadence', onStatus);
  await link.open(showAll ? { acceptAllDevices: true, optionalServices: ['cycling_speed_and_cadence'] }
    : { filters: [{ services: ['cycling_speed_and_cadence'] }, { namePrefix: 'CYCPLUS' }], optionalServices: ['cycling_speed_and_cadence'] }, async server => {
    const parse = makeCscParser();
    const ch = await (await server.getPrimaryService('cycling_speed_and_cadence')).getCharacteristic('csc_measurement');
    ch.addEventListener('characteristicvaluechanged', e => onData(parse(e.target.value)));
    await ch.startNotifications();
  });
  return link;
}

// ------------------------------------------------------------ pulse oximeter

// Fingertip oximeters made by Shenzhen Creative (PC-60F/PC-60FW, sold as
// Contec, Wellue, Vibeat S6W "S5W-VU …"): Nordic UART service, notifications
// on the TX characteristic. The byte stream is cut into frames
//   AA 55 <token> <len> <type> <data…> <crc>     (len = type + data + crc)
// type 0x01 (len 8): SpO2 %, pulse rate (16 bit), perfusion index ×10, status
// type 0x02 (len 7): 5 pleth waveform samples (bit 7 = beat marker)
// SpO2 or pulse 0 = no finger / still searching.
export const NUS_SERVICE = '6e400001-b5a3-f393-e0a9-e50e24dcca9e';
export const NUS_TX = '6e400003-b5a3-f393-e0a9-e50e24dcca9e';

export function makeOximeterParser() {
  let buf = [];
  return bytes => {
    buf.push(...bytes);
    const out = [];
    for (;;) {
      let i = 0;
      while (i + 1 < buf.length && !(buf[i] === 0xAA && buf[i + 1] === 0x55)) i++;
      if (i) buf = buf.slice(i);                         // drop junk before a header
      if (buf.length < 4) break;
      const len = buf[3], total = 4 + len;
      if (len < 2 || len > 60) { buf = buf.slice(2); continue; }
      if (buf.length < total) break;
      const f = buf.slice(0, total); buf = buf.slice(total);
      const type = f[4], hex = f.map(b => b.toString(16).padStart(2, '0').toUpperCase()).join(' ');
      if (type === 0x01 && len >= 7) {
        const spo2 = f[5], pr = f[6] | (f[7] << 8), pi = f[8] / 10;
        out.push({ kind: 'reading', spo2: spo2 > 0 && spo2 <= 100 ? spo2 : null, pr: pr > 0 && pr < 300 ? pr : null, pi: pi > 0 ? pi : null, hex });
      } else if (type === 0x02) {
        out.push({ kind: 'wave', wave: f.slice(5, 3 + len).map(b => b & 0x7F), beat: f.slice(5, 3 + len).some(b => b & 0x80), hex });
      } else out.push({ kind: 'other', type, hex });
    }
    if (buf.length > 200) buf = [];
    return out;
  };
}

export async function connectOximeter(onData, onStatus, showAll = false) {
  const link = new BleLink('Oximeter', onStatus);
  await link.open(showAll ? { acceptAllDevices: true, optionalServices: [NUS_SERVICE] } : {
    filters: [{ services: [NUS_SERVICE] }, ...['S5W', 'S6W', 'PC-60', 'PC60', 'OxySmart', 'Vibeat'].map(namePrefix => ({ namePrefix }))],
    optionalServices: [NUS_SERVICE],
  }, async server => {
    const parse = makeOximeterParser();
    const ch = await (await server.getPrimaryService(NUS_SERVICE)).getCharacteristic(NUS_TX);
    ch.addEventListener('characteristicvaluechanged', e => {
      const v = e.target.value;
      for (const m of parse(new Uint8Array(v.buffer, v.byteOffset, v.byteLength))) onData(m);
    });
    await ch.startNotifications();
    link.protocol = 'PC-60F';
  });
  return link;
}

// ------------------------------------------------------------ trainer

// FTMS Indoor Bike Data (0x2AD2). Returns speed km/h, cadence rpm, power W, hr.
export function parseIndoorBikeData(dv) {
  const f = dv.getUint16(0, true);
  let p = 2;
  const out = {};
  if (!(f & 0x0001)) { out.speed = dv.getUint16(p, true) / 100; p += 2; }
  if (f & 0x0002) p += 2;                                   // average speed
  if (f & 0x0004) { out.cadence = dv.getUint16(p, true) / 2; p += 2; }
  if (f & 0x0008) p += 2;                                   // average cadence
  if (f & 0x0010) p += 3;                                   // total distance
  if (f & 0x0020) p += 2;                                   // resistance level
  if (f & 0x0040) { out.power = dv.getInt16(p, true); p += 2; }
  if (f & 0x0080) p += 2;                                   // average power
  if (f & 0x0100) p += 5;                                   // energy
  if (f & 0x0200) { out.hr = dv.getUint8(p); p += 1; }
  return out;
}

// Cycling Power Measurement (0x2A63): power, and cadence from crank revolutions.
export function makeCyclingPowerParser() {
  let lastRevs = null, lastTime = null, lastChange = 0;
  return dv => {
    const f = dv.getUint16(0, true);
    const out = { power: dv.getInt16(2, true) };
    let p = 4;
    if (f & 0x01) p += 1;          // pedal power balance
    if (f & 0x04) p += 2;          // accumulated torque
    if (f & 0x10) p += 6;          // wheel revolutions
    if (f & 0x20) {
      const revs = dv.getUint16(p, true), time = dv.getUint16(p + 2, true);
      const now = Date.now();
      if (lastRevs !== null) {
        const dr = (revs - lastRevs + 65536) % 65536, dt = ((time - lastTime + 65536) % 65536) / 1024;
        if (dr > 0 && dt > 0) { out.cadence = 60 * dr / dt; lastChange = now; }
        else if (now - lastChange > 3000) out.cadence = 0;
      }
      lastRevs = revs; lastTime = time;
    }
    return out;
  };
}

// Listens to the trainer only (no control): the watch keeps control over ANT+.
// Some trainers don't announce their services, so also match by name, or
// (showAll) list every Bluetooth device nearby.
export async function connectTrainer(onData, onStatus, showAll = false) {
  const link = new BleLink('Trainer', onStatus);
  const optionalServices = ['fitness_machine', 'cycling_power'];
  await link.open(showAll ? { acceptAllDevices: true, optionalServices } : {
    filters: [{ services: ['fitness_machine'] }, { services: ['cycling_power'] },
      ...['CYCPLUS', 'Cycplus', 'cycplus', 'R200', 'CP-', 'Smart'].map(namePrefix => ({ namePrefix }))],
    optionalServices,
  }, async server => {
    try {
      const svc = await server.getPrimaryService('fitness_machine');
      const ch = await svc.getCharacteristic(0x2AD2);
      ch.addEventListener('characteristicvaluechanged', e => onData(parseIndoorBikeData(e.target.value)));
      await ch.startNotifications();
      link.protocol = 'FTMS';
      try {                                   // control point: lets the tablet set resistance
        const cp = await svc.getCharacteristic(0x2AD9);
        if (!link.control) link.control = new FtmsControl();
        await link.control.attach(cp);
      } catch (e) { link.control = null; }
    } catch (e) {
      const parse = makeCyclingPowerParser();
      const svc = await server.getPrimaryService('cycling_power');
      const ch = await svc.getCharacteristic('cycling_power_measurement');
      ch.addEventListener('characteristicvaluechanged', e2 => onData(parse(e2.target.value)));
      await ch.startNotifications();
      link.protocol = 'Cycling Power';
    }
  });
  return link;
}

// ------------------------------------------------------------ trainer control (FTMS)

// FTMS Fitness Machine Control Point (0x2AD9). Each command is answered with
// an indication [0x80, opcode, result]; result 1 = success.
export const FTMS_RESULT = { 1: 'ok', 2: 'not supported', 3: 'invalid value', 4: 'failed', 5: 'not allowed (another device has control)' };

export function powerCommand(watts) {
  const w = Math.max(0, Math.min(2000, Math.round(watts)));
  return [0x05, w & 0xFF, (w >> 8) & 0xFF];
}
// grade as a fraction (0.05 = 5 %); crr and cw (= 0.5 * rho * CdA, kg/m)
export function simCommand(grade, crr = 0.0055, cw = 0.2) {
  const g = Math.max(-2000, Math.min(2000, Math.round(grade * 10000)));   // 0.01 %
  const gg = g < 0 ? g + 65536 : g;
  return [0x11, 0, 0, gg & 0xFF, (gg >> 8) & 0xFF, Math.round(crr * 10000) & 0xFF, Math.round(cw * 100) & 0xFF];
}

export class FtmsControl {
  constructor() { this.cp = null; this.hasControl = false; this.queue = Promise.resolve(); this.waiting = null; this.message = ''; this.last = null; }
  async attach(cp) {
    this.cp = cp; this.hasControl = false;
    cp.addEventListener('characteristicvaluechanged', e => {
      const v = e.target.value;
      if (v.getUint8(0) === 0x80 && this.waiting) { const w = this.waiting; this.waiting = null; w(v.getUint8(2)); }
    });
    await cp.startNotifications();       // indications
  }
  // send one command and wait (max 3 s) for its answer
  send(bytes) {
    const run = async () => {
      if (!this.cp) throw new Error('no control point');
      const answer = new Promise(res => { this.waiting = res; setTimeout(() => { if (this.waiting === res) { this.waiting = null; res(0); } }, 3000); });
      await this.cp.writeValueWithResponse(new Uint8Array(bytes));
      return answer;
    };
    const p = this.queue.then(run, run);
    this.queue = p.catch(() => {});
    return p;
  }
  async ensureControl() {
    if (this.hasControl) return true;
    const r = await this.send([0x00]);                 // Request Control
    this.hasControl = r === 1;
    this.message = r === 1 ? 'tablet controls the trainer' : `control refused: ${FTMS_RESULT[r] || 'no answer'}`;
    if (this.hasControl) await this.send([0x07]);      // Start / Resume
    return this.hasControl;
  }
  // Ride stopped: flat road / no load, then FTMS Stop, so a trainer with a
  // motor doesn't keep driving the flywheel (it would on a descent).
  async stop() {
    if (!this.cp || !this.hasControl) return;
    try {
      await this.send(this.last?.kind === 'power' ? powerCommand(0) : simCommand(0));
      await this.send([0x08, 0x01]);                     // Stop
      this.stopped = true; this.message = 'trainer stopped'; this.last = null;
    } catch (e) { /* */ }
  }
  async apply(kind, value) {
    try {
      if (!(await this.ensureControl())) return false;
      if (this.stopped) { await this.send([0x07]); this.stopped = false; }   // Start / Resume
      const r = await this.send(kind === 'power' ? powerCommand(value) : simCommand(value));
      if (r === 5) this.hasControl = false;
      this.last = { kind, value, ok: r === 1, at: Date.now() };
      this.message = r === 1 ? (kind === 'power' ? `ERG ${Math.round(value)} W` : `grade ${(value * 100).toFixed(1)} %`) : `trainer: ${FTMS_RESULT[r] || 'no answer'}`;
      return r === 1;
    } catch (e) { this.hasControl = false; this.message = 'trainer: ' + e.message; return false; }
  }
}

// ------------------------------------------------------------ GPS

export function startGps(onFix, onError) {
  if (!navigator.geolocation) { onError?.('No GPS in this browser.'); return null; }
  const id = navigator.geolocation.watchPosition(
    pos => onFix({
      lat: pos.coords.latitude, lon: pos.coords.longitude, acc: pos.coords.accuracy, alt: pos.coords.altitude,
      speed: pos.coords.speed, heading: pos.coords.heading, time: pos.timestamp,
    }),
    err => { if (err.code !== 3) onError?.(err.message); },   // 3 = timeout: no new position while standing still
    { enableHighAccuracy: true, maximumAge: 0 });
  return { close: () => navigator.geolocation.clearWatch(id) };
}

// ------------------------------------------------------------ screen on

export function keepScreenOn() {
  let lock = null;
  const get = async () => {
    try { if (navigator.wakeLock && document.visibilityState === 'visible') lock = await navigator.wakeLock.request('screen'); }
    catch (e) { /* not allowed here */ }
  };
  document.addEventListener('visibilitychange', get);
  get();
  return () => lock;
}

// ------------------------------------------------------------ demo

// Fake rider: power steps (like an ERG workout) and a heart rate that follows
// with a delay and a first-order lag plus slow drift, so every panel has
// something to show. next() gives one second of data.
export class DemoRider {
  constructor() { this.t = 0; this.hr = 95; this.hist = []; this.x = 0; this.carry = 0; this.rrNext = 0.65; this.cum = 0; this.beatT = []; }
  next() {
    const plan = [[0, 120], [180, 200], [360, 150], [480, 260], [600, 140], [780, 230], [960, 120]];
    const t = ++this.t, cyc = t % 1140;
    let target = 120;
    for (const [s, w] of plan) if (cyc >= s) target = w;
    if (this.force != null) target = this.force;          // the course sets the power (ERG)
    const power = Math.max(0, Math.round(target + 6 * Math.sin(t / 3) + (Math.random() - 0.5) * 12));
    this.hist.push(power);
    const h = this.hist, lagged = h.length > 6 ? h[h.length - 7] : power;     // ~6 s delay
    const steady = 62 + 0.42 * lagged + 0.004 * t;                          // slow drift
    this.hr += (steady - this.hr) / (steady > this.hr ? 25 : 40);
    // R-R intervals of this second: an AR(1) wobble whose correlation grows with
    // easy riding, so DFA alpha1 falls from ~1.2 (easy) to ~0.4 (hard) as power rises.
    const aim = Math.max(0.35, Math.min(1.3, 1.3 - (power - 100) / 140));
    const phi = Math.max(-0.6, Math.min(0.95, (aim - 0.6) * 2.2));
    const gauss = () => Math.sqrt(-2 * Math.log(1 - Math.random())) * Math.cos(2 * Math.PI * Math.random());
    const rr = [];
    this.carry += 1;
    while (this.carry >= this.rrNext) {
      this.carry -= this.rrNext; rr.push(this.rrNext); this.cum += this.rrNext; this.beatT.push(this.cum);
      this.x = phi * this.x + gauss() * Math.sqrt(1 - phi * phi);
      this.rrNext = Math.max(0.3, 60 / this.hr + 0.03 * this.x * (1.3 - 0.6 * Math.min(1, power / 260)));
    }
    // one second of fake ECG (130 samples, µV): QRS spike + T wave on every beat, a little noise
    if (this.beatT.length > 6) this.beatT.shift();
    const ecg = [];
    for (let i = 0; i < 130; i++) {
      const u = t - 1 + (i + 1) / 130;
      let v = (Math.random() - 0.5) * 40;
      for (const b of this.beatT) v += 1100 * Math.exp(-(((u - b) / 0.012) ** 2)) - 160 * Math.exp(-(((u - b + 0.03) / 0.012) ** 2)) + 260 * Math.exp(-(((u - b - 0.28) / 0.05) ** 2));
      ecg.push(Math.round(v));
    }
    return { power, cadence: Math.round(86 + 4 * Math.sin(t / 17)),
      hr: Math.round(this.hr + (Math.random() - 0.5) * 1.5), rr, ecg };
  }
}

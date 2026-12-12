// Ride Display – simple: pick a course, connect the sensors, Start (the panels float on top of
// other apps), and when the ride ends the .fit, the .csv and the raw heart-rate .csv are saved.
import { connectTrainer, connectHeartRate, bluetoothAvailable, DemoRider } from './sensors.js';
import { RollingDfa } from './dfa.js';
import { RrDedupe, BeatCoverage } from './rrdedupe.js';
import { RawLog } from './rawlog.js';
import { buildFit } from './fitwriter.js';
import { initCoursePicker, secondsOf, shortName, rideStamp } from './coursepicker.js';
import { alphaCrossings } from './thresholds.js';
import * as D from './draw.js';

const $ = id => document.getElementById(id);
// elements that move into the Float window: getElementById no longer finds them there, so keep the references
const RIDE = $('ride'), CPROG = $('cProgram'), CSCAT = $('cScatter'), BARTXT = $('barText'), BTNFLOAT = $('btnFloat'), BTNFINISH = $('btnFinish'), SKIP = $('skip'), SKIPT = $('skipT');
const store = {
  get(k, d = null) { try { const v = localStorage.getItem(k); return v === null ? d : JSON.parse(v); } catch (e) { return d; } },
  set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch (e) { /* */ } },
};
const p2 = v => String(v).padStart(2, '0');
const stampOf = ms => { const d = new Date(ms); return `${String(d.getFullYear()).slice(2)}${p2(d.getMonth() + 1)}${p2(d.getDate())}_${p2(d.getHours())}${p2(d.getMinutes())}`; };
const hms = s => { s = Math.max(0, Math.round(s)); return s >= 3600 ? `${Math.floor(s / 3600)}:${p2(Math.floor(s / 60) % 60)}:${p2(s % 60)}` : `${Math.floor(s / 60)}:${p2(s % 60)}`; };
const last = a => a.length ? a[a.length - 1] : null;
const avgLast = (a, n) => { let s = 0, k = 0; for (let i = Math.max(0, a.length - n); i < a.length; i++) if (a[i] != null) { s += a[i]; k++; } return k ? s / k : null; };

// ------------------------------------------------------------------ state
const links = {};                                   // trainer, hr: the Bluetooth connections
const raw = new RawLog();                           // every sensor value as it arrives
let rawSaved = true;
const live = { power: null, cadence: null, speed: null, tPower: 0, hr: null, tHr: 0, contact: null, alpha1: null, alpha1Ok: false, alpha1Art: 0, tAlpha: 0, rrPending: [] };
const dfa = new RollingDfa(), dedupe = new RrDedupe(), cover = new BeatCoverage();
let tBeat = 0;
let course = store.get('course', null);             // { file, name, url }
let courseData = null;                              // { power[], hr[], duration } of the program, per second
let rideEntry = store.get('ride', null);            // a past ride to compare with, or null
let refData = null;                                 // { power[], hr[], duration } of that ride
let S = null, running = false, startAt = 0, ergSent = { v: null, at: 0 }, thr = { aet: null, ant: null }, thrFor = -1;
let outProg = [], avg10 = [], peak = 0, planned = [], refCum = [], courseMax = 0, zeroRun = 0, paused = false, scrubTimer = null;   // caches, so each second costs the same however long the ride
let skip = 0, scrubbing = false;                    // seconds the program is ahead of the ride clock (the slider)
let demo = null, pip = null, library = [], tests = [];

const newSession = () => ({ prog: [], power: [], hr: [], cad: [], speed: [], dist: [], ridden: [], wall: [], setW: [], refPower: [], refHr: [], work: [],
  alpha1: [], alpha1Ok: [], rrArt: [], rr: [], lat: [], lon: [], alt: [], routeLat: [], routeLon: [], routeAlt: [] });

// ------------------------------------------------------------------ course and past ride
const setMsg = t => { $('msg').textContent = t || ''; };

async function loadSeries(url) { const r = await fetch(url); if (!r.ok) throw new Error('could not read ' + url); return secondsOf(await r.arrayBuffer()); }

async function applyChoice() {
  courseData = refData = null;
  if (course) {
    try { courseData = await loadSeries(course.url); } catch (e) { setMsg(e.message); course = null; }
  }
  if (course && rideEntry) {
    try { refData = await loadSeries(rideEntry.url); } catch (e) { rideEntry = null; }
  }
  planned = courseData ? courseData.power.map(v => v ?? 0) : [];
  courseMax = planned.reduce((a, v) => Math.max(a, v), 0);
  refCum = []; if (refData) { let c = 0; refCum = refData.power.map(v => (c += v || 0)); }
  $('courseName').textContent = course ? `${shortName(course.name)} · ${hms(courseData?.duration || 0)}` : 'no course selected';
  $('refName').textContent = course ? (rideEntry ? `Compared with your ride of ${rideStamp(rideEntry.start)}` : 'No reference ride: the course is played on its own.') : '';
  const cv = $('courseCanvas');
  cv.style.display = courseData ? 'block' : 'none';
  if (courseData) {
    const pw = courseData.power.map(v => v ?? 0);
    D.drawProgram(cv, { planned: pw, output: refData ? refData.power : [], now: 0, maxWatts: maxWatts() });
  }
  $('btnStart').disabled = !courseData;
  $('startAt').max = courseData ? Math.floor(courseData.duration) : 0; $('startAt').value = 0; $('startAtT').textContent = '0:00';
}
const maxWatts = () => Math.max(160, Math.ceil(Math.max(courseMax, peak) * 1.05 / 40) * 40);

function pickCourse(c, ride) {
  course = { file: c.file, name: c.name, url: c.url };
  rideEntry = ride ? { file: ride.file, start: ride.start, url: ride.url, name: ride.name } : null;
  store.set('course', course); store.set('ride', rideEntry);
  applyChoice();
}

async function loadLists() {
  tests = await fetch('workouts/index.json').then(r => r.json()).catch(() => []);
  for (const dir of ['local-library/', 'demo-rides/']) {
    const list = await fetch(dir + 'index.json').then(r => r.ok ? r.json() : []).catch(() => []);
    if (Array.isArray(list)) library.push(...list.map(r => ({ ...r, dir })));
  }
}
initCoursePicker({
  $, onPick: pickCourse,
  courses: () => tests.map(t => ({ ...t, url: 'workouts/' + encodeURIComponent(t.file) })),
  rides: () => library.map(r => ({ ...r, url: (r.dir || 'local-library/') + encodeURIComponent(r.file) })),
  current: () => course,
});

// ------------------------------------------------------------------ sensors
function autoRaw() {
  if (raw.on || demo) return;
  if (raw.count && !rawSaved) saveRaw();
  raw.start(); rawSaved = false; rawStatus();
}
function rawStatus() {
  $('rawInfo').textContent = raw.on ? `Raw heart-rate recording is running (${raw.count} values).` : 'Raw heart-rate recording starts by itself when a sensor connects.';
}
setInterval(() => { if (!$('start').hidden) rawStatus(); }, 2000);

function onHrData(d) {
  live.contact = d.contact;
  if (d.contact === false) { live.hr = null; return; }
  live.hr = d.hr; live.tHr = Date.now();
  raw.add({ hr: d.hr });
  const now = Date.now();
  for (const rr of d.rr || []) {
    raw.add({ rr_s: rr });
    if (!dedupe.accept(rr, now)) continue;          // a strap that repeats its last interval: not a new beat
    dfa.add(rr, tBeat += rr);
    cover.add(rr, now);
    live.rrPending.push(rr); if (live.rrPending.length > 30) live.rrPending.shift();
  }
  if (d.rr && d.rr.length) { live.alpha1 = dfa.value; live.alpha1Art = dfa.artifact; live.alpha1Ok = dfa.reliable && !cover.missing; live.tAlpha = Date.now(); }
}
function onEcgData(f) { raw.ecg(f.samples, 130, Date.now()); }
function onTrainerData(d) {
  if (d.power != null) { live.power = d.power; live.tPower = Date.now(); }
  if (d.cadence != null) live.cadence = d.cadence;
  live.speed = d.speed ?? null;
  raw.add({ power: d.power, cadence: d.cadence, speed_kmh: d.speed });
  if (d.hr && Date.now() - live.tHr > 5000) { live.hr = d.hr; live.tHr = Date.now(); }
}

async function connect(key, fn, btn, onData, extra) {
  if (links[key]) { links[key].close(); links[key] = null; btn.dataset.state = 'off'; btn.textContent = btn.dataset.label; return; }
  if (!bluetoothAvailable()) { setMsg('This browser has no Web Bluetooth (use Chrome), or the page is not on https:// or localhost.'); return; }
  try {
    links[key] = await fn(onData, s => { btn.dataset.state = s; }, $('showAll').checked, extra);
    btn.textContent = links[key].name; btn.title = links[key].protocol || '';
    autoRaw();
    setMsg('');
  } catch (e) {
    links[key] = null; btn.dataset.state = 'off';
    if (e.name !== 'NotFoundError') setMsg(`${btn.dataset.label}: ${e.message}`);
  }
}
$('btnTrainer').onclick = () => connect('trainer', connectTrainer, $('btnTrainer'), onTrainerData);
$('btnHr').onclick = () => connect('hr', connectHeartRate, $('btnHr'), onHrData, onEcgData);
$('demo').onchange = () => { demo = $('demo').checked ? new DemoRider() : null; if (demo && raw.on) raw.stop(); };

// ------------------------------------------------------------------ files
function download(blob, name) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob); a.download = name;
  document.body.append(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 600000);
}
function saveRaw() {
  const csv = raw.csv();
  if (!csv) return null;
  const name = `RideDisplay_raw_${stampOf(raw.rec.start)}.csv`;
  download(new Blob([csv], { type: 'text/csv' }), name);
  if (raw.on) raw.stop();
  rawSaved = true; rawStatus();
  return name;
}
function csvText(S) {
  const f = (v, d = 0) => v == null ? '' : Number(v).toFixed(d);
  const rows = ['moving_s,clock,power_w,set_power_w,heart_rate,cadence,speed_kmh,distance_m,ref_power_w,ref_hr,dfa_alpha1,rr_artifact_pct'];
  for (let i = 0; i < S.wall.length; i++)
    rows.push([i + 1, new Date(S.wall[i]).toISOString(), f(S.power[i]), f(S.setW[i]), f(S.hr[i]), f(S.cad[i]), f(S.speed[i] * 3.6, 1), f(S.dist[i], 1),
      f(S.refPower[i]), f(S.refHr[i]), f(S.alpha1[i], 3), S.rrArt[i] == null ? '' : f(S.rrArt[i] * 100, 1)].join(','));
  return rows.join('\n') + '\n';
}
const slug = s => String(s || 'ride').replace(/^Test\s+/, '').replace(/[^\w]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 40);
function saveRide(name = course?.name) {
  const names = [], base = `RideDisplay_${slug(name)}_${stampOf(S.wall[0])}`;
  try { download(new Blob([buildFit(S, { indoor: true })], { type: 'application/vnd.ant.fit' }), base + '.fit'); names.push(base + '.fit'); }
  catch (e) { setMsg('FIT: ' + e.message); }
  setTimeout(() => download(new Blob([csvText(S)], { type: 'text/csv' }), base + '.csv'), 500);
  names.push(base + '.csv');
  if (raw.count) setTimeout(() => saveRaw(), 1000);
  if (raw.count) names.push(`RideDisplay_raw_${stampOf(raw.rec.start)}.csv`);
  return names;
}

// ------------------------------------------------------------------ the ride
const TILES = [
  ['out', 'Watt – output'], ['cad', 'Cadence'], ['hr', 'Heart rate – this ride'], ['el', 'Time – elapsed'], ['kj', 'kJ – this ride'], ['aet', 'Aerobic threshold (bpm)'],
  ['set', 'Watt – trainer setting', 'set'], ['dfa', 'DFA alpha 1'], ['hrRef', 'Heart rate – ref ride', 'ref'], ['rem', 'Time – remaining', 'ref'], ['kjRef', 'kJ – ref ride', 'ref'], ['ant', 'Anaerobic threshold (bpm)'],
];
const tile = {};
for (const [key, label, cls] of TILES) {
  const box = document.createElement('div'); box.className = 'tile' + (cls ? ' ' + cls : '');
  box.innerHTML = '<div class="label"></div><div class="v">–</div>';
  box.firstChild.textContent = label; $('tiles').append(box); tile[key] = box.lastChild;
}

function tick() {
  const now = Date.now();
  const t = S ? S.wall.length : 0;                  // seconds ridden so far
  const pt = t + skip;                              // where the program is
  const target = running && courseData ? Math.round((courseData.power[Math.min(pt, courseData.power.length - 1)] ?? 0) / 5) * 5 : null;
  if (demo) {                                       // fake sensors: power follows the course, the heart rate follows the power
    demo.force = target ?? 90;
    const s = demo.next();
    onTrainerData({ power: s.power, cadence: s.cadence, speed: 27 });
    onHrData({ hr: s.hr, rr: s.rr, contact: true });
  }
  if (!running) return;
  // the timer stops while you do not pedal (trainer connected: no power and no cadence for 3 s) and goes on when you do
  const pedal = now - live.tPower < 3000 && ((live.power ?? 0) > 0 || (live.cadence ?? 0) > 0);
  if (links.trainer || demo) { zeroRun = pedal ? 0 : zeroRun + 1; paused = zeroRun >= 3; } else paused = false;
  if (paused) { draw(); return; }
  if (courseData && pt >= courseData.duration) { finish(); return; }
  erg(target, now);
  const power = now - live.tPower < 3000 ? live.power ?? 0 : 0;
  const hr = now - live.tHr < 5000 ? live.hr : null;
  const aFresh = live.alpha1 != null && now - live.tAlpha < 8000;
  const speed = now - live.tPower < 3000 && live.speed ? live.speed / 3.6 : 0;
  S.power.push(links.trainer || demo ? power : null); S.hr.push(hr); S.cad.push(now - live.tPower < 3000 ? live.cadence : null);
  S.speed.push(speed); S.dist.push((last(S.dist) ?? 0) + speed); S.ridden.push(last(S.dist)); S.wall.push(now);
  peak = Math.max(peak, power);
  outProg[pt] = avgLast(S.power, 3);
  { const w = S.power.slice(-10); avg10.push(w.length === 10 && w.every(v => v != null) ? w.reduce((x, y) => x + y, 0) / 10 : null); }
  S.prog.push(pt); S.setW.push(target); S.work.push((last(S.work) ?? 0) + power);
  S.refPower.push(refData ? refData.power[Math.min(pt, refData.power.length - 1)] ?? null : null);
  S.refHr.push(refData ? refData.hr[Math.min(pt, refData.hr.length - 1)] ?? null : null);
  S.alpha1.push(aFresh ? Math.round(live.alpha1 * 1000) / 1000 : null); S.alpha1Ok.push(aFresh ? live.alpha1Ok : null);
  S.rrArt.push(aFresh ? Math.round(live.alpha1Art * 1000) / 1000 : null);
  S.rr.push(live.rrPending.length ? live.rrPending.splice(0).map(v => Math.round(v * 1000) / 1000) : null);
  S.lat.push(null); S.lon.push(null); S.alt.push(null);
  if (S.wall.length % 15 === 0) keepRide();
  draw();
}

// the trainer holds the course's power (ERG)
function erg(target, now) {
  const c = links.trainer?.control;
  if (!c || target == null) return;
  if (ergSent.v !== null && Math.abs(target - ergSent.v) < 5 && now - ergSent.at < 10000) return;
  ergSent = { v: target, at: now };
  c.apply('power', Math.max(40, target));
}

function zones() {
  if (S.alpha1.length !== thrFor) { thrFor = S.alpha1.length; thr = alphaCrossings(S.hr, S.alpha1, S.alpha1Ok); }
  return thr;
}
function draw() {
  if (!S || RIDE.hidden) return;
  const t = S.wall.length, pt = t + skip, now = Date.now(), live_ = live;
  zones();
  const show = (k, v) => { tile[k].textContent = v == null || v === '' || Number.isNaN(v) ? '–' : v; };
  const p3 = avgLast(S.power, 3), fresh = now - live_.tPower < 3000;
  show('out', p3 != null ? Math.round(p3) : fresh ? Math.round(live_.power ?? 0) : null);
  show('set', last(S.setW)); show('cad', last(S.cad) != null ? Math.round(last(S.cad)) : null); show('hr', last(S.hr));
  show('el', hms(t)); show('rem', courseData ? hms(courseData.duration - pt) : null);
  show('kj', Math.round((last(S.work) ?? 0) / 1000 * 10) / 10);
  show('hrRef', last(S.refHr) ? Math.round(last(S.refHr)) : null);
  show('kjRef', refData ? Math.round((refCum[Math.min(pt, refCum.length - 1)] ?? 0) / 1000 * 10) / 10 : null);
  show('dfa', live_.alpha1 != null && now - live_.tAlpha < 8000 ? live_.alpha1.toFixed(2) : null);
  show('aet', thr.aet != null ? Math.round(thr.aet) : null); show('ant', thr.ant != null ? Math.round(thr.ant) : null);
  const W = maxWatts();
  D.drawProgram(CPROG, { planned, output: outProg, now: pt, maxWatts: W });
  D.drawScatter(CSCAT, avg10, S.hr, t - 1, { avg: 10, zones: thr, comparison: { ghost: refData ? { power: refData.power, hr: refData.hr, now: pt } : null, maxWatts: W } });
  if (!scrubbing) SKIP.value = pt;
  SKIPT.textContent = `${hms(pt)} / ${hms(courseData.duration)}`;
  const trainer = links.trainer, c = trainer?.control;
  BARTXT.textContent = [paused ? '⏸ PAUSED – pedal to go on' : null, demo ? 'demo sensors' : null, trainer ? `trainer ${c?.message || trainer.state || ''}` : demo ? null : 'no trainer: not holding the power',
    links.hr ? 'strap connected' : demo ? null : 'no strap', raw.on ? `raw ${raw.count}` : null].filter(Boolean).join(' · ');
}

// the ride is kept every 15 s, so a crash does not lose it: the next visit offers to save it
function keepRide() { try { localStorage.setItem('simpleRide', JSON.stringify({ S, name: course?.name })); } catch (e) { /* too big: not kept */ } }
{
  let left = null; try { left = JSON.parse(localStorage.getItem('simpleRide')); } catch (e) { /* */ }
  if (left?.S?.wall?.length >= 60) {
    $('rideLeft').hidden = false;
    $('btnRideLeft').textContent = `Save the unfinished ride (${hms(left.S.wall.length)}, ${new Date(left.S.wall[0]).toLocaleString()})`;
    $('btnRideLeft').onclick = () => { S = left.S; const names = saveRide(left.name); localStorage.removeItem('simpleRide'); $('rideLeft').hidden = true; S = null;
      $('savedList').innerHTML = names.map(n => `<li>${n}</li>`).join(''); $('saved').hidden = false; };
  }
}

// ------------------------------------------------------------------ start, float, finish
async function start() {
  const canFloat = 'documentPictureInPicture' in window;
  // the Float window must open straight from the click
  if (canFloat) await openFloat(true);
  S = newSession(); outProg = []; avg10 = []; peak = 0; zeroRun = 0; paused = false; skip = Math.round(+$('startAt').value || 0); thrFor = -1;
  SKIP.max = courseData.duration; thr = { aet: null, ant: null };
  dfa.reset(); dedupe.reset(); cover.reset(); tBeat = 0; live.alpha1 = null; live.rrPending = [];
  ergSent = { v: null, at: 0 };
  startAt = Date.now(); running = true;
  if (!demo) autoRaw();
  $('start').hidden = true; RIDE.hidden = false; $('saved').hidden = true;
  BTNFLOAT.hidden = !canFloat;
  if (!pip) { document.body.append(RIDE); }
  draw();
}
async function openFloat(quiet) {
  if (pip) { dock(); return; }
  const size = store.get('pipSize', { width: 560, height: 380 });
  let w;
  try { w = await window.documentPictureInPicture.requestWindow({ width: size.width, height: size.height }); }
  catch (e) { if (!quiet) setMsg('Float window: ' + e.message); else setMsg('Could not open the Float window (' + e.message + '): the ride shows in this tab.'); return; }
  for (const sheet of document.styleSheets) {
    const st = w.document.createElement('style');
    try { st.textContent = [...sheet.cssRules].map(r => r.cssText).join('\n'); } catch (e) { continue; }
    w.document.head.append(st);
  }
  w.document.title = 'Ride Display';
  w.document.body.style.cssText = 'margin:0;background:#0b0f14;position:relative;height:100vh;overflow:hidden';
  RIDE.hidden = false;
  w.document.body.append(RIDE);
  pip = w;
  BTNFLOAT.textContent = '⧉ Dock';
  new w.ResizeObserver(() => { store.set('pipSize', { width: w.innerWidth, height: w.innerHeight }); draw(); }).observe(w.document.body);
  w.addEventListener('pagehide', () => { if (pip === w) dock(true); });
}
function dock(closed) {
  if (!pip) return;
  const w = pip; pip = null;
  document.body.append(RIDE);
  RIDE.hidden = !running;
  BTNFLOAT.textContent = '⧉ Float';
  if (!closed) { try { w.close(); } catch (e) { /* */ } }
  draw();
}
BTNFLOAT.onclick = () => (pip ? dock() : openFloat());
$('btnStart').onclick = start;
// the slider: move the program to where you want to be (start further in, or pick up after a break)
// while you drag (or for 2 s after the last move) the slider is yours: the ride does not move it back
SKIP.addEventListener('input', () => {
  if (!S) return;
  scrubbing = true; clearTimeout(scrubTimer); scrubTimer = setTimeout(() => { scrubbing = false; }, 2000);
  skip = Math.round(+SKIP.value) - S.wall.length; draw();
});
$('startAt').oninput = () => { $('startAtT').textContent = hms(+$('startAt').value); };

function finish() {
  if (!running) return;
  running = false;
  links.trainer?.control?.stop();
  const long = S.wall.length >= 60;
  localStorage.removeItem('simpleRide');
  dock();
  RIDE.hidden = true; $('start').hidden = false;
  if (long) {
    const names = saveRide();
    $('savedList').innerHTML = names.map(n => `<li>${n}</li>`).join('');
    $('saved').hidden = false;
    setMsg('');
  } else setMsg('That ride was under a minute: not saved.');
}
BTNFINISH.onclick = finish;

// the raw recording of a page that was closed before it was saved
raw.restore().then(r => { if (r && r.t.length && !raw.on) { rawSaved = false; $('rawLeft').hidden = false; } });
$('btnRawLeft').onclick = () => { saveRaw(); $('rawLeft').hidden = true; };

// a tick that keeps running while this tab is hidden behind the video player: a Worker is not throttled
try {
  const url = URL.createObjectURL(new Blob(['setInterval(() => postMessage(0), 1000)'], { type: 'text/javascript' }));
  new Worker(url).onmessage = tick;
} catch (e) { setInterval(tick, 1000); }

window.addEventListener('beforeunload', () => links.trainer?.control?.stop());
loadLists().then(applyChoice);
setMsg(bluetoothAvailable() ? '' : 'This browser has no Web Bluetooth: use Chrome. Demo sensors work anywhere.');
window.__simple = { dedupe, get S() { return S; }, get live() { return live; }, tick, start, finish, get course() { return courseData; }, links, raw, get pip() { return pip; } };

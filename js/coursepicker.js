// "Select course": the courses (power/time programs) as icons in a strip you can scroll,
// and below it the past rides of the highlighted course, newest first. Click a course to
// highlight it, then click a past ride to ride against it, or Done to ride the course alone.
import { Reference, profileFromFit } from './reference.js';

// Seconds-by-seconds power (and heart rate) of a .fit file, as the ride display sees it.
export function secondsOf(buffer) {
  const prof = profileFromFit(buffer, { name: '' });
  const r = new Reference(prof), n = Math.ceil(r.totalTime), power = [], hr = [];
  for (let t = 0; t <= n; t++) {
    const d = r.distAtTime(Math.min(t, r.totalTime));
    power.push(r.prof.p ? r.at('p', d) : null);
    hr.push(r.prof.hr ? r.at('hr', d) : null);
  }
  return { power, hr, duration: r.totalTime, start: prof.start || null };
}
export const programSeconds = buffer => secondsOf(buffer).power;

const mmss = s => { s = Math.round(s); const h = Math.floor(s / 3600); return `${h ? h + ':' : ''}${String(Math.floor(s / 60) % 60).padStart(h ? 2 : 1, '0')}:${String(s % 60).padStart(2, '0')}`; };
export function rideStamp(iso) {
  const m = /^(\d{4})-(\d\d)-(\d\d)T(\d\d):(\d\d)/.exec(iso || '');
  if (!m) return iso || '';
  return new Date(+m[1], m[2] - 1, +m[3], +m[4], +m[5]).toLocaleString(undefined, { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' });
}
export const shortName = name => String(name || '').replace(/^Test\s+/, '');

function spark(canvas, watts, color) {
  const dpr = window.devicePixelRatio || 1, w = canvas.clientWidth || 160, h = canvas.clientHeight || 56;
  canvas.width = w * dpr; canvas.height = h * dpr;
  const g = canvas.getContext('2d'); g.scale(dpr, dpr); g.clearRect(0, 0, w, h);
  const v = watts.filter(Number.isFinite); if (v.length < 2) return;
  const max = Math.max(100, ...v) * 1.05, X = i => 2 + (w - 4) * i / (watts.length - 1), Y = x => h - 2 - (h - 4) * x / max;
  g.beginPath(); g.moveTo(X(0), h);
  const step = Math.max(1, Math.floor(watts.length / w));
  for (let i = 0; i < watts.length; i += step) g.lineTo(X(i), Y(Number.isFinite(watts[i]) ? watts[i] : 0));
  g.lineTo(X(watts.length - 1), h); g.closePath(); g.fillStyle = color + '55'; g.fill();
  g.beginPath(); for (let i = 0; i < watts.length; i += step) { const x = X(i), y = Y(Number.isFinite(watts[i]) ? watts[i] : 0); i ? g.lineTo(x, y) : g.moveTo(x, y); }
  g.strokeStyle = color; g.lineWidth = 1.5; g.stroke();
}

// courses(): [{ file, name, url }]; rides(): [{ file, name, program, start, url, note }]
// onPick(course, ride | null)
export function initCoursePicker({ $, courses, rides, onPick, current }) {
  const dlg = $('dlgCourse'), strip = $('cStrip'), list = $('cRides');
  const cache = new Map();                                   // url -> Promise<seconds>
  const load = url => { if (!cache.has(url)) cache.set(url, fetch(url).then(r => { if (!r.ok) throw new Error(r.status); return r.arrayBuffer(); }).then(secondsOf)); return cache.get(url); };
  let chosen = null;
  const mark = () => { for (const el of strip.children) el.classList.toggle('on', el.dataset.file === chosen?.file); $('cDone').disabled = !chosen; };
  const key = c => c.file.replace(/\.fit$/i, '');

  function showRides() {
    list.innerHTML = '';
    $('cRidesTitle').textContent = chosen ? `Past rides · ${shortName(chosen.name)}` : 'Past rides';
    if (!chosen) { list.innerHTML = '<p class="muted">Click a course above.</p>'; return; }
    const mine = rides().filter(r => r.program === key(chosen)).sort((a, b) => String(b.start).localeCompare(String(a.start)));
    if (!mine.length) { list.innerHTML = '<p class="muted">No past rides of this course yet. Click Done to ride the course on its own.</p>'; return; }
    for (const r of mine) {
      const b = document.createElement('button'); b.className = 'cride'; b.title = r.note || '';
      b.innerHTML = '<canvas></canvas><div><b></b><span class="muted"></span></div>';
      b.querySelector('b').textContent = rideStamp(r.start);
      b.onclick = () => { dlg.close(); onPick(chosen, r); };
      list.append(b);
      load(r.url).then(s => {
        spark(b.querySelector('canvas'), s.power, '#FFD866');
        const p = s.power.filter(Number.isFinite), h = s.hr.filter(Number.isFinite);
        b.querySelector('span').textContent = `${mmss(s.duration)}${p.length ? ` · avg ${Math.round(p.reduce((a, x) => a + x, 0) / p.length)} W` : ''}${h.length ? ` · HR ${Math.round(h.reduce((a, x) => a + x, 0) / h.length)}` : ''}`;
      }).catch(() => { b.querySelector('span').textContent = 'could not read'; });
    }
  }
  function open() {
    strip.innerHTML = '';
    const cur = current();
    chosen = courses().find(c => c.file === cur?.file) || null;
    for (const c of courses()) {
      const b = document.createElement('button'); b.className = 'ccourse'; b.dataset.file = c.file; b.title = c.note || '';
      b.innerHTML = '<canvas></canvas><b></b><span class="muted"></span>';
      b.querySelector('b').textContent = shortName(c.name);
      b.onclick = () => { chosen = c; mark(); showRides(); };
      strip.append(b);
      load(c.url).then(s => { spark(b.querySelector('canvas'), s.power, '#00ff00'); b.querySelector('span').textContent = mmss(s.duration); }).catch(() => {});
    }
    mark(); showRides(); dlg.showModal();
    strip.querySelector('.on')?.scrollIntoView({ inline: 'center', block: 'nearest' });
  }
  $('btnCourse').onclick = open;
  $('cPrev').onclick = () => strip.scrollBy({ left: -strip.clientWidth * 0.8, behavior: 'smooth' });
  $('cNext').onclick = () => strip.scrollBy({ left: strip.clientWidth * 0.8, behavior: 'smooth' });
  $('cCancel').onclick = () => dlg.close();
  $('cDone').onclick = () => { if (chosen) { dlg.close(); onPick(chosen, null); } };
  return { open };
}

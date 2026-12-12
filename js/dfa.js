// DFA alpha1 (detrended fluctuation analysis, short-term scaling exponent of
// heart-rate variability) on beat-to-beat R-R intervals. See
// documentation/adr/0003-polar-h10-dfa-alpha1.md.
//
// alpha1 ~ 1.0 easy exercise, 0.75 ~ first ventilatory threshold (VT1),
// 0.5 ~ second threshold (VT2); below 0.5 = uncorrelated, very hard.

// ---- artifact filter: beats that deviate more than `tol` from the local median
// of `win` beats are dropped. Returns { clean: [seconds], artifacts, total }.
export function filterRR(rr, tol = 0.2, win = 11) {
  const clean = [];
  let artifacts = 0;
  const half = win >> 1;
  for (let i = 0; i < rr.length; i++) {
    const seg = rr.slice(Math.max(0, i - half), Math.min(rr.length, i + half + 1)).sort((a, b) => a - b);
    const med = seg[seg.length >> 1];
    if (!(rr[i] > 0.25 && rr[i] < 2.5) || Math.abs(rr[i] - med) > tol * med) artifacts++;
    else clean.push(rr[i]);
  }
  return { clean, artifacts, total: rr.length };
}

// ---- DFA alpha1. Box sizes nMin..nMax beats, non-overlapping boxes, linear
// detrend per box, F(n) = RMS of the residuals, alpha1 = slope of log F vs log n.
export function dfaAlpha1(rr, nMin = 4, nMax = 16) {
  const N = rr.length;
  if (N < nMax * 2) return null;
  let mean = 0;
  for (const v of rr) mean += v;
  mean /= N;
  const y = new Float64Array(N);
  let acc = 0;
  for (let i = 0; i < N; i++) { acc += rr[i] - mean; y[i] = acc; }
  const lx = [], ly = [];
  for (let n = nMin; n <= nMax; n++) {
    const boxes = Math.floor(N / n);
    if (boxes < 2) continue;
    // least squares line over x = 0..n-1 (closed-form sums)
    const sx = (n - 1) * n / 2, sxx = (n - 1) * n * (2 * n - 1) / 6, den = n * sxx - sx * sx;
    let ss = 0;
    for (let b = 0; b < boxes; b++) {
      let sy = 0, sxy = 0;
      for (let i = 0; i < n; i++) { const v = y[b * n + i]; sy += v; sxy += i * v; }
      const slope = (n * sxy - sx * sy) / den, icpt = (sy - slope * sx) / n;
      for (let i = 0; i < n; i++) { const r = y[b * n + i] - (icpt + slope * i); ss += r * r; }
    }
    const F = Math.sqrt(ss / (boxes * n));
    if (F > 0) { lx.push(Math.log(n)); ly.push(Math.log(F)); }
  }
  if (lx.length < 4) return null;
  const m = lx.length, mx = lx.reduce((a, b) => a + b) / m, my = ly.reduce((a, b) => a + b) / m;
  let num = 0, d = 0;
  for (let i = 0; i < m; i++) { num += (lx[i] - mx) * (ly[i] - my); d += (lx[i] - mx) ** 2; }
  return num / d;
}

// Rolling estimator: add() every beat, value updates every `every` seconds.
export class RollingDfa {
  constructor({ windowS = 120, every = 5, minBeats = 90, maxArtifact = 0.05 } = {}) {
    Object.assign(this, { windowS, every, minBeats, maxArtifact });
    this.reset();
  }
  reset() {
    this.beats = [];           // { t: seconds clock, rr }
    this.value = null;         // last alpha1
    this.artifact = 0;         // fraction of beats dropped in the window
    this.reliable = false;
    this.clean = 0;
    this.lastCalc = -Infinity;
  }
  // rr in seconds; t = clock in seconds (defaults to the sum of R-R, i.e. beat time)
  add(rr, t) {
    const last = this.beats[this.beats.length - 1];
    const now = t ?? (last ? last.t + rr : rr);
    this.beats.push({ t: now, rr });
    while (this.beats.length && this.beats[0].t < now - this.windowS) this.beats.shift();
    if (now - this.lastCalc >= this.every) { this.lastCalc = now; this.compute(); }
    return this.value;
  }
  compute() {
    const f = filterRR(this.beats.map(b => b.rr));
    this.artifact = f.total ? f.artifacts / f.total : 0;
    this.clean = f.clean.length;
    const a = dfaAlpha1(f.clean);
    if (a == null || !Number.isFinite(a)) { this.value = null; this.reliable = false; return; }
    this.value = a;
    this.reliable = this.artifact <= this.maxArtifact && this.clean >= this.minBeats;
  }
}

// colour band for the tile / plot
export const alphaBand = a => a == null ? 'none' : a >= 0.75 ? 'green' : a >= 0.5 ? 'amber' : 'red';

// ---- R peaks in a short ECG strip (µV samples at fs Hz), for the ECG view and
// as a cross-check of the strap's own R-R: a beat whose interval to the previous
// peak is more than 20 % off the local median is marked as an artifact.
// Returns [{ i, bad }] (i = sample index).
export function ecgPeaks(x, fs = 130) {
  const n = x.length;
  if (n < fs * 2) return [];
  // slope energy emphasises the QRS complex over P and T waves
  const e = new Float64Array(n);
  for (let i = 2; i < n; i++) e[i] = Math.abs(x[i] - x[i - 2]);
  const sorted = Float64Array.from(e).sort();
  const top = sorted[Math.floor(n * 0.995)] || 0;
  if (top < 50) return [];                                   // flat line: no signal
  const thr = top * 0.45, refractory = Math.round(0.25 * fs);
  const peaks = [];
  for (let i = 2; i < n - 2; i++) {
    if (e[i] < thr || e[i] < e[i - 1] || e[i] < e[i + 1]) continue;
    // the R wave itself: highest sample within ±40 ms of the slope maximum
    let k = i;
    for (let j = i - Math.round(0.04 * fs); j <= i + Math.round(0.04 * fs); j++) if (j >= 0 && j < n && Math.abs(x[j]) > Math.abs(x[k])) k = j;
    const prev = peaks[peaks.length - 1];
    if (prev && k - prev.i < refractory) { if (Math.abs(x[k]) > Math.abs(x[prev.i])) prev.i = k; continue; }
    peaks.push({ i: k, bad: false });
  }
  const iv = peaks.slice(1).map((p, j) => p.i - peaks[j].i);
  peaks.forEach((p, j) => {
    if (j === 0) return;
    const near = iv.slice(Math.max(0, j - 6), j + 5).sort((a, b) => a - b), med = near[near.length >> 1];
    p.bad = Math.abs(iv[j - 1] - med) > 0.2 * med;
  });
  return peaks;
}

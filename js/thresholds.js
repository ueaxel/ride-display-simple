// Heart rate at the moment DFA α1 first falls to 0.75 (aerobic threshold) and 0.5
// (anaerobic threshold) during this ride. A crossing counts when α1 was above the
// level earlier (so a ride that starts low does not count), is reliable, and stays at
// or below the level for `hold` seconds in a row (α1 is renewed every 5 s). The heart
// rate is the average of the `back` seconds up to the first second of that stretch.
export function alphaCrossings(hr, alpha, ok, { hold = 5, back = 10 } = {}) {
  const out = { aet: null, ant: null, aetAt: null, antAt: null };
  const level = { aet: 0.75, ant: 0.5 };
  const seen = { aet: false, ant: false }, run = { aet: 0, ant: 0 };
  const meanHr = i => {
    let s = 0, n = 0;
    for (let j = Math.max(0, i - back + 1); j <= i; j++) if (hr[j] > 0) { s += hr[j]; n++; }
    return n ? Math.round(s / n) : null;
  };
  for (let i = 0; i < alpha.length; i++) {
    const good = alpha[i] != null && ok?.[i];
    for (const k of ['aet', 'ant']) {
      if (out[k] != null) continue;
      if (!good) { run[k] = 0; continue; }
      if (alpha[i] > level[k]) { seen[k] = true; run[k] = 0; continue; }
      run[k] = seen[k] ? run[k] + 1 : 0;
      if (run[k] >= hold) { const at = i - hold + 1; out[k] = meanHr(at); out[k + 'At'] = at; }
    }
  }
  // the assumed error of each threshold from this ride (10 bpm at most): how much α1 scatters
  // around its own trend near the level, turned into heart rate through the slope of that trend
  for (const k of ['aet', 'ant']) {
    if (out[k] == null) continue;
    out[k + 'Err'] = crossingError(hr, alpha, ok, level[k]);
  }
  return out;
}

export const MAX_ERR = 10, MIN_ERR = 2;
export function crossingError(hr, alpha, ok, level, { band = 0.15, minSeconds = 20, minSpread = 4 } = {}) {
  const pts = [];
  for (let i = 0; i < alpha.length; i++) if (alpha[i] != null && ok?.[i] && hr[i] > 0 && Math.abs(alpha[i] - level) <= band) pts.push([hr[i], alpha[i]]);
  if (pts.length < minSeconds) return MAX_ERR;
  const n = pts.length, mx = pts.reduce((a, p) => a + p[0], 0) / n, my = pts.reduce((a, p) => a + p[1], 0) / n;
  let sxx = 0, sxy = 0;
  for (const [x, y] of pts) { sxx += (x - mx) ** 2; sxy += (x - mx) * (y - my); }
  if (Math.sqrt(sxx / n) * 3.4 < minSpread || sxx === 0) return MAX_ERR;       // (spread of a uniform range is ~3.4 sd)
  const slope = sxy / sxx;
  if (slope >= -1e-4) return MAX_ERR;
  let ss = 0;
  for (const [x, y] of pts) ss += (y - (my + slope * (x - mx))) ** 2;
  const sdAlpha = Math.sqrt(ss / Math.max(1, n - 2));
  return Math.round(Math.max(MIN_ERR, Math.min(MAX_ERR, sdAlpha / -slope)) * 10) / 10;
}

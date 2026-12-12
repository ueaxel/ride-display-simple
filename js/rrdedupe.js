// Some straps send heart-rate notifications more often than they have new beats and repeat the latest R-R
// interval each time (seen with a Garmin HRM 200: two notifications per second at 76 bpm,
// so about 40 % of the intervals were repeats). Counting them as beats corrupts DFA alpha1 and everything
// else built on the intervals. A beat cannot end later than the moment its packet arrives, so a repeat is
// recognised by the beat clock running ahead of the arrival clock.
//
//   cum     = sum of the accepted intervals (seconds): the time of the latest beat on the strap's own clock
//   elapsed = (arrival time - first arrival) in seconds
// An interval is accepted only if cum + rr <= elapsed + slack. After a long gap the beat clock is restarted.
export class RrDedupe {
  constructor(slack = 0.25) { this.slack = slack; this.reset(); }
  reset() { this.cum = 0; this.t0 = null; this.kept = 0; this.dropped = 0; }
  // rr: seconds, now: arrival time in ms. true = a new beat, false = a repeat
  accept(rr, now) {
    if (!(rr > 0)) return false;
    if (this.t0 === null || (now - this.t0) / 1000 - this.cum > 3) { this.t0 = now - rr * 1000; this.cum = rr; this.kept++; return true; }   // first beat, or back after a gap
    const elapsed = (now - this.t0) / 1000;
    if (this.cum + rr > elapsed + this.slack) { this.dropped++; return false; }
    this.cum += rr; this.kept++;
    return true;
  }
  // keep only the new beats of a packet: rr list in seconds
  filter(list, now) { return (list || []).filter(r => this.accept(r, now)); }
}

// A strap can also lose beats: the HRM 200 sends about two intervals a second at most, so above about
// 120 bpm some never arrive. The artifact filter does not see that, and DFA alpha1 then reads too high.
// It shows as the intervals adding up to less than the time that passed.
export class BeatCoverage {
  constructor({ windowS = 120, minS = 30, limit = 0.95 } = {}) { Object.assign(this, { windowS, minS, limit }); this.reset(); }
  reset() { this.beats = []; }
  // rr: seconds (an accepted beat), now: arrival time in ms
  add(rr, now) {
    const prev = this.beats[this.beats.length - 1];
    if (prev && now - prev.at > 5000) this.beats = [];       // a drop-out: start again
    this.beats.push({ at: now, rr });
    while (this.beats[0].at < now - this.windowS * 1000) this.beats.shift();
  }
  // share of the time covered by intervals (0..1), or null until there is enough to tell
  get share() {
    const B = this.beats, span = B.length ? (B[B.length - 1].at - B[0].at) / 1000 : 0;
    if (span < this.minS) return null;
    let sum = -B[0].rr;                                      // the first beat ended where the span starts
    for (const b of B) sum += b.rr;
    return Math.min(1, sum / span);
  }
  get missing() { const s = this.share; return s != null && s < this.limit; }
}

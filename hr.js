// Live workload from heart rate. Same arithmetic as EffortModel.z in estimator/workload.py (checked by test/hr.test.mjs).
// No DOM, no audio, no sensors. The personal values come from a calibration walk: workload.py --save person.json
import { Path, LEVELS } from './nav.js';

export const HR_CONFIG = {
  window: 20,                // s, heart rate and expected heart rate are averaged over this window
  speedWindow: 10,           // s, same smoothing of speed as in workload.py
  maxGap: 15,                // s, an older heart rate sample is not used any more
  minSamples: 10,            // s of heart rate needed inside the window before a level is given
  slopeHalf: 30,             // m, the elevation model has steps, so slope is taken over 60 m
  thresholds: [0.75, 1.75],  // z; provisional until there is pilot data
};

/** Latest sample from the watch. Times are unix seconds: the watch and the phone share one clock. */
export class HeartRate {
  constructor() { this.sample = null; }
  add(bpm, at) {
    if (!(bpm >= 30 && bpm <= 230) || !Number.isFinite(at)) return;
    if (!this.sample || at > this.sample.at) this.sample = { bpm, at }; // buffered samples can arrive late
  }
  get(now) { return this.sample && now - this.sample.at <= HR_CONFIG.maxGap ? this.sample : null; }
}

/** Checks the text made by workload.py --save. Throws with a message for the experimenter. */
export function parsePerson(text) {
  let p; try { p = JSON.parse(text); } catch { throw new Error('This is not a calibration file.'); }
  const ok = p && typeof p.participant === 'string' && [p.rest, p.tau, p.scatter, ...(p.gains ?? [])].every(Number.isFinite) && p.gains?.length === 3 && p.tau > 0 && p.scatter > 0;
  if (!ok) throw new Error('The calibration file is incomplete.');
  return p;
}

class TrailingMean { // missing values (null) are skipped
  constructor(n) { this.n = n; this.x = []; }
  add(v) { this.x.push(v); if (this.x.length > this.n) this.x.shift(); return this.mean; }
  get valid() { return this.x.filter(v => v != null); }
  get mean() { const v = this.valid; return v.length ? v.reduce((a, b) => a + b, 0) / v.length : null; }
}

export class WorkloadEstimator {
  constructor(person, leg) {
    this.p = person; this.leg = leg; this.path = new Path(leg.path); this.second = null; this.response = null;
    this.hr = new TrailingMean(HR_CONFIG.window); this.speed = new TrailingMean(HR_CONFIG.speedWindow); this.expected = new TrailingMean(HR_CONFIG.window);
    this.out = null;
  }
  height(along) {
    const c = this.path.cum, h = this.leg.elev; let i = 1;
    while (i < c.length - 1 && c[i] < along) i++;
    return h[i - 1] + (h[i] - h[i - 1]) * Math.max(0, Math.min(1, (along - c[i - 1]) / (c[i] - c[i - 1] || 1)));
  }
  slope(along) {
    const a = Math.max(0, along - HR_CONFIG.slopeHalf), b = Math.min(this.path.length, along + HR_CONFIG.slopeHalf);
    return (this.height(b) - this.height(a)) / (b - a);
  }
  /** Call as often as you like; it works in steps of one second. bpm is null when there is no fresh sample. */
  update(t, bpm, speed, along) {
    const now = Math.floor(t), steps = this.second == null ? 1 : Math.min(30, now - this.second);
    if (steps > 0) this.second = now;
    for (let i = 0; i < steps; i++) { const v = this.speed.add(speed); this.step(bpm, v, this.slope(along) * v); }
    return this.out;
  }
  /** One second. climb in m/s. */
  step(bpm, speed, climb) {
    const { rest, gains, tau, scatter } = this.p, hr = this.hr.add(bpm);
    this.response ??= hr == null ? null : hr - rest; // effort carried over from before the start
    if (this.response != null) {
      const effort = gains[0] * speed + gains[1] * Math.max(climb, 0) + gains[2] * Math.max(-climb, 0);
      this.response += (1 - Math.exp(-1 / tau)) * (effort - this.response);
      this.expected.add(this.response);
    }
    const z = hr == null ? null : (hr - rest - this.expected.mean) / scatter;
    this.out = z == null || bpm == null || this.hr.valid.length < HR_CONFIG.minSamples ? null
      : { z, level: LEVELS[HR_CONFIG.thresholds.filter(x => z >= x).length] };
    this.z = z;
    return this.out;
  }
}

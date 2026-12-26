// Navigation and cue policy. Pure logic: no DOM, no audio, no sensors, so it can be tested
// with `node --test` and ported to Swift line by line.

export const CONFIG = {
  captureRadius: 9,        // m, waypoint counts as reached (D6: 8-10 m, to be set from our GPS data)
  offCourseOn: 45,         // deg, corrective cue starts above this heading error (25 was too strict: a hand-held phone sways 25-38 deg) ...
  offCourseOff: 30,        // ... and stops below this one (hysteresis)
  offCourseHold: 2,        // s, the error must last this long first
  onPathDistance: 12,      // m, closer to the path than this and facing along it is never "off course"
  turnTime: 5,             // s after the beacon moves to a new point, to let the user turn before correcting
  calmDistance: 25,        // m, calmer cue when a named waypoint is closer than this
  turnDistance: 20,        // m, one step more emphasis when a turn is closer than this
  turnAngle: 35,           // deg, a bend sharper than this counts as a turn
  levelDwell: 6,           // s, a workload level is kept at least this long
  walkingSpeed: 0.5,       // m/s, below this the user counts as standing
};

// Starting values, to be tuned in the team walks. 1.1 pings/s is the rate listeners preferred (Tran 2000).
export const CUES = {
  subtle:     { rate: 0.7, gainDb: -14, pattern: 'single' },
  normal:     { rate: 1.1, gainDb: -9,  pattern: 'single' },
  emphasised: { rate: 1.6, gainDb: -5,  pattern: 'single' },
  corrective: { rate: 0.9, gainDb: -5,  pattern: 'double' },
  calm:       { rate: 0.7, gainDb: -16, pattern: 'single' },
};
export const MAX_GAIN_DB = -3; // hard loudness cap for every cue, static included
export const LEVELS = ['low', 'elevated', 'high'];

const RAD = Math.PI / 180, EARTH = 6371000;
export const wrap180 = a => ((a + 180) % 360 + 360) % 360 - 180;
export const wrap360 = a => (a % 360 + 360) % 360;
/** East/north offset in metres from a to b, both [lat, lon]. */
export function offset(a, b) {
  return [(b[1] - a[1]) * RAD * Math.cos((a[0] + b[0]) / 2 * RAD) * EARTH, (b[0] - a[0]) * RAD * EARTH];
}
export const distance = (a, b) => Math.hypot(...offset(a, b));
export const bearing = (a, b) => { const [e, n] = offset(a, b); return wrap360(Math.atan2(e, n) / RAD); };
export function move(p, heading, metres) {
  return [p[0] + metres * Math.cos(heading * RAD) / EARTH / RAD,
          p[1] + metres * Math.sin(heading * RAD) / EARTH / RAD / Math.cos(p[0] * RAD)];
}

/** Position along the leg (m from its start) and distance from its path. */
export class Path {
  constructor(points) {
    this.points = points; this.cum = [0];
    for (let i = 1; i < points.length; i++) this.cum.push(this.cum[i - 1] + distance(points[i - 1], points[i]));
    this.length = this.cum.at(-1);
  }
  project(p, lo = 0, hi = Infinity) { // only look between lo and hi metres: legs cross and overlap themselves
    let best = { along: lo, off: Infinity };
    for (let i = 1; i < this.points.length; i++) {
      if (this.cum[i] < lo || this.cum[i - 1] > hi) continue;
      const [x, y] = offset(this.points[i - 1], p), [bx, by] = offset(this.points[i - 1], this.points[i]);
      const L2 = bx * bx + by * by || 1e-9, t = Math.max(0, Math.min(1, (x * bx + y * by) / L2));
      const off = Math.hypot(x - t * bx, y - t * by);
      if (off < best.off) best = { along: this.cum[i - 1] + t * Math.sqrt(L2), off };
    }
    return best;
  }
  at(along) {
    const s = Math.max(0, Math.min(this.length, along));
    let i = 1; while (i < this.cum.length - 1 && this.cum[i] < s) i++;
    const f = (s - this.cum[i - 1]) / (this.cum[i] - this.cum[i - 1] || 1), a = this.points[i - 1], b = this.points[i];
    return { pos: [a[0] + f * (b[0] - a[0]), a[1] + f * (b[1] - a[1])], heading: bearing(a, b) };
  }
}

/** Follows one leg: which point carries the beacon, and where it is relative to the user. */
export class Navigator {
  constructor(leg, config = {}) {
    this.cfg = { ...CONFIG, ...config }; this.leg = leg; this.path = new Path(leg.path);
    let from = 0;
    this.targets = leg.targets.map(t => { const along = this.path.project(t.pos, from).along; from = along; return { ...t, along }; });
    this.targets.at(-1).along = this.path.length;
    const points = [leg.path[0], ...leg.targets.map(t => t.pos)];
    this.turns = this.targets.filter((_, i) => i < this.targets.length - 1 &&
      Math.abs(wrap180(bearing(points[i + 1], points[i + 2]) - bearing(points[i], points[i + 1]))) > this.cfg.turnAngle).map(t => t.along);
    this.index = 0; this.along = 0; this.offCourse = false; this.errorSince = null; this.graceUntil = -Infinity; this.finished = false;
  }
  get target() { return this.targets[this.index]; }
  /** t in seconds, pos [lat, lon], heading in degrees or null when unknown. */
  update(t, pos, heading, speed = Infinity) {
    const { cfg } = this, reached = [];
    // The window lets progress move on without jumping to a part of the leg that runs nearby.
    const pr = this.path.project(pos, Math.max(0, this.along - 30), this.along + 60);
    if (pr.off < 25) this.along = Math.max(this.along, pr.along);
    while (!this.finished) {
      const d = distance(pos, this.target.pos), last = this.index === this.targets.length - 1;
      // GPS error can carry the track around the circle, so a point well behind us on the path also counts.
      const passed = !last && pr.off < 15 && this.along > this.target.along + cfg.captureRadius;
      if (d > cfg.captureRadius && !passed) break;
      reached.push({ ...this.target, index: this.index, how: d <= cfg.captureRadius ? 'radius' : 'passed' });
      if (last) this.finished = true; else this.index++;
      this.offCourse = false; this.errorSince = null; this.graceUntil = t + cfg.turnTime;
    }
    const dist = distance(pos, this.target.pos);
    const angle = heading == null ? null : wrap180(bearing(pos, this.target.pos) - heading);
    let err = angle == null ? 0 : Math.abs(angle);
    // On a wide path the beacon can be well to one side of someone who is walking correctly, so the
    // direction of the path just ahead counts too. Standing still (looking around, rating) is not an error.
    if (angle != null && pr.off < cfg.onPathDistance)
      for (let s = 2; s <= 15; s += 3) err = Math.min(err, Math.abs(wrap180(this.path.at(this.along + s).heading - heading)));
    if (speed < cfg.walkingSpeed) err = 0;
    if (this.offCourse) { if (err < cfg.offCourseOff) { this.offCourse = false; this.errorSince = null; } }
    else if (err > cfg.offCourseOn && t >= this.graceUntil) {
      this.errorSince ??= t;
      if (t - this.errorSince >= cfg.offCourseHold) this.offCourse = true;
    } else this.errorSince = null;
    const ahead = this.turns.find(j => j > this.along);
    return { target: this.target, index: this.index, distance: dist, angle, offCourse: this.offCourse, reached,
      finished: this.finished, along: this.along, offPath: pr.off,
      turnDistance: ahead == null ? Infinity : ahead - this.along };
  }
}

/** Keeps a workload level for a minimum time, so the cue does not flicker. */
export class LevelFilter {
  constructor(dwell = CONFIG.levelDwell) { this.dwell = dwell; this.level = 'low'; this.since = -Infinity; }
  update(t, level) {
    if (LEVELS.includes(level) && level !== this.level && t - this.since >= this.dwell) { this.level = level; this.since = t; }
    return this.level;
  }
}

/** Workload guess from movement alone; the movement-only baseline of the evaluation. */
export class MovementEstimator {
  constructor(config = {}) { this.cfg = { ...CONFIG, ...config }; this.stopSince = null; this.offSince = null; }
  update(t, speed, nav) {
    this.stopSince = speed < this.cfg.walkingSpeed ? this.stopSince ?? t : null;
    this.offSince = nav.offCourse ? this.offSince ?? t : null;
    const stopped = this.stopSince == null ? 0 : t - this.stopSince, off = this.offSince == null ? 0 : t - this.offSince;
    return stopped > 10 || off > 6 ? 'high' : stopped > 3 || off > 0 ? 'elevated' : 'low';
  }
}

const capped = (strategy, cue, why) => ({ strategy, why, rate: cue.rate, pattern: cue.pattern, gainDb: Math.min(MAX_GAIN_DB, cue.gainDb) });

/** Adaptive condition: corrective > calm near a named waypoint > workload level (+1 step near a turn). */
export function adaptiveCue(level, nav, config = {}) {
  const cfg = { ...CONFIG, ...config };
  if (nav.offCourse) return capped('corrective', CUES.corrective, 'wrong way');
  if (nav.target.name && nav.distance < cfg.calmDistance) return capped('calm', CUES.calm, 'almost there');
  const turn = nav.turnDistance < cfg.turnDistance, step = Math.min(2, LEVELS.indexOf(level) + (turn ? 1 : 0));
  const strategy = ['subtle', 'normal', 'emphasised'][step];
  return capped(strategy, CUES[strategy], [turn && 'turn ahead', level !== 'low' && `${level} workload`].filter(Boolean).join(', ') || 'all fine');
}

/** Static condition: one rate, louder as the target gets closer, blind to the user's state. */
export function staticCue(nav) {
  const near = 1 - Math.min(1, nav.distance / 60);
  return capped('static', { rate: 1.1, gainDb: -15 + 12 * near, pattern: 'single' }, 'distance only');
}

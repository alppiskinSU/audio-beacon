// Where position and heading come from: a simulated walker, or the iPhone's GPS and compass.
import { Path, move, wrap180, wrap360, bearing, distance } from './nav.js';

const DECLINATION = 6; // deg east in Istanbul; iOS gives the heading relative to magnetic north
const gauss = () => Math.sqrt(-2 * Math.log(1 - Math.random())) * Math.cos(2 * Math.PI * Math.random());

export class SimWalker {
  constructor(leg, opts) { // opts is read live: {speed, factor, noise}
    this.path = new Path(leg.path); this.opts = opts; this.s = 0; this.t = 0; this.stopped = false; this.detour = 0;
    ({ pos: this.pos, heading: this.heading } = this.path.at(0)); this.err = [0, 0]; this.reading = null;
  }
  start() { this.#measure(0); }
  wrongTurn() { this.detour = 12; this.away = wrap360(this.heading + 75); }
  step(dt) {
    dt *= this.opts.factor; this.t += dt;
    const v = this.stopped ? 0 : this.opts.speed;
    if (this.detour > 0) { this.detour -= v ? dt : 0; this.#walk(this.away, v * dt, dt); }
    else {
      const goal = this.path.at(this.s), d = distance(this.pos, goal.pos);
      if (d > 3) this.#walk(bearing(this.pos, goal.pos), v * dt, dt); // back to where the path was left
      else { this.s = Math.min(this.path.length, this.s + v * dt); const p = this.path.at(this.s); this.pos = p.pos; this.#turn(p.heading, dt); }
    }
    this.#measure(this.s >= this.path.length && this.detour <= 0 ? 0 : v, dt);
  }
  #turn(h, dt) { this.heading = wrap360(this.heading + wrap180(h - this.heading) * Math.min(1, dt * 2)); }
  #walk(h, metres, dt) { this.#turn(h, dt); this.pos = move(this.pos, h, metres); }
  #measure(speed, dt = 1) {
    const n = this.opts.noise / Math.SQRT2, k = Math.exp(-dt / 10); // GPS error drifts over about 10 s
    this.err = this.err.map(e => k * e + Math.sqrt(1 - k * k) * n * gauss());
    this.reading = { t: this.t, pos: move(move(this.pos, 90, this.err[0]), 0, this.err[1]), truePos: this.pos,
      accuracy: this.opts.noise, speed, heading: this.heading, headingSource: 'sim', stale: false };
  }
  stop() {}
}

export class PhoneSensors {
  constructor(opts) { this.opts = opts; this.fix = null; this.compass = null; this.error = null; } // opts: {headingMode}
  /** Must be called from a tap: iOS only then shows the motion permission question. */
  async start() {
    if (!window.isSecureContext) throw new Error('GPS needs an https:// address. Open the hosted page, not a local file.');
    // The compass is always recorded, also when the phone is in a pocket and only GPS steers the sound.
    const ask = window.DeviceOrientationEvent?.requestPermission;
    const allowed = ask ? DeviceOrientationEvent.requestPermission().then(r => r === 'granted', () => false) : null;
    if (this.opts.headingMode === 'compass') {
      if (ask && !await allowed) throw new Error('Motion & orientation access was refused. Reload the page and allow it.');
    }
    if (!ask || await allowed) {
      this.onTilt = e => {
        if (e.webkitCompassHeading == null || e.webkitCompassAccuracy < 0) return;
        const h = wrap360(e.webkitCompassHeading + DECLINATION);
        this.compass = { h: this.compass ? wrap360(this.compass.h + 0.25 * wrap180(h - this.compass.h)) : h, at: performance.now(), acc: e.webkitCompassAccuracy };
      };
      addEventListener('deviceorientation', this.onTilt);
    }
    this.t0 = performance.now();
    this.watch = navigator.geolocation.watchPosition(p => {
      this.error = null;
      this.fix = { pos: [p.coords.latitude, p.coords.longitude], accuracy: p.coords.accuracy, speed: p.coords.speed, course: p.coords.heading, at: performance.now() };
    }, e => { this.error = e.code === 1 ? 'Location access was refused.' : 'No GPS signal: ' + e.message; }, { enableHighAccuracy: true, maximumAge: 0 });
    this.wake = () => document.visibilityState === 'visible' && navigator.wakeLock?.request('screen').catch(() => {});
    this.wake(); document.addEventListener('visibilitychange', this.wake);
  }
  step() {}
  get reading() {
    if (!this.fix) return null;
    const now = performance.now(), { pos, accuracy, course } = this.fix, speed = this.fix.speed ?? 0;
    const moving = course != null && !Number.isNaN(course) && course >= 0 && speed > 0.7;
    if (moving) this.lastCourse = course;
    const compass = this.compass && now - this.compass.at < 2000 ? this.compass.h : null;
    let heading = null, headingSource = 'none';
    if (this.opts.headingMode === 'compass' && compass != null) { heading = compass; headingSource = 'compass'; }
    else if (moving) { heading = course; headingSource = 'gps'; }
    else if (this.lastCourse != null) { heading = this.lastCourse; headingSource = 'gps_held'; } // standing: GPS has no direction, keep the last one
    return { t: (now - this.t0) / 1000, pos, accuracy, speed, heading, headingSource, compass, course: moving ? course : null,
      stale: now - this.fix.at > 20000 || accuracy > 35 };
  }
  stop() {
    navigator.geolocation.clearWatch(this.watch); removeEventListener('deviceorientation', this.onTilt);
    document.removeEventListener('visibilitychange', this.wake);
  }
}

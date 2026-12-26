// Plays the sonar ping as a 3D beacon with the browser's built-in (generic) HRTF.
const DOUBLE_GAP = 0.18; // s between the two pings of the corrective cue
const AHEAD = 0.15;      // s of pings scheduled in advance

export class Beacon {
  async start() {
    // On iPhone this keeps the sound on when the ring/silent switch is set to silent.
    if (navigator.audioSession) navigator.audioSession.type = 'playback';
    this.ctx = new AudioContext();
    this.wake = () => { if (this.ctx && this.ctx.state !== 'running') this.ctx.resume().catch(() => {}); };
    for (const e of ['pointerup', 'visibilitychange']) document.addEventListener(e, this.wake); // iOS stops the sound for calls, dialogs, lock screen
    await this.ctx.resume();
    const res = await fetch('sonar_ping.wav');
    if (!res.ok) throw new Error('sonar_ping.wav could not be loaded');
    this.buffer = await this.ctx.decodeAudioData(await res.arrayBuffer());
    // distanceModel has no effect at refDistance 1: loudness is set only by the cue policy.
    this.panner = new PannerNode(this.ctx, { panningModel: 'HRTF', refDistance: 1, positionX: 0, positionY: 0, positionZ: -1 });
    this.panner.connect(this.ctx.destination);
    this.cue = null; this.next = 0; this.count = 0;
    this.timer = setInterval(() => this.#schedule(), 40);
  }
  get playing() { return this.ctx?.state === 'running'; }
  /** cue: {rate, gainDb, pattern} or null for silence. angle: degrees, + is right, null = unknown (centred). */
  set(cue, angle) {
    this.cue = cue;
    if (!this.ctx) return;
    const a = (angle ?? 0) * Math.PI / 180, t = this.ctx.currentTime;
    this.panner.positionX.setTargetAtTime(Math.sin(a), t, 0.05);
    this.panner.positionZ.setTargetAtTime(-Math.cos(a), t, 0.05);
  }
  #schedule() {
    const now = this.ctx.currentTime;
    if (!this.cue) { this.next = now; return; }
    if (this.next < now - 0.5) this.next = now;               // after a pause: no burst of missed pings
    this.next = Math.min(this.next, now + 1 / this.cue.rate); // a faster cue starts without waiting out the old gap
    while (this.next < now + AHEAD) {
      const at = Math.max(now, this.next);
      this.#ping(at); if (this.cue.pattern === 'double') this.#ping(at + DOUBLE_GAP);
      this.next = at + 1 / this.cue.rate;
    }
  }
  #ping(at) {
    const src = new AudioBufferSourceNode(this.ctx, { buffer: this.buffer });
    const gain = new GainNode(this.ctx, { gain: 10 ** (this.cue.gainDb / 20) });
    src.connect(gain).connect(this.panner); src.start(at); this.count++;
  }
  async stop() {
    clearInterval(this.timer); for (const e of ['pointerup', 'visibilitychange']) document.removeEventListener(e, this.wake);
    await this.ctx?.close(); this.ctx = null; }
}

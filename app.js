import { ROUTE } from './route.js';
import { Navigator, LevelFilter, MovementEstimator, adaptiveCue, staticCue, offset } from './nav.js';
import { Beacon } from './audio.js';
import { SimWalker, PhoneSensors } from './sources.js';
import { Log, exportCsv } from './log.js';
import { HeartRate, WorkloadEstimator, parsePerson } from './hr.js';

const $ = id => document.getElementById(id), form = $('setup');
const value = name => document.querySelector(`input[name=${name}]:checked`).value;
$('legs').innerHTML = ROUTE.legs.map((l, i) => `<label><input type="radio" name="leg" value="${i}" ${i ? '' : 'checked'}><span>${l.name} ${l.length} m</span></label>`).join('');
$('ratingButtons').innerHTML = [1, 2, 3, 4, 5].map(n => `<button value="${n}">${n}</button>`).join('');

const sim = { speed: 1.3, factor: 1, noise: 4 };
let run = null, finished = Log.saved(), trail = [];
const message = text => { $('msg').textContent = text ?? ''; $('msg').hidden = !text; };

// ---- heart rate: the iPhone app calls window.onHeartRate for every sample from the watch ----
const heart = new HeartRate(), CAL = 'aan-person';
window.onHeartRate = (bpm, at) => { heart.add(bpm, at); showHeart(); };
let person = null; try { person = parsePerson(localStorage.getItem(CAL)); } catch { /* none stored */ }
function showHeart() {
  const s = heart.get(Date.now() / 1000), now = s ? `${Math.round(s.bpm)} bpm` : 'no data';
  $('sHr').textContent = now + (run && s && !run.workload ? ' (not used)' : '');
  $('calState').textContent = `${now}, ${person ? 'calibrated for ' + person.participant : 'no calibration'}`;
}
$('calSave').onclick = () => {
  try { person = parsePerson($('calText').value); localStorage.setItem(CAL, JSON.stringify(person)); $('calText').value = ''; message(); } catch (e) { message(e.message); }
  showHeart();
};
$('calClear').onclick = () => { person = null; localStorage.removeItem(CAL); showHeart(); };
setInterval(showHeart, 1000);

function syncUi() {
  const on = !!run;
  document.body.classList.toggle('on', on);
  form.querySelectorAll('input').forEach(i => i.disabled = on);
  $('go').textContent = on ? 'Stop' : 'Start';
  $('live').hidden = $('status').hidden = !on; $('simBox').hidden = value('mode') !== 'sim';
  $('headingBox').hidden = value('mode') !== 'walk';
  $('save').hidden = on || !finished;
  if (!on) $('cover').hidden = true;
}

async function start() {
  message(); $('go').disabled = true;
  const mode = value('mode'), leg = ROUTE.legs[value('leg')], beacon = new Beacon();
  const source = mode === 'sim' ? new SimWalker(leg, sim) : new PhoneSensors({ headingMode: value('headingMode') });
  try {
    // Both calls start inside the tap, otherwise iOS refuses sound or sensors.
    await Promise.all([beacon.start(), source.start()]);
  } catch (e) { beacon.stop(); source.stop(); message(e.message); $('go').disabled = false; return; }
  trail = [];
  run = { mode, leg, beacon, source, condition: value('condition'), nav: new Navigator(leg), filter: new LevelFilter(), movement: new MovementEstimator(),
    log: new Log({ participant: form.participant.value.trim(), mode, leg: leg.name, condition: value('condition') }), pending: null, last: performance.now(), t: 0, state: {}, quiet: false };
  // Another person's calibration would give wrong levels, so the codes must match.
  if (person?.participant === run.log.meta.participant) run.workload = new WorkloadEstimator(person, leg);
  else if (person) message(`The calibration belongs to ${person.participant}, so heart rate is only recorded.`);
  document.querySelector('input[name=level][value=auto]').checked = true; $('halt').textContent = 'Stop walking'; $('rating').hidden = $('noteBox').hidden = true;
  run.timer = setInterval(tick, 100);
  run.log.row(0, {}, 'start', navigator.userAgent);
  $('go').disabled = false; syncUi(); tick();
}

function stop(why) {
  if (!run) return;
  clearInterval(run.timer); run.source.stop(); run.beacon.stop();
  run.log.row(run.t, run.state, 'end', why); run.log.save();
  if (run.log.saveFailed) message('The log did not fit in browser storage. Save the CSV before closing this page.');
  finished = { name: run.log.name, csv: run.log.csv() }; run = null; syncUi(); draw();
}

function tick() {
  const now = performance.now(), dt = Math.min(0.5, (now - run.last) / 1000); run.last = now;
  const steps = run.mode === 'sim' ? Math.ceil(sim.factor / 2) : 1; // keep steps short when time runs fast
  for (let i = 0; i < steps && run; i++) { run.source.step(dt / steps); update(); }
  if (!run) return;
  if (run.beacon.playing === !!run.silent) soundChanged();
  show(); draw();
}

function soundChanged() { // the phone stopped the sound, or it came back
  run.silent = !run.beacon.playing; run.log.row(run.t, run.state, run.silent ? 'sound_lost' : 'sound_back');
  message(run.silent ? 'The phone stopped the sound. Tap anywhere to bring it back.' : '');
}

function update() {
  const r = run.source.reading;
  if (!r) { run.out = null; return; }
  run.t = r.t; run.reading = r;
  if (r.stale !== run.quiet) { run.quiet = r.stale; run.log.row(r.t, run.state, r.stale ? 'gps_lost' : 'gps_back', r.accuracy); }
  if (r.stale) { run.beacon.set(null); run.cue = null; return; }      // a wrong direction is worse than silence
  const out = run.nav.update(r.t, r.pos, r.heading, r.speed), choice = value('level');
  const beat = heart.get(Date.now() / 1000), byMovement = run.movement.update(r.t, r.speed, out);
  const byHeart = run.workload?.update(r.t, beat?.bpm ?? null, r.speed, out.along); // null without fresh heart rate: movement takes over
  const raw = choice === 'auto' ? byHeart?.level ?? byMovement : choice;
  // The experimenter's choice applies at once; the automatic one is held for the dwell time.
  const level = choice === 'auto' ? run.filter.update(r.t, raw) : (run.filter.level = raw);
  const cue = run.condition === 'adaptive' ? adaptiveCue(level, out) : staticCue(out);
  Object.assign(run, { out, level, cue });
  run.beacon.set(cue, out.angle);
  const f = (x, d) => x == null || x === Infinity ? '' : x.toFixed(d);
  run.state = { lat: f(r.pos[0], 6), lon: f(r.pos[1], 6), accuracy: f(r.accuracy, 1), speed: f(r.speed, 2), compass: f(r.compass, 0), course: f(r.course, 0), heading: f(r.heading, 0), heading_source: r.headingSource,
    target: out.index + (out.target.name ? ' ' + out.target.name : ''), distance: f(out.distance, 1), angle: f(out.angle, 0), off_course: +out.offCourse,
    turn_distance: f(out.turnDistance, 0), along: f(out.along, 1), off_path: f(out.offPath, 1),
    level, level_source: choice !== 'auto' ? 'manual' : byHeart ? 'heart_rate' : 'movement', strategy: cue.strategy, rate: cue.rate, gain_db: f(cue.gainDb, 1),
    hr: f(beat?.bpm, 0), hr_time: f(beat?.at, 1), z: f(byHeart?.z, 2) };
  if (run.lastStrategy !== cue.strategy) { run.log.row(r.t, run.state, 'cue', cue.strategy); run.lastStrategy = cue.strategy; }
  for (const p of out.reached) { run.log.row(r.t, run.state, 'reached', `${p.index} ${p.name ?? 'guide point'} (${p.how})`); if (p.name) askRating(p); }
  run.log.row(r.t, run.state);
  if (!trail.length || r.t - trail.at(-1).t > 1) trail.push({ t: r.t, pos: r.pos });
  if (out.finished) { const waiting = !!run.pending; stop('finished'); message(waiting ? 'Leg finished. Give the last rating, then save the log.' : 'Leg finished. Save the log.'); }
}

function askRating(point) {
  if (run.pending) run.log.row(run.t, run.state, 'rating_missed', run.pending.name);
  run.pending = point; $('ratingTitle').textContent = `${point.name}: mental effort since the last stop?`; $('rating').hidden = false;
  ratingTarget = { log: run.log, point, t: run.t, state: run.state };
}
let ratingTarget = null;
$('ratingButtons').onclick = e => {
  if (!e.target.value || !ratingTarget) return;
  const { log, point, state, t } = ratingTarget; ratingTarget = null; $('rating').hidden = true;
  log.row(run?.log === log ? run.t : t, state, 'rating', `${e.target.value} at ${point.name}`);
  if (run?.log === log) run.pending = null;
  else { finished = { name: log.name, csv: log.csv() }; log.save(); message('Leg finished. Save the log.'); }
};

form.onsubmit = e => { e.preventDefault(); run ? stop('stopped') : start(); };
form.onchange = () => { if (!run) { trail = []; syncUi(); draw(); } };
$('turn').onclick = () => { run.source.wrongTurn(); run.log.row(run.t, run.state, 'sim_wrong_turn'); };
$('halt').onclick = () => { const s = run.source; s.stopped = !s.stopped; $('halt').textContent = s.stopped ? 'Keep walking' : 'Stop walking'; };
for (const k of ['noise', 'factor']) $(k).oninput = e => { sim[k] = +e.target.value; $(k + 'Out').textContent = e.target.value; };
// Not prompt(): on the iPhone it freezes the page and cuts the sound.
$('mark').onclick = () => { noteAt = { t: run.t, state: run.state }; $('noteBox').hidden = !$('noteBox').hidden; };
let noteAt = null; // where the note was opened, not where typing ended
function saveNote(text) { if (text && run) run.log.row(noteAt.t, noteAt.state, 'note', text); $('noteText').value = ''; $('noteText').blur(); $('noteBox').hidden = true; }
$('noteBox').onsubmit = e => { e.preventDefault(); saveNote($('noteText').value.trim()); };
$('noteBox').onclick = e => { if (e.target.className === 'quick') saveNote(e.target.textContent); };
$('hide').onclick = () => { $('cover').hidden = false; };
$('cover').ondblclick = () => { $('cover').hidden = true; };
$('save').onclick = () => exportCsv(finished);
addEventListener('beforeunload', e => { if (run?.mode === 'walk') e.preventDefault(); });

function show() {
  const { out, cue, reading: r, source } = run;
  if (source.error) message(source.error);
  $('sGps').textContent = !r ? 'waiting…' : `±${Math.round(r.accuracy)} m`;
  if (!out) return;
  if (run.quiet) { $('sCue').textContent = 'paused (weak GPS)'; return; }
  $('sNext').textContent = out.target.name ?? 'bend';
  $('sDist').textContent = `${Math.round(out.distance)} m`;
  $('sAngle').textContent = out.angle == null ? 'unknown' : Math.abs(out.angle) < 8 ? 'ahead' : `${Math.round(Math.abs(out.angle))}° ${out.angle > 0 ? 'right' : 'left'}`;
  $('sLevel').textContent = run.level; $('sWhy').textContent = cue.why; $('sCue').textContent = `${cue.strategy} · ${cue.rate}/s`;
}

// ---- map (drawn from the stored route data; nothing is requested from a map server) ----
const canvas = $('map'), g = canvas.getContext('2d');
function draw() {
  const W = canvas.clientWidth, H = canvas.clientHeight, dpr = devicePixelRatio || 1;
  if (canvas.width !== Math.round(W * dpr) || canvas.height !== Math.round(H * dpr)) { canvas.width = Math.round(W * dpr); canvas.height = Math.round(H * dpr); }
  g.setTransform(dpr, 0, 0, dpr, 0, 0); g.clearRect(0, 0, W, H);
  const leg = run?.leg ?? ROUTE.legs[value('leg')], o = leg.path[0], m = leg.path.map(p => offset(o, p));
  const xs = m.map(p => p[0]), ys = m.map(p => p[1]), x0 = Math.min(...xs), x1 = Math.max(...xs), y0 = Math.min(...ys), y1 = Math.max(...ys);
  const pad = Math.min(60, W * 0.1), k = Math.min((W - 2 * pad) / (x1 - x0), (H - 2 * pad) / (y1 - y0));
  const xy = p => { const [e, n] = offset(o, p); return [W / 2 + (e - (x0 + x1) / 2) * k, H / 2 - (n - (y0 + y1) / 2) * k]; };
  const line = (pts, close) => { g.beginPath(); pts.forEach((p, i) => i ? g.lineTo(...xy(p)) : g.moveTo(...xy(p))); if (close) g.closePath(); };
  g.lineJoin = g.lineCap = 'round';
  const fill = (list, c) => { g.fillStyle = c; list.forEach(p => { line(p, true); g.fill(); }); };
  fill(ROUTE.bg.water, '#c5dcea'); fill(ROUTE.bg.pitches, '#cfe3cc'); fill(ROUTE.bg.buildings, '#d3d7df');
  g.strokeStyle = '#fff'; g.lineWidth = Math.max(3, 6 * k); ROUTE.bg.roads.forEach(p => { line(p); g.stroke(); });
  g.lineWidth = Math.max(1.5, 2 * k); ROUTE.bg.paths.forEach(p => { line(p); g.stroke(); });
  g.strokeStyle = '#2f6f8f'; g.lineWidth = 5; line(leg.path); g.stroke();
  if (trail.length) { g.strokeStyle = '#b4532a'; g.lineWidth = 2; line(trail.map(p => p.pos)); g.stroke(); }
  leg.targets.filter(t => !t.name).forEach(t => { g.fillStyle = '#fff'; g.strokeStyle = '#2f6f8f'; g.lineWidth = 2; g.beginPath(); g.arc(...xy(t.pos), 4, 0, 7); g.fill(); g.stroke(); });
  if (run?.out) {
    const [tx, ty] = xy(run.out.target.pos), [ux, uy] = xy(run.reading.pos);
    g.strokeStyle = '#b4532a'; g.lineWidth = 2; g.beginPath(); g.arc(tx, ty, Math.max(8, run.nav.cfg.captureRadius * k), 0, 7); g.stroke();
    g.setLineDash([4, 5]); g.beginPath(); g.moveTo(ux, uy); g.lineTo(tx, ty); g.stroke(); g.setLineDash([]);
  }
  g.font = '600 13px system-ui, sans-serif'; g.textBaseline = 'middle';
  const names = [{ pos: leg.path[0], name: 'Start: ' + ROUTE.waypoints.reduce((a, b) => Math.hypot(...offset(b.pos, leg.path[0])) < Math.hypot(...offset(a.pos, leg.path[0])) ? b : a).name }, ...leg.targets.filter(t => t.name)];
  const taken = [];
  names.forEach(t => {
    const [x, y] = xy(t.pos), w = g.measureText(t.name).width, right = x + 14 + w < W - 4, left = right ? x + 13 : x - 13 - w;
    let ty = y; while (taken.some(b => left < b.x + b.w && b.x < left + w && Math.abs(ty - b.y) < 16)) ty += 17; // labels must not overlap
    taken.push({ x: left, w, y: ty });
    g.fillStyle = '#1f2a44'; g.beginPath(); g.arc(x, y, 7, 0, 7); g.fill();
    g.textAlign = right ? 'left' : 'right'; g.lineWidth = 4; g.strokeStyle = 'rgba(238,240,244,.9)';
    g.strokeText(t.name, x + (right ? 13 : -13), ty); g.fillText(t.name, x + (right ? 13 : -13), ty);
  });
  if (run?.reading) {
    const [x, y] = xy(run.reading.pos), h = run.reading.heading;
    g.save(); g.translate(x, y); g.fillStyle = '#b4532a'; g.strokeStyle = '#fff'; g.lineWidth = 2;
    g.beginPath(); if (h == null) g.arc(0, 0, 8, 0, 7); else { g.rotate(h * Math.PI / 180); g.moveTo(0, -13); g.lineTo(9, 10); g.lineTo(0, 5); g.lineTo(-9, 10); g.closePath(); }
    g.fill(); g.stroke(); g.restore();
  }
}
new ResizeObserver(draw).observe(canvas);
syncUi(); showHeart(); draw();
if (finished) message('A log from an earlier walk is still stored on this device.');
window.app = { get run() { return run; }, get finished() { return finished; }, sim };

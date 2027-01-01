// Session log: one row per second plus one row per event, kept in localStorage so a crash loses nothing.
export const COLUMNS = ['time', 't', 'participant', 'mode', 'leg', 'condition', 'event', 'value', 'lat', 'lon', 'accuracy', 'speed', 'compass', 'course',
  'heading', 'heading_source', 'target', 'distance', 'angle', 'off_course', 'turn_distance', 'along', 'off_path',
  'level', 'level_source', 'strategy', 'rate', 'gain_db', 'hr', 'hr_time', 'z'];
const KEY = 'aan-session', csv = v => v == null ? '' : /[",\n]/.test(v = String(v)) ? `"${v.replaceAll('"', '""')}"` : v;

export class Log {
  constructor(meta) { this.meta = meta; this.rows = []; this.lastRow = -Infinity; this.lastSave = 0; this.saveFailed = false; }
  row(t, state, event = '', value = '') {
    if (!event && t - this.lastRow < 1) return;
    if (!event) this.lastRow = t;
    this.rows.push({ time: new Date().toISOString(), t: t.toFixed(2), ...this.meta, event, value, ...state });
    if (event || Date.now() - this.lastSave > 5000) this.save();
  }
  save() {
    this.lastSave = Date.now();
    try { localStorage.setItem(KEY, JSON.stringify({ name: this.name, csv: this.csv() })); } catch { this.saveFailed = true; }
  }
  get name() { const m = this.meta; return `${m.participant}_${m.leg}_${m.condition}_${m.mode}_${this.rows[0]?.time.slice(0, 19).replaceAll(':', '-')}.csv`; }
  csv() { return [COLUMNS.join(','), ...this.rows.map(r => COLUMNS.map(c => csv(r[c])).join(','))].join('\n') + '\n'; }
  static saved() { try { return JSON.parse(localStorage.getItem(KEY)); } catch { return null; } }
}

export async function exportCsv({ name, csv }) {
  const native = window.webkit?.messageHandlers?.saveCsv; // inside our iPhone app: Swift opens the share sheet
  if (native) { native.postMessage({ name, csv: '\ufeff' + csv }); return; }
  const file = new File(['\ufeff' + csv], name, { type: 'text/csv' });
  if (matchMedia('(pointer: coarse)').matches && navigator.canShare?.({ files: [file] })) { // iPhone: share sheet
    try { await navigator.share({ files: [file] }); return; } catch (e) { if (e.name === 'AbortError') return; }
  }
  const a = document.createElement('a'); a.href = URL.createObjectURL(file); a.download = name; a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 10000);
}

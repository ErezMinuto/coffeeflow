// ============================================================================
// roast_review — curve checks on one Artisan roast, for the Roasting page
// ============================================================================
//
// Ported from the roastery's own tool (ErezMinuto/roaster-vnc,
// roastervnc/review.py, `door.py review`), with the corrections found on real
// roasts there (2026-12-21):
//   * RoR is taken over 60 s, not 30 s. Artisan's BT on this roaster moves in
//     whole-degree steps, and a 30 s window turns one step back into a false
//     "crash" (all Kappi roasts: 5-7 C/min falls with 30 s, 1.3-3.2 with 60 s).
//   * RoR stops at DROP: after the drop BT falls fast (the beans are gone), and
//     a centred window that reaches past it reports a false crash at the end.
//     Near DROP RoR is left out until a full window fits: a window cut short
//     there sees only the last few whole-degree steps and reports a false flick.
//   * Alarm rows "From ON" are not checked: they fire while Artisan is only
//     monitoring, before START, so the roast file never holds them. A row's
//     condition is looked for from CHARGE on: in preheat a late slider change
//     does not touch the beans.
//   * A row is late only after 20 s: "From CHARGE" rows fire ~12 s after CHARGE.
//
// The curve (timex/temp1/temp2) is not stored (artisan.ts strips it), so this
// runs at upload, on the raw file. The result is structured, not prose: the
// page writes the Hebrew text. Comparing with earlier roasts of the same item
// happens on the page too, from the `computed` block every profile keeps.
//
// Suggestions only. Nothing here writes anything.

export const REVIEW_VERSION = 1;

// ── thresholds ──────────────────────────────────────────────────────────────
export const ROR_WINDOW_S = 60;
const CRASH_DROP = 5;          // C/min
const CRASH_SPAN_S = 60;
const CRASH_FROM_BEFORE_FC_S = 60;
const FLICK_RISE = 1.5;        // C/min
const FLICK_LAST_S = 120;
const STALL_ROR = 1;           // C/min
const STALL_FOR_S = 30;
const STALL_AFTER_TP_S = 60;
const SPIKE_C = 8;
// Artisan fires a "From CHARGE" row about 12 s after CHARGE on every roast here
// (it waits before it starts checking): that is normal, not late.
const LATE_ALARM_S = 20;
// The drying burner is read this long after CHARGE (after the CHARGE burner row).
const DRYING_BURNER_AT_S = 30;

const SLIDERS: Record<number, string> = { 0: 'air', 1: 'drum', 2: 'damper', 3: 'burner' };
const SLIDER_ACTIONS: Record<number, number> = { 3: 0, 4: 1, 5: 2, 6: 3 }; // alarm action -> slider
const FROM_NAMES: Record<number, string> = {
  [-1]: 'START', 0: 'CHARGE', 1: 'DRY', 2: 'FCs', 3: 'FCe', 4: 'SCs',
  5: 'SCe', 6: 'DROP', 7: 'COOL', 8: 'TP', 9: 'ON', 10: 'IF ALARM',
};
const FROM_ON = 9;

/** One burner change, as the page shows it. */
export interface BurnerCut {
  t: number;            // seconds from CHARGE
  bt: number | null;
  from: number;
  to: number;
  row: number | null;   // alarm row, or null = set by hand
}

export type Finding =
  | { kind: 'no_drop' }
  | { kind: 'no_fcs' }
  | { kind: 'charge_at_start' }
  | { kind: 'stall'; t: number; bt: number | null; secs: number; burner: number | null }
  | { kind: 'crash'; t: number; bt: number | null; from: number; to: number; secs: number;
      cut: BurnerCut | null; try_value: number | null }
  | { kind: 'flick'; rise: number; low: number; low_t: number; high: number; high_t: number;
      burner: number | null }
  | { kind: 'spike'; t: number; delta: number }
  | ({ kind: 'alarm_never' } & AlarmRow)
  | ({ kind: 'alarm_late'; late_s: number } & AlarmRow);

/** The alarm row a finding is about. */
export interface AlarmRow {
  row: number; slider: string; value: string;
  source: 'ET' | 'BT'; temp: number; from: string; met_t: number;
}

export interface Review {
  v: number;
  ror_window_s: number;
  ror_fc: number | null;          // RoR at FCs, C/min
  drying_burner: number | null;   // burner in force just after CHARGE
  findings: Finding[];
}

// ── reading ─────────────────────────────────────────────────────────────────

const num = (v: unknown): number | null => {
  const n = typeof v === 'number' ? v : Number(v);
  return Number.isFinite(n) ? n : null;
};

function toC(v: unknown, mode: string): number | null {
  const n = num(v);
  if (n === null || n === -1) return null;
  return mode === 'F' ? (n - 32) * 5 / 9 : n;
}

interface Ev { idx: number; t: number; slider: string; value: number; row: number | null }

interface Roast {
  t: number[]; et: (number | null)[]; bt: (number | null)[]; ror: (number | null)[];
  ti: number[]; charge: number; drop: number; fcs: number; tp: number;
  events: Ev[];
  alarms: { row: number; on: boolean; when: number; src: number; cond: number;
            temp: number; action: number; text: string; offset: number }[];
}

const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);

function readRoast(body: Record<string, unknown>): Roast | null {
  const timex = arr(body.timex).map(num);
  const n = timex.length;
  if (n < 10 || timex.some(x => x === null)) return null;
  const mode = body.mode === 'F' ? 'F' : 'C';
  const et = arr(body.temp1).slice(0, n).map(v => toC(v, mode));
  const bt = arr(body.temp2).slice(0, n).map(v => toC(v, mode));
  if (bt.length < n) return null;
  while (et.length < n) et.push(null);
  const ti = [...arr(body.timeindex).map(v => num(v) ?? 0), 0, 0, 0, 0, 0, 0, 0, 0].slice(0, 8);
  const inRange = (i: number, lo: number) => (i >= lo && i < n ? i : 0);
  const charge = inRange(ti[0], 0);
  const drop = inRange(ti[6], 1);
  const fcs = inRange(ti[2], 1);
  const t0 = timex[charge] as number;
  const t = timex.map(x => (x as number) - t0);

  const computed = (body.computed && typeof body.computed === 'object') ? body.computed as Record<string, unknown> : {};
  const tpIdx = num(computed.TP_idx);
  let tp: number;
  if (tpIdx !== null && Number.isInteger(tpIdx) && tpIdx >= charge && tpIdx < n) tp = tpIdx;
  else {
    const end = drop || n;
    let best = -1;
    for (let i = charge; i < end; i++) {
      if (bt[i] === null || t[i] > 240) continue;
      if (best < 0 || (bt[i] as number) < (bt[best] as number)) best = i;
    }
    tp = best < 0 ? charge : best;
  }

  const events: Ev[] = [];
  const se = arr(body.specialevents), st = arr(body.specialeventstype),
        sv = arr(body.specialeventsvalue), ss = arr(body.specialeventsStrings);
  for (let k = 0; k < se.length; k++) {
    const idx = num(se[k]), typ = num(st[k]), val = num(sv[k]);
    if (idx === null || typ === null || val === null || idx < 0 || idx >= n || !(typ in SLIDERS)) continue;
    const m = /^A(\d+)\b/.exec(String(ss[k] ?? ''));
    events.push({ idx, t: t[idx], slider: SLIDERS[typ], value: Math.round((val - 1) * 10),
                  row: m ? Number(m[1]) : null });
  }
  events.sort((a, b) => a.idx - b.idx);

  const alarms: Roast['alarms'] = [];
  const keys = ['alarmflag', 'alarmtime', 'alarmsource', 'alarmcond', 'alarmtemperature',
                'alarmaction', 'alarmstrings', 'alarmoffset'];
  if (keys.every(k => Array.isArray(body[k]))) {
    const cols = keys.map(k => body[k] as unknown[]);
    const rows = Math.min(...cols.map(c => c.length));
    for (let i = 0; i < rows; i++) {
      alarms.push({
        row: i + 1, on: Boolean(cols[0][i]), when: num(cols[1][i]) ?? -99, src: num(cols[2][i]) ?? -1,
        cond: num(cols[3][i]) ?? -1, temp: num(cols[4][i]) ?? 0, action: num(cols[5][i]) ?? -1,
        text: String(cols[6][i] ?? ''), offset: num(cols[7][i]) ?? 0,
      });
    }
  }

  // RoR only up to DROP, and only where its whole window fits before DROP.
  const ror = rorSeries(t, bt);
  if (drop) for (let i = 0; i < n; i++) if (t[i] + ROR_WINDOW_S / 2 > t[drop]) ror[i] = null;
  return { t, et, bt, ror, ti, charge, drop, fcs, tp, events, alarms };
}

/** RoR in C/min: least-squares slope of BT over a centred window. */
export function rorSeries(t: number[], bt: (number | null)[], win = ROR_WINDOW_S): (number | null)[] {
  const n = t.length;
  const out: (number | null)[] = new Array(n).fill(null);
  let lo = 0, hi = 0;
  for (let i = 0; i < n; i++) {
    while (lo < n && t[lo] < t[i] - win / 2) lo++;
    while (hi < n && t[hi] <= t[i] + win / 2) hi++;
    let cnt = 0, sx = 0, sy = 0;
    for (let j = lo; j < hi; j++) if (bt[j] !== null) { cnt++; sx += t[j]; sy += bt[j] as number; }
    if (cnt < 3) continue;
    const mx = sx / cnt, my = sy / cnt;
    let num_ = 0, den = 0;
    for (let j = lo; j < hi; j++) {
      if (bt[j] === null) continue;
      num_ += (t[j] - mx) * ((bt[j] as number) - my);
      den += (t[j] - mx) ** 2;
    }
    if (den) out[i] = 60 * num_ / den;
  }
  return out;
}

// ── checks ──────────────────────────────────────────────────────────────────

const r1 = (v: number) => Math.round(v * 10) / 10;
const r0 = (v: number | null) => (v === null ? null : Math.round(v));

function sliderValue(r: Roast, slider: string, beforeIdx: number): number | null {
  let v: number | null = null;
  for (const e of r.events) {
    if (e.idx >= beforeIdx) break;
    if (e.slider === slider) v = e.value;
  }
  return v;
}

function firstAfter(r: Roast, secs: number): number {
  for (let i = r.charge; i < r.t.length; i++) if (r.t[i] >= secs) return i;
  return r.t.length - 1;
}

function burnerCuts(r: Roast, from: number, to: number): BurnerCut[] {
  const out: BurnerCut[] = [];
  let prev: number | null = null;
  for (const e of r.events) {
    if (e.slider !== 'burner') continue;
    if (e.t >= from && e.t <= to && prev !== null && e.value < prev) {
      out.push({ t: e.t, bt: r0(r.bt[e.idx]), from: prev, to: e.value, row: e.row });
    }
    prev = e.value;
  }
  return out;
}

function curveFaults(r: Roast): Finding[] {
  const out: Finding[] = [];
  const { t, ror: R } = r;
  const end = r.drop || t.length - 1;
  if (!r.drop) out.push({ kind: 'no_drop' });
  if (r.charge === 0 && r.ti[0] === 0) out.push({ kind: 'charge_at_start' });

  // stall: RoR under 1 C/min for 30 s, from TP + 60 s
  let start: number | null = null;
  for (let i = r.tp; i < end; i++) {
    if (t[i] < t[r.tp] + STALL_AFTER_TP_S || R[i] === null) continue;
    if ((R[i] as number) < STALL_ROR) {
      if (start === null) start = i;
      if (t[i] - t[start] >= STALL_FOR_S) {
        out.push({ kind: 'stall', t: t[start], bt: r0(r.bt[start]), secs: Math.round(t[i] - t[start]),
                   burner: sliderValue(r, 'burner', start + 1) });
        break;
      }
    } else start = null;
  }

  // crash: RoR falls >= 5 C/min within 60 s, from 60 s before FCs to DROP
  if (r.fcs) {
    let first = r.fcs;
    for (let i = 0; i < t.length; i++) if (t[i] >= t[r.fcs] - CRASH_FROM_BEFORE_FC_S) { first = i; break; }
    first = Math.max(r.tp, first);
    for (let i = first; i < end; i++) {
      let j = -1;
      for (let k = i; k <= end; k++) if (t[k] - t[i] >= CRASH_SPAN_S) { j = k; break; }
      if (j < 0 || R[i] === null || R[j] === null) continue;
      if ((R[i] as number) - (R[j] as number) >= CRASH_DROP) {
        const cuts = burnerCuts(r, t[i] - 150, t[j]);
        let cut: BurnerCut | null = null, tryValue: number | null = null;
        if (cuts.length) {
          cut = cuts.reduce((a, b) => (b.from - b.to > a.from - a.to ? b : a));
          let mid = 5 * Math.round((cut.from + cut.to) / 10);
          if (mid === cut.from || mid === cut.to) mid = Math.floor((cut.from + cut.to) / 2);
          tryValue = mid;
        }
        out.push({ kind: 'crash', t: t[i], bt: r0(r.bt[i]), from: r1(R[i] as number), to: r1(R[j] as number),
                   secs: Math.round(t[j] - t[i]), cut, try_value: tryValue });
        break;
      }
    }
  } else out.push({ kind: 'no_fcs' });

  // flick: RoR rises >= 1.5 C/min in the last 120 s, after its low there
  if (r.drop) {
    const last: number[] = [];
    for (let i = r.fcs || r.tp; i <= end; i++) if (t[end] - t[i] <= FLICK_LAST_S && R[i] !== null) last.push(i);
    if (last.length) {
      const low = last.reduce((a, b) => ((R[b] as number) < (R[a] as number) ? b : a));
      const after = last.filter(i => i > low);
      if (after.length) {
        const high = after.reduce((a, b) => ((R[b] as number) > (R[a] as number) ? b : a));
        const rise = (R[high] as number) - (R[low] as number);
        if (rise >= FLICK_RISE) {
          out.push({ kind: 'flick', rise: r1(rise), low: r1(R[low] as number), low_t: t[low],
                     high: r1(R[high] as number), high_t: t[high], burner: sliderValue(r, 'burner', low + 1) });
        }
      }
    }
  }

  // spike: BT moves more than 8 C between two samples after TP
  for (let i = Math.max(r.tp, 1); i <= end; i++) {
    const a = r.bt[i - 1], b = r.bt[i];
    if (a !== null && b !== null && Math.abs(b - a) > SPIKE_C) {
      out.push({ kind: 'spike', t: t[i], delta: r1(b - a) });
      break;
    }
  }
  return out;
}

function fromIndex(r: Roast, when: number): number | null {
  if (when === -1) return 0;
  if (when === 0) return r.charge;
  if (when === 8) return r.tp;
  if (when >= 1 && when <= 7) return r.ti[when] || null;
  return null;
}

/** Slider alarms whose condition was met in the roast but that fired late or never. */
function alarmFaults(r: Roast): Finding[] {
  const out: Finding[] = [];
  const fired = new Map<number, Ev>();
  for (const e of r.events) if (e.row && !fired.has(e.row)) fired.set(e.row, e);
  const end = r.drop || r.t.length - 1;
  for (const a of r.alarms) {
    if (!a.on || !(a.action in SLIDER_ACTIONS) || a.offset || a.cond !== 1) continue;
    if (a.src !== 0 && a.src !== 1) continue;
    if (a.when === FROM_ON) continue;   // fires before START: never in the file
    const start = fromIndex(r, a.when);
    if (start === null) continue;
    const series = a.src === 0 ? r.et : r.bt;
    let met = -1;
    for (let i = Math.max(start, r.charge); i <= end; i++) if (series[i] !== null && (series[i] as number) > a.temp) { met = i; break; }
    if (met < 0) continue;
    const base = {
      row: a.row, slider: SLIDERS[SLIDER_ACTIONS[a.action]], value: a.text,
      source: (a.src === 0 ? 'ET' : 'BT') as 'ET' | 'BT', temp: a.temp,
      from: FROM_NAMES[a.when] ?? String(a.when), met_t: r.t[met],
    };
    const e = fired.get(a.row);
    if (!e) out.push({ kind: 'alarm_never', ...base });
    else if (e.t - r.t[met] > LATE_ALARM_S) out.push({ kind: 'alarm_late', ...base, late_s: Math.round(e.t - r.t[met]) });
  }
  return out;
}

/**
 * Review one roast from the raw Artisan body (readArtisanFile's result).
 * Returns null when the file carries no usable curve.
 */
export function reviewRoast(raw: unknown): Review | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const r = readRoast(raw as Record<string, unknown>);
  if (!r) return null;
  const rorFc = r.fcs ? r.ror[r.fcs] : null;
  return {
    v: REVIEW_VERSION,
    ror_window_s: ROR_WINDOW_S,
    ror_fc: rorFc === null ? null : r1(rorFc),
    drying_burner: sliderValue(r, 'burner', firstAfter(r, DRYING_BURNER_AT_S) + 1),
    findings: [...curveFaults(r), ...alarmFaults(r)],
  };
}

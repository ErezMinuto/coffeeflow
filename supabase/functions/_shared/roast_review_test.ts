// Behaviour tests for roast_review.ts.
//
//   deno run supabase/functions/_shared/roast_review_test.ts
//
// Synthetic roasts, built from a RoR curve, so each fault is placed exactly.
// The two regressions that matter most come from real roasts at the roastery
// (2026-12-21): a BT that moves in whole-degree steps must not read as a RoR
// crash, and the fast fall after DROP must not either.
import { reviewRoast, rorSeries, type Finding } from './roast_review.ts';

let failures = 0;
function check(name: string, cond: boolean, detail = '') {
  console.log(`${cond ? '✅' : '❌'} ${name}${cond ? '' : ' — ' + detail}`);
  if (!cond) failures++;
}

const STEP = 4;          // seconds per sample, as Artisan records here
const CHARGE = 5;        // preheat samples before CHARGE
const DROP_S = 960;      // 16:00
const FCS_S = 780;       // 13:00
const TP_S = 80;

/** RoR in C/min at s seconds after CHARGE, after the turning point. */
type RorFn = (s: number) => number;
const easing: RorFn = s => 15 - 10 * (s - TP_S) / (DROP_S - TP_S);

interface Opts {
  ror?: RorFn;
  round?: boolean;                     // whole-degree BT
  spikeAt?: number;                    // seconds: one sample +12 C
  fcs?: boolean; drop?: boolean;
  mode?: 'C' | 'F';
  events?: { s: number; type: number; value: number; text: string }[];
  alarms?: { when: number; src: number; temp: number; action: number; text: string; on?: number; offset?: number }[];
}

function roast(o: Opts = {}) {
  const ror = o.ror ?? easing;
  const n = CHARGE + DROP_S / STEP + 1 + 15;
  const timex: number[] = [], bt: number[] = [];
  let v = 68;
  for (let i = 0; i < n; i++) {
    const s = (i - CHARGE) * STEP;
    timex.push(i * STEP);
    let b: number;
    if (s < 0) b = 175;
    else if (s <= TP_S) b = 180 - (180 - 68) * s / TP_S;
    else if (s <= DROP_S) { v += ror(s) * STEP / 60; b = v; }
    else b = v - (s - DROP_S) * 0.8;              // the empty drum after DROP
    if (o.spikeAt !== undefined && s === o.spikeAt) b += 12;
    bt.push(o.round ? Math.floor(b) : b);
  }
  const idx = (s: number) => CHARGE + s / STEP;
  const toF = (c: number) => c * 9 / 5 + 32;
  const ev = o.events ?? [];
  const al = o.alarms ?? [];
  return {
    mode: o.mode ?? 'C',
    timex,
    temp1: timex.map(() => (o.mode === 'F' ? toF(200) : 200)),
    temp2: o.mode === 'F' ? bt.map(toF) : bt,
    timeindex: [CHARGE, idx(480), o.fcs === false ? 0 : idx(FCS_S), 0, 0, 0, o.drop === false ? 0 : idx(DROP_S), 0],
    computed: { TP_idx: idx(TP_S) },
    specialevents: ev.map(e => idx(e.s)),
    specialeventstype: ev.map(e => e.type),
    specialeventsvalue: ev.map(e => e.value / 10 + 1),
    specialeventsStrings: ev.map(e => e.text),
    alarmflag: al.map(a => a.on ?? 1),
    alarmtime: al.map(a => a.when),
    alarmsource: al.map(a => a.src),
    alarmcond: al.map(() => 1),
    alarmtemperature: al.map(a => a.temp),
    alarmaction: al.map(a => a.action),
    alarmstrings: al.map(a => a.text),
    alarmoffset: al.map(a => a.offset ?? 0),
  };
}

const kinds = (f: Finding[]) => f.map(x => x.kind).join(',');
const find = <K extends Finding['kind']>(f: Finding[], k: K) =>
  f.find(x => x.kind === k) as Extract<Finding, { kind: K }> | undefined;

// ── a good roast ────────────────────────────────────────────────────────────
{
  const r = reviewRoast(roast())!;
  check('a smooth roast has no findings', r.findings.length === 0, kinds(r.findings));
  check('RoR at FC is read off the curve', r.ror_fc !== null && Math.abs(r.ror_fc - easing(FCS_S)) < 0.3, String(r.ror_fc));
  check('the review says its RoR window', r.ror_window_s === 60);
}

// ── regressions from real roasts ────────────────────────────────────────────
{
  const r = reviewRoast(roast({ round: true }))!;
  check('whole-degree BT steps are not a crash or a flick', r.findings.length === 0, kinds(r.findings));
  // The same curve with a 30 s window is what used to report the false crash:
  // check the 60 s window really is calmer on it.
  const raw = roast({ round: true });
  const t = raw.timex.map(x => x - raw.timex[CHARGE]);
  const spread = (w: number) => {
    const R = rorSeries(t, raw.temp2, w).slice(CHARGE + 30, CHARGE + 230).filter((x): x is number => x !== null);
    return Math.max(...R) - Math.min(...R);
  };
  check('a 60 s RoR window is steadier than 30 s on stepped BT', spread(60) < spread(30), `${spread(60)} vs ${spread(30)}`);
  check('the fall after DROP is not read as a crash', !find(reviewRoast(roast())!.findings, 'crash'));
}

// ── faults ──────────────────────────────────────────────────────────────────
{
  // RoR falls from ~7 to ~0 within a minute just after FC, after a burner cut.
  const crashRor: RorFn = s => (s < FCS_S + 20 ? easing(s) : s < FCS_S + 80 ? easing(s) - 7 * (s - FCS_S - 20) / 60 : 0.5);
  const r = reviewRoast(roast({
    ror: crashRor,
    events: [
      { s: 12, type: 3, value: 70, text: 'A5 (S3)' },              // the CHARGE row
      { s: 500, type: 3, value: 35, text: 'A9 (S3)' },             // long before the crash
      { s: FCS_S - 40, type: 3, value: 30, text: 'A10 (S3)' },
      { s: FCS_S, type: 3, value: 10, text: 'A11 (S3)' },
    ],
  }))!;
  const c = find(r.findings, 'crash');
  check('a RoR crash after FC is found', !!c, kinds(r.findings));
  check('the crash names the biggest burner cut before it', c?.cut?.from === 30 && c?.cut?.to === 10 && c?.cut?.row === 11,
    JSON.stringify(c?.cut));
  check('the crash suggests a halfway step', c?.try_value === 20, String(c?.try_value));
  check('the drying burner is the one after CHARGE', r.drying_burner === 70, String(r.drying_burner));
}
{
  // BT flat for a minute in the middle of the roast.
  const r = reviewRoast(roast({ ror: s => (s > 400 && s < 480 ? 0 : easing(s)) }))!;
  const st = find(r.findings, 'stall');
  check('a stall is found', !!st && st.secs >= 30, kinds(r.findings));
}
{
  // RoR dips, then climbs back up in the last two minutes.
  const r = reviewRoast(roast({ ror: s => (s < DROP_S - 150 ? easing(s) : s < DROP_S - 100 ? 3 : 7) }))!;
  const f = find(r.findings, 'flick');
  check('a flick before the drop is found', !!f && f.rise >= 1.5, kinds(r.findings));
}
{
  const r = reviewRoast(roast({ spikeAt: 600 }))!;
  check('a one-sample BT jump is a spike', !!find(r.findings, 'spike'), kinds(r.findings));
}
{
  check('no FCs mark is reported', !!find(reviewRoast(roast({ fcs: false }))!.findings, 'no_fcs'));
  check('no DROP mark is reported', !!find(reviewRoast(roast({ drop: false }))!.findings, 'no_drop'));
}

// ── alarms ──────────────────────────────────────────────────────────────────
{
  const r = reviewRoast(roast({
    alarms: [
      { when: 9, src: 1, temp: 10, action: 6, text: '40' },     // row 1: From ON, preheat
      { when: 0, src: 1, temp: 10, action: 6, text: '70' },     // row 2: From CHARGE, fires at 12 s
      { when: 8, src: 1, temp: 150, action: 6, text: '45' },    // row 3: never fires
      { when: 8, src: 1, temp: 170, action: 3, text: '40' },    // row 4: fires 40 s late
      { when: 8, src: 1, temp: 175, action: 6, text: '30', on: 0 }, // row 5: switched off
    ],
    events: [
      { s: 12, type: 3, value: 70, text: 'A2 (S3)' },
    ],
  }))!;
  const raw = roast();
  const t = raw.timex.map(x => x - raw.timex[CHARGE]);
  const met170 = t[raw.temp2.findIndex((b, i) => i > CHARGE + TP_S / STEP && b > 170)];
  const r2 = reviewRoast(roast({
    alarms: [{ when: 8, src: 1, temp: 170, action: 3, text: '40' }],
    events: [{ s: Math.ceil((met170 + 40) / STEP) * STEP, type: 0, value: 40, text: 'A1 (S0)' }],
  }))!;

  const rows = (k: string) => r.findings.filter(f => f.kind === k).map(f => (f as { row: number }).row);
  check('a From ON row is not reported (it fires before START)', !rows('alarm_never').includes(1), JSON.stringify(r.findings));
  check('a From CHARGE row firing 12 s after CHARGE is not late', !rows('alarm_late').includes(2), JSON.stringify(r.findings));
  check('a row whose condition was met but never fired is reported', rows('alarm_never').includes(3), JSON.stringify(r.findings));
  check('a switched-off row is not reported', !rows('alarm_never').includes(5));
  const late = find(r2.findings, 'alarm_late');
  check('a row that fired 40 s after its condition is late', !!late && (late.late_s ?? 0) >= 38, JSON.stringify(r2.findings));
}

// ── files the review cannot use ─────────────────────────────────────────────
{
  check('no curve gives no review', reviewRoast({ timex: [0, 1], temp2: [1, 2] }) === null);
  check('a non-object gives no review', reviewRoast(null) === null && reviewRoast([1, 2]) === null);
  const f = reviewRoast(roast({ mode: 'F' }))!;
  check('a °F roast reads the same as °C', f.findings.length === 0 && Math.abs((f.ror_fc ?? 0) - easing(FCS_S)) < 0.3,
    `${kinds(f.findings)} ${f.ror_fc}`);
}

console.log(failures === 0 ? '\nall good' : `\n${failures} failing`);
Deno.exit(failures === 0 ? 0 : 1);

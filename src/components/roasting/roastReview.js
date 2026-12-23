// Roast review for the Roasting page: what the review button shows.
//
// Two parts:
//   * curve findings, made at upload by artisan-import
//     (supabase/functions/_shared/roast_review.ts) and stored in
//     artisan_profiles.review: RoR crash / flick / stall, BT spikes, missing
//     marks, slider alarms that fired late or never;
//   * a comparison with the last roasts of the same item (same roast profile,
//     or same origin), made here from the `computed` block every uploaded
//     profile keeps, so it works for roasts uploaded before the review existed.
//
// Color: the roast's color_reading against its item's target_color (lower =
// darker), with a drop-temperature suggestion sized from the item's own history.
//
// Ported from the roastery's own tool (ErezMinuto/roaster-vnc,
// roastervnc/review.py). Suggestions only: nothing here writes anything.

export const BASELINE_COUNT = 10;

// A value further than this from the median of the earlier roasts is shown.
export const TOLERANCE = {
  charge_et: 3, tp_bt: 5, dry_time: 45, dry_pct: 4, fc_time: 60, fc_bt: 2,
  dev_time: 30, dev_pct: 3, drop_bt: 2, total_time: 60,
};

const LABELS = {
  charge_et:  ['טמפ\' הטענה (ET)', 'C'],
  tp_bt:      ['BT בנקודת המפנה', 'C'],
  dry_time:   ['זמן ייבוש', 't'],
  dry_pct:    ['ייבוש מתוך הקלייה', '%'],
  fc_time:    ['זמן הפיצוח הראשון', 't'],
  fc_bt:      ['BT בפיצוח הראשון', 'C'],
  dev_time:   ['זמן פיתוח', 't'],
  dev_pct:    ['פיתוח מתוך הקלייה', '%'],
  drop_bt:    ['BT בסיום', 'C'],
  total_time: ['זמן קלייה', 't'],
};

// Color: within this many points of the target is on target.
export const COLOR_TOL = 1.5;
// Points of color per degree of drop BT when the item's history cannot say
// (Dark/Cerrado, November: 204-205 gave ~64, 207-208 gave ~61).
export const DEFAULT_COLOR_PER_C = 2;
// The history's estimate is used only within these bounds (a darker roast at a
// higher drop: the slope is negative).
const SLOPE_MIN = -6, SLOPE_MAX = -0.5;
const COLOR_HISTORY = 20;
// Change the drop by at most this much per roast, then read the next color.
const MAX_STEP_C = 2;

const SLIDER_HE = { burner: 'מבער', air: 'אוויר', drum: 'תוף', damper: 'מדף' };

// ── formatting ──────────────────────────────────────────────────────────────

/** Seconds as m:ss ("-0:12" before CHARGE). */
export function mmss(sec) {
  if (sec == null || !Number.isFinite(Number(sec))) return '—';
  const s = Math.round(Math.abs(Number(sec)));
  return `${Number(sec) < 0 ? '-' : ''}${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

// Inside a sentence a missing value reads as words, not as the table's empty-cell
// dash (mmss's '—' is only for the drawer's grid cells, like the rest of the page).
const UNKNOWN = 'לא ידוע';
const deg = (v, digits = 0) => (v == null ? UNKNOWN : `${Number(v).toFixed(digits)}°`);
const rate = (v) => (v == null ? UNKNOWN : `${Number(v).toFixed(1)}°/דק'`);
const at = (sec) => (sec == null || !Number.isFinite(Number(sec)) ? UNKNOWN : mmss(sec));

function fmt(key, v) {
  const unit = LABELS[key][1];
  if (unit === 't') return at(v);
  if (unit === '%') return `${Number(v).toFixed(0)}%`;
  return deg(v, 1);
}

// ── metrics from `computed` ─────────────────────────────────────────────────

const pos = (v) => {
  const n = Number(v);
  return v != null && Number.isFinite(n) && n > 0 ? n : null;
};

/**
 * The numbers compared across roasts, from Artisan's `computed` block (times
 * in seconds from CHARGE). Missing or unmarked values are null.
 */
export function metricsOf(computed) {
  const c = computed || {};
  const total = pos(c.DROP_time) ?? pos(c.totaltime);
  const dry = pos(c.DRY_time);
  const fc = pos(c.FCs_time);
  const dev = total != null && fc != null && total > fc ? total - fc : null;
  return {
    charge_et: pos(c.CHARGE_ET),
    tp_time: pos(c.TP_time),
    tp_bt: pos(c.TP_BT),
    dry_time: dry,
    dry_pct: dry != null && total ? (100 * dry) / total : null,
    fc_time: fc,
    fc_bt: pos(c.FCs_BT),
    dev_time: dev,
    dev_pct: dev != null && total ? (100 * dev) / total : null,
    drop_bt: pos(c.DROP_BT),
    total_time: total,
  };
}

/** Total roast time in seconds (CHARGE to DROP), or null. */
export function totalTimeOf(profile) {
  if (!profile) return null;
  return metricsOf(profile.computed).total_time ?? pos(profile.total_time_sec);
}

// ── the comparison ──────────────────────────────────────────────────────────

/** Roasts of the same item: same roast profile, or (simple roasts) the same origin. */
export function itemKey(roast) {
  if (!roast) return null;
  if (roast.roast_profile_id) return `p:${roast.roast_profile_id}`;
  if (roast.origin_id) return `o:${roast.origin_id}`;
  return null;
}

const whenOf = (roast, profile) => {
  const t = Date.parse(profile?.roasted_at || roast?.date || '');
  return Number.isFinite(t) ? t : null;
};

/**
 * Metrics of the last `count` roasts of the same item made before this one,
 * that have an Artisan profile with DROP marked.
 */
export function baselineFor(roast, roasts, profileFor, count = BASELINE_COUNT) {
  const key = itemKey(roast);
  const at = whenOf(roast, profileFor(roast.id));
  if (!key || at == null) return [];
  const earlier = [];
  for (const r of roasts || []) {
    if (r.id === roast.id || itemKey(r) !== key) continue;
    const p = profileFor(r.id);
    if (!p) continue;
    const t = whenOf(r, p);
    const m = metricsOf(p.computed);
    if (t == null || t >= at || m.total_time == null) continue;
    earlier.push({ t, m });
  }
  earlier.sort((a, b) => a.t - b.t);
  return earlier.slice(-count).map(e => e.m);
}

function median(values) {
  const s = [...values].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
}

/** [{key, value, median, n}] for the numbers outside tolerance (needs 3+ earlier roasts). */
export function compareWithBaseline(m, base) {
  const out = [];
  for (const [key, tol] of Object.entries(TOLERANCE)) {
    const vals = base.map(b => b[key]).filter(v => v != null);
    if (vals.length < 3 || m[key] == null) continue;
    const med = median(vals);
    if (Math.abs(m[key] - med) > tol) out.push({ key, value: m[key], median: med, n: vals.length });
  }
  return out;
}

// ── color ───────────────────────────────────────────────────────────────────

const num = (v) => {
  const n = Number(v);
  return v != null && v !== '' && Number.isFinite(n) ? n : null;
};

/**
 * How color moves with drop BT for this item: least-squares slope (points per
 * °C) over the earlier roasts that have both. Null when there are fewer than
 * 5 or the slope is steeper than believable; {flat: true} when drop BT has
 * barely moved this item's color (or moved it the wrong way).
 */
export function colorSlope(roast, roasts, profileFor) {
  const key = itemKey(roast);
  const at = whenOf(roast, profileFor(roast.id));
  if (!key || at == null) return null;
  const pts = [];
  for (const r of roasts || []) {
    if (r.id === roast.id || itemKey(r) !== key) continue;
    const p = profileFor(r.id);
    const t = whenOf(r, p);
    const c = num(r.color_reading);
    const bt = pos(p?.computed?.DROP_BT) ?? pos(r.drop_bt);
    if (t == null || t >= at || c == null || bt == null) continue;
    pts.push({ t, x: bt, y: c });
  }
  pts.sort((a, b) => a.t - b.t);
  const use = pts.slice(-COLOR_HISTORY);
  if (use.length < 5) return null;
  const mx = use.reduce((a, p) => a + p.x, 0) / use.length;
  const my = use.reduce((a, p) => a + p.y, 0) / use.length;
  let sxy = 0, sxx = 0;
  for (const p of use) { sxy += (p.x - mx) * (p.y - my); sxx += (p.x - mx) ** 2; }
  if (!sxx) return null;
  const slope = sxy / sxx;
  if (slope > SLOPE_MAX) return { slope, n: use.length, flat: true };
  return slope >= SLOPE_MIN ? { slope, n: use.length, flat: false } : null;
}

/**
 * The color remark, or null when the roast has no color reading.
 *   target  the item's target_color (null = not set)
 */
export function colorRemark(roast, m, target, slopeInfo) {
  const color = num(roast?.color_reading);
  if (color == null) return null;
  const tgt = num(target);
  if (tgt == null) {
    return { kind: 'color', severity: 'info', text: `הצבע ${color}. לא הוגדר יעד צבע לפריט הזה.`,
             suggest: 'להגדיר יעד צבע למטה, כדי שהסקירה תשווה אליו.' };
  }
  const diff = color - tgt;
  if (Math.abs(diff) <= COLOR_TOL) {
    return { kind: 'color', severity: 'ok', text: `הצבע ${color}, היעד ${tgt}: ביעד.`, suggest: null };
  }
  const darker = diff < 0;   // lower number = darker
  const text = `הצבע ${color}, היעד ${tgt}: ${darker ? 'כהה' : 'בהיר'} מהיעד ב-${Math.abs(diff).toFixed(1)}.`;
  const fit = slopeInfo && !slopeInfo.flat ? slopeInfo : null;
  const perC = fit ? fit.slope : -DEFAULT_COLOR_PER_C;
  let step = Math.round(((tgt - color) / perC) * 2) / 2;   // °C of drop BT
  step = Math.max(-MAX_STEP_C, Math.min(MAX_STEP_C, step));
  const basis = fit
    ? `לפי ${fit.n} קליות קודמות, כל מעלה בסיום משנה את הצבע בכ-${Math.abs(fit.slope).toFixed(1)}`
    : `הערכה: כ-${DEFAULT_COLOR_PER_C} נקודות צבע לכל מעלה בסיום`;
  let suggest;
  if (!step) {
    suggest = 'הפער קטן מחצי מעלה בסיום: לבדוק קודם את זמן הפיתוח ואת הקירור.';
  } else {
    const dir = step < 0 ? 'נמוך' : 'גבוה';
    const to = m?.drop_bt != null ? ` (BT ${(m.drop_bt + step).toFixed(1)} במקום ${m.drop_bt.toFixed(1)})` : '';
    suggest = `לסיים בערך ${Math.abs(step)} מעלות ${dir} יותר${to}, ולבדוק את הצבע בקלייה הבאה (לכל היותר ${MAX_STEP_C} מעלות בכל פעם). ${basis}.`;
  }
  if (slopeInfo?.flat) {
    suggest += ` לתשומת לב: ב-${slopeInfo.n} הקליות הקודמות טמפ' הסיום כמעט לא שינתה את הצבע, כך שכדאי לבדוק קודם את זמן הפיתוח ואת הקירור.`;
  }
  suggest += ' אם הפולים לא נפלטו ולא התקררו מיד, הצבע כהה יותר גם בלי קשר לטמפרטורה.';
  return { kind: 'color', severity: 'warn', text, suggest };
}

// ── the text ────────────────────────────────────────────────────────────────

const cutText = (c) =>
  `מבער ${c.from} ← ${c.to} ב-${at(c.t)} (BT ${deg(c.bt)}, ${c.row ? `שורת אזעקה ${c.row}` : 'ידני'})`;

const alarmLabel = (f) =>
  `שורה ${f.row} (${SLIDER_HE[f.slider] || f.slider} ${f.value}, ${f.source} > ${f.temp} מ-${f.from})`;

/** One stored curve finding as {severity, text, suggest}. Unknown kinds are skipped. */
export function describeFinding(f) {
  switch (f.kind) {
    case 'no_drop':
      return { severity: 'info', text: 'לא סומן DROP: סוף הקלייה לא ידוע, ולכן מה שאחרי הפיצוח לא נבדק.', suggest: null };
    case 'no_fcs':
      return { severity: 'info', text: 'לא סומן פיצוח ראשון (FCs): בדיקת נפילת ה-RoR צריכה אותו.',
               suggest: 'לסמן FC START ב-Artisan ברגע שמתחיל הפיצוח.' };
    case 'charge_at_start':
      return { severity: 'info', text: 'CHARGE סומן בדגימה הראשונה, כנראה ב-START: הזמנים וטמפ\' ההטענה אולי לא מדויקים.',
               suggest: 'לסמן CHARGE כשהפולים נכנסים (סימון אוטומטי או אזעקת ההטענה).' };
    case 'stall':
      return { severity: 'warn',
               text: `עצירה: RoR מתחת ל-1°/דק' במשך ${f.secs} שניות מ-${at(f.t)} (BT ${deg(f.bt)}).`,
               suggest: f.burner != null
                 ? `המבער היה ${f.burner}: להעלות אותו ב-5 עד 10 לפני BT ${deg(f.bt)}.`
                 : 'להוסיף חום לפני הנקודה הזו.' };
    case 'crash':
      return { severity: 'warn',
               text: `נפילת RoR ב-${at(f.t)} (BT ${deg(f.bt)}): מ-${rate(f.from)} ל-${rate(f.to)} תוך ${f.secs} שניות.`,
               suggest: f.cut
                 ? `הקיצוץ הגדול ביותר לפני כן: ${cutText(f.cut)}. לנסות צעד קטן יותר, ${f.cut.from} ← ${f.try_value}, או את אותו קיצוץ כ-2° מוקדם יותר.`
                 : 'לא היה קיצוץ מבער לפני כן: לבדוק שינויי אוויר ותוף באותו זמן, ואת הגז והחיישן.' };
    case 'flick':
      return { severity: 'warn',
               text: `קפיצת RoR לפני הסיום: עלה ב-${rate(f.rise)} (${rate(f.low)} ב-${at(f.low_t)} ← ${rate(f.high)} ב-${at(f.high_t)}).`,
               suggest: f.burner != null
                 ? `המבער היה ${f.burner} בנקודה הנמוכה: להוריד אותו 30 עד 60 שניות מוקדם יותר.`
                 : 'להוריד את החום מוקדם יותר לפני הסיום.' };
    case 'spike':
      return { severity: 'warn',
               text: `BT קפץ ${f.delta > 0 ? '+' : ''}${Number(f.delta).toFixed(1)}° בדגימה אחת ב-${at(f.t)}: תקלה בחיישן או בקריאה, לא בקלייה.`,
               suggest: 'לבדוק את חיישן ה-BT ואת הכבל שלו.' };
    case 'alarm_never':
      return { severity: 'warn',
               text: `${alarmLabel(f)}: התנאי התקיים ב-${at(f.met_t)}, אבל השורה לא הופעלה.`,
               suggest: 'לבדוק שהשורה מסומנת, ושאירוע ה-From שלה (למשל TP) זוהה.' };
    case 'alarm_late':
      return { severity: 'warn',
               text: `${alarmLabel(f)}: הופעלה ${f.late_s} שניות אחרי שהתנאי התקיים.`,
               suggest: 'אם קובץ האזעקות נטען אחרי תחילת הקלייה: לטעון אותו לפני START.' };
    default:
      return null;
  }
}

function baselineAdvice(m, diffs, review) {
  const out = [];
  const d = Object.fromEntries(diffs.map(x => [x.key, x]));
  const dry = d.dry_time || d.dry_pct;
  if (dry) {
    const longer = dry.value > dry.median;
    let suggest;
    if (d.charge_et && (d.charge_et.value < d.charge_et.median) === longer) {
      suggest = `טמפ' ההטענה הייתה ${deg(d.charge_et.value)}, בדרך כלל ${deg(d.charge_et.median)}: להטעין ב-${deg(d.charge_et.median)}.`;
    } else if (review?.drying_burner != null) {
      const b = review.drying_burner;
      suggest = `המבער בייבוש היה ${b}: לנסות ${longer ? b + 5 : Math.max(b - 5, 0)}.`;
    } else {
      suggest = 'לכוונן את החום בשלב הייבוש.';
    }
    out.push({ severity: 'warn', text: `הייבוש ${longer ? 'ארוך' : 'קצר'} מהרגיל.`, suggest });
  }
  const dev = d.dev_pct || d.dev_time;
  if (dev) {
    const longer = dev.value > dev.median;
    out.push({
      severity: 'warn',
      text: `הפיתוח ${longer ? 'ארוך' : 'קצר'} מהרגיל.`,
      suggest: `אם הכוס יצאה ${longer ? 'כהה מדי' : 'בהירה מדי'}: לסיים ${longer ? '1 עד 2 מעלות נמוך יותר' : '1 עד 2 מעלות גבוה יותר'} (הסיום היה ב-BT ${deg(m.drop_bt)}).`,
    });
  }
  return out;
}

/**
 * Everything the review window shows for one roast.
 *   roast      the roasts row
 *   profile    its artisan_profiles row (or null)
 *   roasts     all roasts (for the comparison)
 *   profileFor roast id -> artisan_profiles row
 *   targetColor the item's target_color, or null
 */
export function buildReview(roast, profile, roasts, profileFor, targetColor = null) {
  const m = metricsOf(profile?.computed);
  const review = profile?.review || null;
  const base = baselineFor(roast, roasts, profileFor);
  const diffs = compareWithBaseline(m, base);
  const items = [];
  const color = colorRemark(roast, m, targetColor, colorSlope(roast, roasts, profileFor));
  if (color) items.push(color);
  for (const f of review?.findings || []) {
    const d = describeFinding(f);
    if (d) items.push({ kind: f.kind, ...d });
  }
  for (const x of diffs) {
    items.push({
      kind: 'baseline', severity: 'info',
      text: `${LABELS[x.key][0]}: ${fmt(x.key, x.value)}, בדרך כלל ${fmt(x.key, x.median)} (חציון של ${x.n}).`,
      suggest: null,
    });
  }
  for (const a of baselineAdvice(m, diffs, review)) items.push({ kind: 'advice', ...a });
  return {
    metrics: m,
    color: num(roast?.color_reading),
    targetColor: num(targetColor),
    rorFc: review?.ror_fc ?? null,
    hasCurveReview: !!review,
    baselineCount: base.length,
    items,
  };
}

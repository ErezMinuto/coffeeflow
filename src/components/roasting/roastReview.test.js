// Tests for roastReview.js (the Roasting page's review window).
//
//   CI=true npx react-scripts test --watchAll=false src/components/roasting/roastReview.test.js

import {
  mmss, metricsOf, totalTimeOf, itemKey, baselineFor, compareWithBaseline,
  describeFinding, buildReview, colorSlope, colorRemark, DEFAULT_COLOR_PER_C,
} from './roastReview';

const computed = (over = {}) => ({
  CHARGE_ET: 193, TP_time: 68, TP_BT: 64, DRY_time: 488, FCs_time: 808, FCs_BT: 190,
  DROP_time: 1008, DROP_BT: 206, totaltime: 1008, ...over,
});

describe('formatting and metrics', () => {
  test('mmss', () => {
    expect(mmss(1008)).toBe('16:48');
    expect(mmss(-12)).toBe('-0:12');
    expect(mmss(null)).toBe('—');
  });

  test('metrics come from computed, times from CHARGE', () => {
    const m = metricsOf(computed());
    expect(m.total_time).toBe(1008);
    expect(m.dev_time).toBe(200);
    expect(Math.round(m.dev_pct)).toBe(20);
    expect(Math.round(m.dry_pct)).toBe(48);
  });

  test('unmarked values (Artisan writes -1 or 0) are null, not numbers', () => {
    const m = metricsOf(computed({ FCs_time: -1, FCs_BT: 0, DRY_time: undefined }));
    expect(m.fc_time).toBeNull();
    expect(m.fc_bt).toBeNull();
    expect(m.dev_time).toBeNull();
    expect(m.dry_time).toBeNull();
  });

  test('total time falls back to total_time_sec', () => {
    expect(totalTimeOf({ computed: computed() })).toBe(1008);
    expect(totalTimeOf({ computed: {}, total_time_sec: 990 })).toBe(990);
    expect(totalTimeOf(null)).toBeNull();
  });
});

describe('the comparison with earlier roasts', () => {
  // Item 1 (profile 4): roast 10 is the one reviewed; 1-6 earlier, 20 later.
  const roasts = [
    ...[1, 2, 3, 4, 5, 6].map(i => ({ id: i, roast_profile_id: 4, date: `2026-12-0${i}T10:00:00Z` })),
    { id: 10, roast_profile_id: 4, date: '2026-12-20T10:00:00Z' },
    { id: 20, roast_profile_id: 4, date: '2026-12-22T10:00:00Z' },
    { id: 30, roast_profile_id: 9, date: '2026-12-05T10:00:00Z' },     // other profile
    { id: 40, origin_id: 4, date: '2026-12-05T10:00:00Z' },            // origin 4, not profile 4
  ];
  const profiles = new Map(roasts.map(r => [r.id, { roast_id: r.id, roasted_at: r.date, computed: computed() }]));
  profiles.get(10).computed = computed({ DRY_time: 620, DROP_time: 1100, totaltime: 1100, CHARGE_ET: 186 });
  profiles.get(20).computed = computed({ DRY_time: 999 });
  profiles.get(30).computed = computed({ DRY_time: 999 });
  profiles.get(40).computed = computed({ DRY_time: 999 });
  const profileFor = (id) => profiles.get(id) || null;

  test('the item is the roast profile, else the origin', () => {
    expect(itemKey({ roast_profile_id: 4, origin_id: 2 })).toBe('p:4');
    expect(itemKey({ origin_id: 4 })).toBe('o:4');
    expect(itemKey({})).toBeNull();
  });

  test('only earlier roasts of the same item, at most 10', () => {
    const base = baselineFor(roasts[6], roasts, profileFor);
    expect(base).toHaveLength(6);
    expect(base.every(m => m.dry_time === 488)).toBe(true);
    expect(baselineFor(roasts[6], roasts, profileFor, 2)).toHaveLength(2);
  });

  test('a roast without DROP is not part of the baseline', () => {
    const p = profileFor(1);
    const saved = p.computed;
    p.computed = computed({ DROP_time: -1, totaltime: 0 });
    expect(baselineFor(roasts[6], roasts, profileFor)).toHaveLength(5);
    p.computed = saved;
  });

  test('values outside tolerance are reported against the median', () => {
    const diffs = compareWithBaseline(metricsOf(profileFor(10).computed), baselineFor(roasts[6], roasts, profileFor));
    const keys = diffs.map(d => d.key);
    expect(keys).toEqual(expect.arrayContaining(['dry_time', 'charge_et', 'total_time']));
    expect(keys).not.toContain('fc_bt');
    expect(diffs.find(d => d.key === 'dry_time').median).toBe(488);
  });

  test('fewer than 3 earlier roasts: no comparison', () => {
    expect(compareWithBaseline(metricsOf(computed({ DRY_time: 700 })), [metricsOf(computed()), metricsOf(computed())]))
      .toEqual([]);
  });

  test('a long drying after a low charge suggests the usual charge temperature', () => {
    const r = buildReview(roasts[6], profileFor(10), roasts, profileFor);
    expect(r.baselineCount).toBe(6);
    const advice = r.items.find(i => i.kind === 'advice' && i.text.includes('ייבוש'));
    expect(advice.text).toContain('ארוך');
    expect(advice.suggest).toContain('193');
    expect(r.hasCurveReview).toBe(false);
  });

  test('stored curve findings are shown before the comparison', () => {
    const p = { ...profileFor(10), review: { v: 1, ror_fc: 5.1, drying_burner: 48, findings: [
      { kind: 'crash', t: 868, bt: 187, from: 7.7, to: 2.6, secs: 60,
        cut: { t: 856, bt: 185, from: 30, to: 20, row: 12 }, try_value: 25 },
      { kind: 'some_future_kind' },
    ] } };
    const r = buildReview(roasts[6], p, roasts, profileFor);
    expect(r.items[0].kind).toBe('crash');
    expect(r.items[0].suggest).toContain('30 ← 25');
    expect(r.items.some(i => i.kind === 'some_future_kind')).toBe(false);
    expect(r.rorFc).toBe(5.1);
    expect(r.hasCurveReview).toBe(true);
  });
});

describe('finding text', () => {
  test('every kind the upload writes has text, and the copy has no em-dash', () => {
    const all = [
      { kind: 'no_drop' }, { kind: 'no_fcs' }, { kind: 'charge_at_start' },
      { kind: 'stall', t: 400, bt: 150, secs: 32, burner: 40 },
      { kind: 'stall', t: 400, bt: 150, secs: 32, burner: null },
      { kind: 'crash', t: 868, bt: 187, from: 7.7, to: 2.6, secs: 60, cut: null, try_value: null },
      { kind: 'flick', rise: 2.1, low: 4.3, low_t: 1248, high: 6.4, high_t: 1280, burner: 10 },
      { kind: 'spike', t: 600, delta: 12.4 },
      { kind: 'alarm_never', row: 3, slider: 'burner', value: '45', source: 'BT', temp: 150, from: 'TP', met_t: 500 },
      { kind: 'alarm_late', row: 1, slider: 'drum', value: '67', source: 'BT', temp: 30, from: 'START', met_t: 0, late_s: 328 },
    ];
    for (const f of all) {
      const d = describeFinding(f);
      expect(d).not.toBeNull();
      expect(d.text.length).toBeGreaterThan(10);
      expect(`${d.text} ${d.suggest || ''}`).not.toMatch(/—|undefined|NaN/);
    }
    // A value missing inside a sentence reads as words, never as the empty-cell dash.
    const gaps = describeFinding({ kind: 'crash', t: null, bt: null, from: 7.7, to: null, secs: 60, cut: null, try_value: null });
    expect(gaps.text).not.toMatch(/—/);
    expect(gaps.text).toContain('לא ידוע');
    expect(describeFinding({ kind: 'alarm_late', row: 1, slider: 'drum', value: '67', source: 'BT', temp: 30,
      from: 'START', met_t: 0, late_s: 328 }).text).toContain('תוף');
  });
});

describe('color against the target', () => {
  // Origin 7: earlier roasts where each degree of drop BT darkens by 1.5 points.
  const hist = [203, 204, 205, 206, 207, 208].map((bt, i) => ({
    id: 100 + i, origin_id: 7, date: `2026-11-0${i + 1}T10:00:00Z`, color_reading: 64 - 1.5 * (bt - 204), drop_bt: bt,
  }));
  const today = { id: 200, origin_id: 7, date: '2026-12-23T10:00:00Z', color_reading: 54, drop_bt: 204 };
  const roasts = [...hist, today];
  const profiles = new Map(roasts.map(r => [r.id, { roast_id: r.id, roasted_at: r.date, computed: computed({ DROP_BT: r.drop_bt }) }]));
  const profileFor = (id) => profiles.get(id) || null;
  const m = metricsOf(profileFor(200).computed);

  test('the slope comes from the same item\'s earlier roasts', () => {
    const s = colorSlope(today, roasts, profileFor);
    expect(s.n).toBe(6);
    expect(Math.round(s.slope * 10) / 10).toBe(-1.5);
  });

  test('fewer than 5 earlier roasts with a color: no slope', () => {
    expect(colorSlope(today, [...hist.slice(0, 4), today], profileFor)).toBeNull();
  });

  test('too dark: drop lower, by the history\'s slope', () => {
    const r = colorRemark(today, m, 61, colorSlope(today, roasts, profileFor));
    expect(r.severity).toBe('warn');
    expect(r.text).toContain('כהה');
    // 7 points darker at 1.5 per degree = 4.7 degrees, capped at 2 per roast
    expect(r.suggest).toContain('2 מעלות נמוך');
    expect(r.suggest).toContain('BT 202.0 במקום 204.0');
    expect(r.suggest).toContain('לפי 6 קליות');
  });

  test('too light, no history: drop higher, by the default slope', () => {
    const r = colorRemark({ color_reading: 65 }, m, 61, null);
    expect(r.text).toContain('בהיר');
    expect(r.suggest).toContain(`${4 / DEFAULT_COLOR_PER_C} מעלות גבוה`);
    expect(r.suggest).not.toContain('לתשומת לב');
    expect(r.suggest).toContain('הערכה');
  });

  test('when drop BT barely moved the color, the default is used and it says so', () => {
    const flat = hist.map(r => ({ ...r, color_reading: 62 + (r.id % 2) * 0.4 }));
    const all = [...flat, today];
    const s = colorSlope(today, all, profileFor);
    expect(s.flat).toBe(true);
    const r = colorRemark(today, m, 61, s);
    expect(r.suggest).toContain('הערכה');
    expect(r.suggest).toContain('כמעט לא שינתה את הצבע');
  });

  test('on target, no target, no color', () => {
    expect(colorRemark({ color_reading: 61.8 }, m, 61, null).severity).toBe('ok');
    const none = colorRemark({ color_reading: 58 }, m, null, null);
    expect(none.severity).toBe('info');
    expect(none.text).toContain('לא הוגדר יעד');
    expect(colorRemark({ color_reading: null }, m, 61, null)).toBeNull();
    expect(colorRemark({ color_reading: '' }, m, 61, null)).toBeNull();
  });

  test('the color remark comes first in the review, with the target in the summary', () => {
    const r = buildReview(today, profileFor(200), roasts, profileFor, 61);
    expect(r.items[0].kind).toBe('color');
    expect(r.color).toBe(54);
    expect(r.targetColor).toBe(61);
    expect(`${r.items[0].text} ${r.items[0].suggest}`).not.toMatch(/—|undefined|NaN/);
  });
});

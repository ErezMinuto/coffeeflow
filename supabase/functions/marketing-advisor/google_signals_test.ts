// deno run supabase/functions/marketing-advisor/google_signals_test.ts
import {
  aggregateGoogleCampaigns, summarizeSearchImpressionShare, summarizeKeywords,
  formatSearchISBlock, formatKeywordBlock, type GoogleRow, type KeywordDailyRow,
} from './google_signals.ts'

let failures = 0
function check(name: string, ok: boolean, detail: unknown = '') {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${detail !== '' ? ` — ${JSON.stringify(detail)}` : ''}`)
  if (!ok) failures++
}

function row(p: Partial<GoogleRow> & { campaign_id: string; date: string }): GoogleRow {
  return {
    name: 'C', status: 'ENABLED', impressions: 100, clicks: 10, cost: 0, ctr: 0, cpc: 0,
    conversions: 0, conversion_value: 0, primary_conversions: 0, primary_conversion_value: 0, roas: 0,
    ...p,
  }
}

// ── aggregateGoogleCampaigns: totals unchanged, IS cost-weighted ─────────────
{
  const rows = [
    row({ campaign_id: 'b', name: 'Brand', date: '2026-11-28', cost: 30, primary_conversions: 1, primary_conversion_value: 300, conversions: 5,
      search_impression_share: 0.4, search_budget_lost_impression_share: 0.6, search_rank_lost_impression_share: 0, search_top_impression_share: 0.3 }),
    row({ campaign_id: 'b', name: 'Brand', date: '2026-11-29', cost: 10, primary_conversions: 0, primary_conversion_value: 0, conversions: 2,
      search_impression_share: 0.8, search_budget_lost_impression_share: 0, search_rank_lost_impression_share: 0.2, search_top_impression_share: 0.5 }),
    row({ campaign_id: 'p', name: 'PMax', date: '2026-11-29', cost: 50, primary_conversions: 2, primary_conversion_value: 200 }),
  ]
  const agg = aggregateGoogleCampaigns(rows)
  const b = agg.find(a => a.id === 'b')!
  const p = agg.find(a => a.id === 'p')!
  check('totals summed', b.cost === 40 && b.clicks === 20 && b.impressions === 200, b)
  check('primary conversions used for conversions/roas/cpa', b.conversions === 1 && b.roas === 7.5 && b.cpa === 40, b)
  check('legacy all_conversions kept separately', b.all_conversions_inflated === 7)
  // budget lost: (0.6*30 + 0*10)/40 = 0.45
  check('budget-lost IS is cost-weighted', b.budget_lost_is_pct === 45, b.budget_lost_is_pct)
  // IS: (0.4*30 + 0.8*10)/40 = 0.5
  check('search IS is cost-weighted', b.search_is_pct === 50, b.search_is_pct)
  check('rank-lost IS is cost-weighted', b.rank_lost_is_pct === 5, b.rank_lost_is_pct)
  check('top IS is cost-weighted', b.top_is_pct === 35, b.top_is_pct)
  check('one budget-limited day', b.budget_limited_days === 1, b.budget_limited_days)
  check('non-Search campaign reports null IS, not 0', p.search_is_pct === null && p.budget_lost_is_pct === null && p.budget_limited_days === null, p)
}

// ── null IS days are skipped, not treated as 0 ───────────────────────────────
{
  const agg = aggregateGoogleCampaigns([
    row({ campaign_id: 'x', date: '2026-11-01', cost: 10, search_budget_lost_impression_share: 0.5 }),
    row({ campaign_id: 'x', date: '2026-11-02', cost: 90, search_budget_lost_impression_share: null }),
  ])
  check('null day ignored in average', agg[0].budget_lost_is_pct === 50, agg[0].budget_lost_is_pct)
}

// ── zero-cost days fall back to a plain mean ─────────────────────────────────
{
  const agg = aggregateGoogleCampaigns([
    row({ campaign_id: 'z', date: '2026-11-01', cost: 0, search_impression_share: 0.2 }),
    row({ campaign_id: 'z', date: '2026-11-02', cost: 0, search_impression_share: 0.6 }),
  ])
  check('all-zero cost → plain mean', agg[0].search_is_pct === 40, agg[0].search_is_pct)
}

// ── numeric strings from PostgREST are accepted ──────────────────────────────
{
  const agg = aggregateGoogleCampaigns([
    row({ campaign_id: 's', date: '2026-11-01', cost: 20, search_budget_lost_impression_share: '0.25' as unknown as number }),
  ])
  check('string numeric parsed', agg[0].budget_lost_is_pct === 25, agg[0].budget_lost_is_pct)
}

// ── summarizeSearchImpressionShare: the Nov 2026 Brand case ──────────────────
{
  // ₪25/day budget, spends ~25 on most days and loses lots to budget; a
  // second Search campaign loses mostly to rank; Shopping reports no IS.
  const lost = [0.59, 0, 0.27, 0.59, 0.56, 0.43, 0]
  const cost = [30.5, 10.1, 38.1, 23.5, 18.6, 25.4, 10.7]
  const dates = ['2026-11-25', '2026-11-26', '2026-11-27', '2026-11-28', '2026-11-29', '2026-11-30', '2026-12-01']
  const brand = dates.map((date, i) => row({ campaign_id: '1647620635', name: 'MM | SRC | Brand', date,
    cost: cost[i], primary_conversion_value: cost[i] * 14.7, primary_conversions: 0.5,
    search_impression_share: 0.3, search_budget_lost_impression_share: lost[i], search_rank_lost_impression_share: 0.3 }))
  const generic = [row({ campaign_id: 'g', name: 'Generic', date: '2026-11-30', cost: 40,
    search_impression_share: 0.1, search_budget_lost_impression_share: 0.01, search_rank_lost_impression_share: 0.89 })]
  const shopping = [row({ campaign_id: 's', name: 'Shopping', date: '2026-11-30', cost: 80 })]
  const budgets = new Map([
    ['1647620635', { daily_budget_ils: 25, status: 'ENABLED', channel: 'SEARCH' }],
    ['g', { daily_budget_ils: null }],
  ])
  const sum = summarizeSearchImpressionShare([...generic, ...shopping, ...brand], budgets)
  check('Shopping (no IS) excluded', sum.length === 2 && !sum.some(s => s.campaign_id === 's'), sum.map(s => s.campaign_id))
  check('budget-starved campaign sorted first', sum[0].campaign_id === '1647620635')
  const b = sum[0]
  check('7 IS days', b.days === 7, b.days)
  check('5 budget-limited days (lost >= 5%)', b.budget_limited_days === 5, b.budget_limited_days)
  check('days at >=95% of ₪25 budget = 3', b.days_at_budget === 3, b.days_at_budget)  // 30.5, 38.1, 25.4
  const expected = Math.round(lost.reduce((s, l, i) => s + l * cost[i], 0) / cost.reduce((s, c) => s + c, 0) * 1000) / 10
  check('avg budget-lost cost-weighted', b.avg_budget_lost_is_pct === expected, [b.avg_budget_lost_is_pct, expected])
  check('max budget-lost', b.max_budget_lost_is_pct === 59, b.max_budget_lost_is_pct)
  check('ROAS from primary value', b.roas === 14.7, b.roas)
  check('daily budget carried', b.daily_budget_ils === 25)
  check('unknown budget → days_at_budget null', sum[1].days_at_budget === null && sum[1].daily_budget_ils === null, sum[1])
  check('latest name used', b.name === 'MM | SRC | Brand')
  const block = formatSearchISBlock(sum, 28)
  check('block names budget-limited days', block.includes('budget-limited days (lost>=5% to budget): 5/7'), block)
  check('block shows avg lost to BUDGET', block.includes(`avg lost to BUDGET ${expected}%`))
  check('block marks unknown budget n/a', block.includes('daily budget n/a'))
  check('block capped', formatSearchISBlock(sum, 28, 200).includes('truncated'))
  check('empty summary message', formatSearchISBlock([], 28).includes('no Search campaign'))
}

// ── summarizeKeywords ─────────────────────────────────────────────────────────
{
  const kw = (campaign_id: string, keyword_text: string, match_type: string, ils: number, conversions: number, clicks = 5): KeywordDailyRow =>
    ({ campaign_id, keyword_text, match_type, cost_micros: Math.round(ils * 1_000_000), conversions, clicks, impressions: 50, conversion_value: conversions * 100 })
  const rows: KeywordDailyRow[] = [
    // same keyword across two days and two ad groups → summed
    kw('b', 'מינוטו', 'EXACT', 40, 2),
    kw('b', 'מינוטו', 'EXACT', 20, 1),
    kw('b', 'פולי קפה ירוקים', 'BROAD', 15, 0, 9),
    kw('b', 'פולי קפה ירוקים למכירה', 'BROAD', 12, 0, 6),
    kw('b', 'פולי קפה ירוקים', 'PHRASE', 3, 0),           // distinct match type
    kw('b', 'tiny', 'BROAD', 0.4, 0),                     // under minWasteCost: counted, not listed
    kw('b', 'credit', 'BROAD', 5, 0.02),                  // fractional credit < 0.05 → 0 conv
    kw('g', 'קפה', 'BROAD', 2, 0),
    kw('z', 'nothing', 'BROAD', 0, 0),                    // no spend campaign → dropped
    { campaign_id: 'b', keyword_text: '  ', match_type: 'BROAD', cost_micros: 9_000_000, conversions: 0 }, // blank → ignored
  ]
  const names = new Map([['b', 'MM | SRC | Brand'], ['g', 'Generic']])
  const s = summarizeKeywords(rows, names)
  check('campaigns with spend only, by spend', s.map(c => c.campaign_id).join() === 'b,g', s.map(c => c.campaign_id))
  const b = s[0]
  check('campaign name resolved', b.campaign_name === 'MM | SRC | Brand')
  check('keyword spend total', b.cost === 95.4, b.cost)
  check('top spender summed across rows', b.top_spenders[0].keyword === 'מינוטו' && b.top_spenders[0].cost === 60 && b.top_spenders[0].conversions === 3, b.top_spenders[0])
  check('top spenders capped at 5', b.top_spenders.length === 5)
  check('wasted cost incl. sub-threshold + fractional', b.wasted_cost === 35.4, b.wasted_cost)
  check('wasted keyword count', b.wasted_keywords === 5, b.wasted_keywords)
  check('waste list sorted, excludes < ₪1',
    b.zero_conversion.map(t => `${t.keyword}|${t.match_type}`).join() ===
      'פולי קפה ירוקים|BROAD,פולי קפה ירוקים למכירה|BROAD,credit|BROAD,פולי קפה ירוקים|PHRASE',
    b.zero_conversion.map(t => `${t.keyword}|${t.match_type}`))
  check('unknown campaign name falls back to id', summarizeKeywords([kw('q', 'a', 'BROAD', 3, 0)])[0].campaign_name === 'q')
  check('maxCampaigns cap', summarizeKeywords(rows, names, { maxCampaigns: 1 }).length === 1)
  check('wasteN cap', summarizeKeywords(rows, names, { wasteN: 2 })[0].zero_conversion.length === 2)
  const block = formatKeywordBlock(s)
  check('block lists waste keyword with spend', block.includes('"פולי קפה ירוקים" (BROAD) ₪15, 9 clicks, 0 conv'), block)
  check('block shows wasted total', block.includes('spend on 0-conversion keywords ₪35.4 (5 keywords)'))
  check('block capped', formatKeywordBlock(s, 150).includes('truncated'))
  check('empty keyword message', formatKeywordBlock([]).includes('no keyword spend'))
}

if (failures) {
  console.error(`\n${failures} failure(s)`)
  Deno.exit(1)
}
console.log('\nall google_signals checks passed')

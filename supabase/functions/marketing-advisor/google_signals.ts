// Pure aggregation for the Google Ads data the unified marketing plan reads.
// No I/O here, so it can be tested without a database:
//   deno run supabase/functions/marketing-advisor/google_signals_test.ts
//
// Everything below works on data google-sync ALREADY writes:
//   google_campaigns         — per campaign per day, incl. search impression share
//   google_campaign_settings — current daily budget per campaign
//   google_keywords_daily    — per keyword per day
// It only summarises. Nothing here (or in the plan) changes a budget or keyword.

export interface GoogleRow {
  campaign_id: string; name: string; status: string;
  date: string; impressions: number; clicks: number; cost: number;
  ctr: number; cpc: number;
  conversions: number;                     // LEGACY: prefers all_conversions — counts Secondary actions
  conversion_value: number;
  primary_conversions?: number | null;     // metrics.conversions — the CPA denominator
  primary_conversion_value?: number | null;
  roas: number;
  // Fractions 0..1 as Google returns them. null for non-Search campaigns
  // (Shopping / PMax report no search IS) and for days Google withheld it.
  search_impression_share?: number | null;
  search_budget_lost_impression_share?: number | null;
  search_rank_lost_impression_share?: number | null;
  search_top_impression_share?: number | null;
}

// A day counts as budget-limited when the campaign lost at least this share of
// eligible impressions to budget. 5% filters out rounding noise on tiny days.
export const BUDGET_LIMITED_DAY_THRESHOLD = 0.05;

const IS_KEYS = [
  "search_impression_share",
  "search_budget_lost_impression_share",
  "search_rank_lost_impression_share",
  "search_top_impression_share",
] as const;
type ISKey = typeof IS_KEYS[number];

/** A finite number, or null. Postgres numerics can arrive as strings. */
function num(v: unknown): number | null {
  if (v === null || v === undefined || v === "") return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

/** Fraction 0..1 → percent with one decimal. */
const pct = (f: number | null) => (f == null ? null : Math.round(f * 1000) / 10);
const r2 = (n: number) => Math.round(n * 100) / 100;

/**
 * Cost-weighted running average of the four impression-share metrics, plus a
 * count of budget-limited days. Days where a metric is null are left out of
 * that metric's average (not counted as 0). If every reporting day had zero
 * cost, falls back to a plain mean so the figure is not lost.
 */
class ISAccumulator {
  private w: Record<ISKey, number> = zero();
  private sum: Record<ISKey, number> = zero();
  private plainSum: Record<ISKey, number> = zero();
  private plainN: Record<ISKey, number> = zero();
  budgetLimitedDays = 0;
  maxBudgetLost: number | null = null;

  add(r: Partial<Record<ISKey, unknown>>, cost: number) {
    const c = Math.max(0, cost);
    for (const k of IS_KEYS) {
      const v = num(r[k]);
      if (v == null) continue;
      this.w[k] += c;
      this.sum[k] += v * c;
      this.plainSum[k] += v;
      this.plainN[k] += 1;
    }
    const bl = num(r.search_budget_lost_impression_share);
    if (bl != null) {
      if (bl >= BUDGET_LIMITED_DAY_THRESHOLD) this.budgetLimitedDays++;
      this.maxBudgetLost = this.maxBudgetLost == null ? bl : Math.max(this.maxBudgetLost, bl);
    }
  }

  /** Average as a fraction, or null if no day reported the metric. */
  avg(k: ISKey): number | null {
    if (this.plainN[k] === 0) return null;
    return this.w[k] > 0 ? this.sum[k] / this.w[k] : this.plainSum[k] / this.plainN[k];
  }

  /** Days on which Google reported search IS at all (i.e. Search campaign days). */
  get isDays() { return this.plainN.search_impression_share; }
}
function zero(): Record<ISKey, number> {
  return { search_impression_share: 0, search_budget_lost_impression_share: 0, search_rank_lost_impression_share: 0, search_top_impression_share: 0 };
}

export function aggregateGoogleCampaigns(rows: GoogleRow[]) {
  const map = new Map<string, {
    name: string; status: string;
    cost: number; clicks: number; impressions: number;
    conversions: number; convValue: number;
    primaryConv: number; primaryVal: number;
    is: ISAccumulator;
  }>();
  for (const r of rows) {
    const cost = Number(r.cost ?? 0);
    let e = map.get(r.campaign_id);
    if (!e) {
      e = {
        name: r.name, status: r.status,
        cost: 0, clicks: 0, impressions: 0, conversions: 0, convValue: 0,
        primaryConv: 0, primaryVal: 0, is: new ISAccumulator(),
      };
      map.set(r.campaign_id, e);
    }
    e.cost        += cost;
    e.clicks      += Number(r.clicks ?? 0);
    e.impressions += Number(r.impressions ?? 0);
    e.conversions += Number(r.conversions ?? 0);
    e.convValue   += Number(r.conversion_value ?? 0);
    e.primaryConv += Number(r.primary_conversions ?? 0);
    e.primaryVal  += Number(r.primary_conversion_value ?? 0);
    e.is.add(r, cost);
  }
  return Array.from(map.entries()).map(([id, v]) => ({
    id, name: v.name, status: v.status,
    cost:        r2(v.cost),
    clicks:      v.clicks,
    impressions: v.impressions,
    // LEGACY figure, kept visible but clearly labelled. google-sync prefers
    // all_conversions, which counts Secondary actions — page views, add-to-cart,
    // phone clicks. Measured over 30 days it read 451 where the real number was
    // 18, so a CPA of ₪3.5 was actually ₪87.
    all_conversions_inflated: Math.round(v.conversions * 10) / 10,
    // PRIMARY conversions — the same metric the ad-level and keyword-level
    // syncs already use, so the account finally answers consistently.
    conversions: Math.round(v.primaryConv * 10) / 10,
    roas:        v.cost > 0 ? r2(v.primaryVal / v.cost) : 0,
    cpa:         v.primaryConv > 0 ? r2(v.cost / v.primaryConv) : null,
    // Search impression share, cost-weighted over the window, in percent.
    // null = Google reported none (not a Search campaign, or no data).
    search_is_pct:        pct(v.is.avg("search_impression_share")),
    budget_lost_is_pct:   pct(v.is.avg("search_budget_lost_impression_share")),
    rank_lost_is_pct:     pct(v.is.avg("search_rank_lost_impression_share")),
    top_is_pct:           pct(v.is.avg("search_top_impression_share")),
    budget_limited_days:  v.is.isDays > 0 ? v.is.budgetLimitedDays : null,
  }));
}

// ── Search impression share, per Search campaign ─────────────────────────────

export interface CampaignBudget {
  daily_budget_ils: number | null;
  status?: string | null;
  channel?: string | null;   // advertising_channel_type
}

export interface SearchISSummary {
  campaign_id: string;
  name: string;
  status: string | null;
  days: number;                       // days with a search-IS reading
  cost: number;
  roas: number;                       // primary conversion value / cost
  conversions: number;                // primary
  avg_search_is_pct: number | null;
  avg_budget_lost_is_pct: number | null;
  avg_rank_lost_is_pct: number | null;
  avg_top_is_pct: number | null;
  max_budget_lost_is_pct: number | null;
  budget_limited_days: number;        // budget-lost IS >= BUDGET_LIMITED_DAY_THRESHOLD
  daily_budget_ils: number | null;    // CURRENT budget (google_campaign_settings)
  days_at_budget: number | null;      // spend >= 95% of the current daily budget; null if budget unknown
}

/**
 * One row per campaign that reported search impression share in `rows`
 * (Shopping / PMax campaigns report none and are skipped). Sorted by
 * budget-lost IS, highest first, so the budget-starved campaigns lead.
 */
export function summarizeSearchImpressionShare(
  rows: GoogleRow[],
  budgets: Map<string, CampaignBudget> = new Map(),
  atBudgetRatio = 0.95,
): SearchISSummary[] {
  const by = new Map<string, GoogleRow[]>();
  for (const r of rows) {
    const list = by.get(r.campaign_id);
    if (list) list.push(r); else by.set(r.campaign_id, [r]);
  }
  const out: SearchISSummary[] = [];
  for (const [id, list] of by) {
    const acc = new ISAccumulator();
    let cost = 0, primaryConv = 0, primaryVal = 0;
    for (const r of list) {
      const c = Number(r.cost ?? 0);
      cost += c;
      primaryConv += Number(r.primary_conversions ?? 0);
      primaryVal  += Number(r.primary_conversion_value ?? 0);
      acc.add(r, c);
    }
    if (acc.isDays === 0) continue;
    const b = budgets.get(id);
    const daily = b?.daily_budget_ils != null && b.daily_budget_ils > 0 ? b.daily_budget_ils : null;
    // Latest row carries the current name/status.
    const latest = list.reduce((a, r) => (r.date > a.date ? r : a), list[0]);
    out.push({
      campaign_id: id,
      name: latest.name,
      status: b?.status ?? latest.status ?? null,
      days: acc.isDays,
      cost: r2(cost),
      roas: cost > 0 ? r2(primaryVal / cost) : 0,
      conversions: Math.round(primaryConv * 10) / 10,
      avg_search_is_pct:      pct(acc.avg("search_impression_share")),
      avg_budget_lost_is_pct: pct(acc.avg("search_budget_lost_impression_share")),
      avg_rank_lost_is_pct:   pct(acc.avg("search_rank_lost_impression_share")),
      avg_top_is_pct:         pct(acc.avg("search_top_impression_share")),
      max_budget_lost_is_pct: pct(acc.maxBudgetLost),
      budget_limited_days:    acc.budgetLimitedDays,
      daily_budget_ils:       daily,
      days_at_budget:         daily == null ? null
        : list.filter(r => Number(r.cost ?? 0) >= daily * atBudgetRatio).length,
    });
  }
  return out.sort((a, b) =>
    (b.avg_budget_lost_is_pct ?? -1) - (a.avg_budget_lost_is_pct ?? -1) || b.cost - a.cost);
}

// ── Keywords ─────────────────────────────────────────────────────────────────

export interface KeywordDailyRow {
  campaign_id: string;
  keyword_text: string;
  match_type: string;
  impressions?: number | null;
  clicks?: number | null;
  cost_micros?: number | string | null;
  conversions?: number | string | null;
  conversion_value?: number | string | null;
}

export interface KeywordTotals {
  keyword: string;
  match_type: string;
  cost: number;
  clicks: number;
  impressions: number;
  conversions: number;
  conversion_value: number;
}

export interface CampaignKeywordSummary {
  campaign_id: string;
  campaign_name: string;
  cost: number;                    // all keywords in the campaign
  wasted_cost: number;             // keywords with spend and 0 conversions
  wasted_keywords: number;
  top_spenders: KeywordTotals[];
  zero_conversion: KeywordTotals[];
}

/**
 * Per campaign: the top spending keywords, and keywords that spent money with
 * zero (primary) conversions. A keyword is keyword text + match type; its ad
 * groups are summed. Campaigns are sorted by spend and capped, as are the
 * lists inside them, so the prompt stays small whatever the account size.
 */
export function summarizeKeywords(
  rows: KeywordDailyRow[],
  campaignNames: Map<string, string> = new Map(),
  opts: { maxCampaigns?: number; topN?: number; wasteN?: number; minWasteCost?: number } = {},
): CampaignKeywordSummary[] {
  const { maxCampaigns = 6, topN = 5, wasteN = 5, minWasteCost = 1 } = opts;
  const byCampaign = new Map<string, Map<string, KeywordTotals>>();
  for (const r of rows) {
    const kw = String(r.keyword_text ?? "").trim();
    if (!kw) continue;
    const match = String(r.match_type ?? "UNSPECIFIED");
    let kws = byCampaign.get(r.campaign_id);
    if (!kws) { kws = new Map(); byCampaign.set(r.campaign_id, kws); }
    const key = `${kw}\u0000${match}`;
    let t = kws.get(key);
    if (!t) { t = { keyword: kw, match_type: match, cost: 0, clicks: 0, impressions: 0, conversions: 0, conversion_value: 0 }; kws.set(key, t); }
    t.cost             += (num(r.cost_micros) ?? 0) / 1_000_000;
    t.clicks           += num(r.clicks) ?? 0;
    t.impressions      += num(r.impressions) ?? 0;
    t.conversions      += num(r.conversions) ?? 0;
    t.conversion_value += num(r.conversion_value) ?? 0;
  }
  const round = (t: KeywordTotals): KeywordTotals => ({
    ...t, cost: r2(t.cost), conversions: Math.round(t.conversions * 10) / 10, conversion_value: r2(t.conversion_value),
  });
  const out: CampaignKeywordSummary[] = [];
  for (const [id, kws] of byCampaign) {
    const all = [...kws.values()];
    const cost = all.reduce((s, t) => s + t.cost, 0);
    if (cost <= 0) continue;
    // "0 conversions" — fractional data-driven credit below 0.05 rounds to 0.
    const waste = all.filter(t => t.cost > 0 && t.conversions < 0.05).sort((a, b) => b.cost - a.cost);
    out.push({
      campaign_id: id,
      campaign_name: campaignNames.get(id) ?? id,
      cost: r2(cost),
      wasted_cost: r2(waste.reduce((s, t) => s + t.cost, 0)),
      wasted_keywords: waste.length,
      top_spenders: all.filter(t => t.cost > 0).sort((a, b) => b.cost - a.cost).slice(0, topN).map(round),
      zero_conversion: waste.filter(t => t.cost >= minWasteCost).slice(0, wasteN).map(round),
    });
  }
  return out.sort((a, b) => b.cost - a.cost).slice(0, maxCampaigns);
}

// ── Prompt text ──────────────────────────────────────────────────────────────

const v = (n: number | null, suffix = "") => (n == null ? "n/a" : `${n}${suffix}`);

export function formatSearchISBlock(rows: SearchISSummary[], windowDays: number, maxChars = 2000): string {
  if (rows.length === 0) return "  (no Search campaign reported impression share in the window)";
  const lines = rows.map(r =>
    `  • ${r.name} [${r.campaign_id}] ${r.status ?? ""} | ${r.days}d | spend ₪${r.cost} | ROAS ${r.roas}x | conv ${r.conversions}` +
    ` | daily budget ${r.daily_budget_ils != null ? "₪" + r.daily_budget_ils : "n/a"}` +
    ` | days spend>=95% of budget: ${v(r.days_at_budget)}` +
    ` | budget-limited days (lost>=${BUDGET_LIMITED_DAY_THRESHOLD * 100}% to budget): ${r.budget_limited_days}/${r.days}` +
    ` | avg IS ${v(r.avg_search_is_pct, "%")} | avg lost to BUDGET ${v(r.avg_budget_lost_is_pct, "%")} (max ${v(r.max_budget_lost_is_pct, "%")})` +
    ` | avg lost to RANK ${v(r.avg_rank_lost_is_pct, "%")} | top IS ${v(r.avg_top_is_pct, "%")}`);
  return capLines(lines, maxChars, `last ${windowDays}d`);
}

export function formatKeywordBlock(rows: CampaignKeywordSummary[], maxChars = 2500): string {
  if (rows.length === 0) return "  (no keyword spend in the window)";
  const kw = (t: KeywordTotals) => `"${t.keyword}" (${t.match_type}) ₪${t.cost}, ${t.clicks} clicks, ${t.conversions} conv`;
  const lines: string[] = [];
  for (const c of rows) {
    lines.push(`  • ${c.campaign_name} [${c.campaign_id}] | keyword spend ₪${c.cost} | spend on 0-conversion keywords ₪${c.wasted_cost} (${c.wasted_keywords} keywords)`);
    if (c.top_spenders.length) lines.push(`      top spend: ${c.top_spenders.map(kw).join("; ")}`);
    if (c.zero_conversion.length) lines.push(`      spend, 0 conversions: ${c.zero_conversion.map(kw).join("; ")}`);
  }
  return capLines(lines, maxChars, "keyword rows");
}

function capLines(lines: string[], maxChars: number, what: string): string {
  const kept: string[] = [];
  let len = 0;
  for (const l of lines) {
    if (len + l.length + 1 > maxChars) {
      kept.push(`  …[${lines.length - kept.length} more ${what} lines truncated]`);
      break;
    }
    kept.push(l);
    len += l.length + 1;
  }
  return kept.join("\n");
}

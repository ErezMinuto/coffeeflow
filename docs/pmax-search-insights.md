# PMax search terms (`google_pmax_search_insights`)

`google_search_terms` comes from `search_term_view`, which covers **Search campaigns only**.
Performance Max queries are in `public.google_pmax_search_insights`, written by
`google-sync` (performance/all modes) from `supabase/functions/google-sync/pmax_terms.ts`.

| `source` | From (Google Ads API v24) | Grain | Cost |
|---|---|---|---|
| `search_term` | `campaign_search_term_view` | one term, one day (`period_start = period_end`) | `cost_micros` |
| `category` | `campaign_search_term_insight` | one Google search category, over the sync window | `NULL` (the API has no cost here) |

`category_label = ''` is Google's catch-all category. Category rows are snapshots: each sync
writes the window `[today - days, today]`, so read the latest `period_end` per campaign.

## Switch — `ops_profile.google_pmax_search_sync`

```json
{ "enabled": true, "dry_run": true, "days": 30, "campaign_ids": [] }
```

- Missing row or `enabled:false` → off, no API calls.
- `dry_run:true` (the migration's starting value) → fetches, writes nothing, puts counts, the
  window and a top-10 sample by cost in `sync_log.stats.pmax` (`stats.pmax_status = 'dry_run'`).
- `dry_run:false` → writes. `campaign_ids: []` = every non-removed PMax campaign;
  `["22703385065"]` limits it to `noam_coffee_machine_Marzocco`.

Log events: `pmax.disabled|dry_run|ok|no_campaigns`, `block.pmax_terms.fail`,
`block.pmax_categories.fail`, `block.pmax_search.fail` (`./scripts/logs.sh errors`).

## Reading it (marketing-advisor / strategist-brain, service role)

Wiring this into the advisor is a separate task. Note: the existing `get_google_search_terms`
tool does **not** see PMax.

```ts
// PMax terms, last 30 days, aggregated per term
const { data } = await supabase
  .from('google_pmax_search_insights')
  .select('campaign_id, search_term, impressions, clicks, cost_micros, conversions, conversion_value')
  .eq('source', 'search_term')
  .gte('period_start', since30)
// sum per (campaign_id, search_term) in code; cost = cost_micros / 1e6

// Latest category snapshot for one campaign
const { data: latest } = await supabase
  .from('google_pmax_search_insights').select('period_end')
  .eq('source', 'category').eq('campaign_id', '22703385065')
  .order('period_end', { ascending: false }).limit(1).maybeSingle()
const { data: cats } = latest ? await supabase
  .from('google_pmax_search_insights')
  .select('category_label, impressions, clicks, conversions, conversion_value')
  .eq('source', 'category').eq('campaign_id', '22703385065')
  .eq('period_end', latest.period_end)
  .order('conversions', { ascending: false }) : { data: [] }
```

For the brand-leak question (PMax spending on queries the Brand Search campaign covers), compare
`search_term` rows containing the brand ("מינוטו", "minuto") with the same terms in
`google_search_terms` for campaign 1647620635.

/**
 * CoffeeFlow — Google Ads Sync
 *
 * Modes (controlled by ?mode=... query param):
 *
 *   performance  — daily insights, creatives, keywords, search terms,
 *                  ad-group daily, gclid→campaign click mapping, PMax search
 *                  terms + categories (pmax_terms.ts, behind ops_profile
 *                  'google_pmax_search_sync'). Run
 *                  before every doctor check.
 *
 *   settings     — account-level settings, campaign settings, ad group
 *                  settings, audiences, conversion actions and conversion
 *                  goals (which actions count per campaign). Run by
 *                  google-sync-daily.yml twice a day, and by the
 *                  dashboard's Sync button (mode all).
 *
 *   all (default) — both. Preserves the backwards-compatible cron behavior.
 *
 *   merchant     — Merchant Center (Google Shopping) product status only. It
 *                  also runs with performance and all, so the twice-daily
 *                  cron keeps merchant_product_status fresh.
 *
 *   merchant_register — one-time link of this Google Cloud project to the
 *                  Merchant Center account (Merchant API registerGcp). The
 *                  Merchant API refuses every other call until it is done.
 *                  Never runs on its own; call it once, by hand, after the
 *                  owner reconnects Google with the Shopping permission.
 *
 * The split exists so the doctor's pre-run performance sync is fast (doesn't
 * re-fetch config that rarely changes) and the settings tables stay a stable
 * source of truth for all campaign/ad-group/audience configuration.
 */

import { serve } from 'https://deno.land/std@0.168.0/http/server.ts'
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2.116.0'
import { createLogger } from '../_shared/logger.ts'
import { addKeywordRow, type KeywordTotals } from './keyword_agg.ts'
import {
  campaignGoalConfigRow, campaignGoalRow, conversionActionRow, customerGoalRow, customGoalRow, dedupeRows,
} from './conversion_goals.ts'
import { MerchantError, listProducts, productRow, registerGcp, resolveAccountId } from './merchant.ts'
import { PMAX_CONFIG_KEY, PMAX_TABLE, parsePmaxConfig, syncPmaxSearch } from './pmax_terms.ts'

// ── Helpers ──────────────────────────────────────────────────────────────────

async function refreshGoogleToken(refreshToken: string): Promise<string> {
  const res = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      refresh_token: refreshToken,
      client_id: Deno.env.get('GOOGLE_CLIENT_ID')!,
      client_secret: Deno.env.get('GOOGLE_CLIENT_SECRET')!,
      grant_type: 'refresh_token',
    }),
  })
  const data = await res.json()
  if (data.error) throw new Error(`Token refresh failed: ${data.error_description || data.error}`)
  return data.access_token
}

/**
 * Generic GAQL caller with built-in pagination. Google Ads API returns
 * results page-by-page; nextPageToken is appended to the body. Caller gets
 * all results merged. Errors are thrown so call sites can try/catch per-block.
 */
async function gaqlSearch(
  url: string, headers: Record<string, string>, query: string, label: string
): Promise<any[]> {
  const all: any[] = []
  let pageToken: string | undefined = undefined
  let pageCount = 0
  while (true) {
    const body: any = { query }
    if (pageToken) body.pageToken = pageToken
    const res = await fetch(url, { method: 'POST', headers, body: JSON.stringify(body) })
    const raw = await res.text()
    let data: any
    try { data = JSON.parse(raw) }
    catch { throw new Error(`[${label}] non-JSON response (${res.status}): ${raw.slice(0, 200)}`) }
    if (data.error) throw new Error(`[${label}] ${JSON.stringify(data.error).slice(0, 500)}`)
    if (Array.isArray(data.results)) all.push(...data.results)
    pageToken = data.nextPageToken
    pageCount++
    if (!pageToken || pageCount > 50) break // safety cap
  }
  return all
}

const toIsoDate = (d: Date) => d.toISOString().split('T')[0]
const daysAgo = (n: number) => toIsoDate(new Date(Date.now() - n * 86400_000))

// ── Handler ──────────────────────────────────────────────────────────────────

serve(async (req) => {
  const corsHeaders = {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  }
  if (req.method === 'OPTIONS') return new Response('ok', { headers: corsHeaders })

  const supabase = createClient(
    Deno.env.get('SUPABASE_URL')!,
    Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!,
  )

  const urlObj = new URL(req.url)
  // Default to 'all' for back-compat with the existing cron that calls this
  // function with no params. Doctor will call ?mode=performance explicitly.
  const mode = (urlObj.searchParams.get('mode') ?? 'all').toLowerCase()
  const runSettings    = mode === 'settings'    || mode === 'all'
  const runPerformance = mode === 'performance' || mode === 'all'
  const runMerchant    = mode === 'merchant'    || mode === 'performance' || mode === 'all'
  const runRegister    = mode === 'merchant_register'
  if (!runSettings && !runPerformance && !runMerchant && !runRegister) {
    return new Response(JSON.stringify({ error: `unknown mode '${mode}'` }),
      { status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' } })
  }
  // How many days of click_view (gclid → campaign) to fetch. Default 30: a
  // machine or grinder purchase can land weeks after the click. Up to 90 (the
  // API's click_view retention) for a one-off backfill.
  const clickDays = Math.min(90, Math.max(1, Number(urlObj.searchParams.get('click_days') ?? 30) || 30))

  const startedAt = new Date().toISOString()
  const stats: Record<string, any> = {
    mode,
    campaign_rows: 0, ad_rows: 0, keyword_rows: 0, search_term_rows: 0,
    ad_group_daily_rows: 0, click_mapping_rows: 0,
    account_settings_rows: 0, campaign_settings_rows: 0, ad_group_settings_rows: 0,
    audience_rows: 0, conversion_action_rows: 0, conversion_goal_rows: 0,
    merchant_rows: 0, merchant_status: null as string | null,
    pmax_search_rows: 0, pmax_status: null as string | null,
    errors: [] as string[],
  }

  // ── Async pattern: insert a "running" sync_log row up front, return 202 to
  // the client immediately, and continue the work in the background via
  // EdgeRuntime.waitUntil. Without this, every full sync hit the Supabase
  // wall-clock limit (~75s observed) and returned HTTP 546 to the client
  // with no error in logs (the timeout kills the worker before any catch
  // block can run). Frontend now polls sync_log by id to know when done.
  const { data: syncLogRow, error: syncInsertErr } = await supabase
    .from('sync_log')
    .insert({
      platform: 'google',
      status: 'running',
      started_at: startedAt,
      stats: { mode, phase: 'starting' },
    })
    .select('id')
    .single()

  if (syncInsertErr || !syncLogRow) {
    return new Response(
      JSON.stringify({ error: `Failed to start sync log: ${syncInsertErr?.message}` }),
      { status: 500, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
    )
  }

  const syncId = (syncLogRow as any).id as string

  // Correlate the two records: sync_log answers "did the sync finish?", the
  // system log answers "which block broke and why?". Stamping the run id into
  // sync_log.stats means one lookup gets you from the former to the latter.
  const log = createLogger('google-sync')
  log.info('run.start', `google sync started (${mode})`, { mode, sync_id: syncId })

  // Background work — wrapped in a try/catch so we ALWAYS update the row
  // (otherwise the frontend would poll forever on a crashed sync).
  // @ts-ignore — EdgeRuntime is provided by Supabase Deno runtime
  EdgeRuntime.waitUntil((async () => {
    try {
    const devToken = Deno.env.get('GOOGLE_DEVELOPER_TOKEN')
    if (!devToken && (runSettings || runPerformance)) throw new Error('GOOGLE_DEVELOPER_TOKEN not set')

    const { data: tokenRow } = await supabase
      .from('oauth_tokens').select('*').eq('platform', 'google').single()
    if (!tokenRow) throw new Error('Google not connected')

    const accessToken = await refreshGoogleToken(tokenRow.refresh_token)
    await supabase.from('oauth_tokens').update({
      access_token: accessToken,
      expires_at:   new Date(Date.now() + 3600 * 1000).toISOString(),
    }).eq('platform', 'google')

    const customerId = Deno.env.get('GOOGLE_CUSTOMER_ID')!.replace(/-/g, '')
    const apiUrl = `https://googleads.googleapis.com/v26/customers/${customerId}/googleAds:search`
    const apiHeaders = {
      'Authorization':    `Bearer ${accessToken}`,
      'developer-token':  devToken ?? '',
      'Content-Type':     'application/json',
    }

    // One upsert per table; supabase-js reports failures in `error` instead
    // of throwing, so check it — otherwise a failed write counts as synced.
    const upsertRows = async (table: string, rows: any[], onConflict: string) => {
      for (let i = 0; i < rows.length; i += 500) {
        const { error } = await supabase.from(table).upsert(rows.slice(i, i + 500), { onConflict })
        if (error) throw new Error(`${table} upsert: ${error.message}`)
      }
    }

    const today    = toIsoDate(new Date())
    const since14  = daysAgo(14)
    const since90  = daysAgo(90)

    // ════════════════════════════════════════════════════════════════════════
    // SETTINGS BLOCKS — rare updates
    // ════════════════════════════════════════════════════════════════════════

    // Account-level settings. customer resource — one row.
    if (runSettings) {
      try {
        const q = `
          SELECT
            customer.id,
            customer.descriptive_name,
            customer.currency_code,
            customer.time_zone,
            customer.auto_tagging_enabled,
            customer.conversion_tracking_setting.conversion_tracking_status,
            customer.conversion_tracking_setting.effective_enablement_setting,
            customer.test_account,
            customer.manager
          FROM customer
        `
        const rows = await gaqlSearch(apiUrl, apiHeaders, q, 'customer')
        for (const r of rows) {
          const c = r.customer ?? {}
          const ct = c.conversionTrackingSetting ?? {}
          await supabase.from('google_account_settings').upsert({
            customer_id:                String(c.id ?? customerId),
            descriptive_name:           c.descriptiveName ?? null,
            currency_code:              c.currencyCode ?? null,
            time_zone:                  c.timeZone ?? null,
            auto_tagging_enabled:       c.autoTaggingEnabled ?? null,
            conversion_tracking_status: ct.conversionTrackingStatus ?? null,
            // v26 removed enhanced_conversions_for_leads_enabled. Its replacement is an
            // account-level enum (ON / OFF / UNKNOWN) covering enhanced conversions in
            // general, and the effective value includes inheritance from a manager.
            has_enhanced_conversions:   ct.effectiveEnablementSetting === 'ON' ? true
                                      : ct.effectiveEnablementSetting === 'OFF' ? false
                                      : null,
            test_account:               c.testAccount ?? null,
            manager:                    c.manager ?? null,
            synced_at:                  new Date().toISOString(),
          }, { onConflict: 'customer_id' })
          stats.account_settings_rows++
        }
      } catch (e: any) {
        log.error('block.account_settings.fail', 'account_settings block failed', { block: 'account_settings' }, e)
        stats.errors.push(`account_settings: ${e.message}`)
      }

      // Campaign settings (expanded from what we used to store)
      try {
        const q = `
          SELECT
            campaign.id,
            campaign.name,
            campaign.status,
            campaign.advertising_channel_type,
            campaign.bidding_strategy_type,
            campaign.target_cpa.target_cpa_micros,
            campaign.maximize_conversion_value.target_roas,
            campaign.network_settings.target_google_search,
            campaign.network_settings.target_search_network,
            campaign.network_settings.target_content_network,
            campaign.network_settings.target_partner_search_network,
            campaign.final_url_suffix,
            campaign.tracking_url_template,
            campaign.start_date_time,
            campaign.end_date_time,
            campaign_budget.amount_micros,
            campaign_budget.delivery_method
          FROM campaign
          WHERE campaign.status != 'REMOVED'
        `
        const rows = await gaqlSearch(apiUrl, apiHeaders, q, 'campaign_settings')
        for (const r of rows) {
          const c = r.campaign ?? {}
          const ns = c.networkSettings ?? {}
          const b = r.campaignBudget ?? {}
          await supabase.from('google_campaign_settings').upsert({
            campaign_id:              String(c.id ?? ''),
            name:                     c.name ?? null,
            status:                   c.status ?? null,
            advertising_channel_type: c.advertisingChannelType ?? null,
            bidding_strategy_type:    c.biddingStrategyType ?? null,
            target_cpa_micros:        c.targetCpa?.targetCpaMicros ? String(c.targetCpa.targetCpaMicros) : null,
            target_roas:              c.maximizeConversionValue?.targetRoas ?? null,
            target_search_network:    ns.targetSearchNetwork ?? null,
            target_content_network:   ns.targetContentNetwork ?? null,
            target_partner_search:    ns.targetPartnerSearchNetwork ?? null,
            daily_budget_micros:      b.amountMicros ? String(b.amountMicros) : null,
            budget_delivery_method:   b.deliveryMethod ?? null,
            final_url_suffix:         c.finalUrlSuffix ?? null,
            tracking_template:        c.trackingUrlTemplate ?? null,
            start_date:               c.startDateTime ? String(c.startDateTime).slice(0, 10) : null,
            end_date:                 (() => { const d = c.endDateTime ? String(c.endDateTime).slice(0, 10) : null; return d && d !== '2037-12-30' ? d : null })(),
            synced_at:                new Date().toISOString(),
          }, { onConflict: 'campaign_id' })
          stats.campaign_settings_rows++
        }
      } catch (e: any) {
        log.error('block.campaign_settings.fail', 'campaign_settings block failed', { block: 'campaign_settings' }, e)
        stats.errors.push(`campaign_settings: ${e.message}`)
      }

      // Ad group settings
      try {
        const q = `
          SELECT
            ad_group.id,
            ad_group.name,
            ad_group.status,
            ad_group.type,
            ad_group.cpc_bid_micros,
            ad_group.target_cpa_micros,
            ad_group.target_roas,
            campaign.id
          FROM ad_group
          WHERE ad_group.status != 'REMOVED'
            AND campaign.status != 'REMOVED'
        `
        const rows = await gaqlSearch(apiUrl, apiHeaders, q, 'ad_group_settings')
        for (const r of rows) {
          const ag = r.adGroup ?? {}
          await supabase.from('google_ad_group_settings').upsert({
            ad_group_id:        String(ag.id ?? ''),
            campaign_id:        String(r.campaign?.id ?? ''),
            name:               ag.name ?? null,
            status:             ag.status ?? null,
            type:               ag.type ?? null,
            cpc_bid_micros:     ag.cpcBidMicros ? String(ag.cpcBidMicros) : null,
            target_cpa_micros:  ag.targetCpaMicros ? String(ag.targetCpaMicros) : null,
            target_roas:        ag.targetRoas ?? null,
            synced_at:          new Date().toISOString(),
          }, { onConflict: 'ad_group_id' })
          stats.ad_group_settings_rows++
        }
      } catch (e: any) {
        log.error('block.ad_group_settings.fail', 'ad_group_settings block failed', { block: 'ad_group_settings' }, e)
        stats.errors.push(`ad_group_settings: ${e.message}`)
      }

      // Audiences / user lists. Only customer-match (CRM) and remarketing
      // lists usable on Search network. Filter closed/stale lists.
      try {
        const q = `
          SELECT
            user_list.id,
            user_list.name,
            user_list.description,
            user_list.type,
            user_list.size_for_search,
            user_list.size_for_display,
            user_list.membership_status,
            user_list.membership_life_span
          FROM user_list
          WHERE user_list.membership_status = 'OPEN'
        `
        const rows = await gaqlSearch(apiUrl, apiHeaders, q, 'user_list')
        for (const r of rows) {
          const u = r.userList ?? {}
          await supabase.from('google_audiences').upsert({
            audience_id:               String(u.id ?? ''),
            name:                      u.name ?? null,
            type:                      u.type ?? null,
            description:               u.description ?? null,
            size_for_search:           u.sizeForSearch ?? null,
            size_for_display:          u.sizeForDisplay ?? null,
            membership_status:         u.membershipStatus ?? null,
            membership_life_span_days: u.membershipLifeSpan ?? null,
            synced_at:                 new Date().toISOString(),
          }, { onConflict: 'audience_id' })
          stats.audience_rows++
        }
      } catch (e: any) {
        log.error('block.user_list.fail', 'user_list block failed', { block: 'user_list' }, e)
        stats.errors.push(`user_list: ${e.message}`)
      }

      // Conversion actions — which are Primary vs Secondary. Doctor needs
      // this to make authoritative statements (no more heuristic guessing).
      // Every status, not only ENABLED: with the old ENABLED filter an action
      // that was later paused or removed was never fetched again, so its row
      // kept saying ENABLED forever (337223023 still did, from April). Readers
      // filter on status themselves. Removed actions stay listed by the API,
      // so nothing needs pruning here.
      try {
        const q = `
          SELECT
            conversion_action.id,
            conversion_action.name,
            conversion_action.category,
            conversion_action.type,
            conversion_action.status,
            conversion_action.origin,
            conversion_action.primary_for_goal,
            conversion_action.include_in_conversions_metric,
            conversion_action.counting_type,
            conversion_action.attribution_model_settings.attribution_model,
            conversion_action.value_settings.default_value,
            conversion_action.value_settings.always_use_default_value
          FROM conversion_action
        `
        const stamp = new Date().toISOString()
        const rows = dedupeRows((await gaqlSearch(apiUrl, apiHeaders, q, 'conversion_action'))
          .map((r) => conversionActionRow(r, stamp)), (x) => x.action_id)
        await upsertRows('google_conversion_actions', rows, 'action_id')
        stats.conversion_action_rows = rows.length
      } catch (e: any) {
        log.error('block.conversion_action.fail', 'conversion_action block failed', { block: 'conversion_action' }, e)
        stats.errors.push(`conversion_action: ${e.message}`)
      }

      // Conversion goals — which actions actually count in each campaign, so
      // double counting (two PURCHASE actions counted in one campaign) is
      // visible in google_purchase_double_count. Read-only: nothing here
      // changes the Google Ads account. Each table is replaced by this run's
      // answer (rows older than the run are pruned), so a goal switched off or
      // a removed campaign does not linger. Customer goals, campaign goals and
      // campaign configs always exist in a live account, so an empty answer
      // is treated as a glitch and prunes nothing; zero custom goals is normal.
      const goalBlocks: Array<{
        label: string; table: string; onConflict: string; pruneWhenEmpty: boolean
        query: string; toRow: (r: any, stamp: string) => any; key: (row: any) => string
      }> = [
        {
          label: 'customer_conversion_goal', table: 'google_customer_conversion_goals',
          onConflict: 'category,origin', pruneWhenEmpty: false,
          query: `SELECT customer_conversion_goal.category, customer_conversion_goal.origin,
                         customer_conversion_goal.biddable
                  FROM customer_conversion_goal`,
          toRow: customerGoalRow, key: (x) => `${x.category}|${x.origin}`,
        },
        {
          label: 'campaign_conversion_goal', table: 'google_campaign_conversion_goals',
          onConflict: 'campaign_id,category,origin', pruneWhenEmpty: false,
          query: `SELECT campaign.id, campaign_conversion_goal.category,
                         campaign_conversion_goal.origin, campaign_conversion_goal.biddable
                  FROM campaign_conversion_goal
                  WHERE campaign.status != 'REMOVED'`,
          toRow: campaignGoalRow, key: (x) => `${x.campaign_id}|${x.category}|${x.origin}`,
        },
        {
          label: 'conversion_goal_campaign_config', table: 'google_campaign_goal_config',
          onConflict: 'campaign_id', pruneWhenEmpty: false,
          query: `SELECT campaign.id, conversion_goal_campaign_config.goal_config_level,
                         conversion_goal_campaign_config.custom_conversion_goal
                  FROM conversion_goal_campaign_config
                  WHERE campaign.status != 'REMOVED'`,
          toRow: campaignGoalConfigRow, key: (x) => x.campaign_id,
        },
        {
          label: 'custom_conversion_goal', table: 'google_custom_conversion_goals',
          onConflict: 'goal_id', pruneWhenEmpty: true,
          query: `SELECT custom_conversion_goal.id, custom_conversion_goal.name,
                         custom_conversion_goal.status, custom_conversion_goal.conversion_actions
                  FROM custom_conversion_goal`,
          toRow: customGoalRow, key: (x) => x.goal_id,
        },
      ]
      for (const b of goalBlocks) {
        try {
          const stamp = new Date().toISOString()
          const rows = dedupeRows((await gaqlSearch(apiUrl, apiHeaders, b.query, b.label))
            .map((r) => b.toRow(r, stamp)), b.key)
          await upsertRows(b.table, rows, b.onConflict)
          if (rows.length > 0 || b.pruneWhenEmpty) {
            const { error } = await supabase.from(b.table).delete().lt('synced_at', stamp)
            if (error) throw new Error(`${b.table} prune: ${error.message}`)
          }
          stats.conversion_goal_rows += rows.length
        } catch (e: any) {
          log.error(`block.${b.label}.fail`, `${b.label} block failed`, { block: b.label }, e)
          stats.errors.push(`${b.label}: ${e.message}`)
        }
      }
    }

    // ════════════════════════════════════════════════════════════════════════
    // PERFORMANCE BLOCKS — fresh every doctor run
    // ════════════════════════════════════════════════════════════════════════

    // Campaign daily insights WITH impression-share metrics. The IS fields
    // are the budget-cap signal — same single API call, just more columns.
    if (runPerformance) {
      try {
        const q = `
          SELECT
            campaign.id, campaign.name, campaign.status,
            metrics.impressions, metrics.clicks, metrics.cost_micros,
            metrics.ctr, metrics.average_cpc,
            metrics.conversions, metrics.conversions_value,
            metrics.all_conversions, metrics.all_conversions_value,
            metrics.search_impression_share,
            metrics.search_budget_lost_impression_share,
            metrics.search_rank_lost_impression_share,
            metrics.search_top_impression_share,
            segments.date
          FROM campaign
          WHERE segments.date BETWEEN '${since90}' AND '${today}'
            AND campaign.status != 'REMOVED'
          ORDER BY metrics.cost_micros DESC
          LIMIT 500
        `
        const rows = await gaqlSearch(apiUrl, apiHeaders, q, 'campaign_daily')
        for (const r of rows) {
          const cost = (r.metrics.costMicros || 0) / 1_000_000
          const allConv = Number(r.metrics.allConversions ?? 0)
          const primaryConv = Number(r.metrics.conversions ?? 0)
          const allVal = Number(r.metrics.allConversionsValue ?? 0)
          const primaryVal = Number(r.metrics.conversionsValue ?? 0)
          // Legacy behaviour preserved so historical rows stay comparable with
          // each other — but the PRIMARY figures are now stored alongside, and
          // they are what any CPA decision should use.
          //
          // all_conversions counts Secondary actions (page views, add-to-cart,
          // phone clicks) as conversions. Measured over 30 days it reported 794
          // against 124 real web orders, ~6.4x. It is also inconsistent with the
          // ad-level and keyword-level syncs in this same file, which already
          // read metrics.conversions — so the account answers differently
          // depending which level you ask.
          const conversions = allConv > 0 ? allConv : primaryConv
          const convValue = allVal > 0 ? allVal : primaryVal
          const roas = cost > 0 ? convValue / cost : 0
          const { error } = await supabase.from('google_campaigns').upsert({
            campaign_id: String(r.campaign.id),
            date: r.segments.date,
            name: r.campaign.name,
            status: r.campaign.status,
            impressions: r.metrics.impressions || 0,
            clicks: r.metrics.clicks || 0,
            cost,
            ctr: r.metrics.ctr || 0,
            cpc: (r.metrics.averageCpc || 0) / 1_000_000,
            conversions,
            conversion_value: convValue,
            primary_conversions:      primaryConv,
            primary_conversion_value: primaryVal,
            roas,
            search_impression_share:             r.metrics.searchImpressionShare ?? null,
            search_budget_lost_impression_share: r.metrics.searchBudgetLostImpressionShare ?? null,
            search_rank_lost_impression_share:   r.metrics.searchRankLostImpressionShare ?? null,
            search_top_impression_share:         r.metrics.searchTopImpressionShare ?? null,
            synced_at: new Date().toISOString(),
          }, { onConflict: 'campaign_id,date' })
          if (!error) stats.campaign_rows++
        }
      } catch (e: any) {
        log.error('block.campaign_daily.fail', 'campaign_daily block failed', { block: 'campaign_daily' }, e)
        stats.errors.push(`campaign_daily: ${e.message}`)
      }

      // Ad creatives + daily performance (existing behavior — keep)
      try {
        const q = `
          SELECT
            ad_group_ad.ad.id,
            ad_group_ad.ad.responsive_search_ad.headlines,
            ad_group_ad.ad.responsive_search_ad.descriptions,
            ad_group_ad.ad.final_urls,
            ad_group_ad.ad_strength,
            ad_group_ad.status,
            ad_group.id, ad_group.name,
            campaign.id, campaign.name,
            metrics.impressions, metrics.clicks, metrics.cost_micros,
            metrics.ctr, metrics.conversions
          FROM ad_group_ad
          WHERE ad_group_ad.ad.type = 'RESPONSIVE_SEARCH_AD'
            AND ad_group_ad.status != 'REMOVED'
            AND campaign.status != 'REMOVED'
            AND segments.date BETWEEN '${since14}' AND '${today}'
        `
        const rows = await gaqlSearch(apiUrl, apiHeaders, q, 'ad_creatives')
        const adStrengthMap: Record<string, string> = {
          EXCELLENT: 'מצוין', GOOD: 'טוב', AVERAGE: 'ממוצע',
          POOR: 'חלש', PENDING: 'בבדיקה',
        }
        for (const r of rows) {
          const rsa = r.adGroupAd?.ad?.responsiveSearchAd ?? {}
          const headlines    = (rsa.headlines ?? []).map((h: any) => h.text).filter(Boolean)
          const descriptions = (rsa.descriptions ?? []).map((d: any) => d.text).filter(Boolean)
          await supabase.from('google_ads').upsert({
            ad_id:        String(r.adGroupAd?.ad?.id ?? ''),
            ad_group_id:  String(r.adGroup?.id ?? ''),
            ad_group_name: r.adGroup?.name ?? '',
            campaign_id:  String(r.campaign?.id ?? ''),
            campaign_name: r.campaign?.name ?? '',
            status:       r.adGroupAd?.status ?? '',
            ad_strength:  adStrengthMap[r.adGroupAd?.adStrength ?? ''] ?? r.adGroupAd?.adStrength ?? '',
            headlines, descriptions,
            final_urls:  r.adGroupAd?.ad?.finalUrls ?? [],
            impressions: r.metrics?.impressions ?? 0,
            clicks:      r.metrics?.clicks ?? 0,
            cost:        (r.metrics?.costMicros ?? 0) / 1_000_000,
            ctr:         r.metrics?.ctr ?? 0,
            conversions: r.metrics?.conversions ?? 0,
            synced_at:   new Date().toISOString(),
          }, { onConflict: 'ad_id' })
          stats.ad_rows++
        }
      } catch (e: any) {
        log.error('block.ad_creatives.fail', 'ad_creatives block failed', { block: 'ad_creatives' }, e)
        stats.errors.push(`ad_creatives: ${e.message}`)
      }

      // Keyword daily + top-100 keyword_ideas (backward compat)
      try {
        const q = `
          SELECT
            ad_group_criterion.keyword.text,
            ad_group_criterion.keyword.match_type,
            ad_group.id, ad_group.name,
            campaign.id, campaign.name,
            metrics.impressions, metrics.clicks, metrics.cost_micros,
            metrics.ctr, metrics.average_cpc,
            metrics.conversions, metrics.conversions_value,
            metrics.search_impression_share,
            segments.date
          FROM keyword_view
          WHERE campaign.status != 'REMOVED'
            AND ad_group_criterion.type = 'KEYWORD'
            AND ad_group_criterion.status != 'REMOVED'
            AND segments.date BETWEEN '${since14}' AND '${today}'
          ORDER BY metrics.cost_micros DESC
          LIMIT 2000
        `
        const rows = await gaqlSearch(apiUrl, apiHeaders, q, 'keywords_daily')
        // Aggregate per-keyword for the legacy keyword_ideas table (top-100).
        const kwAgg = new Map<string, KeywordTotals>()
        for (const r of rows) {
          const kw = r.adGroupCriterion?.keyword?.text ?? ''
          const match = r.adGroupCriterion?.keyword?.matchType ?? 'UNSPECIFIED'
          if (!kw) continue
          // Per-day row to google_keywords_daily
          await supabase.from('google_keywords_daily').upsert({
            campaign_id: String(r.campaign?.id ?? ''),
            ad_group_id: String(r.adGroup?.id ?? ''),
            keyword_text: kw,
            match_type: match,
            date: r.segments.date,
            impressions: r.metrics?.impressions ?? 0,
            clicks: r.metrics?.clicks ?? 0,
            cost_micros: r.metrics?.costMicros ?? 0,
            conversions: r.metrics?.conversions ?? 0,
            conversion_value: r.metrics?.conversionsValue ?? 0,
            ctr: r.metrics?.ctr ?? 0,
            avg_cpc_micros: r.metrics?.averageCpc ?? 0,
            search_impression_share: r.metrics?.searchImpressionShare ?? null,
            synced_at: new Date().toISOString(),
          }, { onConflict: 'campaign_id,ad_group_id,keyword_text,match_type,date' })
          stats.keyword_rows++

          // Aggregate for legacy keyword_ideas (metrics arrive as strings)
          addKeywordRow(kwAgg, kw, match, r.metrics)
        }
        // Populate legacy keyword_ideas (backward compat for existing doctor code)
        const topKeywords = [...kwAgg.entries()]
          .sort((a, b) => b[1].impressions - a[1].impressions)
          .slice(0, 150)
        let kwFailed = 0, kwFirstErr: string | null = null
        for (const [kw, a] of topKeywords) {
          const avgCpc = a.clicks > 0 ? a.cost / a.clicks : 0
          const avgIS = a.impShareN > 0 ? (a.impShare / a.impShareN) * 100 : 0
          const { error: kwErr } = await supabase.from('keyword_ideas').upsert({
            keyword: kw,
            avg_monthly_searches: a.impressions,
            competition: a.matchType,
            competition_index: parseFloat(avgIS.toFixed(1)),
            low_top_bid_micros: Math.round(avgCpc * 1_000_000),
            high_top_bid_micros: Math.round(avgCpc * 1_000_000 * 1.2),
            synced_at: new Date().toISOString(),
          }, { onConflict: 'keyword' })
          if (kwErr) { kwFailed++; kwFirstErr ??= kwErr.message }
        }
        if (kwFailed) stats.errors.push(`keyword_ideas: ${kwFailed} of ${topKeywords.length} upserts failed (first: ${kwFirstErr})`)
      } catch (e: any) {
        log.error('block.keywords_daily.fail', 'keywords_daily block failed', { block: 'keywords_daily' }, e)
        stats.errors.push(`keywords_daily: ${e.message}`)
      }

      // Search terms report — what users actually typed
      try {
        const q = `
          SELECT
            search_term_view.search_term,
            search_term_view.status,
            segments.keyword.info.text,
            segments.keyword.info.match_type,
            ad_group.id, campaign.id,
            metrics.impressions, metrics.clicks, metrics.cost_micros,
            metrics.conversions, metrics.conversions_value,
            segments.date
          FROM search_term_view
          WHERE campaign.status != 'REMOVED'
            AND segments.date BETWEEN '${since14}' AND '${today}'
            AND metrics.cost_micros > 0
          ORDER BY metrics.cost_micros DESC
          LIMIT 2000
        `
        const rows = await gaqlSearch(apiUrl, apiHeaders, q, 'search_terms')
        for (const r of rows) {
          const term = r.searchTermView?.searchTerm ?? ''
          if (!term) continue
          await supabase.from('google_search_terms').upsert({
            campaign_id: String(r.campaign?.id ?? ''),
            ad_group_id: String(r.adGroup?.id ?? ''),
            search_term: term,
            triggering_keyword: r.segments?.keyword?.info?.text ?? null,
            match_type: r.segments?.keyword?.info?.matchType ?? null,
            date: r.segments.date,
            impressions: r.metrics?.impressions ?? 0,
            clicks: r.metrics?.clicks ?? 0,
            cost_micros: r.metrics?.costMicros ?? 0,
            conversions: r.metrics?.conversions ?? 0,
            conversion_value: r.metrics?.conversionsValue ?? 0,
            status: r.searchTermView?.status ?? null,
            synced_at: new Date().toISOString(),
          }, { onConflict: 'campaign_id,ad_group_id,search_term,date' })
          stats.search_term_rows++
        }
      } catch (e: any) {
        log.error('block.search_terms.fail', 'search_terms block failed', { block: 'search_terms' }, e)
        stats.errors.push(`search_terms: ${e.message}`)
      }

      // Ad-group daily performance
      try {
        const q = `
          SELECT
            ad_group.id, ad_group.name,
            campaign.id,
            metrics.impressions, metrics.clicks, metrics.cost_micros,
            metrics.ctr, metrics.conversions, metrics.conversions_value,
            metrics.search_impression_share,
            segments.date
          FROM ad_group
          WHERE ad_group.status != 'REMOVED'
            AND campaign.status != 'REMOVED'
            AND segments.date BETWEEN '${since14}' AND '${today}'
          ORDER BY metrics.cost_micros DESC
        `
        const rows = await gaqlSearch(apiUrl, apiHeaders, q, 'ad_group_daily')
        for (const r of rows) {
          await supabase.from('google_ad_group_daily').upsert({
            ad_group_id: String(r.adGroup?.id ?? ''),
            campaign_id: String(r.campaign?.id ?? ''),
            ad_group_name: r.adGroup?.name ?? null,
            date: r.segments.date,
            impressions: r.metrics?.impressions ?? 0,
            clicks: r.metrics?.clicks ?? 0,
            cost_micros: r.metrics?.costMicros ?? 0,
            conversions: r.metrics?.conversions ?? 0,
            conversion_value: r.metrics?.conversionsValue ?? 0,
            ctr: r.metrics?.ctr ?? 0,
            search_impression_share: r.metrics?.searchImpressionShare ?? null,
            synced_at: new Date().toISOString(),
          }, { onConflict: 'ad_group_id,date' })
          stats.ad_group_daily_rows++
        }
      } catch (e: any) {
        log.error('block.ad_group_daily.fail', 'ad_group_daily block failed', { block: 'ad_group_daily' }, e)
        stats.errors.push(`ad_group_daily: ${e.message}`)
      }

      // Click view → gclid → campaign_id mapping. THE fix for PMax attribution.
      // click_view requires single-day segments — must query each day separately.
      // Window: `clickDays` (default 30, max 90). Days run 10 at a time and each
      // day is ONE batched upsert, so a 90-day backfill stays well inside the
      // background wall clock and the Micro instance sees ~90 writes, not ~2,000.
      //
      // BEFORE: serial for-loop over 14 days, ~3-5s per day = 40-70s total.
      //         This was the single biggest contributor to the wall-clock
      //         timeout that killed the function with HTTP 546.
      // AFTER:  Promise.allSettled over 14 days fires concurrent requests;
      //         total time ~= max(any one day) ≈ 5s. Order-independent
      //         since each day upserts on the unique gclid key.
      try {
        const runDay = async (d: number) => {
          const targetDate = daysAgo(d)
          const q = `
            SELECT
              click_view.gclid,
              campaign.id, ad_group.id,
              segments.ad_network_type,
              segments.device,
              segments.date
            FROM click_view
            WHERE segments.date = '${targetDate}'
          `
          let dayCount = 0
          try {
            const rows = await gaqlSearch(apiUrl, apiHeaders, q, `click_view_${targetDate}`)
            const now = new Date().toISOString()
            const batch = new Map<string, Record<string, unknown>>()
            for (const r of rows) {
              const gclid = r.clickView?.gclid
              if (!gclid) continue
              batch.set(gclid, {
                gclid,
                campaign_id: String(r.campaign?.id ?? ''),
                ad_group_id: String(r.adGroup?.id ?? ''),
                click_date: r.segments.date,
                device: r.segments?.device ?? null,
                synced_at: now,
              })
            }
            const list = [...batch.values()]
            for (let i = 0; i < list.length; i += 500) {
              const { error } = await supabase.from('google_click_mapping')
                .upsert(list.slice(i, i + 500), { onConflict: 'gclid' })
              if (error) throw new Error(`upsert: ${error.message}`)
            }
            dayCount = list.length
          } catch (dayErr: any) {
            // Some days may have no clicks; don't abort the whole sync
            if (!dayErr.message.includes('no results')) {
              console.warn(`[google-sync] click_view ${targetDate}:`, dayErr.message)
            }
          }
          return dayCount
        }
        let clickLoopCount = 0
        for (let start = 0; start < clickDays; start += 10) {
          const days = Array.from({ length: Math.min(10, clickDays - start) }, (_, k) => start + k)
          const results = await Promise.allSettled(days.map(runDay))
          clickLoopCount += results
            .filter(r => r.status === 'fulfilled')
            .reduce((sum, r: any) => sum + r.value, 0)
        }
        stats.click_mapping_rows += clickLoopCount
        stats.click_days = clickDays
        console.log(`[google-sync] click_view: ${clickLoopCount} gclids mapped across ${clickDays} days`)
      } catch (e: any) {
        log.error('block.click_view.fail', 'click_view block failed', { block: 'click_view' }, e)
        stats.errors.push(`click_view: ${e.message}`)
      }

      // Performance Max search terms + search categories (pmax_terms.ts).
      // search_term_view above has no PMax rows. Behind ops_profile
      // 'google_pmax_search_sync'; missing row = off, dry_run = report only.
      try {
        const { data: cfgRow, error: cfgErr } = await supabase
          .from('ops_profile').select('value').eq('key', PMAX_CONFIG_KEY).maybeSingle()
        if (cfgErr) throw new Error(`ops_profile read: ${cfgErr.message}`)
        const cfg = parsePmaxConfig(cfgRow?.value)
        const pmaxStart = daysAgo(cfg.days)
        const pmax = await syncPmaxSearch(cfg, pmaxStart, today, {
          gaql: (q, label) => gaqlSearch(apiUrl, apiHeaders, q, label),
          upsert: async (rows) => {
            const { error } = await supabase.from(PMAX_TABLE).upsert(rows,
              { onConflict: 'source,campaign_id,period_start,period_end,category_id,search_term' })
            if (error) throw new Error(`${PMAX_TABLE} upsert: ${error.message}`)
          },
          warn: (event, message, data, err) => log.warn(event, message, data, err),
        })
        stats.pmax_status = pmax.status
        stats.pmax_search_rows = pmax.written
        stats.pmax = {
          campaigns: pmax.campaigns, term_rows: pmax.term_rows, category_rows: pmax.category_rows,
          window: [pmaxStart, today], sample: pmax.sample ?? [],
        }
        stats.errors.push(...pmax.errors)
        log.info(`pmax.${pmax.status}`, `PMax search sync: ${pmax.status}`, {
          campaigns: pmax.campaigns.length, term_rows: pmax.term_rows,
          category_rows: pmax.category_rows, written: pmax.written, errors: pmax.errors.length,
        })
      } catch (e: any) {
        log.error('block.pmax_search.fail', 'pmax_search block failed', { block: 'pmax_search' }, e)
        stats.pmax_status = 'error'
        stats.errors.push(`pmax_search: ${e.message}`)
      }
    }

    // ════════════════════════════════════════════════════════════════════════
    // MERCHANT CENTER — Google Shopping product status (merchant.ts)
    // ════════════════════════════════════════════════════════════════════════
    // "Not set up yet" (login without the Shopping permission, project not
    // registered) is recorded in stats.merchant_status, not as an error, so
    // the Ads sync does not turn 'partial' every run until the owner connects.
    if (runMerchant || runRegister) {
      try {
        const accountId = await resolveAccountId(accessToken, Deno.env.get('GOOGLE_MERCHANT_ID'))
        if (runRegister) {
          const reg = await registerGcp(accessToken, accountId)
          stats.merchant_status = `registered (${reg.gcpIds.length} project id${reg.gcpIds.length === 1 ? '' : 's'})`
          log.info('merchant.registered', 'Google Cloud project registered with Merchant Center', { gcp_ids: reg.gcpIds.length })
        } else {
          const runStamp = new Date().toISOString()
          const products = await listProducts(accessToken, accountId)
          const rows = products.map((p) => productRow(p, accountId)).filter((r) => r !== null)
            .map((r) => ({ ...r, synced_at: runStamp }))
          for (let i = 0; i < rows.length; i += 500) {
            const { error } = await supabase.from('merchant_product_status').upsert(rows.slice(i, i + 500), { onConflict: 'product_name' })
            if (error) throw new Error(`merchant_product_status upsert: ${error.message}`)
          }
          stats.merchant_rows = rows.length
          // Products gone from Merchant Center since the last full listing.
          // Only after a non-empty listing: an empty answer is more likely a
          // glitch than every product removed at once.
          if (rows.length > 0) {
            const { error } = await supabase.from('merchant_product_status').delete()
              .eq('account_id', accountId).lt('synced_at', runStamp)
            if (error) throw new Error(`merchant_product_status prune: ${error.message}`)
          }
          stats.merchant_status = 'ok'
        }
      } catch (e: any) {
        if (e instanceof MerchantError && e.problem !== 'error') {
          stats.merchant_status = e.problem
          log.warn('merchant.not_ready', `Merchant Center not ready: ${e.problem}`, { problem: e.problem })
        } else {
          log.error('block.merchant.fail', 'merchant block failed', { block: 'merchant' }, e)
          stats.merchant_status = 'error'
          stats.errors.push(`merchant: ${e.message}`)
        }
      }
    }

      // ── Log final result ────────────────────────────────────────────────
      // UPDATE the row we inserted at the start of the request, instead of
      // INSERT-ing a new one. The 'running' row's id was returned to the
      // client so it can poll for completion.
      const totalRecords = stats.campaign_rows + stats.ad_rows + stats.keyword_rows
        + stats.search_term_rows + stats.ad_group_daily_rows + stats.click_mapping_rows
        + stats.account_settings_rows + stats.campaign_settings_rows
        + stats.ad_group_settings_rows + stats.audience_rows + stats.conversion_action_rows
        + stats.conversion_goal_rows
        + stats.merchant_rows + stats.pmax_search_rows

      await supabase.from('sync_log').update({
        status:    stats.errors.length ? 'partial' : 'success',
        records:   totalRecords,
        error_msg: stats.errors.length ? stats.errors.join(' | ').slice(0, 500) : null,
        finished_at: new Date().toISOString(),
        stats: { ...stats, run_id: log.runId },
      }).eq('id', syncId)

      log.info('run.done', `${totalRecords} records across ${Object.keys(stats).length} blocks`,
        { total_records: totalRecords, errors: stats.errors.length })
      await log.finish(stats.errors.length ? 'partial' : 'success',
        { total_records: totalRecords, sync_id: syncId, errors: stats.errors })

    } catch (err: any) {
      log.error('run.fatal', 'sync aborted', { sync_id: syncId, stats }, err)
      await supabase.from('sync_log').update({
        status: 'error',
        error_msg: err.message,
        finished_at: new Date().toISOString(),
        stats: { ...stats, run_id: log.runId },
      }).eq('id', syncId)
      await log.finish('error', { sync_id: syncId })
    }
  })())

  // Return 202 Accepted immediately. Client polls sync_log row by id.
  return new Response(
    JSON.stringify({
      success: true,
      status: 'running',
      sync_id: syncId,
      run_id: log.runId,
      message: 'Sync started in background. Poll /rest/v1/sync_log?id=eq.<sync_id> for status.',
    }),
    { status: 202, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
  )
})

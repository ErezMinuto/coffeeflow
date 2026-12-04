// Minuto Organic Marketing — system health watchdog.
//
// The autonomous loop is brittle. If a cron stops firing, or the
// orchestrator errors silently for two weeks, or a worker has a 100%
// failure rate, the rest of the system keeps going through the motions
// — no signal to the admin until you happen to look at the database.
//
// Daily 08:00 UTC, this function scans for failure patterns and, if
// any are present, creates ONE consolidated dynamic_experiment task
// with subtype='health_alert' summarizing all findings. Admin sees it
// in the existing task queue (same UX as scout alerts) and can decide
// what to act on.
//
// Detection patterns (v1):
//   1. Cron job didn't fire in expected window — checks cron.job_run_details
//   2. Cron job's most-recent run failed
//   3. seo_tasks failure rate >25% in last 24h
//   4. seo_tasks "stuck" — claimed (status=processing) past locked_until + 30min
//   5. No experiment learning written in N cycles (signal that the loop isn't producing rules)
//   6. WP/Meta/Anthropic API errors detected in recent task error_msgs
//   7. Runtime sentinel (runtime_sentinel.ts): visual QA spikes, SEO-chat
//      runaway loops, edge crashes / killed runs from system_logs. Repeating
//      bugs are filed into strategist_signals as 'open' bug_reports for the
//      fixer agent (bug_signals.ts) — a human still approves each one.
//      Partial runs (finished, a step failed) are a WARN per function in the
//      email, never a fixer signal.
//
// Outputs SILENT-OK when everything is healthy (no spammy daily "all
// good" tasks).

import { freshnessBudgetHours } from './freshness_budget.ts'
import { serve } from 'https://deno.land/std@0.168.0/http/server.ts'
import { redactEmails, runLogged } from '../_shared/run_logged.ts'
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2.116.0'
import { sendOwnerEmail } from '../_shared/email.ts'
import { isServiceCaller, unauthorized } from '../_shared/service_caller.ts'
import { buildApprovalDigest, renderApprovalDigest } from '../_shared/approval_digest.ts'
import { artisanCoverageFindings } from './artisan_coverage.ts'
import { budgetFinding } from './budget.ts'
import { getMonthToDateSpendUsd } from '../seo-agent/db.ts'
import { BUDGET_ALERT_SHARE, BUDGET_CEILING_USD } from '../seo-agent/strategistConfig.ts'
import {
  chatLoopFindings, edgeCrashFindings, partialRunFindings, visualQaFindings,
  CRASH_WINDOW_HOURS, VISUAL_WINDOW_HOURS,
  type BugSignalDraft, type ChatRow, type FailedVisualTask, type LogErrorLine, type LogPartialLine, type LogRun, type SentinelFinding,
} from './runtime_sentinel.ts'
import { fileBugSignals } from './bug_signals.ts'

const SUPABASE_URL = Deno.env.get('SUPABASE_URL')!
const SERVICE_ROLE = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!

// Email alerting — same Resend convention as email-automation-scheduler so
// DKIM/SPF reputation stays on one sender. The watchdog ALSO creates a
// dashboard task (below), but a task you have to go look at isn't a real
// alert — email is the channel the owner actually monitors.
const RESEND_KEY        = Deno.env.get('RESEND_API_KEY') ?? ''
const SENDER_EMAIL      = Deno.env.get('SENDER_EMAIL') ?? 'info@minuto.co.il'
const ADMIN_ALERT_EMAIL = Deno.env.get('ADMIN_ALERT_EMAIL') ?? 'erez@minuto.co.il'

const CORS_HEADERS = {
  'Access-Control-Allow-Origin':  '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
}
function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...CORS_HEADERS, 'Content-Type': 'application/json' },
  })
}

// Email the owner when findings exist. Returns a status string (never throws)
// so a Resend hiccup can't take down the watchdog or block the dashboard task.
async function sendAlertEmail(
  findings: Array<{ severity: string; category: string; message: string }>,
  errCount: number,
  warnCount: number,
): Promise<string> {
  if (!RESEND_KEY) return 'skipped (no RESEND_API_KEY)'
  const rows = findings
    .map(f => {
      const color = f.severity === 'ERROR' ? '#b91c1c' : '#b45309'
      return `<tr>
        <td style="padding:6px 10px;font-weight:700;color:${color};white-space:nowrap;vertical-align:top">${f.severity}</td>
        <td style="padding:6px 10px;color:#6b7280;white-space:nowrap;vertical-align:top">${f.category}</td>
        <td style="padding:6px 10px;color:#111827">${f.message}</td>
      </tr>`
    })
    .join('')
  const subject = `${errCount > 0 ? '🔴' : '🟠'} CoffeeFlow health: ${errCount} error${errCount === 1 ? '' : 's'}, ${warnCount} warning${warnCount === 1 ? '' : 's'}`
  const html = `<div style="font-family:-apple-system,Segoe UI,Roboto,sans-serif;max-width:640px;margin:0 auto">
    <h2 style="color:#111827;margin:0 0 4px">CoffeeFlow system health alert</h2>
    <p style="color:#6b7280;margin:0 0 16px">The watchdog detected ${findings.length} issue(s) that need attention. This is sent only when something is wrong — silence means healthy.</p>
    <table style="border-collapse:collapse;width:100%;font-size:14px;border:1px solid #e5e7eb">
      <thead><tr style="background:#f9fafb">
        <th style="padding:6px 10px;text-align:left;color:#374151">Severity</th>
        <th style="padding:6px 10px;text-align:left;color:#374151">Category</th>
        <th style="padding:6px 10px;text-align:left;color:#374151">Detail</th>
      </tr></thead>
      <tbody>${rows}</tbody>
    </table>
    <p style="color:#9ca3af;font-size:12px;margin-top:16px">Full detail is also in the admin task queue (task_subtype=health_alert). — health-watchdog</p>
  </div>`
  return await sendOwnerEmail({ subject, html })
}

// Crons we expect to run on a known cadence. The schedule is intentionally
// duplicated here vs. queried from cron.job because the watchdog should
// know WHAT cadence each cron CLAIMS — if someone manually disables a
// job, the watchdog should flag that as a problem, not silently accept
// it as the new normal.
const EXPECTED_CRONS: Array<{
  jobname:                 string
  max_silence_hours:       number   // alert if no successful run within this window
  required:                boolean  // true = critical (alert at WARN), false = nice-to-have
}> = [
  { jobname: 'organic-orchestrator-twice-weekly',  max_silence_hours: 84, required: true  },  // 3.5 days
  { jobname: 'industry-intelligence-daily',         max_silence_hours: 36, required: true  },
  { jobname: 'meta-sync-daily',                     max_silence_hours: 36, required: true  },
  { jobname: 'ga4-sync-daily',                      max_silence_hours: 36, required: true  },
  { jobname: 'evaluator-tick-daily',                max_silence_hours: 36, required: true  },
  { jobname: 'scout-tick-daily',                    max_silence_hours: 36, required: false },
  { jobname: 'ai-visibility-probe-weekly',          max_silence_hours: 8 * 24, required: false },
  // The queue pollers run inside two dispatcher jobs, not as jobs of their own
  // (20260920_cron_worker_pressure.sql): one fork per tick instead of seven.
  // -a fires organic-worker-instagram, seo-worker-visual, seo-worker-writer,
  // strategist-brain-advance and strategist-executor; -b fires
  // seo-worker-research and seo-worker-techseo. Both run every 5 minutes.
  { jobname: 'cf-dispatch-workers-a',               max_silence_hours: 1,  required: true  },
  // Strategist closed loop: the draft critic (20261102b). Not required until
  // the loop is on everywhere; a silent critic leaves drafts in
  // awaiting_critique, which check 1d below also reports.
  { jobname: 'strategist-critic-tick',              max_silence_hours: 1,  required: false },
  // Weekly research for innovation pitches (20261103b). Check 1e below also
  // verifies a scan actually COMPLETED, not just that the insert ran.
  { jobname: 'innovation-scan-weekly',              max_silence_hours: 8 * 24, required: false },
  // Added 2026-06-21 after woo-orders-sync silently froze for 12 days: its
  // cron was never registered, so nothing was watching it. These are the
  // remaining business-critical schedules that feed customer-facing flows.
  { jobname: 'woo-orders-sync-daily',               max_silence_hours: 30, required: true  },  // feeds welcome emails + revenue
  { jobname: 'email-automation-first-purchase-daily', max_silence_hours: 30, required: true },
  { jobname: 'woo-products-enrich-tick',            max_silence_hours: 30, required: false },
  // rfm-sync ran from a GitHub schedule that was switched off on 2026-04-21;
  // customer_rfm then sat frozen for six months under the strategist brain.
  { jobname: 'rfm-sync-daily',                      max_silence_hours: 30, required: true  },
  { jobname: 'cf-dispatch-workers-b',               max_silence_hours: 1,  required: true  },
  { jobname: 'mission-worker-tick',                 max_silence_hours: 1,  required: false },
  // Weekly Wed 18:00 IDT employee availability reminder (see
  // 20260624_employee_availability_reminder_weekly_cron.sql). 8-day window
  // allows for the weekly cadence + DST slack before alarming.
  { jobname: 'employee-availability-reminder-weekly', max_silence_hours: 8 * 24, required: true },
  // Daily 06:00 UTC manager-task reminders (see 20261120120000_manager_tasks.sql).
  // Fires every day; employee-bot itself skips Saturday.
  { jobname: 'manager-tasks-reminder-daily',        max_silence_hours: 30, required: false },
  // Weekly Sun 03:00 UTC storage cleanup (see
  // 20260809_purge_old_media_weekly_cron.sql). 8-day window covers the weekly
  // cadence with slack. Non-critical: a missed purge only wastes storage.
  { jobname: 'purge-old-media-weekly',              max_silence_hours: 8 * 24, required: false },
  // Daily 03:30 UTC retention pass on system_logs (see
  // 20260920_system_logs.sql). Non-critical: a missed purge only means the
  // log table keeps a few extra days, never lost data. Registered here
  // because an unregistered cron is an unwatched one — the exact reason
  // woo-orders-sync froze for 12 days unnoticed.
  { jobname: 'system-logs-purge-daily',             max_silence_hours: 30, required: false },
  // Daily 03:50 UTC: packing_logs keeps 10 days (see
  // 20261028_packing_logs_retention.sql). Non-critical: a missed run only
  // leaves older packing rows around a little longer.
  { jobname: 'packing-logs-purge-daily',            max_silence_hours: 30, required: false },
  // MFlow is the single source of revenue truth AND the thing that moves real
  // packed_stock, and NEITHER job was registered here. The revenue half had no
  // cron at all until 2026-08-25 and sat frozen for three days after its
  // backfill without anything noticing — the exact woo-orders-sync failure
  // repeated. Both are now watched.
  { jobname: 'mflow-sells-sync',                    max_silence_hours: 2,  required: true  },  // */15 — moves packed_stock
  { jobname: 'mflow-revenue-sync',                  max_silence_hours: 4,  required: true  },  // hourly — revenue ledger
  // Self-check: if the watchdog's OWN cron is unscheduled or made inactive,
  // the next run (or this run, if late) reports it. Not a substitute for an
  // external dead-man's-switch, but catches the in-band failure modes.
  { jobname: 'health-watchdog-daily',               max_silence_hours: 30, required: true  },
]

// Data-freshness SLOs — the ground truth. A cron can "succeed" (pg_cron
// only records that the HTTP POST was dispatched, not that the function did
// its job) while the destination table goes stale: a function that no-ops,
// errors after the POST returns, or an external trigger that lapses. The
// only reliable signal is "is the data actually advancing?". For each
// critical table we read max(timestamp) and alert if it's older than the
// budget — this catches staleness REGARDLESS of cause, which is exactly the
// class of failure (woo_orders frozen behind a healthy-looking cron) that
// went unnoticed for 12 days.
const EXPECTED_FRESH_DATA: Array<{
  table:          string
  column:         string   // timestamptz or date column whose max() = freshness
  max_age_hours:  number
  saturday_max_age_hours?: number
  sunday_max_age_hours?:   number
  required:       boolean
  label:          string
}> = [
  // order_date (business signal) not synced_at: a quiet day with zero new
  // orders wouldn't advance synced_at even though the sync ran fine. This
  // store sees 3-9 orders every single day, so 60h has effectively no false
  // positives yet still catches a freeze within ~2.5 days.
  { table: 'woo_orders',         column: 'order_date',    max_age_hours: 60, required: true,  label: 'WooCommerce orders (feeds welcome emails)' },
  // date_modified (Woo's own clock) for the same reason as order_date above.
  // Not required until customer messaging sends live (step 4 flips it).
  { table: 'customer_orders',    column: 'date_modified', max_age_hours: 60, required: false, label: 'Customer orders (feeds customer messaging)' },
  { table: 'customer_rfm',       column: 'updated_at',    max_age_hours: 36, required: true,  label: 'Customer RFM segments (strategist brain + marketing groups)' },
  { table: 'ga4_pages_daily',    column: 'synced_at',     max_age_hours: 40, required: true,  label: 'GA4 analytics' },
  { table: 'meta_ad_daily',      column: 'synced_at',     max_age_hours: 40, required: true,  label: 'Meta ad insights' },
  { table: 'meta_organic_posts', column: 'synced_at',     max_age_hours: 48, required: false, label: 'Meta organic posts' },
  // Content tables only advance when new material exists (a no-RSS-news day
  // is normal), so the budget is deliberately generous + non-critical.
  { table: 'industry_articles',  column: 'summarized_at', max_age_hours: 72, required: false, label: 'Industry intelligence feed' },
  // transaction_date (business signal), not synced_at: the hourly revenue sync
  // re-writes rows constantly, so synced_at would advance even if MFlow stopped
  // returning new documents. Minuto sells every day across POS + EcoSite +
  // back office, so a per-weekday budget catches a freeze within a day without
  // false-positiving on a normal night. Saturday gets 36h: the Friday-to-first-
  // Shabbat-sale gap passed 12h on 2026-10-31 with the sync healthy. Sunday
  // gets 24h: Saturday-evening to first-Sunday-sale was 16.3h on 2026-11-08,
  // again with the sync healthy. Weekdays get 18h: the watchdog runs at 10:00
  // Israel and the first sale usually lands 10:15–12:30, so a normal night
  // (last sale ~19:30–22:00) reads 12–15h — it fired at 13.4h on Wed
  // 2026-11-18 with the sync healthy. 18h still catches a freeze the next day.
  // Google data the agents plan from. Synced twice daily by GitHub Actions
  // (google-sync-daily.yml); 36h allows for GitHub's schedule delays. Search
  // Console went unsynced for 6 months before this check existed.
  { table: 'google_search_console', column: 'synced_at', max_age_hours: 36, required: true, label: 'Google Search Console keywords (SEO agent + strategist)' },
  { table: 'google_ads',            column: 'synced_at', max_age_hours: 36, required: true, label: 'Google Ads performance (advisor + strategist)' },
  // Settings mode of the same twice-daily run. It had no schedule from
  // 2026-10-11 to 2026-12-02 and nothing noticed: conversion actions and
  // campaign settings froze on 2026-10-10.
  { table: 'google_conversion_actions', column: 'synced_at', max_age_hours: 36, required: false, label: 'Google Ads conversion setup (google-sync settings)' },
  // Google Shopping status per product (google-sync merchant block, same
  // twice-daily run). Not required: only the weekly SEO audit reads it, and it
  // reports a stale sync itself (shopping coverage drops after 3 days).
  { table: 'merchant_product_status', column: 'synced_at', max_age_hours: 36, required: false, label: 'Google Shopping status (Merchant Center, SEO audit)' },
  { table: 'mflow_sell_lines',   column: 'transaction_date', max_age_hours: 18, saturday_max_age_hours: 36, sunday_max_age_hours: 24, required: true, label: 'MFlow revenue ledger (single source of revenue truth)' },
]

interface HealthFinding {
  severity: 'WARN' | 'ERROR'
  category: 'cron_silent' | 'cron_missing' | 'cron_disabled' | 'cron_failed' | 'data_stale' | 'task_failure_rate' | 'task_stuck' | 'no_learnings' | 'api_errors' | 'token_expiry' | 'artisan_coverage'
            | 'visual_qa_spike' | 'chat_runaway' | 'edge_crash' | 'edge_timeout_risk' | 'edge_partial' | 'strategist_loop_stuck' | 'budget'
  message:  string
  context?: Record<string, unknown>
}

serve(runLogged('health-watchdog', async (req, _log) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: CORS_HEADERS })
  // Only pg_cron (health-watchdog-daily, service key) may run this: every call
  // emails the owner, files strategist_signals and inserts a seo_tasks row. The
  // gateway's verify_jwt admits the public anon key, so check the caller here.
  if (!(await isServiceCaller(req))) return unauthorized(CORS_HEADERS)
  if (req.method !== 'POST')    return jsonResponse({ error: 'POST only' }, 405)

  const supabase = createClient(SUPABASE_URL, SERVICE_ROLE)
  const findings: HealthFinding[] = []

  // ── 0. Daily "waiting for your approval" email ─────────────────────────
  // Sent once per daily run, only when something waits. Never blocks the
  // health checks. ?action=approval_digest runs only this (for testing).
  const digestOnly = new URL(req.url).searchParams.get('action') === 'approval_digest'
  let digestStatus = 'nothing waiting'
  try {
    const sections = await buildApprovalDigest(supabase)
    if (sections.length > 0) {
      const { subject, html } = renderApprovalDigest(sections)
      digestStatus = await sendOwnerEmail({ subject, html, fromName: 'Minuto CoffeeFlow' })
    }
    console.log(`[health-watchdog] approval digest: ${digestStatus}`)
  } catch (e: any) {
    digestStatus = `error: ${e?.message ?? e}`
    console.warn(`[health-watchdog] approval digest threw: ${digestStatus}`)
  }
  if (digestOnly) return jsonResponse({ ok: true, approval_digest: digestStatus })

  // ── 1. Cron registry health — exists, active, ran, succeeded ──────────
  // Uses cron_job_health (reads cron.job + cron.job_run_details) so we catch
  // the failure that started all this: a job that was NEVER REGISTERED (the
  // migration was written but never applied to prod). A job that doesn't
  // exist or is inactive can't appear in run history, so a run-history-only
  // check is blind to it — we check cron.job directly.
  for (const cron of EXPECTED_CRONS) {
    try {
      const { data, error } = await supabase.rpc('cron_job_health', { p_jobname: cron.jobname })
      if (error) {
        // Fall back to the v1 RPC if the v2 one isn't deployed yet, so the
        // watchdog degrades gracefully rather than going blind on crons.
        console.warn(`[health-watchdog] RPC cron_job_health failed for ${cron.jobname}: ${error.message}`)
        continue
      }
      const row = (data?.[0] ?? null) as
        { active: boolean; schedule: string; last_start: string | null; last_status: string | null
          last_success?: string | null } | null

      // No row → the job does not exist in cron.job at all. THE woo-orders-sync
      // failure mode. Always an ERROR for required jobs.
      if (!row) {
        if (cron.required) {
          findings.push({
            severity: 'ERROR',
            category: 'cron_missing',
            message:  `cron "${cron.jobname}" is NOT registered (no such job in cron.job) — the schedule was never applied or was unscheduled`,
            context:  { jobname: cron.jobname, max_silence_hours: cron.max_silence_hours },
          })
        }
        continue
      }

      // Exists but inactive → it will never fire. Won't show as a failed run.
      if (row.active === false) {
        findings.push({
          severity: cron.required ? 'ERROR' : 'WARN',
          category: 'cron_disabled',
          message:  `cron "${cron.jobname}" exists but is INACTIVE (active=false) — it will not run`,
          context:  { jobname: cron.jobname, schedule: row.schedule },
        })
        continue
      }

      if (!row.last_start) {
        // Registered + active but no run history yet: usually a freshly-created
        // cron that hasn't hit its first scheduled slot. WARN (not ERROR) — the
        // data-freshness check below is the real backstop for whether its
        // output is actually arriving, so this stays informational.
        if (cron.required) {
          findings.push({
            severity: 'WARN',
            category: 'cron_silent',
            message:  `cron "${cron.jobname}" is registered & active but has no runs on record yet (new cron, or pg_cron hasn't executed it)`,
            context:  { jobname: cron.jobname, max_silence_hours: cron.max_silence_hours },
          })
        }
        continue
      }

      const ageHours = (Date.now() - new Date(row.last_start).getTime()) / (3600 * 1000)
      if (ageHours > cron.max_silence_hours) {
        findings.push({
          severity: cron.required ? 'ERROR' : 'WARN',
          category: 'cron_silent',
          message:  `cron "${cron.jobname}" hasn't fired in ${ageHours.toFixed(1)}h (max expected: ${cron.max_silence_hours}h)`,
          context:  { jobname: cron.jobname, last_run: row.last_start, age_hours: ageHours },
        })
      }
      // A SINGLE FAILED RUN IS NOT A DEAD CRON. This check sees only the most
      // recent run, so it cannot tell "stopped working" from "hiccuped once and
      // will retry" — and for a DAILY job that distinction costs a full 24h of
      // ERROR emails about something already fixed, with no action available.
      //
      // 2026-08-26: a project-wide outage failed one run each of
      // industry-intelligence-daily and meta-sync-daily. Both had succeeded on
      // 08-24 and 08-25 and both would retry on schedule, yet the watchdog kept
      // raising two ERRORs because "most recent = failed" stays true until the
      // next day's run.
      //
      // So a failure with a RECENT SUCCESS behind it is treated as transient.
      // Nothing is hidden by this: a job that fails every run stops producing
      // successes, and cron_silent above fires on the job's own
      // max_silence_hours budget. That check is the real death detector; this
      // one is for "it is broken RIGHT NOW and has been for a while".
      //
      // last_success is optional so an older cron_job_health (which does not
      // return it) leaves it undefined — and undefined means "unknown", which
      // keeps the OLD alerting behaviour. A half-applied deploy is noisy, never
      // blind.
      if (row.last_status === 'failed') {
        const successAgeHours = row.last_success
          ? (Date.now() - new Date(row.last_success).getTime()) / (3600 * 1000)
          : Infinity
        const transient = successAgeHours <= cron.max_silence_hours
        if (!transient) {
          findings.push({
            severity: cron.required ? 'ERROR' : 'WARN',
            category: 'cron_failed',
            message:  `cron "${cron.jobname}" most recent run FAILED at ${row.last_start}`
                      + (row.last_success
                          ? ` and has not succeeded in ${successAgeHours.toFixed(1)}h (budget ${cron.max_silence_hours}h)`
                          : ' and has no successful run on record'),
            context:  { jobname: cron.jobname, last_run: row.last_start, status: row.last_status,
                        last_success: row.last_success ?? null, success_age_hours: successAgeHours },
          })
        } else {
          console.log(`[health-watchdog] ${cron.jobname}: last run failed but succeeded `
                      + `${successAgeHours.toFixed(1)}h ago (budget ${cron.max_silence_hours}h) — transient, not reported`)
        }
      }
    } catch (e: any) {
      // Don't let a single cron-check failure kill the whole watchdog.
      console.warn(`[health-watchdog] cron check threw for ${cron.jobname}: ${e?.message ?? e}`)
    }
  }

  // ── 1b. Data-freshness SLOs — the ground-truth staleness check ────────
  for (const src of EXPECTED_FRESH_DATA) {
    try {
      const { data, error } = await supabase
        .from(src.table)
        .select(src.column)
        .order(src.column, { ascending: false, nullsFirst: false })
        .limit(1)
        .maybeSingle()
      if (error) {
        console.warn(`[health-watchdog] freshness query failed for ${src.table}.${src.column}: ${error.message}`)
        continue
      }
      const raw = (data as Record<string, unknown> | null)?.[src.column] as string | null | undefined
      if (!raw) {
        // No rows / null max — for a required source that's a problem in itself.
        if (src.required) {
          findings.push({
            severity: 'ERROR',
            category: 'data_stale',
            message:  `${src.label} (${src.table}.${src.column}) has NO data — table is empty or the column is all-null`,
            context:  { table: src.table, column: src.column },
          })
        }
        continue
      }
      const ageHours = (Date.now() - new Date(raw).getTime()) / (3600 * 1000)
      const budgetHours = freshnessBudgetHours(src, new Date())
      if (ageHours > budgetHours) {
        findings.push({
          severity: src.required ? 'ERROR' : 'WARN',
          category: 'data_stale',
          message:  `${src.label} is STALE — newest ${src.table}.${src.column} is ${ageHours.toFixed(1)}h old (budget: ${budgetHours}h). The sync is not advancing the data even if its cron looks healthy.`,
          context:  { table: src.table, column: src.column, latest: raw, age_hours: ageHours, budget_hours: budgetHours },
        })
      }
    } catch (e: any) {
      console.warn(`[health-watchdog] freshness check threw for ${src.table}: ${e?.message ?? e}`)
    }
  }

  // ── 1d. Strategist closed loop — recommendations stuck mid-loop ─────
  // Every loop state is transient. A row that has not moved in STUCK_HOURS
  // means a worker, the critic or a hand-back is not running.
  try {
    const STUCK_HOURS = 6
    const cutoff = new Date(Date.now() - STUCK_HOURS * 3600 * 1000).toISOString()
    const { data, error } = await supabase
      .from('strategic_recommendations')
      .select('id, status, title, updated_at')
      .in('status', ['drafting', 'awaiting_critique', 'revising', 'exporting'])
      .lt('updated_at', cutoff)
      .limit(20)
    if (error) console.warn(`[health-watchdog] strategist loop check failed: ${error.message}`)
    else if ((data ?? []).length > 0) {
      const rows = data as Array<{ id: string; status: string; title: string; updated_at: string }>
      findings.push({
        severity: 'WARN',
        category: 'strategist_loop_stuck',
        message:  `${rows.length} strategist recommendation(s) stuck mid-loop for over ${STUCK_HOURS}h: ${rows.slice(0, 5).map(r => `${r.status} "${r.title.slice(0, 50)}"`).join('; ')}`,
        context:  { rows: rows.map(r => ({ id: r.id, status: r.status, updated_at: r.updated_at })) },
      })
    }
  } catch (e: any) {
    console.warn(`[health-watchdog] strategist loop check threw: ${e?.message ?? e}`)
  }

  // ── 1e. Innovation scan — did a weekly research report actually land? ──
  // The cron only inserts a deep_research task; seo-worker-research does the
  // work. A scan older than SCAN_MAX_DAYS means the strategist pitches from
  // nothing (it skips pitching on stale research).
  try {
    const SCAN_MAX_DAYS = 9
    const { data, error } = await supabase
      .from('seo_tasks')
      .select('completed_at')
      .eq('task_type', 'deep_research')
      .eq('status', 'completed')
      .eq('brief_data->>innovation_scan', 'true')
      .order('completed_at', { ascending: false, nullsFirst: false })
      .limit(1)
      .maybeSingle()
    if (error) console.warn(`[health-watchdog] innovation scan check failed: ${error.message}`)
    else {
      const last = (data as { completed_at: string | null } | null)?.completed_at ?? null
      // Baseline before any scan has completed: the first one ever queued, so a
      // first scan still in progress gets the same budget instead of alerting.
      // No scan ever queued (migration not applied yet) = silent.
      const { data: firstQueued } = await supabase
        .from('seo_tasks')
        .select('created_at')
        .eq('task_type', 'deep_research')
        .eq('brief_data->>innovation_scan', 'true')
        .order('created_at', { ascending: true })
        .limit(1)
        .maybeSingle()
      const since = last ?? (firstQueued as { created_at: string } | null)?.created_at ?? null
      const ageDays = since ? (Date.now() - new Date(since).getTime()) / 86_400_000 : 0
      if (since && ageDays > SCAN_MAX_DAYS) {
        findings.push({
          severity: 'WARN',
          category: 'data_stale',
          message:  `Innovation scan is STALE: last completed weekly research ${last ? `${ageDays.toFixed(1)} days ago` : 'never'} (budget ${SCAN_MAX_DAYS} days). seo-worker-research may be failing on it.`,
          context:  { last_completed_at: last, budget_days: SCAN_MAX_DAYS },
        })
      }
    }
  } catch (e: any) {
    console.warn(`[health-watchdog] innovation scan check threw: ${e?.message ?? e}`)
  }

  // ── 1c. Artisan coverage — roasts logged without their Artisan file ───
  // A reminder, never an alarm: nothing is broken, someone has uploads to do.
  // Thresholds and wording live in artisan_coverage.ts so they can be tested.
  try {
    const windowHours = 96
    const since = new Date(Date.now() - windowHours * 3600 * 1000).toISOString()

    const { data: recentRoasts, error: roastErr } = await supabase
      .from('roasts')
      .select('id,artisan_uuid')
      .gte('date', since)

    // A missing table/column means the integration isn't live here yet. Stay quiet.
    if (roastErr) {
      console.warn(`[health-watchdog] artisan coverage skipped: ${roastErr.message}`)
    } else {
      findings.push(...artisanCoverageFindings({ recentRoasts: recentRoasts ?? [], windowHours }))
    }
  } catch (e: any) {
    console.warn(`[health-watchdog] artisan coverage check threw: ${e?.message ?? e}`)
  }

  // ── 1f. Monthly AI spend — warn at 80% of the cap, before a run is skipped ──
  try {
    const f = budgetFinding(await getMonthToDateSpendUsd(supabase), BUDGET_CEILING_USD, BUDGET_ALERT_SHARE)
    if (f) findings.push(f)
  } catch (e: any) {
    console.warn(`[health-watchdog] budget check threw: ${e?.message ?? e}`)
  }

  // ── 2. Task failure rate (last 24h) ───────────────────────────────────
  //
  // A CANCELLED TASK IS A DECISION, NOT A FAILURE. seo_tasks has no 'cancelled'
  // status — the chat's cancel_task writes status='failed' with a '[chat-cancel]'
  // prefix on error_msg — so every deliberate cancellation used to count against
  // this rate. Measured 2026-08-26: of all failed rows ever, 101 were
  // '[chat-cancel]' against 80 genuine failures. MORE THAN HALF of the "failure"
  // signal was the admin triaging their own queue, which inverts the metric —
  // the more diligently you clear the queue, the unhealthier the system looks.
  //
  // Concretely: a 41% alert fired with 7 failures of which 6 were bookkeeping.
  // The real rate was 6%.
  //
  // Anything whose error_msg starts with a [bracketed] marker is an annotation,
  // not an independent worker fault. Matching the marker SHAPE rather than one
  // literal keeps future markers excluded automatically. Verified against 90
  // days of real rows — every bracketed message is one of:
  //   [chat-cancel] / [ui-cancel]  the admin killed it; a decision, not a fault
  //   [test-cleanup]               synthetic rows from a verification run
  //   [cascade]                    dropped because its PARENT failed, and that
  //                                parent is already counted, so including the
  //                                child double-counts a single root cause
  // and no genuine worker error starts with '[' — those are all raw exception
  // text. If that ever stops holding this would hide a real failure, so the
  // excluded count is reported in the message and context, never dropped
  // silently.
  const OPERATOR_MARKER = /^\s*\[[a-z0-9 _-]+\]/i
  try {
    const since = new Date(Date.now() - 24 * 3600 * 1000).toISOString()
    const { data: recentTasks } = await supabase
      .from('seo_tasks')
      .select('status, error_msg')
      .gte('created_at', since)
      .limit(500)
    const rows      = (recentTasks ?? []) as Array<{ status: string; error_msg: string | null }>
    const cancelled = rows.filter(t => t.status === 'failed' && OPERATOR_MARKER.test(t.error_msg ?? '')).length
    // Cancellations leave the DENOMINATOR too: a task the admin killed was never
    // given the chance to succeed, so counting it either way skews the rate.
    const total  = rows.length - cancelled
    const failed = rows.filter(t => t.status === 'failed' && !OPERATOR_MARKER.test(t.error_msg ?? '')).length
    const rate   = total > 0 ? failed / total : 0
    if (total >= 5 && rate >= 0.25) {
      findings.push({
        severity: rate >= 0.5 ? 'ERROR' : 'WARN',
        category: 'task_failure_rate',
        message:  `seo_tasks failure rate ${(rate * 100).toFixed(0)}% over last 24h (${failed}/${total}`
                  + `${cancelled > 0 ? `, excluding ${cancelled} operator-cancelled` : ''})`,
        context:  { failed, total, cancelled, rate, since },
      })
    }
  } catch (e: any) {
    console.warn(`[health-watchdog] failure-rate check threw: ${e?.message ?? e}`)
  }

  // ── 3. Stuck tasks (claimed past locked_until + grace) ───────────────
  try {
    const graceCutoff = new Date(Date.now() - 30 * 60 * 1000).toISOString()
    const { data: stuck } = await supabase
      .from('seo_tasks')
      .select('id, task_type, worker_id, locked_until')
      .eq('status', 'processing')
      .lt('locked_until', graceCutoff)
      .limit(50)
    if ((stuck ?? []).length > 0) {
      findings.push({
        severity: 'WARN',
        category: 'task_stuck',
        message:  `${stuck!.length} task(s) stuck in 'processing' past their lock expiry + 30min grace`,
        context:  { count: stuck!.length, samples: stuck!.slice(0, 5) },
      })
    }
  } catch (e: any) {
    console.warn(`[health-watchdog] stuck-task check threw: ${e?.message ?? e}`)
  }

  // ── 4. No autonomous learnings written in 14d ────────────────────────
  // Only meaningful if the loop actually HAD a chance to write one. An
  // orchestrator learning is the OUTPUT of evaluating a matured experiment,
  // so "no learnings" is expected — not a stall — whenever no experiment has
  // yet aged past its min_lookback_days. Gate the warning on the existence of
  // at least one matured (evaluation-eligible) experiment; otherwise stay
  // silent so we don't flag normal early-collection state as a system fault.
  try {
    const fourteenAgo = new Date(Date.now() - 14 * 24 * 3600 * 1000).toISOString()
    const { data: orchLearnings } = await supabase
      .from('seo_learnings')
      .select('id, created_at')
      .eq('created_by', 'orchestrator')
      .gte('created_at', fourteenAgo)
      .limit(1)
    if ((orchLearnings ?? []).length === 0) {
      // How many experiments are still 'collecting' past their own
      // min_lookback_days? (Same per-row date math the evaluator uses in
      // getExperimentsDueForEvaluation.) Only those are the evaluator's
      // unfinished work — counting already-closed (inconclusive/evaluated)
      // experiments made this fire forever on history alone.
      const { data: exps } = await supabase
        .from('seo_experiments')
        .select('id, created_at, min_lookback_days, status')
        .eq('status', 'collecting')
        .limit(500)
      const now = Date.now()
      const matured = (exps ?? []).filter(e => {
        const lookbackDays = (e as { min_lookback_days?: number }).min_lookback_days ?? 7
        const eligibleAt = new Date((e as { created_at: string }).created_at).getTime()
          + lookbackDays * 24 * 3600 * 1000
        return eligibleAt <= now
      })
      // No matured experiment → nothing could have produced a learning yet.
      // Suppress the warning entirely (this is the common false positive).
      if (matured.length > 0) {
        findings.push({
          severity: 'WARN',
          category: 'no_learnings',
          message:  `No autonomous learnings written by orchestrator in last 14 days, while ${matured.length} experiment(s) are still collecting past min_lookback_days — experiment loop may be stalled`,
          context:  { matured_experiments: matured.length },
        })
      }
    }
  } catch (e: any) {
    console.warn(`[health-watchdog] learnings check threw: ${e?.message ?? e}`)
  }

  // ── 5. API error patterns in recent task error_msgs ──────────────────
  try {
    const since = new Date(Date.now() - 48 * 3600 * 1000).toISOString()
    const { data: errs } = await supabase
      .from('seo_tasks')
      .select('error_msg')
      .gte('updated_at', since)
      .not('error_msg', 'is', null)
      .limit(200)
    const flat = (errs ?? []).map(r => r.error_msg as string).join(' | ').toLowerCase()
    const patterns = [
      { needle: 'unauthorized',          category: 'API auth (401)' },
      { needle: 'forbidden',             category: 'API permission (403)' },
      { needle: 'rate limit',            category: 'API rate limit' },
      { needle: 'quota exhausted',       category: 'IG quota exhausted' },
      { needle: 'scope_insufficient',    category: 'OAuth scope insufficient' },
      // Meta's expired/invalid-token errors don't contain "unauthorized" —
      // they read "Session has expired" / "OAuthException" / our own
      // "Meta access token expired … re-auth". Match those so a lapsed 60-day
      // Meta token (the IG-worker 401 cause) raises an alert instead of
      // silently failing IG tasks. Kept in sync with meta-publish's messages.
      { needle: 'access token expired',  category: 'Meta token expired — re-auth needed' },
      { needle: 'session has expired',   category: 'Meta token expired — re-auth needed' },
      { needle: 'oauthexception',        category: 'Meta OAuth error — re-auth needed' },
      { needle: 're-auth via settings',  category: 'Meta token expired — re-auth needed' },
    ]
    // Dedupe by display category — several needles intentionally map to the
    // same category (e.g. the Meta token-expiry phrasings), and we want ONE
    // alert line per distinct problem, not one per matched phrase.
    const seenCategories = new Set<string>()
    for (const p of patterns) {
      if (flat.includes(p.needle) && !seenCategories.has(p.category)) {
        seenCategories.add(p.category)
        findings.push({
          severity: 'ERROR',
          category: 'api_errors',
          message:  `Detected '${p.category}' pattern in recent task errors (last 48h)`,
          context:  { needle: p.needle },
        })
      }
    }
  } catch (e: any) {
    console.warn(`[health-watchdog] api-error scan threw: ${e?.message ?? e}`)
  }

  // ── 5b. OAuth token expiry — warn BEFORE tokens lapse ────────────────
  // The api_errors scan (section 5) is REACTIVE: it only fires once a token is
  // already dead and tasks are failing. This proactive check reads
  // oauth_tokens.expires_at and warns ~7 days ahead so the admin can reconnect
  // on their own schedule instead of via an outage. Meta's long-lived USER
  // token is the usual offender (~60-day TTL, no auto-refresh) — the exact
  // failure that bled silently for 2+ weeks before being caught.
  try {
    const { data: tokens } = await supabase
      .from('oauth_tokens')
      .select('platform, expires_at, refresh_token')
      .not('expires_at', 'is', null)
    const now = Date.now()
    const WARN_WINDOW_MS = 7 * 24 * 3600 * 1000
    for (const t of (tokens ?? []) as Array<{ platform: string; expires_at: string; refresh_token: string | null }>) {
      // Skip tokens that auto-renew. For platforms like Google, expires_at is the
      // SHORT-LIVED access token (~1h TTL) and refresh_token mints a fresh one on
      // every sync — so a lapsed access token is normal, not an outage. Only
      // tokens with NO refresh_token (e.g. Meta's ~60-day user token) represent a
      // connection that genuinely dies on expiry and needs a manual reconnect.
      if (t.refresh_token) continue
      const expMs = new Date(t.expires_at).getTime()
      if (!Number.isFinite(expMs)) continue
      const daysLeft = Math.floor((expMs - now) / 86_400_000)
      const when = t.expires_at.slice(0, 10)
      if (expMs <= now) {
        findings.push({
          severity: 'ERROR',
          category: 'token_expiry',
          message:  `${t.platform} OAuth token EXPIRED ${Math.abs(daysLeft)}d ago (${when}) — reconnect via Settings to restore ${t.platform} publishing/sync`,
          context:  { platform: t.platform, expires_at: t.expires_at, days_left: daysLeft },
        })
      } else if (expMs - now <= WARN_WINDOW_MS) {
        findings.push({
          severity: 'WARN',
          category: 'token_expiry',
          message:  `${t.platform} OAuth token expires in ${daysLeft}d (${when}) — reconnect soon via Settings to avoid an outage`,
          context:  { platform: t.platform, expires_at: t.expires_at, days_left: daysLeft },
        })
      }
    }
  } catch (e: any) {
    console.warn(`[health-watchdog] token-expiry check threw: ${e?.message ?? e}`)
  }

  // ── 5c. Runtime sentinel — bugs that look healthy from the outside ───
  // Detection is pure (runtime_sentinel.ts); this block only fetches rows.
  // Each check is isolated so one failing query can't blind the others.
  const bugDrafts: BugSignalDraft[] = []
  const addSentinel = (fs: SentinelFinding[]) => {
    for (const { signal, ...f } of fs) {
      findings.push(f)
      if (signal) bugDrafts.push(signal)
    }
  }

  // 5c-i. Visual QA loop failure spike — tasks that exhausted every QA attempt.
  try {
    const since = new Date(Date.now() - VISUAL_WINDOW_HOURS * 3600 * 1000).toISOString()
    const { data, error } = await supabase
      .from('seo_tasks')
      .select('id, updated_at, qa_last_critique:result_data->qa_last_critique, slide_qa:result_data->slide_qa')
      .eq('task_type', 'visual_generation')
      .eq('result_data->>review_required', 'true')
      .gte('updated_at', since)
      .limit(200)
    if (error) console.warn(`[health-watchdog] visual QA scan failed: ${error.message}`)
    else addSentinel(visualQaFindings((data ?? []) as FailedVisualTask[]))
  } catch (e: any) {
    console.warn(`[health-watchdog] visual QA scan threw: ${e?.message ?? e}`)
  }

  // 5c-ii. SEO chat runaway loops. 7 days, because a repeat across days is
  // the signal; the 24h counts are derived from the same rows.
  try {
    const since = new Date(Date.now() - 7 * 24 * 3600 * 1000).toISOString()
    const { data, error } = await supabase
      .from('chat_messages')
      .select('session_id, role, content, created_at')
      .gte('created_at', since)
      .or('role.eq.system,content.like.*parent_not_ready*')
      .order('created_at', { ascending: false })
      .limit(500)
    if (error) console.warn(`[health-watchdog] chat loop scan failed: ${error.message}`)
    else addSentinel(chatLoopFindings((data ?? []) as ChatRow[]))
  } catch (e: any) {
    console.warn(`[health-watchdog] chat loop scan threw: ${e?.message ?? e}`)
  }

  // 5c-iii. Edge crashes + killed runs + near-timeouts, from system_logs.
  try {
    const since = new Date(Date.now() - CRASH_WINDOW_HOURS * 3600 * 1000).toISOString()
    const { data: runs, error } = await supabase
      .from('system_log_runs')
      .select('run_id, fn, started_at, duration_ms, status')
      .gte('started_at', since)
      .neq('status', 'success')
      .limit(500)
    // Slow-but-successful runs for the timeout-risk WARN.
    const { data: slowRuns } = await supabase
      .from('system_log_runs')
      .select('run_id, fn, started_at, duration_ms, status')
      .gte('started_at', since)
      .eq('status', 'success')
      .gte('duration_ms', 100_000)
      .limit(100)
    if (error) {
      console.warn(`[health-watchdog] system_logs scan failed: ${error.message}`)
    } else {
      const errorRunIds = (runs ?? []).filter(r => r.status === 'error').map(r => r.run_id).slice(0, 200)
      let lines: LogErrorLine[] = []
      if (errorRunIds.length > 0) {
        const { data: l, error: lErr } = await supabase
          .from('system_logs')
          .select('run_id, event, message, data, error_name, error_stack, run_status')
          .in('run_id', errorRunIds)
          .eq('level', 'error')
          .limit(1000)
        if (lErr) console.warn(`[health-watchdog] system_logs error lines failed: ${lErr.message}`)
        lines = (l ?? []) as LogErrorLine[]
      }
      addSentinel(edgeCrashFindings([...(runs ?? []), ...(slowRuns ?? [])] as LogRun[], lines))

      // Partial runs: finished, but logged a failed step (warn or error).
      const partialRunIds = (runs ?? []).filter(r => r.status === 'partial').map(r => r.run_id).slice(0, 200)
      let partialLines: LogPartialLine[] = []
      if (partialRunIds.length > 0) {
        const { data: pl, error: pErr } = await supabase
          .from('system_logs')
          .select('run_id, level, event, message')
          .in('run_id', partialRunIds)
          .in('level', ['warn', 'error'])
          .limit(1000)
        if (pErr) console.warn(`[health-watchdog] system_logs partial lines failed: ${pErr.message}`)
        partialLines = (pl ?? []) as LogPartialLine[]
      }
      addSentinel(partialRunFindings((runs ?? []) as LogRun[], partialLines))
    }
  } catch (e: any) {
    console.warn(`[health-watchdog] system_logs scan threw: ${e?.message ?? e}`)
  }

  // ── 6. Emit findings → ONE consolidated dynamic_experiment task ──────
  if (findings.length === 0) {
    console.log('[health-watchdog] all healthy, no task created')
    // A healthy run supersedes any earlier report still waiting in the queue.
    const superseded = await closeSupersededHealthAlerts(supabase, null)
    return jsonResponse({ ok: true, healthy: true, findings_count: 0, approval_digest: digestStatus, superseded })
  }

  // Repeating, concrete bugs → strategist_signals for the fixer agent.
  // Deduped (bug_signals.ts); never throws, so it can't block the email.
  const signals = bugDrafts.length > 0 ? await fileBugSignals(supabase, bugDrafts) : []
  for (const s of signals) console.log(`[health-watchdog] bug signal ${s.key}: ${s.filed ? `filed ${s.signal_id}` : 'skipped'} (${s.reason})`)

  const errCount  = findings.filter(f => f.severity === 'ERROR').length
  const warnCount = findings.filter(f => f.severity === 'WARN').length
  const summary   = `Health-watchdog detected ${findings.length} issue(s): ${errCount} ERROR + ${warnCount} WARN.\n\n` +
                    findings.map(f => `  [${f.severity}] ${f.category}: ${f.message}`).join('\n')

  const { data, error } = await supabase
    .from('seo_tasks')
    .insert({
      task_type:    'dynamic_experiment',
      task_subtype: 'health_alert',
      brief_data: {
        description:            summary,
        approval_required:      true,
        estimated_effort_hours: 0.5,
        details: { findings, generated_at: new Date().toISOString() },
      },
      rationale:           `[health-watchdog] ${errCount} ERROR + ${warnCount} WARN`,
      orchestrator_run_id: crypto.randomUUID(),
    })
    .select('id')
    .single()

  // Email the owner regardless of whether the task insert succeeded — the
  // email is the primary alert; the task is the dashboard record. Don't let a
  // failed task insert suppress the email (or vice-versa).
  const emailStatus = await sendAlertEmail(findings, errCount, warnCount)
  console.log(`[health-watchdog] alert email → ${ADMIN_ALERT_EMAIL}: ${emailStatus}`)

  if (error) {
    console.error(`[health-watchdog] task insert failed: ${error.message}`)
    return jsonResponse({ ok: false, error: error.message, email_status: emailStatus, approval_digest: digestStatus, findings, signals }, 500)
  }
  // Today's report replaces the earlier ones (each lists everything still
  // wrong), so only the newest stays in the approvals queue.
  const superseded = await closeSupersededHealthAlerts(supabase, data.id)
  return jsonResponse({ ok: true, healthy: false, findings_count: findings.length, task_id: data.id, email_status: emailStatus, approval_digest: digestStatus, findings, signals, superseded })
}, {
  // Findings are the watchdog's OUTPUT, not its failure: a run that found
  // problems still ends 'success', so the runtime sentinel (which reads
  // system_logs) never reports the watchdog for doing its job. Only counts and
  // categories are logged; finding messages can quote other functions' errors.
  judge: (out) => {
    const findings: Array<{ severity?: string; category?: string }> = Array.isArray(out?.findings) ? out.findings : []
    // A failed send quotes Resend's reply, which can name an address.
    const short = (v: unknown) => (typeof v === 'string' ? redactEmails(v).slice(0, 120) : undefined)
    // email.ts returns 'sent (…)' | 'failed (…)' | 'error: …' | 'skipped (no RESEND_API_KEY)'; anything but sent means no alert.
    const emailFailed = typeof out?.email_status === 'string' && /^(error|fail|skipped)/i.test(out.email_status)
    const digestFailed = typeof out?.approval_digest === 'string' && /^(error|fail)/i.test(out.approval_digest)
    return {
      summary: {
        healthy: out?.healthy, findings_count: out?.findings_count,
        error_findings: findings.filter((f) => f.severity === 'ERROR').length,
        warn_findings: findings.filter((f) => f.severity === 'WARN').length,
        categories: [...new Set(findings.map((f) => f.category).filter(Boolean))].slice(0, 30),
        signals_filed: Array.isArray(out?.signals) ? out.signals.filter((x: any) => x?.filed).length : undefined,
        task_id: out?.task_id, email_status: short(out?.email_status), approval_digest: short(out?.approval_digest),
      },
      warnings: [
        ...(emailFailed ? [['alert_email.fail', 'alert email to the owner did not send', { email_status: short(out?.email_status) }] as [string, string, Record<string, unknown>]] : []),
        ...(digestFailed ? [['approval_digest.fail', 'approval digest email failed', { approval_digest: short(out?.approval_digest) }] as [string, string, Record<string, unknown>]] : []),
      ],
    }
  },
}))

// Close pending health_alert reports older than `keepId` (or all of them when
// a run found nothing). Each report lists every finding still open and the
// owner gets each one by email, so an older one carries nothing the newest
// doesn't. Before this, a pending report was kept forever: 31 had piled up in
// the approvals queue by 2026-12-02. Never throws; returns how many it closed.
// deno-lint-ignore no-explicit-any
async function closeSupersededHealthAlerts(supabase: any, keepId: string | null): Promise<number> {
  try {
    const now = new Date().toISOString()
    let q = supabase
      .from('seo_tasks')
      .update({
        status:       'completed',
        completed_at: now,
        updated_at:   now,
        result_data:  { closed_as: 'superseded', closed_by: 'health-watchdog', superseded_by: keepId },
      })
      .eq('task_type', 'dynamic_experiment')
      .eq('task_subtype', 'health_alert')
      .eq('status', 'pending')
    if (keepId) q = q.neq('id', keepId)
    const { data, error } = await q.select('id')
    if (error) { console.warn(`[health-watchdog] closing superseded alerts failed: ${error.message}`); return 0 }
    const n = Array.isArray(data) ? data.length : 0
    if (n > 0) console.log(`[health-watchdog] closed ${n} superseded health_alert task(s)`)
    return n
  } catch (e: any) {
    console.warn(`[health-watchdog] closing superseded alerts threw: ${e?.message ?? e}`)
    return 0
  }
}

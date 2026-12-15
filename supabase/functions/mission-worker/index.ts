// Minuto SEO Agent — mission worker.
//
// Drives persistent missions: open-ended objectives the agent pursues
// autonomously in the background (see 20260529_agent_missions.sql), long
// after the admin has closed the browser. Cron-invoked (~every 10 min).
//
// ONE reasoning step per tick: the worker claims an active mission, looks
// at its progress + the results of sub-tasks it queued earlier, and makes
// ONE decision — queue more (gated) work, note progress, or declare the
// objective met. Each step is a single Claude call (bounded well under the
// 150s edge wall-clock); a mission spans many ticks.
//
// Everything it queues flows through the normal seo_tasks pipeline and its
// publish gates (blog→drafts, IG→queue-for-review, FAQ→review_required), so
// a mission runs hands-off WITHOUT ever publishing live without the admin.

import { serve } from 'https://deno.land/std@0.168.0/http/server.ts'
import { isServiceCaller, unauthorized } from '../_shared/service_caller.ts'
import { runLogged } from '../_shared/run_logged.ts'
import { createSupabase, insertTasks } from '../seo-agent/db.ts'
import { updateIfOwned } from './ownership.ts'
import { unpostedVisualLabel, visualReuseReason } from './visual_reuse.ts'
import { stripVisualFields } from './ig_post_brief.ts'
import { igVisualAspectProblem, renderedMediaType, resolvePostMediaType } from './ig_format.ts'
import { notesForToday, stampNote, storyAlertDue, utcDay, STORY_ALERT_HOUR_UTC } from './story_daily.ts'
import { isAdImageBrief } from '../_shared/ad_image_purpose.ts'
import {
  callClaude,
  MODEL_ORCHESTRATOR,
  type MessageContentBlock,
  type ToolDefinition,
  type ChatMessage,
} from '../seo-agent/claude.ts'
import { writeBriefing } from '../seo-agent/briefingWriter.ts'
import { fetchMinutoCoffeeCatalog, fetchRecentBlogPosts, type WooProduct } from '../seo-agent/services/cmsApi.ts'
import { fetchTopKeywords } from '../seo-agent/services/googleApi.ts'
import {
  checkCannibalizationForQueue,
  buildCannibalizationConflictBrief,
} from '../seo-agent/cannibalizationCheck.ts'
import { getRecentLearnings } from '../seo-agent/db.ts'
import { buildBrandIndex, screenHeroProduct } from '../seo-agent/services/brandGuard.ts'
import { getCalendarContext, renderCalendarBlock } from '../seo-agent/services/calendarContext.ts'
import {
  getActiveStoryThemeLock,
  screenStoryScene,
  renderStoryLockPolicy,
  type StoryThemeLock,
} from '../seo-agent/services/storyThemeLock.ts'
import {
  SCENE_REPEAT_DAYS,
  fetchRecentIgScenes,
  findRepeatedScene,
  renderRecentScenesBlock,
  type RecentScene,
} from '../seo-agent/services/sceneRepeat.ts'
import type { MissionRow, MissionState, NewSeoTask } from '../seo-agent/types.ts'
import {
  applyPlannedShot, classifyIgImage, lifestyleShotConflict, mixRefusal, plannerShotInstructions, weeklyMixInstructions, withIgDestination, type WeekMixCounts,
} from '../_shared/shot_library.ts'

const CORS = {
  'Access-Control-Allow-Origin':  '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
}
function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { ...CORS, 'Content-Type': 'application/json' } })
}

// Max sub-tasks allowed in-flight (pending/processing) before the worker
// stops queuing more and waits — prevents a mission from flooding the queue.
const MAX_INFLIGHT = 3

// ── Daily IG cadence (standing mission) ───────────────────────────────────
// A mission whose state.kind === 'daily_ig_cadence' is a PERPETUAL standing
// cadence rather than a finite objective: it tops up Minuto's Instagram to a
// daily target, never auto-completes, and resets its count each UTC day. The
// worker feeds it today's progress so it paces itself instead of front-loading
// the whole day. Everything still flows through queue_for_review — this only
// drafts posts into the review queue, it never publishes.
// state.kind value (stored on the mission row — do NOT change the string).
const IG_CADENCE_KIND      = 'daily_ig_cadence'
// Cadence targets. STORY is a DAILY quota; FEED is a WEEKLY quota spread across
// the week (NOT per day — historically these were mis-encoded as per-day, which
// is what made the cadence queue 3–4 feeds every single day).
const IG_STORY_PER_DAY     = 1   // 1 story / day        (resets UTC midnight)
const IG_FEED_PER_WEEK_MIN = 3   // 3–4 feed posts / WEEK (resets Sun 00:00 UTC)
const IG_FEED_PER_WEEK_MAX = 4
const IG_FEED_MAX_PER_DAY  = 1   // never queue >1 feed in a day — spread the week out
// HARD daily ceiling on IG-destined visual renders, independent of whether
// posts ever commit. The cadence's pacing is derived from committed
// instagram_post tasks, but the mission's actual per-tick action is queuing
// VISUALS — previously uncapped. When IG posts never commit (e.g. visuals stay
// flagged for review) the pacing signal never advanced and the mission queued
// ~2 visuals/tick × ~144 ticks/day = hundreds of renders. A healthy day needs
// at most 1 story + 1 feed = 2 renders; this 4 leaves headroom for a couple of
// re-queues and is purely a runaway brake. Counts ALL IG visuals (every status,
// incl. worker-spawned brief-regens) created this UTC day. Resets UTC midnight.
const IG_VISUAL_DAILY_CAP  = 4
// No-repeat window for the FEATURED COFFEE: the mission must not feature the same
// bean on Instagram twice within this many days, or posts cannibalize each other
// (e.g. two Sweet Leona feed posts in one day). The catalog has ~16 coffees, so a
// 7-day window (~3-5 posts) always leaves plenty to rotate through.
const IG_PRODUCT_REPEAT_DAYS = 7

// Normalize a product_name for dedup comparison (the mission copies exact catalog
// names, so trim + lowercase is enough for an exact match).
const normProduct = (s: string) => s.trim().toLowerCase()

// Coffees featured on Instagram within the window — read off the product_name of
// ig_post visuals (set for bag_hero AND product-centric no_bag scenes). Lets the
// mission avoid re-featuring a bean, and backs the hard queue-time dedup. Guarded;
// a failure returns [] (degrades to "no recent history" — never blocks the step).
async function fetchRecentlyFeaturedIgProducts(
  supabase: ReturnType<typeof createSupabase>, sinceIso: string,
): Promise<string[]> {
  try {
    const { data } = await supabase
      .from('seo_tasks')
      .select('brief_data')
      .eq('task_type', 'visual_generation')
      .gte('created_at', sinceIso)
      .limit(400)
    const names = new Set<string>()
    for (const v of (data ?? []) as Array<{ brief_data: Record<string, unknown> | null }>) {
      const b = v.brief_data as { destination?: unknown; product_name?: unknown; shot_slots?: { product_names?: unknown } } | null
      if (String(b?.destination ?? '').toLowerCase() !== 'ig_post') continue
      if (isAdImageBrief(b)) continue   // a Meta ad image, not an IG post
      const pn = String(b?.product_name ?? '').trim()
      if (pn) names.add(pn)
      // A shot with 2-3 bags features every one of them (owner, 2026-11-18).
      const more = b?.shot_slots?.product_names
      if (Array.isArray(more)) for (const n of more) { const t = String(n ?? '').trim(); if (t) names.add(t) }
    }
    return [...names]
  } catch (e: any) {
    console.warn(`[mission-worker] recent-IG-products fetch failed: ${e?.message ?? e}`)
    return []
  }
}

// SHOT LIBRARY (docs/image-pipeline/plan.md). Off: IG visuals keep their pick
// as planned_shot and render on the legacy path; seo-worker-visual reads the
// same project-wide secret.
const SHOT_LIBRARY_ENABLED = Deno.env.get('SHOT_LIBRARY_ENABLED') === 'true'

// The caption on a parent visual's brief. Caption first: the mission writes the
// caption with the visual, so the post that follows can reuse it verbatim.
async function parentVisual(
  supabase: ReturnType<typeof createSupabase>, parentId: string,
): Promise<{ brief: Record<string, unknown> | null; result: Record<string, unknown> | null }> {
  const obj = (v: unknown) => v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : null
  try {
    const { data, error } = await supabase
      .from('seo_tasks').select('brief_data, result_data').eq('id', parentId).maybeSingle()
    if (error) throw new Error(error.message)
    return { brief: obj(data?.brief_data), result: obj(data?.result_data) }
  } catch (e: any) {
    console.warn(`[mission-worker] parent brief lookup failed: ${e?.message ?? e}`)
    return { brief: null, result: null }
  }
}

// Why a visual can't parent another instagram_post, or null if it can (the
// rule lives in visual_reuse.ts). A lookup failure returns null — the guard
// fails open rather than blocking the day's post on a transient read error.
async function checkParentAlreadyPosted(
  supabase: ReturnType<typeof createSupabase>, parentId: string, postedThisStep: Set<string>,
): Promise<string | null> {
  if (postedThisStep.has(parentId)) return 'is already being posted in this step'
  try {
    const [{ data: posts, error }, { data: vis }] = await Promise.all([
      supabase.from('seo_tasks')
        .select('id, status, brief_data')
        .eq('task_type', 'instagram_post')
        .eq('parent_task_id', parentId)
        .limit(1),
      supabase.from('seo_tasks').select('created_at').eq('id', parentId).maybeSingle(),
    ])
    if (error) throw new Error(error.message)
    const prior = ((posts ?? []) as Array<{ id: string; status: string; brief_data: Record<string, unknown> | null }>)
      .map(p => ({ id: p.id, status: p.status, media_type: typeof p.brief_data?.media_type === 'string' ? p.brief_data.media_type as string : null }))
    return visualReuseReason(prior, (vis as { created_at?: string } | null)?.created_at ?? null)
  } catch (e: any) {
    console.warn(`[mission-worker] parent-reuse check failed: ${e?.message ?? e}`)
    return null
  }
}

// Today's story, committed by code: a finished story render from today with
// no post gets its story post here, without waiting for the model to do it
// (owner, 2026-12-15: a story every day; publishing it is the owner's call).
// The post goes to review like any other. Same guards as the model's path:
// one render one post, the caption written with the visual, media_type story.
async function autoCommitStory(
  supabase: ReturnType<typeof createSupabase>, missionId: string, visualId: string,
): Promise<{ taskId: string | null; note: string }> {
  try {
    const reuse = await checkParentAlreadyPosted(supabase, visualId, new Set())
    if (reuse) return { taskId: null, note: `(auto story: did not post visual ${visualId} — it ${reuse}.)` }
    const parent = await parentVisual(supabase, visualId)
    if (parent.result?.rejected_via_ui_at) return { taskId: null, note: `(auto story: did not post visual ${visualId} — the owner rejected it in the inbox.)` }
    const caption = typeof parent.brief?.caption_he === 'string' ? parent.brief.caption_he.trim() : ''
    if (!caption) return { taskId: null, note: `(auto story: did not post visual ${visualId} — it has no caption_he.)` }
    const inserted = await insertTasks(supabase, [{
      task_type:  'instagram_post',
      brief_data: { caption_he: caption, media_type: 'story' } as NewSeoTask['brief_data'],
      rationale:  `[mission ${missionId.slice(0, 8)}] today's story: the finished story render ${visualId}, committed automatically`,
      parent_task_id: visualId,
      orchestrator_run_id: crypto.randomUUID(),
    }])
    const id = inserted[0]?.id ?? null
    return id
      ? { taskId: id, note: `Queued today's story automatically: instagram_post ${id} (media_type story) for the finished story render ${visualId}. It is waiting for review; today's story is done.` }
      : { taskId: null, note: `(auto story: insert for visual ${visualId} returned no id.)` }
  } catch (e: any) {
    return { taskId: null, note: `(auto story: failed for visual ${visualId}: ${e?.message ?? e})` }
  }
}

// Completed IG-destined visuals created today that have NO instagram_post child
// yet — a render that SUCCEEDED but was never committed into a post. This stranded
// the 2026-06-23 story: a product-free story image rendered at 00:02, but the
// mission then looped on product selection and never posted it, so the day ended
// with a perfectly good unused render. Surfaced in the prompt (and unblocks the
// idle short-circuit) so the mission commits the existing render instead of
// re-deriving — and instead of wasting a fresh render slot under the daily cap.
// Guarded: any failure returns [] (degrades to "nothing to commit", never blocks).
async function fetchUncommittedIgVisuals(
  supabase: ReturnType<typeof createSupabase>, sinceIso: string,
): Promise<Array<{ id: string; aspect: string; productName: string | null }>> {
  try {
    const { data: vis } = await supabase
      .from('seo_tasks')
      .select('id, brief_data, result_data')
      .eq('task_type', 'visual_generation')
      .eq('status', 'completed')
      .gte('created_at', sinceIso)
      .limit(50)
    const igVis = ((vis ?? []) as Array<{ id: string; brief_data: Record<string, unknown> | null; result_data: Record<string, unknown> | null }>)
      .filter(v => String((v.brief_data as { destination?: unknown } | null)?.destination ?? '').toLowerCase() === 'ig_post')
      // A Meta ad image (brain chat, make_ad_image) has no post by design;
      // posting it to Instagram would publish an ad creative as a story.
      .filter(v => !isAdImageBrief(v.brief_data))
    if (igVis.length === 0) return []
    const { data: posts } = await supabase
      .from('seo_tasks')
      .select('parent_task_id')
      .eq('task_type', 'instagram_post')
      .gte('created_at', sinceIso)
      .limit(100)
    const committed = new Set(
      ((posts ?? []) as Array<{ parent_task_id: string | null }>)
        .map(p => p.parent_task_id).filter(Boolean) as string[]
    )
    return igVis
      .filter(v => !committed.has(v.id))
      .map(v => ({
        id:          v.id,
        // What was rendered, not what the brief said: a brief with no aspect
        // renders as a story (ig_format.ts).
        aspect:      renderedMediaType(v.brief_data, v.result_data) === 'story'
          ? 'story'
          : String((v.brief_data as { aspect?: unknown } | null)?.aspect ?? '').toLowerCase(),
        productName: ((v.brief_data as { product_name?: unknown } | null)?.product_name as string | null) ?? null,
      }))
  } catch (e: any) {
    console.warn(`[mission-worker] uncommitted-IG-visuals fetch failed: ${e?.message ?? e}`)
    return []
  }
}

// Compute the cadence state: today's story count (daily quota), this week's
// feed count (weekly quota), and today's IG render volume (for the runaway
// brake). Committed instagram_post tasks count toward quota at any status (a
// queued post counts even while it renders). All guarded; a query failure
// yields zeros (mission behaves as if nothing's done yet — safe, the daily
// render cap + MAX_INFLIGHT still throttle). The week resets Sunday 00:00 UTC.
async function computeIgCadence(supabase: ReturnType<typeof createSupabase>) {
  const dayStart = new Date(); dayStart.setUTCHours(0, 0, 0, 0)
  const dayIso = dayStart.toISOString()
  const dayIndex = dayStart.getUTCDay()                 // 0 = Sun … 6 = Sat
  const weekStart = new Date(dayStart); weekStart.setUTCDate(weekStart.getUTCDate() - dayIndex)
  const weekIso = weekStart.toISOString()
  let storiesToday = 0, feedsToday = 0, feedsThisWeek = 0, igVisualsToday = 0, igVisualsInFlight = 0, igStoryVisualsToday = 0
  // This week's IG images by kind, for the owner's weekly mix (2026-11-18).
  const weekMix: WeekMixCounts = { lifestyle: 0, real_place: 0, other: 0 }
  try {
    // instagram_post tasks since the start of THIS week (covers today too).
    const { data: igTasks } = await supabase
      .from('seo_tasks')
      .select('brief_data, created_at')
      .eq('task_type', 'instagram_post')
      .gte('created_at', weekIso)
      .limit(200)
    for (const t of (igTasks ?? []) as Array<{ brief_data: Record<string, unknown> | null; created_at: string }>) {
      const mt = String((t.brief_data as { media_type?: unknown } | null)?.media_type ?? '').toLowerCase()
      const isToday = t.created_at >= dayIso
      if (mt === 'story') { if (isToday) storiesToday++ }
      else { feedsThisWeek++; if (isToday) feedsToday++ }
    }
    // ALL IG-destined visuals created today (every status, incl. completed +
    // worker-spawned brief-regens) so the daily render cap sees the full
    // volume; split out the still-in-flight subset for pacing context.
    const { data: vis } = await supabase
      .from('seo_tasks')
      .select('brief_data, status')
      .eq('task_type', 'visual_generation')
      .gte('created_at', dayIso)
      .limit(400)
    for (const v of (vis ?? []) as Array<{ brief_data: Record<string, unknown> | null; status: string }>) {
      if (String((v.brief_data as { destination?: unknown } | null)?.destination ?? '').toLowerCase() !== 'ig_post') continue
      if (isAdImageBrief(v.brief_data)) continue
      igVisualsToday++
      if (String((v.brief_data as { aspect?: unknown } | null)?.aspect ?? '').toLowerCase() === 'story') igStoryVisualsToday++
      if (v.status === 'pending' || v.status === 'processing') igVisualsInFlight++
    }
    const { data: weekVis } = await supabase
      .from('seo_tasks')
      .select('brief_data, status, result_data->art_direction->>space')
      .eq('task_type', 'visual_generation')
      .eq('brief_data->>destination', 'ig_post')
      .neq('status', 'failed')
      .gte('created_at', weekIso)
      .limit(400)
    for (const v of (weekVis ?? []) as Array<{ brief_data: Record<string, unknown> | null; space?: string | null }>) {
      if (isAdImageBrief(v.brief_data)) continue
      if (Array.isArray((v.brief_data as { slides?: unknown } | null)?.slides)) { weekMix.other++; continue }
      weekMix[classifyIgImage(v.brief_data as Parameters<typeof classifyIgImage>[0], v.space)]++
    }
  } catch (e: any) {
    console.warn(`[mission-worker] IG-cadence count failed: ${e?.message ?? e}`)
  }
  const storyRemainingToday  = Math.max(0, IG_STORY_PER_DAY - storiesToday)
  const feedRemainingWeekMin = Math.max(0, IG_FEED_PER_WEEK_MIN - feedsThisWeek)
  const feedRemainingWeekMax = Math.max(0, IG_FEED_PER_WEEK_MAX - feedsThisWeek)
  // Spread the week's feeds with a linear pace: by the end of day N (1-indexed
  // within the Sun-started week) we want ceil(min × N/7) feeds out. A feed is
  // "due today" only if we're behind that pace AND haven't queued one today
  // (≤1 feed/day). Yields ~Sun/Tue/Thu posting, self-catches-up if the mission
  // was idle, and never front-loads the week.
  const pacedFeedTarget = Math.ceil(IG_FEED_PER_WEEK_MIN * (dayIndex + 1) / 7)
  const feedDueToday = feedsThisWeek < pacedFeedTarget && feedsToday < IG_FEED_MAX_PER_DAY
  // Today's cadence is satisfied when the story is queued and no feed is due.
  const dayQuotaMet = storyRemainingToday === 0 && !feedDueToday
  // Hard ceiling on render volume, independent of whether posts ever commit.
  const visualCapHit = igVisualsToday >= IG_VISUAL_DAILY_CAP
  return {
    storiesToday, feedsToday, feedsThisWeek, igVisualsToday, igVisualsInFlight, igStoryVisualsToday,
    weekMix, dayIndex,
    storyRemainingToday, feedRemainingWeekMin, feedRemainingWeekMax,
    pacedFeedTarget, feedDueToday, dayQuotaMet, visualCapHit,
  }
}

const TOOLS: ToolDefinition[] = [
  {
    name: 'queue_subtask',
    description: 'Queue ONE unit of work toward the mission. It flows through the normal pipeline + publish gates (nothing goes live without the admin). Queue at most 1-3 per step, then WAIT for results before queuing dependent work.',
    input_schema: {
      type: 'object',
      properties: {
        task_type:  { type: 'string', description: 'text_generation | visual_generation | instagram_post | technical_seo | deep_research | dynamic_experiment' },
        brief_data: { type: 'object', description: 'Brief payload matching the task_type (see types.ts).' },
        rationale:  { type: 'string', description: 'One line: how this advances the mission.' },
        parent_task_id: { type: 'string', description: 'Optional UUID of a prior sub-task this one depends on. REQUIRED for instagram_post: set it to the completed visual_generation sub-task whose image/carousel this post publishes (the IG worker rejects an instagram_post with no parent). Use the sub-task IDs shown in the "SUB-TASKS YOU\'VE QUEUED" list.' },
      },
      required: ['task_type', 'brief_data', 'rationale'],
    },
  },
  {
    name: 'note_progress',
    description: 'Record a short progress note / observation for your future self and the admin. Use when the right move this step is to WAIT for queued sub-tasks, or to capture a finding. No external effect.',
    input_schema: {
      type: 'object',
      properties: { note: { type: 'string', description: 'One or two sentences.' } },
      required: ['note'],
    },
  },
  {
    name: 'complete_mission',
    description: 'Declare the objective met (or no further meaningful progress possible). Ends the mission. Provide a summary of what was accomplished.',
    input_schema: {
      type: 'object',
      properties: { summary: { type: 'string', description: 'What the mission achieved (or why it is stopping).' } },
      required: ['summary'],
    },
  },
]

serve(runLogged('mission-worker', async (req, log) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: CORS })
  // Only cron and other functions run this. The gateway's verify_jwt still admits
  // the public anon key, so the caller is checked here.
  if (!(await isServiceCaller(req))) return unauthorized(CORS)
  if (req.method !== 'POST')    return json({ error: 'POST only' }, 405)

  const workerId = `mission-${crypto.randomUUID().slice(0, 8)}`
  const supabase = createSupabase()
  const nowIso = new Date().toISOString()

  // ── 1. Claim one active mission (expired-lock self-heal) ────────────
  const { data: candidates, error: selErr } = await supabase
    .from('agent_missions')
    .select('*')
    .eq('status', 'active')
    .or(`locked_until.is.null,locked_until.lt.${nowIso}`)
    .order('last_step_at', { ascending: true, nullsFirst: true })
    .limit(3)
  if (selErr) return json({ processed: 0, worker_id: workerId, error: selErr.message }, 500)
  if (!candidates || candidates.length === 0) return json({ processed: 0, worker_id: workerId })

  let mission: MissionRow | null = null
  const lockUntil = new Date(Date.now() + 8 * 60_000).toISOString()
  for (const c of candidates as MissionRow[]) {
    // Optimistic claim: only succeed if the row is STILL in the exact state
    // we saw it in (no one else re-locked between SELECT and UPDATE).
    // Using .or() here was a footgun: PostgREST's UPDATE+RETURNING with .or()
    // sometimes returned null even though the row WAS updated, leaving the
    // mission locked but the worker thinking it didn't claim it (→ processed:0,
    // → mission stuck forever). Conditional .eq/.is is the same pattern as
    // claimNextTask's stale-lock reclaim and is unambiguous.
    let updQ = supabase
      .from('agent_missions')
      .update({ locked_until: lockUntil, worker_id: workerId, updated_at: nowIso })
      .eq('id', c.id)
      .eq('status', 'active')
    updQ = c.locked_until === null
      ? updQ.is('locked_until', null)
      : updQ.eq('locked_until', c.locked_until)
    const { data: locked } = await updQ.select().maybeSingle()
    if (locked) { mission = locked as MissionRow; break }
  }
  if (!mission) return json({ processed: 0, worker_id: workerId })
  console.log(`[mission-worker] ${workerId} claimed mission ${mission.id} step ${mission.steps_taken}/${mission.max_steps}`)

  const state: MissionState = (mission.state ?? {}) as MissionState
  const queuedIds = Array.isArray(state.queued_task_ids) ? state.queued_task_ids : []
  const isDailyIgCadence = (state as { kind?: unknown }).kind === IG_CADENCE_KIND

  // ── 2. Gather the status/results of sub-tasks queued earlier ────────
  let inflight = 0
  let subtaskSummary = '(no sub-tasks queued yet)'
  if (queuedIds.length > 0) {
    const { data: subs } = await supabase
      .from('seo_tasks')
      .select('id, task_type, status, rationale, result_data, error_msg, created_at, destination:brief_data->>destination')
      .in('id', queuedIds.slice(-30))
    const rows = (subs ?? []) as Array<{ id: string; task_type: string; status: string; rationale: string | null; result_data: any; error_msg: string | null; created_at: string | null; destination: string | null }>
    inflight = rows.filter(r => r.status === 'pending' || r.status === 'processing').length

    // Mark visuals that already have an instagram_post as SPENT, so the mission
    // never queues a second post for the same image. Without this the list
    // showed a completed visual as just "(completed)", and the model kept
    // re-publishing it. (Rescued from production, where it ran outside git.)
    // Any post spends it, cancelled ones included: a post the owner cancels
    // in chat is marked failed, and skipping failed posts here is how one
    // image became the story three times (2026-11-23..26).
    const postedVisuals = new Map<string, string>()
    const doneVisualIds = rows
      .filter(r => r.task_type === 'visual_generation' && r.status === 'completed')
      .map(r => r.id)
    if (doneVisualIds.length > 0) {
      const { data: posts } = await supabase
        .from('seo_tasks')
        .select('parent_task_id, created_at, brief_data')
        .eq('task_type', 'instagram_post')
        .in('parent_task_id', doneVisualIds)
      for (const p of (posts ?? []) as Array<{ parent_task_id: string; created_at: string; brief_data: any }>) {
        // No media_type publishes as a feed post (organic-worker-instagram's
        // default), so say "feed_image", never a vague "post" the model can
        // read as the story (2026-12-14).
        const mt = String(p.brief_data?.media_type ?? 'feed_image')
        postedVisuals.set(p.parent_task_id, `as ${mt === 'story' ? 'a STORY' : `a FEED post (${mt})`} ${String(p.created_at).slice(0, 10)}`)
      }
    }

    subtaskSummary = rows.map(r => {
      const posted = postedVisuals.get(r.id)
      if (posted) return `- [${r.status}] ${r.task_type} (${r.id}) → ALREADY POSTED (${posted}). Spent: never queue another instagram_post for it.`
      const rd = r.result_data ?? {}
      // A finished IG render with no post is NOT a story or a post. Labelled
      // as such, never "(awaiting admin review)" — see unpostedVisualLabel.
      if (r.task_type === 'visual_generation' && r.status === 'completed' &&
          String(r.destination ?? rd.destination ?? '').toLowerCase() === 'ig_post') {
        return `- [${r.status}] ${r.task_type} (${r.id}) — ${(r.rationale ?? '').slice(0, 70)} → ${unpostedVisualLabel(r.created_at, !!rd.review_required)}`
      }
      // Surface the FAILURE REASON for failed tasks. Without this the mission
      // only saw "[failed] deep_research" with no cause, so it re-queued the
      // same malformed brief forever. Now it can read the gate error (e.g.
      // "brief.question is required") and correct the next sub-task.
      const out = r.status === 'failed'
          ? `FAILED — ${(r.error_msg ?? 'unknown error').slice(0, 220)}`
        : typeof rd.final_text === 'string' ? rd.final_text.slice(0, 300)
        : rd.review_required ? '(awaiting admin review)'
        : r.status === 'completed' ? '(completed)' : ''
      // FULL task UUID (not an 8-char slice) so the mission can reference it
      // in notes/escalations and the admin can look it up via get_task_details.
      return `- [${r.status}] ${r.task_type} (${r.id}) — ${(r.rationale ?? '').slice(0, 70)}${out ? ` → ${out}` : ''}`
    }).join('\n')
  }

  // ── 2.35 Standing instructions + calendar ───────────────────────────────
  // This worker queues the DAILY IG STORY, and until 2026-09-23 it read
  // seo_learnings not at all. Every "never do X in a story" the admin recorded
  // in chat went to the orchestrator, which does not queue the daily story —
  // so the espresso/latte-art request of 2026-09-17 had literally no path to
  // the code that acts on it, and French press, siphon, cezve and cupping-bowl
  // stories kept shipping for a week. Same for the calendar: nothing here ever
  // said what day it was.
  //
  // Scopes match the orchestrator's, minus the ones its own prompt owns.
  // Everything is guarded — a failure costs context, never the step.
  const [learnings, calendar, storyLock] = await Promise.all([
    getRecentLearnings(supabase, {
      scopes: ['visual_style', 'render_strategy', 'content_topic', 'other'],
      limit: 60,
    }).catch((e: any) => { console.warn(`[mission-worker] learnings fetch failed: ${e?.message ?? e}`); return [] }),
    getCalendarContext().catch((e: any) => {
      console.warn(`[mission-worker] calendar fetch failed: ${e?.message ?? e}`)
      return null
    }),
    getActiveStoryThemeLock(supabase, new Date().toISOString().slice(0, 10))
      .catch((e: any) => { console.warn(`[mission-worker] story lock fetch failed: ${e?.message ?? e}`); return null }),
  ])

  const learningsBlock = learnings.length === 0
    ? ''
    : `=== STANDING INSTRUCTIONS (recorded by the admin; newest first) ===\n` +
      `These are durable rules. Honour every one of them in anything you queue. When two conflict, the NEWER one wins.\n` +
      `They constrain HOW you execute, not WHICH subjects you may cover — brew method, season and holiday angles remain your call.\n\n` +
      [...learnings]
        .sort((a, b) => (b.created_at ?? '').localeCompare(a.created_at ?? ''))
        .map(l => `  • [${(l.created_at ?? '').slice(0, 10)}] (${l.scope}) ${l.insight}`)
        .join('\n') + '\n\n'

  const calendarBlock = calendar ? `${renderCalendarBlock(calendar)}\n\n` : ''

  // ── 2.4 IG cadence — compute progress + idle short-circuit ──────────────
  // For the standing cadence mission, compute today's story progress + this
  // week's feed progress so we can (a) feed the LLM an explicit "still needed"
  // target and (b) skip the Claude reasoning step entirely on the many ticks
  // where today's cadence is already satisfied (or the daily render cap is hit)
  // and nothing is in-flight — otherwise this mission burns ~144 Claude
  // calls/day doing nothing.
  let igCadenceBlock = ''
  const cadenceNotes: string[] = []   // notes from the cadence block, added to this step's
  let cadence: Awaited<ReturnType<typeof computeIgCadence>> | null = null
  let actionableOrphans: Awaited<ReturnType<typeof fetchUncommittedIgVisuals>> = []
  if (isDailyIgCadence) {
    const c = await computeIgCadence(supabase)
    cadence = c
    const dayStartIso = (() => { const d = new Date(); d.setUTCHours(0, 0, 0, 0); return d.toISOString() })()
    // Completed-but-uncommitted IG visuals worth posting RIGHT NOW: a story orphan
    // only if today's story quota isn't met, a feed orphan only if the weekly feed
    // cap isn't reached. Filtering by quota here keeps the mission from committing a
    // 2nd/3rd story off leftover renders (the 2026-06-24 over-commit) AND keeps the
    // idle short-circuit from waking every tick over orphans it isn't allowed to post.
    const orphans = await fetchUncommittedIgVisuals(supabase, dayStartIso)
    actionableOrphans = orphans.filter(v => v.aspect === 'story'
      ? c.storyRemainingToday > 0
      : c.feedsThisWeek < IG_FEED_PER_WEEK_MAX)
    const now = new Date()
    // A missing story is told to the owner once a day, in the afternoon.
    const alertState = state as MissionState & { story_alert_day?: string }
    if (storyAlertDue(c.storyRemainingToday, now, alertState.story_alert_day)) {
      try {
        await writeBriefing(supabase, {
          subtype: 'health_alert',
          title:   `⚠️ No Instagram story yet today (${utcDay(now)})`,
          body:    `By ${STORY_ALERT_HOUR_UTC}:00 UTC no story post has been queued today. Story renders today: ${c.igStoryVisualsToday}, still rendering: ${c.igVisualsInFlight}, renders today ${c.igVisualsToday}/${IG_VISUAL_DAILY_CAP}. The cadence mission keeps trying; check its notes if none arrives.`,
          context: { mission_id: mission.id, type: 'story_missing', day: utcDay(now) },
        })
        alertState.story_alert_day = utcDay(now)
        await updateIfOwned(supabase, mission.id, workerId, { state: { ...alertState } })
      } catch (e: any) {
        console.warn(`[mission-worker] story-missing alert failed: ${e?.message ?? e}`)
      }
    }
    // A finished story render with no post: post it now, no model call. Only
    // the mission's own renders: a visual the admin chat made is posted by the chat.
    const storyOrphan = c.storyRemainingToday > 0
      ? actionableOrphans.find(v => v.aspect === 'story' && queuedIds.includes(v.id))
      : undefined
    if (storyOrphan) {
      const auto = await autoCommitStory(supabase, mission.id, storyOrphan.id)
      if (auto.taskId) {
        await updateIfOwned(supabase, mission.id, workerId, {
          state: {
            ...alertState,
            progress_notes:  [...(state.progress_notes ?? []), stampNote(auto.note, now)].slice(-50),
            queued_task_ids: [...queuedIds, auto.taskId].slice(-100),
          },
          steps_taken:  mission.steps_taken + 1,
          last_step_at: now.toISOString(),
          updated_at:   now.toISOString(),
          locked_until: null,
          worker_id:    null,
        })
        console.log(`[mission-worker] ${workerId} auto-committed today's story ${auto.taskId} (visual ${storyOrphan.id})`)
        return json({ processed: 1, worker_id: workerId, mission_id: mission.id, ok: true, auto_story: auto.taskId, queued_now: 1 })
      }
      cadenceNotes.push(auto.note)
    }
    // Cheap idle short-circuit: skip the Claude call entirely when nothing is
    // in-flight AND either today's cadence is met OR the hard render cap is hit
    // (the latter stops the runaway when posts never commit — no amount of
    // additional reasoning should queue more renders today).
    // BUT never idle while an ACTIONABLE orphan is waiting: that's a finished render
    // that still owes a post, and committing it needs no new render (so the cap is
    // irrelevant). Skipping the Claude call here is exactly what stranded the
    // 2026-06-23 story (cap hit + story visual ready + no post).
    if ((c.dayQuotaMet || c.visualCapHit) && inflight === 0 && actionableOrphans.length === 0) {
      const why = c.dayQuotaMet ? "today's cadence met" : `render cap hit (${c.igVisualsToday}/${IG_VISUAL_DAILY_CAP})`
      await updateIfOwned(supabase, mission.id, workerId, {
        steps_taken:  mission.steps_taken + 1,
        last_step_at: new Date().toISOString(),
        updated_at:   new Date().toISOString(),
        locked_until: null,
        worker_id:    null,
      })
      console.log(`[mission-worker] ${workerId} IG-cadence ${why} (story ${c.storiesToday}/${IG_STORY_PER_DAY} today, feed ${c.feedsThisWeek}/${IG_FEED_PER_WEEK_MIN}-${IG_FEED_PER_WEEK_MAX} wk, ${c.igVisualsToday} renders) — idle tick, no Claude call`)
      return json({ processed: 1, worker_id: workerId, mission_id: mission.id, ok: true, idle: true, cadence: c })
    }
    const capLine = c.visualCapHit
      ? `⚠ DAILY RENDER CAP REACHED (${c.igVisualsToday}/${IG_VISUAL_DAILY_CAP} IG visuals queued today) — do NOT queue any more visual_generation today. Only queue instagram_post for a COMPLETED visual, or note_progress and wait. Resets UTC midnight.\n`
      : `IG renders today: ${c.igVisualsToday}/${IG_VISUAL_DAILY_CAP} (daily render cap). Each post needs exactly ONE visual.\n`
    const feedLine = c.feedDueToday && c.feedsThisWeek < IG_FEED_PER_WEEK_MAX
      ? `1 feed post (the week is behind pace — ${c.feedsThisWeek}/${c.pacedFeedTarget} feeds due by today; weekly target ${IG_FEED_PER_WEEK_MIN}-${IG_FEED_PER_WEEK_MAX})`
      : `NO feed post due today (${c.feedsThisWeek >= IG_FEED_PER_WEEK_MAX ? `weekly feed cap of ${IG_FEED_PER_WEEK_MAX} already reached` : 'feed quota is on pace'} — do NOT queue a feed; the week's feeds are spread across days)`
    // STORY POLICY. The story is the part that kept deadlocking: the LLM treated
    // it like a feed (must feature a not-recently-used bean) and, with the bean
    // pool exhausted, looped forever picking a product. A story is NOT a product
    // feature — it's a brewing/ritual/tip/ambiance scene — so it is exempt from
    // the no-repeat-bean rule and must never be blocked by it.
    // A bag story is ALLOWED (owner, 2026-10-29: use the real bag photos) but
    // never required: it follows the no-repeat-bean rule like a feed, and when
    // every bean was featured recently the story is made without a bag, so
    // the deadlock cannot come back.
    //
    // When a theme lock is active the SUBJECT clause is replaced wholesale.
    // The default wording ("a brewing method, ritual, brewing tip, or
    // café-ambiance scene") was actively steering toward the filter and
    // immersion scenes the admin had asked to stop — the instruction and the
    // prompt were arguing, and the prompt won every time. Everything else
    // about the policy (product-free, exempt from the no-repeat list) is
    // preserved verbatim: those clauses are what keep story selection from
    // deadlocking, and the lock must not reintroduce that failure.
    const storySubject = storyLock
      ? renderStoryLockPolicy(storyLock)
      : `STORY POLICY: the daily story follows the WEEKLY IMAGE MIX below (owner, 2026-11-18): a lifestyle image (a Minuto bag at home or out in nature, 1 bag or 2-3 around a theme; or a "LIFESTYLE:" scene without a bag), or, when the mix says so, Minuto's own bar or roastery (bar_moment, roastery).\n`
    const storyPolicy = c.storyRemainingToday > 0
      ? `${storySubject}Mechanics: visual aspect:"story", caption_he written first, then the shot_type; post media_type:"story". A bag story sets shot_slots.product_name to an exact lineup coffee NOT on the "featured on Instagram" list. A story without a bag needs no coffee and is NEVER blocked by recently-featured beans: if every coffee was featured recently, make the story without a bag (a "LIFESTYLE:" scene on finished_drink or brew_ritual, or bar_moment / roastery when the mix calls for one) and queue it now.\n`
      : ''
    // ORPHAN RECOVERY. A completed IG visual with no instagram_post is a finished
    // render waiting to be posted — committing it needs NO new render, so it works
    // even when the daily render cap is hit. Only ACTIONABLE orphans are listed
    // (within the day's story quota / week's feed cap) so we never over-commit.
    const orphanBlock = actionableOrphans.length > 0
      ? `⚠ COMPLETED IG VISUALS AWAITING THEIR POST — these renders already succeeded but have NO instagram_post yet. Commit them FIRST (queue_subtask instagram_post with parent_task_id set to the visual id below) before rendering anything new; do NOT re-render. This needs no new render, so the daily cap does not apply:\n` +
        actionableOrphans.map(v => `  - visual ${v.id} (aspect:${v.aspect || '?'}${v.productName ? `, product:${v.productName}` : ', product-free'}) → queue instagram_post media_type:${v.aspect === 'story' ? '"story"' : '"feed_image"'} parent_task_id:"${v.id}"\n`).join('') + `\n`
      : ''
    igCadenceBlock =
      `=== IG CADENCE — your STANDING quota ===\n` +
      `Target: ${IG_STORY_PER_DAY} story PER DAY + ${IG_FEED_PER_WEEK_MIN}-${IG_FEED_PER_WEEK_MAX} feed posts PER WEEK (feeds spread across the week, max ${IG_FEED_MAX_PER_DAY}/day).\n` +
      `Today so far: ${c.storiesToday} story, ${c.feedsToday} feed. This week so far: ${c.feedsThisWeek} feed${c.igVisualsInFlight > 0 ? ` (+${c.igVisualsInFlight} IG visual(s) still rendering)` : ''}.\n` +
      `STILL NEEDED right now: ${c.storyRemainingToday} story today, ${feedLine}.\n` +
      // The counts above come from the database; the model's own notes do not.
      // On 2026-12-08..09 every tick re-read a note claiming "today's story is
      // done" (a render from 12-07 that was never posted) and queued nothing.
      (c.storyRemainingToday > 0
        ? `⚠ Today's story is NOT done: no story instagram_post has been queued today (UTC ${new Date().toISOString().slice(0, 10)}). A rendered visual is not a story. These counts are authoritative — if an earlier progress note says today's story is done or awaiting review, that note is WRONG; ignore it and act on STILL NEEDED.\n`
        : '') +
      capLine +
      orphanBlock +
      storyPolicy +
      weeklyMixInstructions(c.weekMix) +
      `Queue ONLY what STILL NEEDED lists, then WAIT. A post is a TWO-STEP pipeline (visual_generation destination:"ig_post" → wait for COMPLETE → instagram_post parented to it). Never queue a feed when none is due or the weekly cap is reached, never more than ${IG_FEED_MAX_PER_DAY} feed/day. When nothing is needed, note_progress and wait.\n\n`
  }

  // ── 2.5 Grounding data — content choices must be research-led, not random ──
  // The mission used to pick topics + product mentions out of thin air (e.g. it
  // invented generic phrases like "קפה אתיופיה" for products_to_mention that
  // resolve to nothing, or picked a green 1kg / reseller bag as the hero). Feed
  // it the same kind of real signals the strategist sees so it grounds topic +
  // EXACT-product choices in data: Minuto's OWN coffee lineup (the only products
  // valid as a content hero — green home-roasting SKUs and resold brands like
  // Veneto/Toddy are filtered out), GSC demand (what people actually search),
  // and the last 90d of posts (so it doesn't re-write a topic we just covered).
  // All guarded — a single source failing degrades the block, never the step.
  const ninetyDaysAgo = new Date(Date.now() - 90 * 24 * 3600 * 1000).toISOString()
  const igProductsSince = new Date(Date.now() - IG_PRODUCT_REPEAT_DAYS * 24 * 3600 * 1000).toISOString()
  const scenesSince = new Date(Date.now() - SCENE_REPEAT_DAYS * 24 * 3600 * 1000).toISOString()
  const [catalog, gscKeywords, recentPosts, recentIgProducts, recentIgScenes] = await Promise.all([
    fetchMinutoCoffeeCatalog(supabase).catch((e: any) => { console.warn(`[mission-worker] catalog fetch failed: ${e?.message ?? e}`); return [] as WooProduct[] }),
    fetchTopKeywords(supabase, 30, 25).catch((e: any) => { console.warn(`[mission-worker] GSC fetch failed: ${e?.message ?? e}`); return [] }),
    fetchRecentBlogPosts(supabase, ninetyDaysAgo, 40).catch((e: any) => { console.warn(`[mission-worker] blog fetch failed: ${e?.message ?? e}`); return [] }),
    fetchRecentlyFeaturedIgProducts(supabase, igProductsSince),
    // Scenes, not just products: the product rule never covered stories, so
    // the same espresso shot rendered day after day (2026-09-24..26).
    isDailyIgCadence ? fetchRecentIgScenes(supabase, scenesSince) : Promise.resolve([] as RecentScene[]),
  ])
  // Set of recently-featured coffees (normalized) backing the hard queue-time
  // dedup below; the prompt block keeps the model from picking them in the first place.
  const recentIgProductSet = new Set(recentIgProducts.map(normProduct))
  // Brand classifier for the queue-time hero check. Built from the Minuto-only
  // catalog, so anything the model names that is NOT on that list falls
  // through to the name regex — which is exactly the case worth catching.
  const brandIndex = buildBrandIndex(catalog.map(p => ({ name: p.name, categories: p.categories ?? null })))

  const catalogBlock = catalog.length === 0
    ? '(catalog unavailable this step)'
    : catalog.map(p => `- ${p.name}${p.stock_status && p.stock_status !== 'instock' ? ` [${p.stock_status}]` : ''}`).join('\n')
  const gscBlock = gscKeywords.length === 0
    ? '(no GSC data this step)'
    : gscKeywords.slice(0, 25).map(k => `- "${k.keyword}" — ${k.impressions} impr, ${k.clicks} clicks, avg pos ${k.position.toFixed(1)}`).join('\n')
  const recentBlock = recentPosts.length === 0
    ? '(no posts published in the last 90 days)'
    : recentPosts.slice(0, 30).map(p => `- ${p.title}`).join('\n')
  const recentIgBlock = recentIgProducts.length === 0
    ? `(no coffees featured on IG in the last ${IG_PRODUCT_REPEAT_DAYS} days)`
    : recentIgProducts.map(p => `- ${p}`).join('\n')

  // ── 3. ONE reasoning step ───────────────────────────────────────────
  const system = buildMissionSystemPrompt(inflight, isDailyIgCadence)
  const userMsg =
    `MISSION OBJECTIVE:\n${mission.objective}\n\n` +
    calendarBlock +
    learningsBlock +
    igCadenceBlock +
    (isDailyIgCadence ? renderRecentScenesBlock(recentIgScenes) : '') +
    `STEP ${mission.steps_taken + 1} of max ${mission.max_steps}.\n\n` +
    `PROGRESS NOTES SO FAR${isDailyIgCadence ? ' (today, UTC, only — the IG CADENCE counts above are the truth)' : ''}:\n${(isDailyIgCadence ? notesForToday(state.progress_notes ?? [], new Date()) : (state.progress_notes ?? [])).slice(-12).map(n => `- ${n}`).join('\n') || '(none yet)'}\n\n` +
    `SUB-TASKS YOU'VE QUEUED (${inflight} still in-flight):\n${subtaskSummary}\n\n` +
    `=== MINUTO COFFEE LINEUP (the ONLY products to feature — copy an EXACT name into products_to_mention; products_to_mention[0] becomes the article's banner hero bag. Never invent a name or feature anything not on this list) ===\n${catalogBlock}\n\n` +
    `=== SEARCH DEMAND — top GSC keywords, last 30d (what real people search; ground topic choices here) ===\n${gscBlock}\n\n` +
    `=== ALREADY PUBLISHED — blog posts, last 90d (do NOT re-write a topic we just covered) ===\n${recentBlock}\n\n` +
    `=== FEATURED ON INSTAGRAM — last ${IG_PRODUCT_REPEAT_DAYS}d (applies to FEED posts and BAG STORIES: do NOT feature any of these coffees again; pick a DIFFERENT bean so posts don't cannibalize. A story without a bag is EXEMPT — never block it on this list) ===\n${recentIgBlock}\n\n` +
    `Decide the SINGLE next move toward the objective. If sub-tasks are still in-flight and you have nothing independent to do, note_progress and wait. If the objective is met, complete_mission.`

  let res
  try {
    res = await callClaude({
      sourceFn:    'mission-worker',
      model:       MODEL_ORCHESTRATOR,
      system,
      messages:    [{ role: 'user', content: userMsg }] as ChatMessage[],
      tools:       TOOLS,
      maxTokens:   3000,
      temperature: 0.4,
      timeoutMs:   110_000,
    })
  } catch (e: any) {
    // Don't crash → unlock so the next tick retries. (Self-heal would also
    // catch it, but unlocking cleanly is tidier.)
    await updateIfOwned(supabase, mission.id, workerId, { locked_until: null, worker_id: null, updated_at: new Date().toISOString() })
    return json({ processed: 1, mission_id: mission.id, ok: false, error: `reasoning step failed: ${e?.message ?? e}` }, 500)
  }

  // ── 4. Apply the step's actions ─────────────────────────────────────
  const toolUses = res.content.filter((b): b is Extract<MessageContentBlock, { type: 'tool_use' }> => b.type === 'tool_use')
  const newNotes: string[] = []
  const newTaskIds: string[] = []
  // dynamic_experiment sub-tasks need an ADMIN decision — collect them so we can
  // raise a high-visibility health_alert briefing this step (otherwise an
  // escalation just sits pending in the queue and the admin never learns of it).
  const escalations: string[] = []
  let completed = false
  let completionSummary = ''
  // IG-destined visuals queued in THIS step — folded into the daily-cap check
  // alongside cadence.igVisualsToday so a single step can't blow past the cap.
  let igVisualsQueuedThisStep = 0
  // Story visuals queued THIS step — folded into the story-render cap exemption so
  // a step can't queue two stories past the shared daily cap.
  let igStoryVisualsQueuedThisStep = 0
  // Feed UNITS (visual or post) initiated THIS step — folded into the weekly feed
  // cap so one step can't push feeds past IG_FEED_PER_WEEK_MAX.
  let feedUnitsQueuedThisStep = 0
  // Story POSTS committed THIS step — folded into the daily story cap so one step
  // (e.g. committing several orphaned story renders) can't exceed IG_STORY_PER_DAY.
  let storyPostsQueuedThisStep = 0
  // Coffees featured by an IG visual queued THIS step — folded into the no-repeat
  // dedup so one step can't queue the same bean twice.
  const igProductsQueuedThisStep = new Set<string>()
  // Scenes queued THIS step join the history, so a step can't queue the same
  // shot twice (e.g. the story and the feed as one scene in two aspects).
  const scenesForRepeatCheck: RecentScene[] = [...recentIgScenes]
  // Visuals committed to a post THIS step — one render, one post.
  const parentsPostedThisStep = new Set<string>()

  // CHECKPOINT after every queued task. The queued ids used to be persisted only
  // at the end of the step, so a crash (or the edge wall-clock) after queuing
  // lost them and the next step queued the same tasks again. Each checkpoint is
  // fenced on this worker + status='active': when it is rejected the mission
  // was cancelled or reclaimed mid-step, so stop queuing and write nothing more.
  let lostMission = false
  const checkpoint = async (): Promise<void> => {
    const ok = await updateIfOwned(supabase, mission!.id, workerId, {
      state:      { ...state, queued_task_ids: [...queuedIds, ...newTaskIds].slice(-100) },
      updated_at: new Date().toISOString(),
    })
    if (!ok) lostMission = true
  }

  for (const call of toolUses) {
    if (lostMission) break
    const input = (call.input ?? {}) as Record<string, unknown>
    if (call.name === 'note_progress') {
      const note = String(input.note ?? '').trim()
      if (note) newNotes.push(note)
    } else if (call.name === 'complete_mission') {
      completed = true
      completionSummary = String(input.summary ?? '').trim() || 'Objective met.'
    } else if (call.name === 'queue_subtask') {
      // Throttle: never let a mission exceed MAX_INFLIGHT queued-but-unfinished.
      if (inflight + newTaskIds.length >= MAX_INFLIGHT) {
        newNotes.push(`(held off queuing "${String(input.rationale ?? '').slice(0, 60)}" — ${MAX_INFLIGHT} sub-tasks already in-flight; waiting for them.)`)
        continue
      }
      const task_type  = String(input.task_type ?? '').trim()
      let   rawBrief   = (input.brief_data ?? {}) as Record<string, unknown>
      const rationale  = String(input.rationale ?? '').trim()
      if (!task_type) continue
      if (task_type === 'visual_generation') rawBrief = withIgDestination(rawBrief)
      // CAPTION FIRST, THEN A SHOT (docs/image-pipeline/plan.md, owner
      // 2026-10-28). An IG visual carries the caption it is for and a shot
      // from the menu. Done before the story-lock and no-repeat guards, which
      // read the scene_brief the shot fills in. Carousels keep their slides.
      if (task_type === 'visual_generation' &&
          String((rawBrief as { destination?: unknown }).destination ?? '').toLowerCase() === 'ig_post' &&
          !(Array.isArray((rawBrief as { slides?: unknown }).slides) && ((rawBrief as { slides: unknown[] }).slides).length > 0)) {
        const caption = typeof rawBrief.caption_he === 'string' ? rawBrief.caption_he.trim() : ''
        if (!caption) {
          newNotes.push('(did NOT queue the IG visual — write the Hebrew caption FIRST: brief_data.caption_he, then shot_type + shot_slots from the SHOT MENU for that caption.)')
          continue
        }
        if (typeof rawBrief.shot_type !== 'string' || !rawBrief.shot_type.trim()) {
          newNotes.push('(did NOT queue the IG visual — pick brief_data.shot_type (+ shot_slots) from the SHOT MENU for the caption; free-form scenes are no longer rendered.)')
          continue
        }
        // Story or feed is decided here, not by a worker's default (ig_format.ts).
        const aspectProblem = igVisualAspectProblem(rawBrief)
        if (aspectProblem) { newNotes.push(aspectProblem); continue }
        const picked = applyPlannedShot(rawBrief, { enabled: SHOT_LIBRARY_ENABLED })
        if (picked.note) newNotes.push(`(IG visual: ${picked.note}.)`)
        rawBrief = picked.brief
      }
      // HARD daily cap on IG visuals (cadence only). The throttle above only
      // counts still-in-flight sub-tasks, so a mission that keeps queuing
      // visuals which COMPLETE (then drop out of in-flight) could queue
      // hundreds/day. Block any new IG-destined visual once the day's ceiling
      // is reached; the mission can still queue instagram_posts for completed
      // visuals. Counts visuals already created today + any queued this step.
      if (task_type === 'visual_generation') {
        const dest = String((rawBrief as { destination?: unknown }).destination ?? '').toLowerCase()
        if (dest === 'ig_post') {
          const aspect        = String((rawBrief as { aspect?: unknown }).aspect ?? '').toLowerCase()
          const isStoryVisual = aspect === 'story'
          const isFeedVisual  = aspect.startsWith('feed')
          // (a) Hard daily render cap (cadence only). The throttle above only
          // counts still-in-flight sub-tasks, so a mission queuing visuals that
          // COMPLETE (then drop out of in-flight) could queue hundreds/day.
          // EXCEPTION: always let the day's FIRST story render through. A story is
          // the cadence's primary deliverable and is 1/day, so it can't run away —
          // without this a busy feed day consumes all 4 slots and starves the
          // story (the 2026-06-23 failure). The exemption is bounded to one.
          if (isDailyIgCadence) {
            const storyRenderedToday = (cadence?.igStoryVisualsToday ?? 0) + igStoryVisualsQueuedThisStep
            const storyExempt        = isStoryVisual && storyRenderedToday === 0
            const alreadyToday       = cadence?.igVisualsToday ?? 0
            if (!storyExempt && alreadyToday + igVisualsQueuedThisStep >= IG_VISUAL_DAILY_CAP) {
              newNotes.push(`(held off queuing IG visual — daily cap of ${IG_VISUAL_DAILY_CAP} IG visuals reached (${alreadyToday + igVisualsQueuedThisStep}). Queue instagram_post for a COMPLETED visual instead, or wait; the cap resets at UTC midnight.)`)
              continue
            }
            // (a2) Hard WEEKLY feed cap — block a new FEED visual once the week's
            // feed ceiling is reached, so feeds can't over-produce and exhaust the
            // bean pool (5 feeds the week of 2026-06-23 left no un-featured bean,
            // deadlocking story selection). Stories are exempt — product-free.
            if (isFeedVisual) {
              const feedsWk = (cadence?.feedsThisWeek ?? 0) + feedUnitsQueuedThisStep
              if (feedsWk >= IG_FEED_PER_WEEK_MAX) {
                newNotes.push(`(held off queuing FEED visual — weekly feed cap of ${IG_FEED_PER_WEEK_MAX} reached (${feedsWk}/${IG_FEED_PER_WEEK_MAX} this week). Feeds spread across the week; queue the STORY instead or wait. Resets Sunday 00:00 UTC.)`)
                continue
              }
              feedUnitsQueuedThisStep++
            }
          }
          // (a2b) WEEKLY IMAGE MIX (owner, 2026-11-18): about 80% lifestyle,
          // the rest Minuto's bar/roastery from its real photos. Carousels keep
          // their own per-slide scenes, and an active story theme lock (the
          // admin's explicit subject) wins over the mix for stories, so the
          // two rules can never deadlock the daily story.
          const isCarousel = Array.isArray((rawBrief as { slides?: unknown }).slides) && ((rawBrief as { slides: unknown[] }).slides).length > 0
          // A bar/roastery shot with a "LIFESTYLE:" scene_brief: the caption
          // was written for one place and the image would be made in another.
          if (!isCarousel && lifestyleShotConflict(rawBrief as Parameters<typeof lifestyleShotConflict>[0])) {
            newNotes.push(`(did NOT queue the IG visual — shot_type ${String((rawBrief as { shot_type?: unknown }).shot_type)} is Minuto's own bar/roastery, but scene_brief starts with "LIFESTYLE:". Pick ONE: a bar_moment/roastery image with a caption about that place, or a lifestyle image (finished_drink / brew_ritual with "LIFESTYLE:") with a caption that does not mention the bar or roastery.)`)
            continue
          }
          const mixKind = isCarousel ? 'other' as const : classifyIgImage(rawBrief as Parameters<typeof classifyIgImage>[0])
          if (isDailyIgCadence && cadence && !isCarousel && !(isStoryVisual && storyLock)) {
            const refusal = mixRefusal(cadence.weekMix, mixKind)
            if (refusal) {
              newNotes.push(`(did NOT queue the IG visual — ${refusal}. See WEEKLY IMAGE MIX.)`)
              continue
            }
          }
          // (a3) STORY THEME LOCK — the gate that makes the admin's "espresso
          // and latte art only" actually bind. Judged on the emitted
          // scene_brief, not on the model's intent: a rejected story comes
          // back as a note and the mission retries on the next tick (~10 min),
          // and since the allowed subject has unlimited variations there is no
          // pool to exhaust, so this cannot deadlock the way product selection
          // once did.
          if (isStoryVisual && storyLock) {
            const scene   = String((rawBrief as { scene_brief?: unknown }).scene_brief ?? '')
            const verdict = screenStoryScene(scene, storyLock)
            if (!verdict.ok) {
              newNotes.push(
                `(did NOT queue the story visual — ${verdict.why}. ` +
                `Re-queue a story depicting ${storyLock.themes.join(' or ')}: shot_type bar_moment (an espresso pull, steaming milk) ` +
                `or finished_drink (an espresso or a latte-art cup). Vary the moment and the cup — not the subject — ` +
                `and make it a different shot from every scene in RECENT IG SCENES. ` +
                `Lock lifts ${storyLock.until}.)`,
              )
              console.warn(`[mission-worker] story theme lock rejected a scene: ${verdict.why}`)
              continue
            }
          }
          // (a4) SCENE NO-REPEAT — stories and feeds alike. Cadence only: that
          // is the path that renders every day off a near-identical prompt.
          const sceneText = String((rawBrief as { scene_brief?: unknown }).scene_brief ?? '').trim() ||
            (Array.isArray((rawBrief as { slides?: unknown }).slides)
              ? ((rawBrief as { slides: Array<{ scene_brief?: unknown }> }).slides)
                  .map(sl => String(sl?.scene_brief ?? '').trim()).filter(Boolean).join(' / ')
              : '')
          if (isDailyIgCadence && sceneText) {
            const repeat = findRepeatedScene(sceneText, scenesForRepeatCheck)
            if (repeat) {
              newNotes.push(
                `(did NOT queue the ${isStoryVisual ? 'story' : 'feed'} visual — its scene is ${Math.round(repeat.similarity * 100)}% the same as ` +
                `the ${repeat.scene.aspect || 'IG'} scene of ${repeat.scene.created_at.slice(0, 10)}: "${repeat.scene.scene_brief.slice(0, 140)}". ` +
                `Re-queue a visibly different shot — a different shot_type or moment, and a scene_brief that says what is different.)`,
              )
              console.warn(`[mission-worker] scene repeat rejected (${repeat.similarity.toFixed(2)} vs ${repeat.scene.id})`)
              continue
            }
          }
          // (b) No-repeat dedup: don't feature a coffee already featured on IG
          // within IG_PRODUCT_REPEAT_DAYS, or this step — prevents cannibalizing
          // (e.g. two Sweet Leona feed posts in a day). Only applies when a
          // product is named; bag-free lifestyle scenes (no product_name) pass.
          const productName = String((rawBrief as { product_name?: unknown }).product_name ?? '').trim()
          const slotNames = (rawBrief as { shot_slots?: { product_names?: unknown } }).shot_slots?.product_names
          // Every named coffee, even when product_name itself is missing, so a
          // brief can never slip a bag past the guards via product_names.
          const featured = [...new Set([...(productName ? [productName] : []),
            ...(Array.isArray(slotNames) ? slotNames.map(n => String(n ?? '').trim()).filter(Boolean) : [])])]
          let productBlocked = false
          for (const productName of featured) {
            // Brand guard. The catalog block already only shows Minuto's own
            // roasts, but the model writes product_name as free text and can
            // name something that was never on the list.
            const heroVerdict = screenHeroProduct(productName, brandIndex)
            if (!heroVerdict.ok) {
              newNotes.push(`(did NOT queue IG visual — ${heroVerdict.why}. Pick a Minuto roast from the lineup above.)`)
              console.warn(`[mission-worker] brand guard rejected hero "${productName}": ${heroVerdict.why}`)
              productBlocked = true
              break
            }
            const key = normProduct(productName)
            if (recentIgProductSet.has(key) || igProductsQueuedThisStep.has(key)) {
              newNotes.push(`(did NOT queue IG visual for "${productName}" — that coffee was already featured on Instagram within the last ${IG_PRODUCT_REPEAT_DAYS} days. Pick a DIFFERENT bean from the lineup so posts don't cannibalize.)`)
              productBlocked = true
              break
            }
          }
          if (productBlocked) continue
          for (const n of featured) igProductsQueuedThisStep.add(normProduct(n))
          // Counted only once every guard above let it through.
          if (isDailyIgCadence && cadence) cadence.weekMix[mixKind]++
          if (sceneText) {
            scenesForRepeatCheck.unshift({ id: '(this step)', created_at: new Date().toISOString(), aspect, scene_brief: sceneText })
          }
        }
      }
      // parent_task_id: a TOP-LEVEL queue_subtask arg, but the model often
      // misplaces it INSIDE brief_data — promote it out (and strip it from the
      // brief). Without this the mission could NEVER queue a valid
      // instagram_post (the IG worker hard-requires a parent visual), so every
      // autonomous story/post the mission tried silently died.
      const nestedParent = typeof rawBrief.parent_task_id === 'string' && (rawBrief.parent_task_id as string).trim().length > 0
        ? (rawBrief.parent_task_id as string).trim() : null
      if (nestedParent) delete rawBrief.parent_task_id
      const topLevelParent = typeof input.parent_task_id === 'string' && input.parent_task_id.trim().length > 0
        ? input.parent_task_id.trim() : null
      const parent_task_id = topLevelParent ?? nestedParent
      if (task_type === 'instagram_post' && !parent_task_id) {
        newNotes.push(`(did NOT queue instagram_post — it needs parent_task_id pointing at a COMPLETED visual_generation sub-task whose media it posts. Queue the visual first, wait for it to complete, then re-queue the IG post with that sub-task's id as parent_task_id.)`)
        continue
      }
      // ONE RENDER, ONE POST. Nothing stopped the mission from parenting the
      // story AND the feed post on the same visual, or re-posting yesterday's
      // render, so the same image could ship twice.
      if (task_type === 'instagram_post' && parent_task_id) {
        const reuse = await checkParentAlreadyPosted(supabase, parent_task_id, parentsPostedThisStep)
        if (reuse) {
          newNotes.push(`(did NOT queue instagram_post — visual ${parent_task_id} ${reuse}. Each post needs its OWN freshly rendered visual; queue a new visual_generation with a different scene.)`)
          continue
        }
        parentsPostedThisStep.add(parent_task_id)
        // Caption first: the visual carries the caption its image was picked
        // for, and the post publishes THAT caption, verbatim. A caption the
        // post brings is replaced: on 2026-10-30 a story about manual
        // grinding shipped with a new, generic "cup of coffee" caption
        // written 20 minutes after the image.
        const parent = await parentVisual(supabase, parent_task_id)
        const parentBrief = parent.brief
        const cap = parentBrief?.caption_he
        const fromVisual = typeof cap === 'string' && cap.trim() ? cap.trim() : null
        const own = typeof rawBrief.caption_he === 'string' ? rawBrief.caption_he.trim() : ''
        if (fromVisual) {
          if (own && own !== fromVisual) newNotes.push('(instagram_post: used the caption written with its visual, not a new one. The caption is written once, before the image.)')
          rawBrief.caption_he = fromVisual
        }
        // The brief describes the post, never the image (ig_post_brief.ts):
        // on 2026-12-05 a post brief named a Kenya bag while its visual was
        // Jungle Java, and that misled the admin chat on 2026-12-11.
        const stripped = stripVisualFields(rawBrief, parentBrief)
        if (stripped.note) {
          for (const k of stripped.removed) delete rawBrief[k]
          newNotes.push(stripped.note)
        }
        // The post takes its visual's format (2026-12-14: a story render went
        // out as a feed post because the brief had no media_type). Set before
        // the cadence caps below, which count by media_type.
        const fmt = resolvePostMediaType(rawBrief.media_type, renderedMediaType(parent.brief, parent.result))
        if (fmt.media_type) rawBrief.media_type = fmt.media_type
        if (fmt.note) newNotes.push(fmt.note)
      }
      // Hard cadence caps at the authoritative point — the committed POST is exactly
      // what computeIgCadence counts. STORY: ≤IG_STORY_PER_DAY/day (stops the orphan-
      // recovery from committing 2-3 stories off leftover renders, the 2026-06-24
      // over-commit). FEED: ≤IG_FEED_PER_WEEK_MAX/week even if a feed visual slipped through.
      if (task_type === 'instagram_post' && isDailyIgCadence) {
        const mt = String((rawBrief as { media_type?: unknown }).media_type ?? '').toLowerCase()
        if (mt === 'story') {
          const storiesDone = (cadence?.storiesToday ?? 0) + storyPostsQueuedThisStep
          if (storiesDone >= IG_STORY_PER_DAY) {
            newNotes.push(`(did NOT queue STORY post — today's story quota of ${IG_STORY_PER_DAY} is already met (${storiesDone}/${IG_STORY_PER_DAY}). One story per day; leave any extra rendered story visuals uncommitted. Resets UTC midnight.)`)
            continue
          }
          storyPostsQueuedThisStep++
        } else if (mt) {
          const feedsWk = (cadence?.feedsThisWeek ?? 0) + feedUnitsQueuedThisStep
          if (feedsWk >= IG_FEED_PER_WEEK_MAX) {
            newNotes.push(`(did NOT queue FEED post — weekly feed cap of ${IG_FEED_PER_WEEK_MAX} reached (${feedsWk}/${IG_FEED_PER_WEEK_MAX} this week). Post the STORY if it's still needed; feeds resume next week. Resets Sunday 00:00 UTC.)`)
            continue
          }
          feedUnitsQueuedThisStep++
        }
      }
      // PRE-INSERT VALIDATION. A malformed brief inserts fine (brief_data is
      // raw JSONB) but then dies at the worker's claim-time gate — and the
      // mission, seeing only a failed sub-task, used to re-queue the same
      // broken shape forever. Validate + light-repair HERE so we never queue
      // a doomed task. If a brief is genuinely unrecoverable, skip it and
      // leave a precise note the next step can act on (instead of burning the
      // step on a guaranteed failure).
      const norm = normalizeBrief(task_type, rawBrief)
      if (!norm.ok) {
        newNotes.push(`(did NOT queue ${task_type} — ${norm.error}. Re-queue next step with that field filled.)`)
        continue
      }
      // PRE-QUEUE CANNIBALIZATION GATE (text_generation only). Before queuing
      // a new article, ask WP whether an existing post already covers this
      // keyword. If so, do NOT queue the article — instead insert a
      // dynamic_experiment (cannibalization_conflict) so the conflict surfaces
      // in the admin's pending-approvals queue rather than as a silently-failed
      // task down the pipeline. Fails open: a WP outage (checked=false) never
      // blocks queuing. Adds exactly one WP call per text_generation queued.
      if (task_type === 'text_generation') {
        const kw = String((norm.brief as Record<string, unknown>).keyword ?? '')
        const ti = String((norm.brief as Record<string, unknown>).title ?? '')
        let gate
        try { gate = await checkCannibalizationForQueue(kw, ti) }
        catch (e: any) { gate = { conflicts: [], checked: false, reason: e?.message ?? String(e) } }
        if (gate.checked && gate.conflicts.length > 0) {
          try {
            const inserted = await insertTasks(supabase, [{
              task_type:    'dynamic_experiment',
              task_subtype: 'cannibalization_conflict',
              brief_data:   buildCannibalizationConflictBrief({ keyword: kw, title: ti, conflicts: gate.conflicts }) as NewSeoTask['brief_data'],
              rationale:    `[mission ${mission.id.slice(0, 8)}] cannibalization: "${kw}" overlaps ${gate.conflicts.length} existing post(s) — queued for admin dedupe instead of a duplicate article`,
              orchestrator_run_id: crypto.randomUUID(),
            }])
            if (inserted[0]?.id) { newTaskIds.push(inserted[0].id); await checkpoint() }
          } catch (e: any) {
            newNotes.push(`(cannibalization conflict on "${kw}" but failed to file experiment: ${e?.message ?? e})`)
          }
          newNotes.push(`(did NOT queue article "${kw}" — ${gate.conflicts.length} existing post(s) overlap it; filed a cannibalization_conflict for admin review.)`)
          continue
        }
      }
      try {
        const runId = crypto.randomUUID()
        const inserted = await insertTasks(supabase, [{
          task_type,
          brief_data: norm.brief as NewSeoTask['brief_data'],
          rationale:  `[mission ${mission.id.slice(0, 8)}] ${rationale}`,
          parent_task_id: parent_task_id ?? undefined,
          orchestrator_run_id: runId,
        }])
        const textId = inserted[0]?.id
        if (textId) { newTaskIds.push(textId); await checkpoint() }
        if (textId && task_type === 'visual_generation' &&
            String((norm.brief as { destination?: unknown }).destination ?? '').toLowerCase() === 'ig_post') {
          igVisualsQueuedThisStep++
          if (String((norm.brief as { aspect?: unknown }).aspect ?? '').toLowerCase() === 'story') igStoryVisualsQueuedThisStep++
        }
        if (textId && task_type === 'dynamic_experiment') {
          const what = rationale || String((norm.brief as Record<string, unknown>).description ?? '').trim() || 'needs your decision'
          escalations.push(what.slice(0, 300))
        }
        // BANNER PAIRING. The strategist path emits a matching visual_generation
        // (parent_task_index → parent_task_id) for every article so the post
        // ships with a banner; the mission path queued the text task ALONE, so
        // mission-produced drafts went out bannerless. Mirror the strategist:
        // auto-pair a blog_banner visual whose parent is this text task. The
        // visual worker waits for the text task's wp_post_id, then attaches the
        // render as the WP featured image. bag_hero when the article features a
        // real Minuto product (products_to_mention), else no_bag editorial.
        if (textId && task_type === 'text_generation' && !lostMission) {
          try {
            const visualBrief = buildBannerBrief(norm.brief)
            const insVisual = await insertTasks(supabase, [{
              task_type:           'visual_generation',
              brief_data:          visualBrief as NewSeoTask['brief_data'],
              rationale:           `[mission ${mission.id.slice(0, 8)}] banner for the article above`,
              parent_task_id:      textId,
              orchestrator_run_id: runId,
            }])
            if (insVisual[0]?.id) { newTaskIds.push(insVisual[0].id); await checkpoint() }
          } catch (e: any) {
            newNotes.push(`(article queued but banner pairing failed: ${e?.message ?? e})`)
          }
        }
      } catch (e: any) {
        newNotes.push(`(failed to queue ${task_type}: ${e?.message ?? e})`)
      }
    }
  }
  // The model's own reasoning leads this step's notes, ahead of the held-off
  // and error lines, so the owner's email opens with what it decided.
  if (res.text.trim()) newNotes.unshift(res.text.trim().slice(0, 400))
  newNotes.push(...cadenceNotes)
  // Cadence notes carry the UTC time, so tomorrow's step does not read them as today's.
  if (isDailyIgCadence) {
    const at = new Date()
    newNotes.splice(0, newNotes.length, ...newNotes.map(n => stampNote(n, at)))
  }

  // A standing daily cadence has no terminal "done" — never let it end itself,
  // whether via an over-eager complete_mission call or the step cap. It runs
  // until the admin pauses/cancels the mission row.
  if (isDailyIgCadence && completed) {
    newNotes.push('(ignored complete_mission — this is a STANDING daily IG cadence and does not complete; continuing.)')
    completed = false
  }

  // ── 5. Persist mission state + decide lifecycle ─────────────────────
  const stepsTaken = mission.steps_taken + 1
  const hitCap     = stepsTaken >= mission.max_steps
  const finishing  = completed || (hitCap && !isDailyIgCadence)
  const nextState: MissionState = {
    ...state,
    progress_notes:  [...(state.progress_notes ?? []), ...newNotes].slice(-50),
    queued_task_ids: [...queuedIds, ...newTaskIds].slice(-100),
  }

  const patch: Record<string, unknown> = {
    state:        nextState,
    steps_taken:  stepsTaken,
    last_step_at: new Date().toISOString(),
    updated_at:   new Date().toISOString(),
    locked_until: null,            // release the lock for the next tick
    worker_id:    null,
  }
  if (finishing) {
    patch.status         = completed ? 'done' : 'failed'
    patch.result_summary = completed ? completionSummary
      : `Stopped at the ${mission.max_steps}-step safety cap without an explicit completion.`
  }
  // Fenced: a mission cancelled or reclaimed mid-step keeps its own status and
  // state. Its queued ids are already checkpointed above.
  const persisted = !lostMission && await updateIfOwned(supabase, mission.id, workerId, patch)
  if (!persisted) {
    console.warn(`[mission-worker] ${workerId} mission ${mission.id} was cancelled or reclaimed mid-step; step result not written (queued ${newTaskIds.length})`)
    return json({ processed: 1, worker_id: workerId, mission_id: mission.id, ok: false, lost_mission: true, queued_now: newTaskIds.length })
  }

  // ── 6. Briefing — on completion, or when work was queued this step ──
  try {
    // ESCALATION ALERT (highest priority). A dynamic_experiment is admin-action-
    // required by definition; surface it as a health_alert so it shows in the
    // "while you were away" badge instead of silently waiting in the queue for
    // hours until the admin happens to ask.
    if (escalations.length > 0) {
      await writeBriefing(supabase, {
        subtype: 'health_alert',
        title:   `⚠️ Mission needs your decision: ${mission.objective.slice(0, 50)}`,
        body:    `The mission raised ${escalations.length} item(s) that require YOU (queued as dynamic_experiment, now waiting in your review queue):\n${escalations.map(e => `- ${e}`).join('\n').slice(0, 1200)}`,
        context: { mission_id: mission.id, step: stepsTaken, escalations: escalations.length, type: 'escalation' },
      })
    }
    if (finishing) {
      await writeBriefing(supabase, {
        subtype: 'orchestrator_cycle',
        title:   completed ? `Mission complete: ${mission.objective.slice(0, 60)}` : `Mission stopped (step cap): ${mission.objective.slice(0, 60)}`,
        body:    `${completed ? '✅' : '⚠️'} ${patch.result_summary}\n\n_Mission ran ${stepsTaken} step(s) and queued ${nextState.queued_task_ids?.length ?? 0} sub-task(s) total. Any drafts/proposals are waiting for your review._`,
        context: { mission_id: mission.id, status: patch.status, steps: stepsTaken },
      })
    } else if (newTaskIds.length > 0) {
      await writeBriefing(supabase, {
        subtype: 'orchestrator_cycle',
        title:   `Mission progress: ${mission.objective.slice(0, 60)}`,
        body:    `Step ${stepsTaken}: queued ${newTaskIds.length} new sub-task(s) toward the mission.\n${newNotes.map(n => `- ${n}`).join('\n').slice(0, 800)}`,
        context: { mission_id: mission.id, step: stepsTaken, queued: newTaskIds.length },
      })
    }
  } catch (e: any) {
    console.warn(`[mission-worker] ${workerId} briefing failed (non-fatal): ${e?.message ?? e}`)
    log.warn('briefing.fail', 'briefing write failed (non-fatal)', { mission_id: mission.id }, e)
  }

  return json({
    processed:    1,
    worker_id:    workerId,
    mission_id:   mission.id,
    ok:           true,
    step:         stepsTaken,
    status:       finishing ? patch.status : 'active',
    queued_now:   newTaskIds.length,
    inflight,
    completed,
  })
}, {
  // Counts and ids only: the idle reply's `cadence` and the mission objective stay out.
  judge: (out) => ({
    summary: {
      processed: out?.processed, mission_id: out?.mission_id, step: out?.step, status: out?.status,
      queued_now: out?.queued_now, completed: out?.completed, idle: out?.idle, lost_mission: out?.lost_mission,
    },
    warnings: out?.lost_mission
      ? [['mission.lost', 'mission was cancelled or reclaimed mid-step; step result not written', { mission_id: out.mission_id, queued_now: out.queued_now }]]
      : [],
  }),
}))

// ── Brief validation + light repair ──────────────────────────────────────
// The mission LLM authors brief_data freehand and insertTasks writes it as
// raw JSONB (no validation), so a brief missing a worker-required field used
// to insert successfully then fail at claim time. We validate the auto-
// executed types missions actually use, recovering values from the alternate
// keys the model tends to invent (e.g. `topic`/`query` → `question`). Unknown
// / HITL types pass through unchanged (their workers or admin review handle
// shape). Returns the normalized brief, or a precise error the mission acts on.
type BriefResult = { ok: true; brief: Record<string, unknown> } | { ok: false; error: string }

function firstNonEmpty(obj: Record<string, unknown>, keys: string[]): string {
  for (const k of keys) {
    const v = obj[k]
    if (typeof v === 'string' && v.trim()) return v.trim()
  }
  return ''
}
function asStringArray(v: unknown): string[] {
  if (Array.isArray(v)) return v.map(x => (typeof x === 'string' ? x.trim() : String(x ?? '').trim())).filter(Boolean)
  if (typeof v === 'string' && v.trim()) {
    // Accept a newline / bullet-delimited block as a fallback.
    return v.split(/\r?\n|•|^\s*[-*]\s+/m).map(s => s.replace(/^\s*[-*]\s+/, '').trim()).filter(Boolean)
  }
  return []
}

function normalizeBrief(taskType: string, raw: Record<string, unknown>): BriefResult {
  const b: Record<string, unknown> = { ...raw }
  if (taskType === 'deep_research') {
    const question = firstNonEmpty(b, ['question', 'query', 'topic', 'objective', 'prompt', 'goal', 'research_question'])
    if (!question) return { ok: false, error: 'deep_research needs brief.question (the strategic question to research)' }
    b.question = question
    if (!firstNonEmpty(b, ['scope']))           b.scope = 'other'
    if (!firstNonEmpty(b, ['expected_output'])) b.expected_output = 'analysis'
    return { ok: true, brief: b }
  }
  if (taskType === 'text_generation') {
    const keyword = firstNonEmpty(b, ['keyword', 'topic', 'subject', 'focus_keyword', 'target_keyword'])
    if (!keyword) return { ok: false, error: 'text_generation needs brief.keyword (the target keyword/topic)' }
    b.keyword = keyword
    b.title = firstNonEmpty(b, ['title', 'headline', 'h1']) || keyword
    const keyPoints = asStringArray(b.key_points ?? b.points ?? b.outline ?? b.bullets ?? b.sections)
    if (keyPoints.length === 0) return { ok: false, error: 'text_generation needs brief.key_points (a non-empty array of points the article must cover)' }
    b.key_points = keyPoints
    b.products_to_mention = asStringArray(b.products_to_mention)
    return { ok: true, brief: b }
  }
  if (taskType === 'visual_generation') {
    const hasSlides = Array.isArray((b as { slides?: unknown }).slides) && ((b as { slides: unknown[] }).slides).length > 0
    const sceneBrief = firstNonEmpty(b, ['scene_brief', 'scene', 'description', 'prompt'])
    if (!hasSlides && !sceneBrief) return { ok: false, error: 'visual_generation needs brief.scene_brief (or a slides[] array for a carousel)' }
    if (sceneBrief) b.scene_brief = sceneBrief
    return { ok: true, brief: b }
  }
  // technical_seo, dynamic_experiment, instagram_post, novel experiment
  // subtypes → pass through; their workers or the admin review handle shape.
  return { ok: true, brief: b }
}

// ── Banner brief for a mission-queued article ────────────────────────────
// Builds the paired visual_generation brief for a text_generation task. We
// author it here (not the LLM) because the mission queues one task at a time
// and never emitted a visual. The visual worker uses brief.scene_brief as the
// render prompt verbatim and HARD-REQUIRES product_name for bag_hero — so a
// complete brief matters. bag_hero when the article features a real Minuto
// product (so the byte-perfect bag appears in-frame); otherwise a bag-free
// editorial scene (writing a bag into a no_bag brief yields a generic off-brand
// bag — the documented anti-pattern, so we keep no_bag bag-free).
function buildBannerBrief(textBrief: Record<string, unknown>): Record<string, unknown> {
  const topic = firstNonEmpty(textBrief, ['title', 'keyword', 'subject']) || 'specialty coffee'
  const products = asStringArray(textBrief.products_to_mention)
  const product = products[0] ?? ''
  if (product) {
    return {
      scene_brief:
        `Editorial product banner for a Minuto specialty-coffee blog article about "${topic}". ` +
        `A single Minuto coffee bag is the hero, standing upright and in sharp focus on a warm natural surface (pale wood or stone). ` +
        `Soft daylight rakes from one side, shallow depth of field, a few scattered light-cinnamon roasted beans, minimal uncluttered props. ` +
        `Premium, calm, magazine-quality still life with generous negative space. No text, no logos other than what is on the bag.`,
      aspect:      'feed_square',
      render_mode: 'bag_hero',
      product_name: product,
      destination: 'blog_banner',
    }
  }
  return {
    scene_brief:
      `Editorial banner for a Minuto specialty-coffee blog article about "${topic}". ` +
      `A warm, inviting coffee scene in the locked Minuto identity: natural daylight, pale wood or stone surface, ` +
      `light-cinnamon roasted beans and brewing details, shallow depth of field, minimal premium props, generous negative space. ` +
      `Do NOT include any coffee bag, pouch, packaging, or label of any kind. No text, no logos.`,
    aspect:      'feed_square',
    render_mode: 'no_bag',
    destination: 'blog_banner',
  }
}

function buildMissionSystemPrompt(inflight: number, isDailyIgCadence = false): string {
  const cadenceAddendum = isDailyIgCadence ? `

⭐ THIS IS A STANDING IG CADENCE MISSION — special operating mode:
- Your job is to keep Minuto's Instagram on cadence per the "IG CADENCE" block: ${IG_STORY_PER_DAY} story PER DAY plus ${IG_FEED_PER_WEEK_MIN}-${IG_FEED_PER_WEEK_MAX} feed posts PER WEEK. Feed posts are SPREAD across the week (at most ${IG_FEED_MAX_PER_DAY}/day) — do NOT post 3-4 feeds in one day. The story count resets at UTC midnight; the feed count resets at the start of each week (Sunday).
- This mission NEVER completes. Do NOT call complete_mission — there is no "done"; it runs until the admin pauses it.
- Each tick: do EXACTLY what "STILL NEEDED right now" lists — nothing more. If STILL NEEDED lists 0 story and no feed, just note_progress and wait; if it lists 1 story, today's story is NOT done, whatever an earlier progress note says. ("Today so far: 0 story" means none was made yet — it is the reason to queue one, not a reason to wait.) Crucially: if no feed is due today, do NOT queue a feed (the weekly quota is on pace). Queue at most the next 1-2 sub-tasks, never a day/week at once.
- A post is a TWO-STEP pipeline, CAPTION FIRST: decide the topic and write the Hebrew caption, then queue a visual_generation (brief.destination:"ig_post") carrying that caption_he plus a shot_type + shot_slots from the SHOT MENU that shows what the caption talks about (a bag shot with an exact product_name when featuring a coffee). WAIT for it to COMPLETE, then queue the instagram_post with parent_task_id = that visual's id and the matching media_type ("story" for the story, "feed_image"/"feed_carousel" for feed posts); it always publishes the caption_he written with the visual (copied automatically; never write a second caption). Set media_type:"story" on exactly the story.
- CRITICAL — match the aspect to the format: the STORY's visual_generation MUST set aspect:"story" (9:16 full-bleed, 1080×1920). FEED posts use aspect:"feed_square" (1:1) for a single image or aspect:"feed_portrait" (4:5) for a carousel. A story rendered at feed_square/feed_portrait is WRONG — it must be aspect:"story". So: story → visual aspect:"story" + post media_type:"story"; feed → visual aspect:"feed_square"/"feed_portrait" + post media_type:"feed_image"/"feed_carousel".
- STORY vs FEED are different formats with different rules. The daily STORY (aspect:"story") is usually a moment without a bag, and may be a bag story when its caption is about one Minuto coffee. Its SUBJECT is set by the STORY POLICY line in the IG CADENCE block below — that block is the single source of truth and may carry an active theme lock; follow it exactly rather than defaulting to any subject named here. A story without a bag does NOT feature a bean and is NOT subject to the "featured on Instagram" no-repeat list — so the story is NEVER blocked by recently-used beans. FEED posts and bag stories feature an exact coffee and must rotate to a bean not featured in the last ${IG_PRODUCT_REPEAT_DAYS} days. If you can't find an un-featured bean for a feed, that just means no feed is due — it never blocks the story.
- Vary it: don't post the same product/angle every day; ground each choice in the SEARCH DEMAND + CATALOG data below, same as any content task.
- Everything still queues for review — you never publish. The admin approves what ships.` : ''
  return `You are Minuto's autonomous MISSION EXECUTOR.${cadenceAddendum} Minuto is a specialty-coffee roastery in Israel (minuto.co.il) doing organic growth (blog SEO + Instagram + more). You pursue ONE long-running objective across many short sessions — you wake roughly every 10 minutes, take ONE step, and sleep. A mission spans hours or days.

THIS SESSION: read the objective + your progress + the results of sub-tasks you queued earlier, then take the SINGLE most valuable next action.

YOUR ACTIONS (tools):
- queue_subtask — queue one unit of work (text_generation, visual_generation, instagram_post, technical_seo, deep_research, dynamic_experiment). It flows through the normal pipeline and its PUBLISH GATES — blog posts become drafts, IG posts queue for review, FAQs need approval. You NEVER publish anything live; the admin approves what ships.
- note_progress — record a finding / decision for your future self + the admin (use this when waiting is the right move).
- complete_mission — end the mission when the objective is met or no further progress is possible.

OPERATING RULES:
- ONE focused step. Queue at most 1-3 sub-tasks, then WAIT — you'll see their results next session and build on them. ${inflight >= MAX_INFLIGHT ? `You already have ${inflight} sub-tasks in-flight — do NOT queue more this step; note progress and wait.` : ''}
- Be data-driven: read the sub-task results you can see and ADAPT. Don't re-queue work that's still in-flight.
- RESEARCH BEFORE YOU WRITE — never decide a topic, angle, or expression arbitrarily. Every content sub-task (text_generation / instagram_post / a content visual) must be JUSTIFIED by the data in this message: tie the topic to a real SEARCH DEMAND keyword (or to a completed deep_research finding you can see above), confirm the angle isn't an ALREADY PUBLISHED topic, and choose products_to_mention by copying EXACT names from the PRODUCT CATALOG. If the data above doesn't yet support a confident content choice, queue a deep_research sub-task FIRST (or note_progress) instead of writing a speculative post. In your rationale, state which signal grounds the choice (e.g. the keyword, the research finding, the catalog SKU). A post you can't ground in the data is a random post — don't queue it.
- products_to_mention values MUST be verbatim names from the MINUTO COFFEE LINEUP above — that list is the ONLY set of products you may feature. Do NOT invent generic phrases (e.g. "קפה אתיופיה") and do NOT feature any product not on the list. products_to_mention[0] becomes the auto-paired banner's hero bag, so it must be a real Minuto coffee from the lineup. If no lineup coffee fits the article, leave products_to_mention empty (the banner falls back to a bag-free editorial scene) rather than guessing.
- Decompose big objectives into concrete, gated tasks the pipeline can execute. Use deep_research (scope channel_discovery / geo_llmo / etc.) for "figure out HOW", text/visual/IG for content, dynamic_experiment for anything novel that needs the admin to greenlight a new capability.
- KNOW WHEN TO STOP. When the objective is genuinely achieved (or you've done all you autonomously can and the rest needs the admin), complete_mission with a clear summary. Don't spin in circles to burn steps.
- Stay in Minuto's organic-growth lane; respect any standing brand rules. Anything outside your execution tools → propose as a dynamic_experiment for the admin.

BRIEF SHAPES — queue_subtask.brief_data MUST carry the required fields for the task_type, or the sub-task FAILS validation and is wasted. Required (✱) and optional fields:
- deep_research → { question✱ (a specific researchable question), scope ("channel_discovery"|"geo_llmo"|"content_topic"|"other"), expected_output ("analysis") }
- text_generation → { keyword✱ (target search keyword), title✱ (H1/headline), key_points✱ (non-empty array of the points the article must cover), products_to_mention (array of EXACT names copied from the MINUTO COFFEE LINEUP block — when set, the auto-paired banner shows that real bag, so never invent a name or use anything off the list) }. A matching blog banner is queued AUTOMATICALLY for every article — do NOT queue a separate visual_generation for a blog post.
- visual_generation for Instagram (destination "ig_post") → { caption_he✱ (the Hebrew caption, written FIRST), shot_type✱ + shot_slots✱ (from the SHOT MENU below), aspect✱ ("story" for a 9:16 story, "feed_square" for a feed image), destination: "ig_post", scene_brief (see the SHOT MENU rules) }. Carousels keep { slides✱ (array of { scene_brief, heading, body }) }.
- visual_generation, any other use → { scene_brief✱ (one concrete scene to render), aspect ("feed_square"|"feed_portrait"|"reel_cover"|"story" — use "story" for a 9:16 IG story), render_mode ("bag_hero"|"no_bag" — bag_hero composites the real Minuto bag and REQUIRES product_name set to an exact Minuto product; no_bag is a bag-free editorial scene and must NOT mention any bag/pouch/packaging), product_name (exact Minuto product name, required when render_mode="bag_hero"), destination ("blog_banner"|"ig_post") } — OR for a carousel: { slides✱ (array of { scene_brief, heading, body }) }. (Blog articles get a banner auto-paired — only queue this for IG visuals or standalone scenes.)
- instagram_post → needs a COMPLETED visual_generation parent first (its render feeds the post); brief: { hashtags (array), media_type } — its caption is ALWAYS the caption_he you wrote with the visual, copied automatically; do not write a new one — never queue this before the visual exists.
- technical_seo → { subtype: "faq_injection"✱, target_post_url OR target_post_id✱ }
- dynamic_experiment → { description✱, approval_required: true }
Fill every ✱ field with real content. If you lack the info for a required field, do deep_research first or note_progress — do NOT queue a task with placeholder/missing fields.

${plannerShotInstructions({ legacyScene: !SHOT_LIBRARY_ENABLED })}

Output your reasoning briefly as text, then the tool call(s) for this step's action.`
}

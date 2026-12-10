// Minuto SEO Agent — admin chat handler.
//
// Powers the live chat surface at /admin/seo-agent. Single POST entry
// point. Loads chat history + recent metrics + recent tasks from the
// shared SEO module, runs a tool-use loop against Claude, persists every
// turn (user, assistant tool_use turns, tool results, final assistant
// text) into chat_messages, and returns the final assistant text + the
// updated history for the front-end to render.
//
// Tool implementations are inline below so the orchestrator's tool-less
// flow stays decoupled. If we ever want a worker to call these tools too
// we can lift them into seo-agent/. Today, only the chat surface uses
// them, so they stay here.
//
// Storage convention vs Anthropic API convention:
//   - chat_messages stores role='tool' rows for each tool result with
//     tool_call_id set, and role='assistant' rows with tool_calls JSON
//     for assistant turns that requested tools.
//   - Anthropic Messages API wants tool_results as content blocks inside
//     a user message. We translate between the two when building the
//     messages array.

import { serve } from 'https://deno.land/std@0.168.0/http/server.ts'
import { callerRole, forbidden, hasRole, jwtSub } from '../_shared/role_caller.ts'
import { proposeChange } from '../_shared/site_change_log.ts'
import { readPost, siteEnv } from '../_shared/site_io.ts'
import { SITE_CHANGE_ACTIONS, applyDirect, handleSiteChangeAction, resolveWpId } from './site_changes.ts'
import { CHAT_SYSTEM_PROMPT } from '../seo-agent/prompts/chat.ts'
import { applyPlannedShot, packshotCoffeeList, productsWithoutPackshot, withIgDestination, type ShotSlots } from '../_shared/shot_library.ts'
import {
  callClaude,
  parseClaudeJson,
  MODEL_CHAT,
  MODEL_CHAT_SYNTH,
  isGeminiModel,
  type ChatMessage as ApiChatMessage,
  type MessageContentBlock,
  type ToolDefinition,
} from '../seo-agent/claude.ts'
import { attachFeaturedImage } from '../seo-agent/wpMediaAttach.ts'
import {
  createSupabase,
  appendChatMessage,
  getChatHistory,
  getRecentTasks,
  getRecentMetricsSnapshots,
  getRecentLearnings,
  insertTasks,
  markTaskFailed,
  recordLearning,
  supersedeLearning,
  listSystemConfig,
  setSystemConfig,
} from '../seo-agent/db.ts'
import type {
  AnyBrief,
  ChatToolName,
  LearningRow,
  LearningScope,
  NewSeoTask,
  SeoTaskRow,
} from '../seo-agent/types.ts'
import type { SupabaseClient } from 'https://esm.sh/@supabase/supabase-js@2.116.0'
import { aggregateUniverse, type UniverseOrder } from './customer_universe.ts'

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

const SUPABASE_URL = Deno.env.get('SUPABASE_URL')!
// Workers, set-post-faq, blog-publish and meta-publish accept the service role
// (meta-publish also an admin), so the calls this chat makes to them carry it.
const SERVICE_ROLE = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!
// WP credentials for the approve_qa_attempt tool. Same env vars
// seo-worker-visual + blog-publish use — single source of truth.
const WP_URL          = (Deno.env.get('WOO_URL') ?? 'https://www.minuto.co.il').replace(/\/+$/, '')
const WP_USERNAME     = Deno.env.get('WP_BLOG_POST_USER_NAME') ?? ''
const WP_APP_PASSWORD = Deno.env.get('WP_BLOG_POST_PASS') ?? ''

// Cap on tool-use loop iterations so a misbehaving model can't pin the
// edge function until the 150s wall clock kills it. 8 is more than
// enough — most turns are 1-2 tool calls deep.
const MAX_TOOL_LOOPS = 8

// Wall-clock budget for the whole tool-use loop. The Supabase edge gateway
// closes any request idle >150s with no response → the client sees a
// transport-level FunctionsFetchError (no body to surface). A heavy turn
// (e.g. "draft + publish FAQs for both articles" = read ×2, author, write
// ×2, confirm — multiple Claude calls back to back) can blow past that.
// We cap the loop at 130s (leaving ~20s headroom for the final history
// fetch + response), and size each Claude call's timeout to the remaining
// budget so a single call can't overrun. If we run out, we return a
// graceful partial response inviting the admin to say "continue".
const CHAT_LOOP_BUDGET_MS = 130_000
const MIN_CALL_BUDGET_MS  = 20_000  // don't start another Claude call with less than this left

// Per-call output cap. The OLD 4096 let the model spend ~90s generating a
// full article body inline (writing it into an edit_post content arg) — a
// single call would then hit the 90s timeout and abort the whole turn with
// nothing saved. The chat agent is NOT a long-form writer: its outputs are
// short answers + tool calls. The biggest LEGIT output is a full
// text_generation brief or a 6-pair Hebrew FAQ (~1.2-1.5K tokens), so 2000
// leaves headroom for those while bounding any single call to ~40s. If the
// model still tries to draft an article inline it hits this cap
// (stop_reason='max_tokens'); we DETECT that and refuse to execute the
// (truncated) tool call, steering it to queue_task('text_generation')
// instead — see the max-tokens guard in the tool-use loop.
// 2000 is plenty for Claude, where the whole budget is visible text.
//
// On a thinking model it is not: Gemini draws reasoning tokens from
// maxOutputTokens BEFORE writing anything, so a 2000 cap on
// gemini-3.1-pro-preview produced out=16 across two loops and an EMPTY reply —
// finishReason STOP, no error, no clue. Same trap scout-tick hit at 500
// (out=8, out=8, out=142), documented in gemini.ts.
//
// Pro-tier Gemini cannot opt out of thinking, so the budget has to cover it.
// Note what that means commercially: those reasoning tokens are billed and
// never seen, and they are part of why Gemini measured 1.9x Claude here.
const MAX_OUTPUT_TOKENS_CHAT = 2000
const MAX_OUTPUT_TOKENS_CHAT_THINKING = 8000

// ── Worker registry — what the agent can nudge ─────────────────────────
// Maps a friendly name to the deployed function path. Used by the
// auto-nudge after queue_task / repoint_ig_to_visual and by the
// explicit trigger_worker chat tool. Keep this in sync as new workers
// land in the org.
const WORKER_REGISTRY: Record<string, { task_type: string; url_path: string }> = {
  ig:       { task_type: 'instagram_post',    url_path: 'organic-worker-instagram' },
  visual:   { task_type: 'visual_generation', url_path: 'seo-worker-visual'       },
  writer:   { task_type: 'text_generation',   url_path: 'seo-worker-writer'       },
  research: { task_type: 'deep_research',     url_path: 'seo-worker-research'     },
  techseo:  { task_type: 'technical_seo',     url_path: 'seo-worker-techseo'      },
  mission:  { task_type: 'mission',           url_path: 'mission-worker'          },
}

// task_type → worker key (for auto-nudge after queue_task).
const TASK_TYPE_TO_WORKER: Record<string, keyof typeof WORKER_REGISTRY> = {
  instagram_post:    'ig',
  visual_generation: 'visual',
  text_generation:   'writer',
  deep_research:     'research',
  technical_seo:     'techseo',
}

// Fire-and-forget POST to a worker. We wait a short time so the agent
// gets a confirmation that the request landed (and any immediate error),
// but never block the chat response on the worker actually finishing —
// most workers take 30s–5min to complete a task and the chat handler
// itself has a 150s wall clock.
async function nudgeWorker(workerKey: keyof typeof WORKER_REGISTRY, opts?: { awaitMs?: number }): Promise<{ ok: boolean; status?: number; body?: unknown; error?: string }> {
  const reg = WORKER_REGISTRY[workerKey]
  if (!reg) return { ok: false, error: `unknown worker key '${workerKey}'` }
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), opts?.awaitMs ?? 8000)
  try {
    const res = await fetch(`${SUPABASE_URL}/functions/v1/${reg.url_path}`, {
      method:  'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${SERVICE_ROLE}`, apikey: SERVICE_ROLE },
      body:    '{}',
      signal:  ctrl.signal,
    })
    clearTimeout(timer)
    const body = await res.json().catch(() => ({}))
    return { ok: res.ok, status: res.status, body }
  } catch (e: any) {
    clearTimeout(timer)
    if (e?.name === 'AbortError') {
      // Worker is still running — that's fine, it'll finish on its own.
      // The fetch was aborted on our side but the function invocation
      // continues server-side until its own work completes.
      return { ok: true, error: 'worker_running_in_background' }
    }
    return { ok: false, error: e?.message ?? String(e) }
  }
}

// ── Tool catalogue (Anthropic input_schema format) ─────────────────────

const TOOL_DEFINITIONS: ToolDefinition[] = [
  {
    name: 'queue_task',
    description: 'Insert a new task into seo_tasks as pending. Use for text_generation, visual_generation, instagram_post, or dynamic_experiment. brief_data shape depends on task_type — see types.ts. CRITICAL: for instagram_post tasks you MUST also pass parent_task_id pointing at the completed visual_generation task that produced the image — the IG worker rejects any instagram_post with no parent_task_id.',
    input_schema: {
      type: 'object',
      properties: {
        task_type:      { type: 'string', description: 'Canonical: text_generation | visual_generation | instagram_post | dynamic_experiment. Novel subtypes like seo_experiment:internal_linking_audit are also allowed.' },
        brief_data:     { type: 'object', description: 'Brief payload matching the task_type schema in types.ts.' },
        rationale:      { type: 'string', description: 'One-line justification surfaced in the admin UI.' },
        parent_task_id: { type: 'string', description: 'Optional UUID. REQUIRED for instagram_post (points at the visual_generation task that produces the image). Also used by visual_generation when it should attach to a specific text post.' },
        depends_on:     { type: 'array', items: { type: 'string' }, description: 'Optional UUIDs the worker should wait on before claiming this task.' },
      },
      required: ['task_type', 'brief_data', 'rationale'],
    },
  },
  {
    name: 'get_post_faq',
    description: "Read the FAQ currently LIVE on a blog post or product. Fetches the rendered page and extracts the FAQPage JSON-LD the minuto-product-faq plugin emits (data-source=\"minuto-product-faq\"), returning the exact Q&A pairs. Use whenever Erez asks 'what's the FAQ on <page>?' / 'check the FAQ' / before overwriting an existing FAQ so you can show him what's there first. Returns { present, faq_count, faq:[{q,a}] }. Note: reads the LIVE (possibly WP-Rocket-cached) page, so a just-written FAQ may lag until cache purge.",
    input_schema: {
      type: 'object',
      properties: {
        post_url: { type: 'string', description: 'Full URL of the post/product. Provide this OR post_id.' },
        post_id:  { type: 'number', description: 'Numeric WP post/product id (resolved to its URL). Provide this OR post_url.' },
      },
    },
  },
  {
    name: 'set_post_faq',
    description: "Write a FAQ (questions + answers) onto a blog post or product so it renders an accordion AND emits FAQPage JSON-LD (rich-result-eligible structured data) — the minuto-product-faq plugin reads it. Use when Erez asks to add/refresh an FAQ on an article (e.g. the grinder posts) for technical SEO. You author the Q&A yourself in Hebrew following brand voice (gender-inclusive, no em-dashes, no disparaging other gear/brands, 'אלו ש...' not 'מי ש...'). This does NOT write to the live page: it files the FAQ as a proposal that Erez approves (or rejects) in the Approvals inbox, and it goes live only then. Show him the Q&A you filed. Pass post_url (Erez usually pastes a link) or post_id. Passing an empty faq array proposes CLEARING the FAQ.",
    input_schema: {
      type: 'object',
      properties: {
        post_url: { type: 'string', description: 'Full URL of the post/product (the function resolves it to an id). Provide this OR post_id.' },
        post_id:  { type: 'number', description: 'Numeric WP post/product id. Provide this OR post_url.' },
        faq: {
          type: 'array',
          description: 'Array of {q, a} objects. q = question (Hebrew), a = answer (Hebrew). 3-6 pairs is typical. Empty array clears the FAQ.',
          items: {
            type: 'object',
            properties: {
              q: { type: 'string', description: 'Question text.' },
              a: { type: 'string', description: 'Answer text.' },
            },
            required: ['q', 'a'],
          },
        },
      },
      required: ['faq'],
    },
  },
  {
    name: 'approve_post_faq',
    description: "File a technical_seo (faq_injection) task's PROPOSED FAQ for Erez's approval in the Approvals inbox (it does not write live — only his click there does). seo-worker-techseo authors FAQ proposals for ranking articles but never writes them live — they sit with review_required=true until you approve here. Use when Erez wants to ship one, especially with edits: pass edited_faq with his final wording. He can also approve the task directly in the Approvals inbox without you.",
    input_schema: {
      type: 'object',
      properties: {
        task_id:    { type: 'string', description: 'UUID of the technical_seo seo_tasks row whose proposed_faq to publish.' },
        edited_faq: {
          type: 'array',
          description: 'Optional. If Erez tweaked the wording, pass the final {q,a}[] here; otherwise the stored proposed_faq is used.',
          items: { type: 'object', properties: { q: { type: 'string' }, a: { type: 'string' } }, required: ['q', 'a'] },
        },
      },
      required: ['task_id'],
    },
  },
  {
    name: 'trigger_worker',
    description: 'POST directly to a worker function so it drains the next pending task in its queue immediately, without waiting for the cron tick. Use this after queue_task / repoint_ig_to_visual / queue_deep_research if the admin wants the result now instead of in 2-5 minutes. Also useful when the admin reports a task is "stuck pending". Returns the worker\'s response (typically `{processed: 0|1, task_id, ok}` or `worker_running_in_background` if it\'s still working when our short timeout fires). worker ∈ {ig | visual | writer | research | techseo}.',
    input_schema: {
      type: 'object',
      properties: {
        worker: { type: 'string', description: "One of: 'ig' (instagram_post queue), 'visual' (visual_generation queue), 'writer' (text_generation queue), 'research' (deep_research queue), 'techseo' (technical_seo / FAQ-proposal queue)." },
      },
      required: ['worker'],
    },
  },
  {
    name: 'repoint_ig_to_visual',
    description: 'Take an instagram_post task that failed because its parent visual_generation task failed QA, repoint it at a different (successful) visual_generation task, and reset it to pending so the IG worker picks it up on the next tick. Use this when a visual regen has succeeded and the admin wants to publish the IG post using the new image. Only works when (a) the IG task currently has status=failed or status=pending, (b) the new visual task is status=completed AND result_data.review_required is not true AND result_data.image_url is set.',
    input_schema: {
      type: 'object',
      properties: {
        ig_task_id:     { type: 'string', description: 'UUID of the instagram_post task to repoint.' },
        visual_task_id: { type: 'string', description: 'UUID of the visual_generation task whose image should be used instead.' },
      },
      required: ['ig_task_id', 'visual_task_id'],
    },
  },
  {
    name: 'approve_dynamic_experiment',
    description: 'Approve a pending dynamic_experiment so it can move forward. Currently marks the task as completed with an approval audit trail in result_data — workers can pick it up from there.',
    input_schema: {
      type: 'object',
      properties: {
        task_id: { type: 'string', description: 'UUID of the seo_tasks row.' },
      },
      required: ['task_id'],
    },
  },
  {
    name: 'cancel_task',
    description: 'Cancel a task (sets status=failed with the supplied reason). Use when Erez says "kill that one" or similar.',
    input_schema: {
      type: 'object',
      properties: {
        task_id: { type: 'string', description: 'UUID of the seo_tasks row.' },
        reason:  { type: 'string', description: 'Why the task is being cancelled.' },
      },
      required: ['task_id', 'reason'],
    },
  },
  {
    name: 'get_task_details',
    description: 'Fetch the full seo_tasks row for a task_id.',
    input_schema: {
      type: 'object',
      properties: {
        task_id: { type: 'string', description: 'UUID of the seo_tasks row.' },
      },
      required: ['task_id'],
    },
  },
  {
    name: 'get_recent_metrics',
    description: 'Pull the most-recent seo_metrics snapshots (source=orchestrator_run). Defaults to 5.',
    input_schema: {
      type: 'object',
      properties: {
        limit: { type: 'number', description: 'How many recent snapshots to return. Default 5.' },
      },
    },
  },
  {
    name: 'list_pending_tasks',
    description: 'List all pending seo_tasks rows, optionally filtered by task_type.',
    input_schema: {
      type: 'object',
      properties: {
        task_type: { type: 'string', description: 'Optional filter (e.g. dynamic_experiment).' },
      },
    },
  },
  {
    name: 'record_learning',
    description: 'Persist an insight from this conversation into seo_learnings so it survives across chat sessions AND shapes future orchestrator runs. Use when the admin teaches you something durable ("never show a jug of foam parked on the drip tray", "Yirgacheffe articles work better"). Do NOT use for one-off corrections — only for rules/preferences that should apply going forward. Always confirm the wording with the admin first, in one sentence, before calling.',
    input_schema: {
      type: 'object',
      properties: {
        scope:   { type: 'string', description: "Taxonomy bucket: 'art_director' | 'visual_style' | 'brand_voice' | 'render_strategy' | 'content_topic' | 'qa_pattern' | 'other'. Use 'art_director' for what the admin likes or dislikes in Instagram images (scenes, realism, what looks like Minuto): the Instagram art director reads only that scope. 'visual_style' is for blog banners and legacy scene briefs." },
        insight: { type: 'string', description: 'One- to three-sentence rule in plain English, phrased prescriptively ("Always avoid X" / "Prefer Y when Z").' },
        evidence_task_ids: { type: 'array', items: { type: 'string' }, description: 'Optional UUIDs of seo_tasks rows that triggered this learning, so admins can trace why it was recorded.' },
      },
      required: ['scope', 'insight'],
    },
  },
  {
    name: 'list_learnings',
    description: 'Fetch active (non-superseded) learnings from seo_learnings. Use to recall what was previously taught before acting on something the admin says.',
    input_schema: {
      type: 'object',
      properties: {
        scope: { type: 'string', description: 'Optional scope filter.' },
        limit: { type: 'number', description: 'Default 20.' },
      },
    },
  },
  {
    name: 'supersede_learning',
    description: 'Mark a learning as superseded when the admin retracts or refines a prior rule. The row stays for audit; it just stops appearing in future context.',
    input_schema: {
      type: 'object',
      properties: {
        learning_id: { type: 'string', description: 'UUID of the seo_learnings row.' },
        reason:      { type: 'string', description: 'Why it is being retracted/refined.' },
      },
      required: ['learning_id', 'reason'],
    },
  },
  {
    name: 'list_pending_ig_posts',
    description: 'List Instagram posts that the IG worker prepared as DRAFTS on Meta (action=prepare → creation_id) and are now awaiting the admin to approve + publish. Auto-publish is hard-blocked at the worker; everything sits here until the admin says go. Returns the queued tasks with their captions and IG creation_ids.',
    input_schema: { type: 'object', properties: {} },
  },
  {
    name: 'publish_ig_post',
    description: 'Take a queued IG post (status=completed, result_data.ig_creation_id set, not yet published) and tell Meta to publish it live now. Burns one slot of the 50-posts/24h IG quota. Use only when the admin explicitly approves a specific task_id — never on your own initiative, never for tasks the admin has not seen.',
    input_schema: {
      type: 'object',
      properties: {
        task_id: { type: 'string', description: 'UUID of the seo_tasks row whose IG draft to publish.' },
      },
      required: ['task_id'],
    },
  },
  {
    name: 'ingest_url',
    description: 'Fetch a URL the admin pasted (article, blog post, case study, etc.), summarize it for relevance to the Minuto organic stack, and OPTIONALLY record the insight as a durable best-practice learning. Use this when the admin says something like "read this and remember it" or "what do you think of this article?". Always confirm with the admin BEFORE calling record_learning — return the synthesized insight first, ask if it should be persisted.',
    input_schema: {
      type: 'object',
      properties: {
        url: { type: 'string', description: 'The full URL to fetch.' },
      },
      required: ['url'],
    },
  },
  {
    name: 'list_industry_insights',
    description: 'Show recent industry_articles insights (marketing/SEO/social/coffee) that the daily ingester has summarized. Use when the admin asks "what is the field saying about X?" or "show me what you have been reading". Returns the top N by relevance score.',
    input_schema: {
      type: 'object',
      properties: {
        limit:           { type: 'number', description: 'Default 8. Max 30.' },
        min_relevance:   { type: 'number', description: 'Default 0.5. Set to 0 to see everything.' },
        category_filter: { type: 'string', description: "Optional: 'seo' | 'marketing' | 'social' | 'coffee'." },
      },
    },
  },
  {
    name: 'list_system_thresholds',
    description: 'Show all rows in system_config — runtime tunables (scout spike multiplier, evaluator win-margin, auto-supersede threshold, max brief regens, etc.) with their current value + when last updated + reasoning. Use when the admin asks "what are the current thresholds?" or before recommending a change.',
    input_schema: { type: 'object', properties: {} },
  },
  {
    name: 'update_system_threshold',
    description: 'Change one system_config row to a new value. Use ONLY when the admin explicitly approves a specific (key, new_value, reasoning) tuple. Never on your own initiative — admin must say "yes change X to Y because Z". Will write updated_by=chat_agent in the audit trail.',
    input_schema: {
      type: 'object',
      properties: {
        key:       { type: 'string', description: 'Exact key from list_system_thresholds.' },
        new_value: { description: 'New value (number / string / object). The admin specifies this.' },
        reasoning: { type: 'string', description: 'Why this change — for audit trail.' },
      },
      required: ['key', 'new_value', 'reasoning'],
    },
  },
  {
    name: 'queue_deep_research',
    description: 'Queue a deep_research task for the research worker. Use when the admin asks an open-ended strategic question that needs web research + multiple reasoning steps (e.g. "how do LLMs perceive Minuto?", "profile competitor X end-to-end", "is there demand for cold-brew content in IL?"). Worker uses Anthropic web_search + URL fetch + Minuto data queries, runs ~5 turns, writes a structured report into result_data.final_text. DO NOT use for one-line factual questions you can answer from your own context — only for multi-step investigations.',
    input_schema: {
      type: 'object',
      properties: {
        question: { type: 'string', description: 'The full research question, phrased as the admin would brief a strategist. One paragraph, no bullets.' },
        scope:    { type: 'string', description: "One of: 'geo_llmo' | 'competitor_deep_dive' | 'content_topic' | 'audience_segment' | 'channel_discovery' | 'other'. Use 'channel_discovery' when Erez wants fresh ideas for NEW ways to grow beyond blog+IG (new platforms, communities, partnerships, tactics)." },
        expected_output: { type: 'string', description: "One of: 'recommendations' (prioritized list) | 'analysis' (narrative w/ citations) | 'action_plan' (concrete tasks to queue next cycle)." },
        max_research_turns: { type: 'number', description: 'Optional cap on Claude reasoning turns. Default 5, max 8.' },
      },
      required: ['question', 'scope', 'expected_output'],
    },
  },
  {
    name: 'list_products',
    description: "Discover what Minuto sells. Lists in-stock products from woo_products: name, slug, url, short_description, categories, price. Use to FIND products by name/keyword (search spans name + short_description + slug — try both languages for origins/processes). Returns shortlists; for the FULL description / origin story / attributes of a SPECIFIC product, follow up with read_product.",
    input_schema: {
      type: 'object',
      properties: {
        search: { type: 'string', description: 'Optional case-insensitive substring. Try both English and Hebrew (e.g. \"Colombia\" + \"קולומביה\") since products are bilingual.' },
        limit:  { type: 'number', description: 'Max rows. Default 30, hard cap 100.' },
      },
    },
  },
  {
    name: 'list_posts',
    description: "List blog posts by status — LIVE WP REST in ONE call. Returns {id, title, slug, status, link, modified, excerpt, has_product_links, product_link_count}. has_product_links is computed server-side by scanning each post's HTML for /product/ links, so you can find 'posts that forgot to link to products' in a SINGLE call — no need to read each post just to check. Use the missing_product_links filter for the most common task (fixing drafts that don't reference Minuto products). Drafts/pending require auth (which we have).",
    input_schema: {
      type: 'object',
      properties: {
        status:                { type: 'string', description: "Filter by status: 'draft' | 'publish' | 'pending' | 'private' | 'any'. Default 'draft'." },
        search:                { type: 'string', description: 'Optional WP search term (matches title + content).' },
        per_page:              { type: 'number', description: 'Max posts. Default 30, hard cap 100.' },
        missing_product_links: { type: 'boolean', description: 'If true, return ONLY posts whose body contains NO Minuto product links. Perfect for the common "find drafts that need product references added" flow — one call collapses scan+identify into one round-trip.' },
      },
    },
  },
  {
    name: 'read_post',
    description: "Fetch a blog post LIVE from WordPress (raw content, title, status, link). Use BEFORE edit_post so you can see what's currently in the post (you can't intelligently edit what you haven't read). Returns {id, title, content_html, content_text (stripped), status, link, modified}. Works for any status (draft / publish / pending).",
    input_schema: {
      type: 'object',
      properties: { post_id: { type: 'number', description: 'WP post id (e.g. 80740).' } },
      required: ['post_id'],
    },
  },
  {
    name: 'edit_post',
    description: "SMALL-EDIT tool ONLY — for inserting/replacing a SHORT span in an existing post: add a products section to a draft that forgot one, fix/add links, tweak a paragraph, append a CTA, fix a typo. The post keeps its status (drafts stay drafts; published stays published). You read_post first, modify in place, then write back the full HTML (it replaces wholesale). ⛔ DO NOT use this to WRITE or REWRITE a full article body. A chat turn cannot fit article-length generation — attempting it gets your output cut off at the length cap and the write is REFUSED (nothing saved). For writing a thin/empty draft up into a full article, or rewriting an article end-to-end, call queue_task('text_generation', {...}) instead — the writer worker owns long-form and returns a NEW draft. NEVER changes publish status (REFUSES any status field). DRAFTS change immediately. A PUBLISHED (or scheduled/private) post is NOT changed: the edit is filed for Erez's approval in the Approvals inbox and goes live only when he approves it. Every edit is backed up and can be undone. Returns {id, change_id, status, note}.",
    input_schema: {
      type: 'object',
      properties: {
        post_id: { type: 'number', description: 'WP post id.' },
        content: { type: 'string', description: 'New HTML body (replaces existing wholesale). Use read_post first to fetch + modify in place. Keep the change SMALL — this is not for generating a full article body; route those to queue_task(text_generation).' },
        title:   { type: 'string', description: 'Optional new title.' },
      },
      required: ['post_id'],
    },
  },
  {
    name: 'read_product',
    description: "Fetch the FULL product detail LIVE from WooCommerce — long description (origin story, full tasting notes, processing detail, brew tips), short description, attributes, categories, price, stock status. Use whenever you need depth on a SPECIFIC product (writing an article, recommending it, learning about it). Pass `slug` (preferred — e.g. 'sweet-leona'), or `url` (the agent extracts the slug), or `woo_id`. Live fetch every call — no caching, no pre-staging — so newly-added products and edits are seen immediately.",
    input_schema: {
      type: 'object',
      properties: {
        slug:   { type: 'string', description: 'Product slug (e.g. \"sweet-leona\"). Preferred.' },
        url:    { type: 'string', description: 'Product permalink — slug is extracted from /product/<slug>/.' },
        woo_id: { type: 'number', description: 'Direct WooCommerce product id, if you have it.' },
      },
    },
  },
  {
    name: 'start_mission',
    description: "Start a PERSISTENT MISSION — an open-ended objective the agent pursues AUTONOMOUSLY in the background across many cron ticks, for hours or days, even after Erez closes the browser. A server-side worker wakes ~every 10 min, reviews progress + sub-task results, and queues the next gated work toward the goal (everything still stops at the publish gates — nothing goes live without Erez). Use for goals that need ongoing reasoning over time, NOT one-shot tasks (for a single article/research, use queue_task / queue_deep_research instead). Confirm the objective wording with Erez in one sentence before starting. Examples: 'grow our Hebrew YouTube presence', 'get us ranking top-3 for מטחנת קפה', 'build topical authority around cold brew'.",
    input_schema: {
      type: 'object',
      properties: {
        objective: { type: 'string', description: 'The mission goal, phrased as a clear outcome. One or two sentences.' },
        max_steps: { type: 'number', description: 'Optional safety cap on autonomous steps (default 30, max 60). Each step ≈ one 10-min tick of reasoning + queuing.' },
      },
      required: ['objective'],
    },
  },
  {
    name: 'list_missions',
    description: 'List active + recent missions with their status, step count, and latest progress notes. Use when Erez asks "what are you working on?" / "how are the missions going?".',
    input_schema: { type: 'object', properties: { include_finished: { type: 'boolean', description: 'Also show done/failed/cancelled missions. Default false (active only).' } } },
  },
  {
    name: 'cancel_mission',
    description: "Stop a mission (sets status=cancelled). Already-queued sub-tasks keep their own lifecycle (cancel those separately if needed). Use when Erez says 'stop working on X'.",
    input_schema: {
      type: 'object',
      properties: { mission_id: { type: 'string', description: 'UUID of the agent_missions row.' } },
      required: ['mission_id'],
    },
  },
  {
    name: 'approve_qa_attempt',
    description: 'Override the QA loop for a visual_generation task that got capped (result_data.review_required=true) — the admin has reviewed a specific attempt and approved it for attach. Pulls the image_url from qa_attempts[attempt_number-1], runs the standard WP featured-image attach flow (same code path the worker uses on a QA pass), and patches result_data to clear review_required + record approved_attempt + approved_via_chat_at. Use ONLY when the admin says something like "attempt N is fine" or "approve attempt N of <task_id>". blog_banner: attaches the attempt as the WP featured image. ig_post: points the visual\'s image_url at that attempt so pending instagram_post tasks stage it (posts already staged on Meta keep their old image — the result says which). Carousels are not supported.',
    input_schema: {
      type: 'object',
      properties: {
        task_id:        { type: 'string', description: 'UUID of the visual_generation seo_tasks row.' },
        attempt_number: { type: 'number', description: '1-based index into qa_attempts[]. The admin tells you which attempt is acceptable.' },
      },
      required: ['task_id', 'attempt_number'],
    },
  },

  // ── Audience segmentation (WooCommerce order data → email segments) ─────
  {
    name: 'query_customers',
    description: "Filter customers by their WooCommerce order history (READ-ONLY, no side effects). Universe = every web customer with a paid order (completed|processing) since 2023 (customer_orders, merged identities: the same customers customer_rfm scores). Spend filters only see orders since Jan 2026. Filters combine with AND: bought_category / not_bought_category (item-level, categories coffee|machine|grinder|accessory|other — e.g. bought_category='machine' + not_bought_category='coffee' = 'bought a machine but never beans'), segment (RFM: champion|loyal|big_spender|at_risk|new|regular|lost), last_order_days_ago_min (lapsed: days since last order ≥ N) / last_order_days_ago_max (recent), min/max_total_spent_ils (spend since Jan 2026), min_order_count, opted_in_only. Returns total_matched, opted_in_reachable (how many can actually be emailed), a segment_breakdown, and a top-N sample by spend (limit, default 25). To turn a match into a sendable segment, call create_email_segment with the SAME filters — the emails are re-queried server-side, so you never pass a long list through chat.",
    input_schema: {
      type: 'object',
      properties: {
        bought_category:         { type: 'string', description: 'coffee|machine|grinder|accessory|other — customer bought ≥1 item in this category.' },
        not_bought_category:     { type: 'string', description: 'coffee|machine|grinder|accessory|other — customer NEVER bought this category.' },
        segment:                 { type: 'string', description: 'RFM segment: champion|loyal|big_spender|at_risk|new|regular|lost.' },
        last_order_days_ago_min: { type: 'number', description: 'Days since last order ≥ this (find lapsed/dormant buyers).' },
        last_order_days_ago_max: { type: 'number', description: 'Days since last order ≤ this (find recent buyers).' },
        min_total_spent_ils:     { type: 'number', description: 'Spend on orders since Jan 2026 ≥ this (ILS; earlier orders carry no total).' },
        max_total_spent_ils:     { type: 'number', description: 'Spend on orders since Jan 2026 ≤ this (ILS).' },
        min_order_count:         { type: 'number', description: 'At least this many orders.' },
        opted_in_only:           { type: 'boolean', description: 'If true, only customers opted-in in marketing_contacts (email-reachable). Default false.' },
        limit:                   { type: 'number', description: 'Max sample rows returned (default 25, max 500). total_matched is always the full count.' },
      },
    },
  },
  {
    name: 'create_email_segment',
    description: "Create a named, sendable email segment from an audience — it lands as a contact_groups row (+ contact_group_members) in Minuto's own email platform, which the Marketing dashboard / campaign sender targets by name. Provide EITHER filters (same shape as query_customers — PREFERRED; the emails are queried server-side so no long list crosses chat) OR an explicit customer_list ([{email,name}] or [email,...]). This tool CREATES DATA — confirm the name + audience with Erez first. It NEVER sends anything: a campaign send intersects the group with opted-in marketing_contacts at send time, so the result reports opted_in_reachable (how many will actually receive) and flags needs_human when 0 are opted-in. rfm_* names are reserved (managed by rfm-sync). Pass replace_if_exists:true to overwrite an existing same-named group's members.",
    input_schema: {
      type: 'object',
      properties: {
        name:          { type: 'string', description: 'Segment/group name (shown in the Marketing dashboard, used as the send target). Cannot start with rfm_.' },
        description:   { type: 'string', description: 'Optional human description of who is in this segment and why.' },
        filters:       { type: 'object', description: 'Same fields as query_customers (bought_category, not_bought_category, segment, last_order_days_ago_min/max, min/max_total_spent_ils, min_order_count, opted_in_only). PREFERRED over customer_list.' },
        customer_list: { type: 'array', description: 'Explicit members: array of {email, name} objects or plain email strings. Use only when you already hold a specific list; otherwise pass filters.', items: { type: 'object' } },
        replace_if_exists: { type: 'boolean', description: 'If a group with this name exists, replace its members (default false → the call refuses so you do not clobber an existing group by accident).' },
      },
      required: ['name'],
    },
  },

  // ── Strategist (State of Minuto) ───────────────────────────────────────
  // Read + act on the autonomous strategist-brain's output: weekly briefs,
  // agent→team signals (bug_report/capability_request/feature_idea — bug_reports
  // carry the PR-gated fixer's pr_url + fixer_note), revenue-graded theses, and
  // drafted recommendations. Read tools are free; the three action tools mutate
  // and MUST be gated on Erez's explicit in-turn confirmation (see prompt).
  {
    name: 'list_strategist_signals',
    description: "List the strategist's signals — the agent→team channel. kind ∈ {bug_report, capability_request, feature_idea}; status ∈ {open, approved, building, shipped, declined, needs_human}. Each row has title, detail, evidence, blocked_decision, leverage, and (for bug_reports the fixer touched) pr_url + fixer_note. Use to answer 'what bugs/requests have you raised?', 'what got fixed?', 'show open signals'.",
    input_schema: {
      type: 'object',
      properties: {
        kind:   { type: 'string', description: 'bug_report | capability_request | feature_idea (omit for all)' },
        status: { type: 'string', description: 'open | approved | building | shipped | declined | needs_human (omit for all)' },
        limit:  { type: 'number', description: 'max rows (default 25, max 100)' },
      },
    },
  },
  {
    name: 'get_strategic_brief',
    description: "Fetch a weekly 'State of Minuto' strategic brief in full: summary, diagnosis[] (cited claims), top_thesis, recommendations[], out_of_hands[]. Pass latest=true for the newest, or brief_id for a specific one. Use when Erez asks to summarize/discuss the brief.",
    input_schema: {
      type: 'object',
      properties: {
        latest:   { type: 'boolean', description: 'true = newest brief (default if no brief_id)' },
        brief_id: { type: 'string', description: 'UUID of a specific strategic_briefs row' },
      },
    },
  },
  {
    name: 'list_strategic_theses',
    description: "List the strategist's revenue-graded theses (its long-term memory of what moves Minuto). status ∈ {active, validated, refuted, superseded}. Each has thesis, lever, success_metric, check_date, and outcome (once scored). Use to discuss what bets are open and how past bets resolved.",
    input_schema: {
      type: 'object',
      properties: {
        status: { type: 'string', description: 'active | validated | refuted | superseded (omit for all)' },
        limit:  { type: 'number', description: 'max rows (default 25, max 100)' },
      },
    },
  },
  {
    name: 'list_strategic_recommendations',
    description: "List the strategist's recommendations (in-hands moves it drafts on approval). status ∈ {proposed, approved, drafted, dismissed, failed}; action_type ∈ {email_campaign, content_blog, content_ig, none}. Each has title, rationale, success_metric, draft_ref. Filter by brief_id or status.",
    input_schema: {
      type: 'object',
      properties: {
        brief_id: { type: 'string', description: 'UUID — recs for one brief (omit for recent across briefs)' },
        status:   { type: 'string', description: 'proposed | approved | drafted | dismissed | failed (omit for all)' },
        limit:    { type: 'number', description: 'max rows (default 25, max 100)' },
      },
    },
  },
  {
    name: 'create_signal',
    description: "ACTION (confirm first): open a NEW strategist signal that Erez raises directly in chat — a bug_report to fix, a feature_idea to build, or a capability_request — without waiting for the autonomous strategist to find it. Use this when Erez asks you to fix/build something for which no signal exists yet. Returns the new signal_id; you then typically trigger_fixer on it (with his go) to dispatch the builder/fixer. Write a clear title + a detailed description so the agent that picks it up has enough to act. NEVER call without Erez's explicit yes/go in this turn.",
    input_schema: {
      type: 'object',
      properties: {
        kind:   { type: 'string', description: 'bug_report | feature_idea | capability_request' },
        title:  { type: 'string', description: 'one-line summary' },
        detail: { type: 'string', description: 'full description: for a bug — what is wrong, where (file/function/symptom) + how to reproduce; for a feature — what to build and the acceptance criteria' },
        evidence: { type: 'object', description: 'optional structured data/anomaly supporting it' },
      },
      required: ['kind', 'title', 'detail'],
    },
  },
  {
    name: 'set_signal_status',
    description: "ACTION (confirm first): set a strategist signal's status — 'approved' (mark it for action; for a bug_report this is the prerequisite the fixer needs), 'declined' (with decline_reason; the strategist reads it and won't re-raise), or 'open' (reset). Mirrors the dashboard's approve/decline. NEVER call without Erez's explicit yes/go in this turn.",
    input_schema: {
      type: 'object',
      properties: {
        signal_id:      { type: 'string', description: 'UUID of the strategist_signals row' },
        status:         { type: 'string', description: 'approved | declined | open' },
        decline_reason: { type: 'string', description: "required when status='declined' — the strategist reads this" },
      },
      required: ['signal_id', 'status'],
    },
  },
  {
    name: 'set_recommendation_status',
    description: "ACTION (confirm first): set a strategist recommendation's status — 'approved' (the executor drafts it — a blog/IG/email draft, never sends) or 'dismissed'. Mirrors the dashboard. NEVER call without Erez's explicit yes/go in this turn.",
    input_schema: {
      type: 'object',
      properties: {
        rec_id: { type: 'string', description: 'UUID of the strategic_recommendations row' },
        status: { type: 'string', description: 'approved | dismissed' },
      },
      required: ['rec_id', 'status'],
    },
  },
  {
    name: 'trigger_fixer',
    description: "ACTION (confirm first): hand an actionable signal to the PR-gated builder/fixer agent — a bug_report to FIX, or a feature_idea / capability_request to BUILD. Ensures the signal is approved, then dispatches the GitHub Action, which writes the change on a branch and opens a PR (it NEVER deploys or merges — Erez reviews/merges). Returns the Actions URL. If the GitHub token isn't configured it still approves the signal and tells you to run the workflow manually. NEVER call without Erez's explicit yes/go in this turn.",
    input_schema: {
      type: 'object',
      properties: {
        signal_id: { type: 'string', description: 'UUID of a bug_report | feature_idea | capability_request strategist_signals row' },
      },
      required: ['signal_id'],
    },
  },
]

// ── Audience segmentation helpers ──────────────────────────────────────
// Shared by the query_customers (preview) + create_email_segment (build)
// tools. READ-ONLY: reads paid web orders since 2023 (customer_orders, with
// ₪ totals from woo_orders), RFM segments (customer_rfm), and opt-in state
// (marketing_contacts). No writes here — create_email_segment does the one
// write, into contact_groups/contact_group_members.

// Only paid orders count as a purchase. Mirrors rfm-sync + strategist tools.
const SEG_REVENUE_STATUSES = ['completed', 'processing']
// Item categories, as tagged heuristically by woo-orders-sync.
const SEG_CATEGORIES = ['coffee', 'machine', 'grinder', 'accessory', 'other']
// Defensive scan cap. Order counts here are in the low tens of thousands, so
// this bounds a runaway query without truncating real data in practice;
// hitting it is surfaced as a warning, not silently swallowed.
const SEG_ORDER_SCAN_CAP = 100_000

interface CustomerFilters {
  bought_category?:         string
  not_bought_category?:     string
  segment?:                 string
  last_order_days_ago_min?: number
  last_order_days_ago_max?: number
  min_total_spent_ils?:     number
  max_total_spent_ils?:     number
  min_order_count?:         number
  opted_in_only?:           boolean
}

interface CustomerRow {
  email:            string
  name:             string | null
  order_count:      number
  total_spent_ils:  number
  first_order_date: string
  last_order_date:  string
  days_since_last:  number
  segment:          string | null
  opted_in:         boolean
}

interface CustomerSelection {
  customers: CustomerRow[]   // sorted by total_spent_ils desc
  warnings:  string[]
}

// Pull the filter object out of a tool input (either the input itself, for
// query_customers, or input.filters, for create_email_segment).
function parseCustomerFilters(input: Record<string, unknown>): CustomerFilters {
  const num = (v: unknown) => (typeof v === 'number' && isFinite(v) ? v : undefined)
  const str = (v: unknown) => (typeof v === 'string' && v.trim() ? v.trim() : undefined)
  return {
    bought_category:         str(input.bought_category),
    not_bought_category:     str(input.not_bought_category),
    segment:                 str(input.segment),
    last_order_days_ago_min: num(input.last_order_days_ago_min),
    last_order_days_ago_max: num(input.last_order_days_ago_max),
    min_total_spent_ils:     num(input.min_total_spent_ils),
    max_total_spent_ils:     num(input.max_total_spent_ils),
    min_order_count:         num(input.min_order_count),
    opted_in_only:           input.opted_in_only === true,
  }
}

function hasAnyFilter(f: CustomerFilters): boolean {
  return Boolean(
    f.bought_category || f.not_bought_category || f.segment ||
    f.last_order_days_ago_min != null || f.last_order_days_ago_max != null ||
    f.min_total_spent_ils != null || f.max_total_spent_ils != null ||
    f.min_order_count != null || f.opted_in_only,
  )
}

// Resolve a filter set to the matching customers, computed from order data.
async function selectCustomers(
  supabase: SupabaseClient,
  filters: CustomerFilters,
): Promise<{ ok: true; data: CustomerSelection } | { ok: false; error: string }> {
  const warnings: string[] = []

  for (const [k, v] of [['bought_category', filters.bought_category], ['not_bought_category', filters.not_bought_category]] as const) {
    if (v != null && !SEG_CATEGORIES.includes(v)) {
      return { ok: false, error: `${k} must be one of ${SEG_CATEGORIES.join('|')} (got "${v}")` }
    }
  }
  if (filters.bought_category && filters.not_bought_category && filters.bought_category === filters.not_bought_category) {
    return { ok: false, error: `bought_category and not_bought_category are both "${filters.bought_category}" — no customer can match.` }
  }

  // 1. Per-customer aggregate from paid web orders since 2023 (customer_orders,
  //    merged identities: the universe rfm-sync scores). Paged: PostgREST caps
  //    a response at 1000 rows, so a single .limit() silently truncated.
  const orders: UniverseOrder[] = []
  for (let from = 0; ; from += 1000) {
    const { data, error } = await supabase
      .from('customer_orders')
      .select('customer_id, email_norm, date_created, woo_order_id, lines')
      .in('status', SEG_REVENUE_STATUSES)
      .eq('resolve_skipped', false)
      .not('customer_id', 'is', null)
      .order('woo_order_id')
      .range(from, from + 999)
    if (error) return { ok: false, error: `customer_orders query failed: ${error.message}` }
    orders.push(...((data ?? []) as UniverseOrder[]))
    if (!data || data.length < 1000 || orders.length >= SEG_ORDER_SCAN_CAP) break
  }
  if (orders.length >= SEG_ORDER_SCAN_CAP) warnings.push(`order scan hit the ${SEG_ORDER_SCAN_CAP}-row cap — results may be partial`)
  // ₪ totals exist only in woo_orders (Jan 2026 onward).
  const totals = new Map<number, number>()
  for (let from = 0; ; from += 1000) {
    const { data, error } = await supabase.from('woo_orders').select('woo_order_id, total').order('woo_order_id').range(from, from + 999)
    if (error) { warnings.push(`woo_orders totals skipped: ${error.message}`); break }
    for (const r of (data ?? []) as Array<{ woo_order_id: number; total: number | null }>) totals.set(r.woo_order_id, Number(r.total) || 0)
    if (!data || data.length < 1000) break
  }
  const universe = aggregateUniverse(orders, totals)
  warnings.push('total_spent_ils counts only orders since Jan 2026 (woo_orders); order counts, dates and categories cover the full history from 2023')

  // 2. Category filters, from the order lines' categories.
  const kept = universe.filter(c =>
    (!filters.bought_category || c.categories.has(filters.bought_category)) &&
    (!filters.not_bought_category || !c.categories.has(filters.not_bought_category)))

  // 3. RFM segment by merged customer (current rows only; 'superseded' rows are leftovers).
  const segmentByCustomer = new Map<string, string>()
  for (let from = 0; ; from += 1000) {
    const { data, error } = await supabase
      .from('customer_rfm')
      .select('customer_id, segment')
      .neq('segment', 'superseded')
      .order('email')
      .range(from, from + 999)
    if (error) { warnings.push(`customer_rfm enrichment skipped: ${error.message}`); break }
    for (const r of (data ?? []) as Array<{ customer_id: string | null; segment: string }>) {
      if (r.customer_id) segmentByCustomer.set(r.customer_id, r.segment)
    }
    if (!data || data.length < 1000) break
  }

  // 4. Opt-in + name enrichment (marketing_contacts, paged).
  const contactByEmail = new Map<string, { name: string | null; opted_in: boolean }>()
  for (let from = 0; ; from += 1000) {
    const { data, error } = await supabase
      .from('marketing_contacts')
      .select('email, name, opted_in')
      .order('email')   // a stable order, or .range() pages skip and repeat rows
      .range(from, from + 999)
    if (error) { warnings.push(`marketing_contacts enrichment skipped: ${error.message}`); break }
    const rows = (data ?? []) as Array<{ email: string; name: string | null; opted_in: boolean }>
    for (const r of rows) contactByEmail.set((r.email ?? '').trim().toLowerCase(), { name: r.name ?? null, opted_in: r.opted_in === true })
    if (rows.length < 1000) break
  }

  // 5. Materialize rows + apply the numeric / segment / opt-in predicates.
  const now = Date.now()
  const out: CustomerRow[] = []
  for (const a of kept) {
    const email = a.email
    const daysSinceLast = Math.floor((now - new Date(a.last).getTime()) / 86_400_000)
    const segment = segmentByCustomer.get(a.customer_id) ?? null
    const contact = contactByEmail.get(email)
    const optedIn = contact?.opted_in === true

    if (filters.segment && segment !== filters.segment) continue
    if (filters.min_order_count != null && a.orders < filters.min_order_count) continue
    if (filters.min_total_spent_ils != null && a.total < filters.min_total_spent_ils) continue
    if (filters.max_total_spent_ils != null && a.total > filters.max_total_spent_ils) continue
    if (filters.last_order_days_ago_min != null && daysSinceLast < filters.last_order_days_ago_min) continue
    if (filters.last_order_days_ago_max != null && daysSinceLast > filters.last_order_days_ago_max) continue
    if (filters.opted_in_only && !optedIn) continue

    out.push({
      email,
      name:             contact?.name ?? null,
      order_count:      a.orders,
      total_spent_ils:  Math.round(a.total * 100) / 100,
      first_order_date: a.first,
      last_order_date:  a.last,
      days_since_last:  daysSinceLast,
      segment,
      opted_in:         optedIn,
    })
  }
  out.sort((x, y) => y.total_spent_ils - x.total_spent_ils)
  return { ok: true, data: { customers: out, warnings } }
}

// The distinct set of opted-in addresses — the reachable universe a campaign
// send intersects a group against. Paged; emails only.
async function optedInEmailSet(supabase: SupabaseClient): Promise<Set<string>> {
  const set = new Set<string>()
  for (let from = 0; ; from += 1000) {
    const { data, error } = await supabase
      .from('marketing_contacts')
      .select('email')
      .eq('opted_in', true)
      .order('email')
      .range(from, from + 999)
    if (error) break
    const rows = (data ?? []) as Array<{ email: string }>
    for (const r of rows) set.add((r.email ?? '').trim().toLowerCase())
    if (rows.length < 1000) break
  }
  return set
}

// ── Tool execution ─────────────────────────────────────────────────────

async function executeTool(
  supabase: SupabaseClient,
  name: ChatToolName,
  input: Record<string, unknown>,
): Promise<{ ok: boolean; payload: unknown }> {
  try {
    switch (name) {
      case 'queue_task': {
        const task_type  = String(input.task_type ?? '').trim()
        // The model sometimes emits brief_data as a JSON STRING rather than an
        // object (despite the schema saying object), especially for nested
        // briefs like carousels. Stored verbatim into the jsonb column it
        // becomes a string scalar, so the worker sees no .slides / .scene_brief
        // and rejects it as "brief invalid" — which the agent then misreads as
        // a schema change and loops on. Coerce a stringified brief back to an
        // object up front (also so the parent_task_id promotion below operates
        // on a real object).
        let brief_data = input.brief_data as Record<string, unknown> | undefined
        if (typeof input.brief_data === 'string') {
          try {
            const parsed = JSON.parse(input.brief_data)
            if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
              brief_data = parsed as Record<string, unknown>
            }
          } catch { /* malformed JSON string — the required-field check below rejects it cleanly */ }
        }
        const rationale  = String(input.rationale ?? '').trim()
        if (!task_type || !brief_data || typeof brief_data !== 'object' || !rationale) {
          return { ok: false, payload: { error: 'queue_task requires task_type, brief_data (an object), rationale.' } }
        }
        // parent_task_id is a TOP-LEVEL queue_task argument, but the model
        // frequently misplaces it INSIDE brief_data. When it does, the task's
        // top-level parent_task_id column stays null and the worker can't find
        // its parent — e.g. a blog banner never resolves the parent text
        // task's wp_post_id, so the rendered image is orphaned and never
        // attached as the featured image. Defensively promote a nested
        // parent_task_id out of brief_data (and strip it from the brief).
        const nestedParent = typeof (brief_data as Record<string, unknown>).parent_task_id === 'string'
          && ((brief_data as Record<string, unknown>).parent_task_id as string).trim().length > 0
          ? ((brief_data as Record<string, unknown>).parent_task_id as string).trim()
          : null
        if (nestedParent) delete (brief_data as Record<string, unknown>).parent_task_id
        const topLevelParent = typeof input.parent_task_id === 'string' && input.parent_task_id.trim().length > 0
          ? input.parent_task_id.trim()
          : null
        const parent_task_id = topLevelParent ?? nestedParent
        const depends_on = Array.isArray(input.depends_on)
          ? (input.depends_on as unknown[]).filter((x): x is string => typeof x === 'string' && x.length > 0)
          : []
        // Guardrail: instagram_post WITHOUT parent_task_id will fail at
        // the worker with a confusing error. Catch it here so the agent
        // gets a clear message it can act on.
        if (task_type === 'instagram_post' && !parent_task_id) {
          return { ok: false, payload: { error: 'instagram_post requires parent_task_id (the visual_generation task whose image will be posted). Pass parent_task_id when calling queue_task.' } }
        }
        // CAPTION FIRST, THEN A SHOT (docs/image-pipeline/plan.md, owner
        // 2026-10-28). An IG visual carries the caption it is for and a shot
        // from the menu; carousels keep their slides. Flag off: the pick is
        // kept as planned_shot and the legacy renderer draws scene_brief.
        let shotNote: string | undefined
        if (task_type === 'visual_generation') brief_data = withIgDestination(brief_data)
        if (task_type === 'visual_generation' &&
            String(brief_data.destination ?? '').toLowerCase() === 'ig_post' &&
            !(Array.isArray(brief_data.slides) && brief_data.slides.length > 0)) {
          const caption = typeof brief_data.caption_he === 'string' ? brief_data.caption_he.trim() : ''
          const shot    = typeof brief_data.shot_type === 'string' ? brief_data.shot_type.trim() : ''
          if (!caption || !shot) {
            return { ok: false, payload: { error: 'An Instagram visual needs caption_he (the Hebrew caption, written FIRST) and then shot_type + shot_slots from the SHOT MENU in your instructions. Write the caption, pick the shot for it, and queue again.' } }
          }
          const picked = applyPlannedShot(brief_data, { enabled: Deno.env.get('SHOT_LIBRARY_ENABLED') === 'true' })
          brief_data = picked.brief
          shotNote = picked.note
          // A bag shot can only show a coffee we have a studio photo of (the
          // worker refuses any other, and an invented name such as "Colombia
          // Supremo", 2026-12-04, is caught the same way). Refuse here, with the
          // list, so the agent picks a real one instead of queuing a dead task.
          if (brief_data.render_mode === 'bag_hero') {
            const planned = (brief_data.planned_shot ?? {}) as Record<string, unknown>
            const slots = (brief_data.shot_slots ?? planned.shot_slots ?? {}) as ShotSlots
            const missing = productsWithoutPackshot(slots)
            if (missing.length) {
              return { ok: false, payload: { error: `No studio photo for ${missing.map(n => `"${n}"`).join(', ')}, so a bag shot cannot show it. Use the exact catalog name of one of these coffees: ${packshotCoffeeList()}. Or pick a shot without a bag.` } }
            }
          }
        }
        // The post publishes the caption its visual was picked for unless it
        // brings its own.
        if (task_type === 'instagram_post' && parent_task_id &&
            !(typeof brief_data.caption_he === 'string' && brief_data.caption_he.trim())) {
          const { data: parentRow } = await supabase.from('seo_tasks').select('brief_data').eq('id', parent_task_id).maybeSingle()
          const cap = (parentRow?.brief_data as Record<string, unknown> | null)?.caption_he
          if (typeof cap === 'string' && cap.trim()) brief_data = { ...brief_data, caption_he: cap.trim() }
        }
        const newTask: NewSeoTask = {
          task_type,
          brief_data: brief_data as AnyBrief,
          rationale,
          parent_task_id,
          depends_on,
          // No orchestrator_run_id for chat-queued tasks — use a synthetic
          // marker so we can audit which tasks came from the chat surface.
          orchestrator_run_id: crypto.randomUUID(),
        }
        const inserted = await insertTasks(supabase, [newTask])
        const row = inserted[0]
        // Auto-nudge the relevant worker so the task starts processing
        // immediately rather than waiting for the next cron tick. If the
        // task has dependencies, skip the nudge — the worker would just
        // release it back to pending until its parents complete.
        let nudge: { ok: boolean; status?: number; body?: unknown; error?: string } | null = null
        if (row?.id && depends_on.length === 0) {
          const workerKey = TASK_TYPE_TO_WORKER[task_type]
          if (workerKey) nudge = await nudgeWorker(workerKey)
        }
        return { ok: true, payload: { task_id: row?.id ?? null, status: row?.status ?? 'pending', parent_task_id, depends_on, worker_nudged: nudge, ...(shotNote ? { shot_note: shotNote } : {}) } }
      }

      case 'repoint_ig_to_visual': {
        const ig_task_id     = String(input.ig_task_id ?? '').trim()
        const visual_task_id = String(input.visual_task_id ?? '').trim()
        if (!ig_task_id || !visual_task_id) {
          return { ok: false, payload: { error: 'repoint_ig_to_visual requires ig_task_id and visual_task_id.' } }
        }
        // Load + validate both rows.
        const [{ data: ig, error: igErr }, { data: vis, error: visErr }] = await Promise.all([
          supabase.from('seo_tasks').select('id, task_type, status, parent_task_id, error_msg, attempts').eq('id', ig_task_id).maybeSingle(),
          supabase.from('seo_tasks').select('id, task_type, status, result_data').eq('id', visual_task_id).maybeSingle(),
        ])
        if (igErr)  return { ok: false, payload: { error: `ig task lookup failed: ${igErr.message}` } }
        if (visErr) return { ok: false, payload: { error: `visual task lookup failed: ${visErr.message}` } }
        if (!ig)  return { ok: false, payload: { error: `ig task ${ig_task_id} not found.` } }
        if (!vis) return { ok: false, payload: { error: `visual task ${visual_task_id} not found.` } }
        if (ig.task_type !== 'instagram_post') {
          return { ok: false, payload: { error: `ig_task_id is task_type=${ig.task_type}, expected instagram_post.` } }
        }
        if (vis.task_type !== 'visual_generation') {
          return { ok: false, payload: { error: `visual_task_id is task_type=${vis.task_type}, expected visual_generation.` } }
        }
        if (vis.status !== 'completed') {
          return { ok: false, payload: { error: `visual task is status=${vis.status}, must be completed before repointing.` } }
        }
        const vr = (vis.result_data ?? {}) as { image_url?: string; review_required?: boolean }
        if (vr.review_required === true) {
          return { ok: false, payload: { error: `visual task ${visual_task_id} did NOT pass QA (review_required=true). Refusing to repoint to a failed visual.` } }
        }
        if (!vr.image_url) {
          return { ok: false, payload: { error: `visual task ${visual_task_id} has no image_url in result_data. Cannot repoint.` } }
        }
        // Repoint + reset to pending so the IG worker picks it up next tick.
        // Also reset attempts so the worker gets a fresh budget — the
        // prior failures were on a different parent and shouldn't count.
        const { error: updateErr } = await supabase
          .from('seo_tasks')
          .update({
            parent_task_id: visual_task_id,
            status:         'pending',
            attempts:       0,
            error_msg:      null,
            locked_until:   null,
            worker_id:      null,
            started_at:     null,
            completed_at:   null,
          })
          .eq('id', ig_task_id)
        if (updateErr) return { ok: false, payload: { error: `repoint update failed: ${updateErr.message}` } }
        // Nudge the IG worker so the repointed task starts processing
        // immediately rather than waiting for the next cron tick.
        const nudge = await nudgeWorker('ig')
        return {
          ok: true,
          payload: {
            ig_task_id,
            old_parent_task_id: ig.parent_task_id,
            new_parent_task_id: visual_task_id,
            status:             'pending',
            previous_error_msg: ig.error_msg,
            previous_attempts:  ig.attempts,
            worker_nudged:      nudge,
          },
        }
      }

      case 'get_post_faq': {
        let url = typeof input.post_url === 'string' ? input.post_url.trim() : ''
        const pid = typeof input.post_id === 'number' ? input.post_id : undefined
        if (!url && !pid) {
          return { ok: false, payload: { error: 'get_post_faq requires post_url or post_id.' } }
        }
        // Resolve id → URL via the public WP REST API if no URL given.
        if (!url && pid) {
          try {
            const r = await fetch(`${WP_URL}/wp-json/wp/v2/posts/${pid}?_fields=link`)
            if (r.ok) { const j = await r.json(); url = typeof j?.link === 'string' ? j.link : '' }
          } catch { /* fall through */ }
          if (!url) return { ok: false, payload: { error: `could not resolve post_id ${pid} to a URL.` } }
        }
        // Fetch the live page + extract the minuto FAQ JSON-LD block.
        let html = ''
        try {
          const r = await fetch(url, { headers: { 'User-Agent': 'MinutoFaqReader/1.0' } })
          if (!r.ok) return { ok: false, payload: { error: `page fetch HTTP ${r.status} for ${url}` } }
          html = await r.text()
        } catch (e: any) {
          return { ok: false, payload: { error: `page fetch failed: ${e?.message ?? e}` } }
        }
        const m = html.match(/<script type="application\/ld\+json" data-source="minuto-product-faq">([\s\S]*?)<\/script>/)
        if (!m) {
          return { ok: true, payload: { present: false, faq_count: 0, faq: [], url, note: 'No minuto-product-faq JSON-LD on the live page (no FAQ set, or WP Rocket is serving a cached pre-FAQ version).' } }
        }
        try {
          const data = JSON.parse(m[1]) as { mainEntity?: Array<{ name?: string; acceptedAnswer?: { text?: string } }> }
          const faq = (data.mainEntity ?? []).map(q => ({ q: q.name ?? '', a: q.acceptedAnswer?.text ?? '' })).filter(p => p.q && p.a)
          return { ok: true, payload: { present: true, faq_count: faq.length, faq, url, source: 'live_page_jsonld' } }
        } catch (e: any) {
          return { ok: false, payload: { error: `found FAQ JSON-LD but failed to parse it: ${e?.message ?? e}` } }
        }
      }

      case 'set_post_faq': {
        // Files a proposal; the owner approves it in the approvals inbox. The
        // chat never writes a live FAQ itself (SEO agent build plan, Phase 0).
        const faqInput = Array.isArray(input.faq) ? input.faq : null
        if (!faqInput) {
          return { ok: false, payload: { error: 'set_post_faq requires faq (array of {q,a}). Empty array clears the FAQ.' } }
        }
        const post_url = typeof input.post_url === 'string' ? input.post_url.trim() : ''
        let post_id  = typeof input.post_id === 'number' ? Math.floor(input.post_id) : 0
        if (!post_url && !post_id) {
          return { ok: false, payload: { error: 'set_post_faq requires post_url or post_id.' } }
        }
        if (!post_id) post_id = (await resolveWpId(post_url)) ?? 0
        if (!post_id) return { ok: false, payload: { error: `could not resolve ${post_url} to a post id.` } }
        const faq = faqInput
          .map((p: any) => ({ q: typeof p?.q === 'string' ? p.q.trim() : '', a: typeof p?.a === 'string' ? p.a.trim() : '' }))
          .filter((p: any) => p.q && p.a)
        try {
          const row = await proposeChange({
            target_type: 'post_faq', target_id: post_id, target_url: post_url || null,
            after: faq, source_fn: 'handle-seo-chat', requested_by: 'chat',
            reason: typeof input.reason === 'string' ? input.reason : 'FAQ written in the agent chat',
          })
          return {
            ok: true,
            payload: {
              change_id: row.id, status: 'proposed', post_id, faq_count: faq.length, cleared: faq.length === 0,
              note: 'NOT live yet. Filed for Erez\'s approval in the Approvals inbox (Approvals page). It goes live when he approves it there, and can be undone from there afterwards.',
            },
          }
        } catch (e: any) {
          return { ok: false, payload: { error: `could not file the FAQ for approval: ${e?.message ?? e}` } }
        }
      }

      case 'approve_post_faq': {
        // The chat can't approve on Erez's behalf any more: this files the
        // task's FAQ as a proposal for him to approve in the inbox.
        const task_id = String(input.task_id ?? '').trim()
        if (!task_id) return { ok: false, payload: { error: 'task_id required.' } }
        const { data: task, error: loadErr } = await supabase
          .from('seo_tasks')
          .select('id, task_type, result_data')
          .eq('id', task_id)
          .maybeSingle()
        if (loadErr) return { ok: false, payload: { error: loadErr.message } }
        if (!task)   return { ok: false, payload: { error: `task ${task_id} not found.` } }
        if (task.task_type !== 'technical_seo') {
          return { ok: false, payload: { error: `task is task_type=${task.task_type}, not technical_seo.` } }
        }
        const rd = (task.result_data ?? {}) as Record<string, any>
        if (rd.faq_written === true) {
          return { ok: false, payload: { error: 'this task\'s FAQ was already written live. No-op.' } }
        }
        const edited = Array.isArray(input.edited_faq) ? input.edited_faq : null
        const faq = (edited ?? rd.proposed_faq ?? [])
          .map((p: any) => ({ q: typeof p?.q === 'string' ? p.q.trim() : '', a: typeof p?.a === 'string' ? p.a.trim() : '' }))
          .filter((p: any) => p.q && p.a)
        if (faq.length === 0) {
          return { ok: false, payload: { error: 'no valid {q,a} pairs to write (proposed_faq empty and no edited_faq supplied).' } }
        }
        let target_id = Number(rd.target_post_id) || 0
        if (!target_id && typeof rd.target_post_url === 'string') target_id = (await resolveWpId(rd.target_post_url)) ?? 0
        if (!target_id) return { ok: false, payload: { error: 'task result_data has no target post that resolves to an id.' } }
        try {
          const row = await proposeChange({
            target_type: 'post_faq', target_id, target_url: rd.target_post_url ?? null,
            target_title: rd.article_title ?? null, after: faq, source_fn: 'handle-seo-chat',
            requested_by: 'chat', reason: `FAQ proposal from technical_seo task ${task_id}${edited ? ' (edited in chat)' : ''}`,
          })
          await supabase.from('seo_tasks').update({ result_data: { ...rd, change_id: row.id } }).eq('id', task_id)
          return {
            ok: true,
            payload: {
              task_id, change_id: row.id, status: 'proposed', faq_count: faq.length,
              note: 'NOT live yet. Filed for Erez\'s approval in the Approvals inbox. It goes live when he approves it there.',
            },
          }
        } catch (e: any) {
          return { ok: false, payload: { error: `could not file the FAQ for approval: ${e?.message ?? e}` } }
        }
      }

      case 'list_products': {
        // DISCOVERY only — name + URL + short_description. For depth on a
        // specific product (full description, attributes), the agent calls
        // read_product live afterwards.
        const search = typeof input.search === 'string' ? input.search.trim() : ''
        const limit  = Math.max(1, Math.min(100, typeof input.limit === 'number' ? Math.floor(input.limit) : 30))
        let pq = supabase
          .from('woo_products')
          .select('woo_id, name, slug, permalink, short_description, categories, price')
          .eq('stock_status', 'instock')
          .limit(limit)
        if (search) {
          const esc = search.replace(/[%_]/g, m => `\\${m}`)
          pq = pq.or(`name.ilike.%${esc}%,short_description.ilike.%${esc}%,slug.ilike.%${esc}%`)
        }
        const { data, error } = await pq
        if (error) return { ok: false, payload: { error: `woo_products query failed: ${error.message}` } }
        const trim = (s: unknown, n: number) => typeof s === 'string'
          ? s.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, n)
          : ''
        const rows = (data ?? []).map((p: any) => ({
          woo_id:            Number(p.woo_id),     // ← reliable numeric id for read_product
          name:              p.name,
          slug:              p.slug,
          url:               p.permalink,
          price_ils:         p.price ? Number(p.price) : null,
          short_description: trim(p.short_description, 400),
          categories:        Array.isArray(p.categories) ? p.categories.slice(0, 6) : [],
        }))
        return { ok: true, payload: { count: rows.length, search: search || null, source: 'woo_products (in-stock only)', rows, hint: 'For full description on a specific product, call read_product with woo_id (most reliable) — e.g. read_product({woo_id: 12345}).' } }
      }

      case 'list_posts': {
        const status   = typeof input.status === 'string' && input.status.trim() ? input.status.trim() : 'draft'
        const search   = typeof input.search === 'string' ? input.search.trim() : ''
        const perPage  = Math.max(1, Math.min(100, typeof input.per_page === 'number' ? Math.floor(input.per_page) : 30))
        const missingProductLinks = input.missing_product_links === true
        if (!WP_USERNAME || !WP_APP_PASSWORD) return { ok: false, payload: { error: 'WP_BLOG_POST_USER_NAME / WP_BLOG_POST_PASS not set.' } }
        const auth = 'Basic ' + btoa(`${WP_USERNAME}:${WP_APP_PASSWORD}`)
        // content is required so we can compute has_product_links server-side
        // (single round-trip for "find posts without product links" instead of
        // N reads). content stays out of the returned rows — we only return the
        // computed flag + count.
        const params = new URLSearchParams({
          status, per_page: String(perPage),
          _fields: 'id,title,slug,status,link,modified,excerpt,content',
          context: 'edit',  // surfaces drafts/pending (anon GET can't see them)
        })
        if (search) params.set('search', search)
        const r = await fetch(`${WP_URL}/wp-json/wp/v2/posts?${params.toString()}`, { headers: { Authorization: auth } })
        if (!r.ok) {
          const body = await r.text().catch(() => '')
          return { ok: false, payload: { error: `WP list HTTP ${r.status}: ${body.slice(0, 200)}` } }
        }
        const arr = await r.json() as any[]
        const stripHtml = (s: unknown) => typeof s === 'string'
          ? s.replace(/<[^>]+>/g, ' ').replace(/&nbsp;/g, ' ').replace(/\s+/g, ' ').trim()
          : ''
        // Match anchor hrefs that point to /product/<slug> on minuto.co.il
        // OR site-relative /product/ paths. Catches absolute and relative
        // forms of INTERNAL product links only. Ignores text mentions
        // ("Velvet Star" without a hyperlink) AND external /product/ URLs
        // on other shops — the agent needs actual Minuto product anchors.
        const PRODUCT_LINK_RE = /href=["'](?:https?:\/\/(?:www\.)?minuto\.co\.il)?\/product\/[^"']+["']/gi
        let rows = (Array.isArray(arr) ? arr : []).map((p: any) => {
          const html = String(p?.content?.raw ?? p?.content?.rendered ?? '')
          const matches = html.match(PRODUCT_LINK_RE) ?? []
          return {
            id:                  p.id,
            title:               stripHtml(p?.title?.rendered ?? p?.title?.raw ?? ''),
            slug:                p.slug,
            status:              p.status,
            link:                p.link,
            modified:            p.modified,
            excerpt:             stripHtml(p?.excerpt?.rendered ?? '').slice(0, 240),
            has_product_links:   matches.length > 0,
            product_link_count:  matches.length,
            content_length:      html.length,
          }
        })
        if (missingProductLinks) rows = rows.filter(r => !r.has_product_links)
        return {
          ok: true,
          payload: {
            count: rows.length,
            status,
            search: search || null,
            missing_product_links_filter: missingProductLinks,
            source: 'wp REST live',
            rows,
            hint: 'Use list_products({search: "..."}) (returns woo_id) → read_product({woo_id}) → read_post(id) → edit_post(id, content) to fix one in a few rounds.',
          },
        }
      }

      case 'read_post': {
        const post_id = typeof input.post_id === 'number' ? Math.floor(input.post_id) : 0
        if (!post_id) return { ok: false, payload: { error: 'read_post requires post_id (number).' } }
        if (!WP_USERNAME || !WP_APP_PASSWORD) return { ok: false, payload: { error: 'WP_BLOG_POST_USER_NAME / WP_BLOG_POST_PASS not set.' } }
        const auth = 'Basic ' + btoa(`${WP_USERNAME}:${WP_APP_PASSWORD}`)
        // context=edit returns the raw HTML body (otherwise WP runs filters
        // that mangle it for display). Also surfaces drafts (anon GET can't).
        const r = await fetch(`${WP_URL}/wp-json/wp/v2/posts/${post_id}?context=edit`, { headers: { Authorization: auth } })
        if (!r.ok) return { ok: false, payload: { error: `WP GET HTTP ${r.status}` } }
        const p = await r.json() as any
        const contentHtml = p?.content?.raw ?? p?.content?.rendered ?? ''
        const contentText = String(contentHtml)
          .replace(/<script[\s\S]*?<\/script>/gi, '')
          .replace(/<style[\s\S]*?<\/style>/gi, '')
          .replace(/<[^>]+>/g, ' ').replace(/&nbsp;/g, ' ').replace(/\s+/g, ' ').trim()
        return {
          ok: true,
          payload: {
            id:           p?.id,
            title:        p?.title?.raw ?? p?.title?.rendered ?? '',
            content_html: contentHtml,
            content_text: contentText.slice(0, 8000),
            content_length: contentHtml.length,
            status:       p?.status,
            link:         p?.link,
            modified:     p?.modified,
          },
        }
      }

      case 'edit_post': {
        const post_id = typeof input.post_id === 'number' ? Math.floor(input.post_id) : 0
        if (!post_id) return { ok: false, payload: { error: 'edit_post requires post_id (number).' } }
        // Hard refusal: we never change publish status. Publishing is the
        // admin's call (no-auto-publish gate). Title/content only.
        if ('status' in input) {
          return { ok: false, payload: { error: 'edit_post does not accept `status`. Publishing/unpublishing is admin-only — change it in WP admin.' } }
        }
        const newContent = typeof input.content === 'string' ? input.content : undefined
        const newTitle   = typeof input.title === 'string'   ? input.title   : undefined
        if (newContent === undefined && newTitle === undefined) {
          return { ok: false, payload: { error: 'edit_post needs at least one of content or title.' } }
        }
        if (!WP_USERNAME || !WP_APP_PASSWORD) return { ok: false, payload: { error: 'WP_BLOG_POST_USER_NAME / WP_BLOG_POST_PASS not set.' } }
        const fields: { title?: string; content?: string } = {}
        if (newContent !== undefined) fields.content = newContent
        if (newTitle !== undefined)   fields.title   = newTitle
        let post
        try { post = await readPost(siteEnv(), post_id) } catch (e: any) {
          return { ok: false, payload: { error: `could not read post ${post_id}: ${e?.message ?? e}` } }
        }
        if (post.type !== 'post') return { ok: false, payload: { error: `post ${post_id} is a ${post.type}, not a blog post — edit_post only edits blog posts.` } }
        // Anyone can see a published (or scheduled / private) post, so a change
        // to it waits for Erez's approval in the inbox. Drafts change at once.
        // Both are backed up in the change log and can be undone.
        if (['publish', 'future', 'private'].includes(post.status)) {
          try {
            const row = await proposeChange({
              target_type: 'post_content', target_id: post_id, target_url: post.link || null,
              target_title: post.title || null, after: fields, source_fn: 'handle-seo-chat', requested_by: 'chat',
              reason: typeof input.reason === 'string' ? input.reason : 'post edit from the agent chat',
            })
            return { ok: true, payload: { id: post_id, change_id: row.id, status: 'proposed', post_status: post.status,
              note: 'This post is LIVE, so the edit is NOT applied yet. Filed for Erez\'s approval in the Approvals inbox.' } }
          } catch (e: any) {
            return { ok: false, payload: { error: `could not file the edit for approval: ${e?.message ?? e}` } }
          }
        }
        const w = await applyDirect({ target_type: 'post_content', target_id: post_id }, fields,
          { requested_by: 'chat', approved_by: 'not_required:draft', reason: typeof input.reason === 'string' ? input.reason : 'draft edit from the agent chat' })
        if (!w.ok) return { ok: false, payload: { error: w.error } }
        return {
          ok: true,
          payload: {
            id: post_id, change_id: w.change_id, status: post.status, link: post.link,
            note: `Draft updated (backed up, can be undone). Still in status='${post.status}'; admin must click Publish to go live.`,
          },
        }
      }

      case 'read_product': {
        // LIVE fetch the full product from WC REST — no pre-staging. The
        // agent calls this when it needs depth on a specific product
        // (origin story, full tasting notes, attributes). Accepts `slug`
        // or `url` (slug extracted from /product/<slug>/) or `woo_id`.
        let wooId = typeof input.woo_id === 'number' ? Math.floor(input.woo_id) : 0
        const slug = typeof input.slug === 'string' ? input.slug.trim() : ''
        const url  = typeof input.url === 'string' ? input.url.trim() : ''
        let effSlug = slug
        if (!effSlug && url) {
          try {
            const path = new URL(url).pathname.replace(/\/+$/, '')
            const m = path.match(/\/product\/([^/]+)/)
            // Keep the URL-encoded form — woo_products.slug stores the
            // encoded string literally (e.g. "%d7%a4%d7%95%d7%9c..."), so
            // .eq('slug', X) needs the encoded form to match. Decoding it
            // to Hebrew chars (previous behavior) caused every URL-based
            // lookup to fail.
            if (m) effSlug = m[1]
          } catch { /* fall through */ }
        }
        if (!wooId && effSlug) {
          // Try exact slug match first.
          const { data: exact } = await supabase
            .from('woo_products').select('woo_id, name, slug').eq('slug', effSlug).maybeSingle()
          if (exact?.woo_id) {
            wooId = Number(exact.woo_id)
          } else {
            // Fuzzy fallback: search slug + name. Products often have URL-
            // encoded Hebrew slugs that an English-speaking agent can't
            // guess, so accept a sensible token (e.g. "velvet-star") and
            // resolve it via name match.
            const esc = effSlug.replace(/[%_]/g, m => `\\${m}`).replace(/-/g, ' ')
            const { data: fuzzy } = await supabase
              .from('woo_products')
              .select('woo_id, name, slug, permalink')
              .or(`slug.ilike.%${esc}%,name.ilike.%${esc}%`)
              .eq('stock_status', 'instock')
              .limit(5)
            if (fuzzy && fuzzy.length === 1) {
              wooId = Number(fuzzy[0].woo_id)
            } else if (fuzzy && fuzzy.length > 1) {
              return { ok: false, payload: {
                error: `'${effSlug}' matches multiple products — pick one and call again with its exact slug.`,
                candidates: fuzzy.map((f: any) => ({ name: f.name, slug: f.slug, url: f.permalink })),
              } }
            }
          }
        }
        if (!wooId) return { ok: false, payload: { error: `Could not resolve to a product. Try list_products first to find the exact slug, then call read_product with it.` } }

        const wooKey = Deno.env.get('WOO_KEY') ?? ''
        const wooSec = Deno.env.get('WOO_SECRET') ?? ''
        if (!wooKey || !wooSec) return { ok: false, payload: { error: 'WOO_KEY / WOO_SECRET not configured.' } }
        const fetchUrl = `${WP_URL}/wp-json/wc/v3/products/${wooId}` +
          `?consumer_key=${encodeURIComponent(wooKey)}&consumer_secret=${encodeURIComponent(wooSec)}`
        let res: Response
        try { res = await fetch(fetchUrl, { redirect: 'manual' }) }
        catch (e: any) { return { ok: false, payload: { error: `WC fetch threw: ${e?.message ?? e}` } } }
        if (res.status >= 300 && res.status < 400) {
          return { ok: false, payload: { error: `WC redirect ${res.status} — WOO_URL must be canonical (https://www.minuto.co.il).` } }
        }
        if (!res.ok) return { ok: false, payload: { error: `WC HTTP ${res.status}` } }
        let p: any
        try { p = await res.json() } catch { return { ok: false, payload: { error: 'WC returned non-JSON' } } }
        const stripHtml = (s: unknown) => typeof s === 'string'
          ? s.replace(/<script[\s\S]*?<\/script>/gi, '').replace(/<style[\s\S]*?<\/style>/gi, '')
              .replace(/<br\s*\/?>/gi, '\n').replace(/<\/p>/gi, '\n\n').replace(/<[^>]+>/g, ' ')
              .replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
              .replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/[ \t]+/g, ' ').replace(/\n{3,}/g, '\n\n').trim()
          : ''
        return {
          ok: true,
          payload: {
            source:            'wc REST live',
            woo_id:            p.id,
            name:              p.name,
            slug:              p.slug,
            url:               p.permalink,
            price_ils:         p.price ? Number(p.price) : null,
            stock_status:      p.stock_status,
            short_description: stripHtml(p.short_description),
            description:       stripHtml(p.description),
            attributes:        (p.attributes ?? []).map((a: any) => ({ name: a.name, options: a.options })),
            categories:        (p.categories ?? []).map((c: any) => c.name),
          },
        }
      }

      case 'start_mission': {
        const objective = String(input.objective ?? '').trim()
        if (!objective) return { ok: false, payload: { error: 'start_mission requires an objective.' } }
        const maxSteps = typeof input.max_steps === 'number'
          ? Math.max(3, Math.min(60, Math.floor(input.max_steps)))
          : 30
        const { data: row, error } = await supabase
          .from('agent_missions')
          .insert({ objective, max_steps: maxSteps, status: 'active', created_by: 'chat_agent' })
          .select()
          .maybeSingle()
        if (error) return { ok: false, payload: { error: `start_mission failed: ${error.message}` } }
        // Nudge the mission worker so it takes the first step immediately.
        const nudge = await nudgeWorker('mission')
        return {
          ok: true,
          payload: {
            mission_id: row?.id ?? null,
            status:     'active',
            max_steps:  maxSteps,
            worker_nudged: nudge,
            note: 'Mission running in the background — it continues even if you close the browser. Progress lands in the briefings thread; nothing publishes without your approval.',
          },
        }
      }

      case 'list_missions': {
        const includeFinished = input.include_finished === true
        let q = supabase
          .from('agent_missions')
          .select('id, objective, status, steps_taken, max_steps, state, result_summary, created_at, last_step_at')
          .order('created_at', { ascending: false })
          .limit(20)
        if (!includeFinished) q = q.eq('status', 'active')
        const { data, error } = await q
        if (error) return { ok: false, payload: { error: error.message } }
        return {
          ok: true,
          payload: {
            missions: (data ?? []).map((m: any) => ({
              mission_id:   m.id,
              objective:    m.objective,
              status:       m.status,
              steps:        `${m.steps_taken}/${m.max_steps}`,
              queued_tasks: (m.state?.queued_task_ids ?? []).length,
              latest_notes: (m.state?.progress_notes ?? []).slice(-3),
              result:       m.result_summary,
              last_step_at: m.last_step_at,
            })),
          },
        }
      }

      case 'cancel_mission': {
        const mission_id = String(input.mission_id ?? '').trim()
        if (!mission_id) return { ok: false, payload: { error: 'cancel_mission requires mission_id.' } }
        const { data, error } = await supabase
          .from('agent_missions')
          .update({ status: 'cancelled', locked_until: null, worker_id: null, updated_at: new Date().toISOString() })
          .eq('id', mission_id)
          .select('id, status')
          .maybeSingle()
        if (error) return { ok: false, payload: { error: error.message } }
        if (!data)  return { ok: false, payload: { error: `mission ${mission_id} not found.` } }
        return { ok: true, payload: { mission_id, status: 'cancelled' } }
      }

      case 'trigger_worker': {
        const workerArg = String(input.worker ?? '').trim().toLowerCase()
        if (!(workerArg in WORKER_REGISTRY)) {
          return { ok: false, payload: { error: `worker must be one of: ${Object.keys(WORKER_REGISTRY).join(' | ')}.` } }
        }
        const nudge = await nudgeWorker(workerArg as keyof typeof WORKER_REGISTRY)
        return {
          ok: nudge.ok,
          payload: {
            worker:    workerArg,
            task_type: WORKER_REGISTRY[workerArg].task_type,
            url_path:  WORKER_REGISTRY[workerArg].url_path,
            result:    nudge,
          },
        }
      }

      case 'approve_dynamic_experiment': {
        const task_id = String(input.task_id ?? '').trim()
        if (!task_id) return { ok: false, payload: { error: 'task_id required.' } }
        // Mark approved in result_data; status stays pending if a worker
        // is supposed to act on it next, else completed. Today there's no
        // dynamic_experiment worker, so we flip to completed with an
        // approval audit. The admin can re-queue follow-up text/visual
        // tasks via the chat if needed.
        const { data, error } = await supabase
          .from('seo_tasks')
          .update({
            status:       'completed',
            result_data:  { approved_via_chat_at: new Date().toISOString() },
            completed_at: new Date().toISOString(),
            locked_until: null,
            error_msg:    null,
          })
          .eq('id', task_id)
          .select()
          .maybeSingle()
        if (error) return { ok: false, payload: { error: error.message } }
        if (!data)  return { ok: false, payload: { error: `task ${task_id} not found.` } }
        return { ok: true, payload: { status: 'approved', task: data } }
      }

      case 'cancel_task': {
        const task_id = String(input.task_id ?? '').trim()
        const reason  = String(input.reason ?? '').trim()
        if (!task_id || !reason) {
          return { ok: false, payload: { error: 'cancel_task requires task_id and reason.' } }
        }
        await markTaskFailed(supabase, task_id, `[chat-cancel] ${reason}`, true)
        // Also clear any HITL review flag so a cancelled task LEAVES the review
        // queue. The review UI keys off result_data.review_required (independent
        // of task status), so without this a cancelled IG post/carousel lingers
        // as "awaiting review" with broken/blank content.
        const { data: cRow } = await supabase.from('seo_tasks').select('result_data').eq('id', task_id).maybeSingle()
        const cRd = (cRow?.result_data ?? {}) as Record<string, unknown>
        if (cRd.review_required === true) {
          await supabase.from('seo_tasks').update({
            result_data: { ...cRd, review_required: false, cancelled_via_chat_at: new Date().toISOString(), cancel_reason: reason },
          }).eq('id', task_id)
        }
        return { ok: true, payload: { status: 'cancelled', task_id } }
      }

      case 'get_task_details': {
        const task_id = String(input.task_id ?? '').trim()
        if (!task_id) return { ok: false, payload: { error: 'task_id required.' } }
        const { data, error } = await supabase
          .from('seo_tasks')
          .select('*')
          .eq('id', task_id)
          .maybeSingle()
        if (error) return { ok: false, payload: { error: error.message } }
        if (!data)  return { ok: false, payload: { error: `task ${task_id} not found.` } }
        return { ok: true, payload: { row: data } }
      }

      case 'get_recent_metrics': {
        const limit = typeof input.limit === 'number' ? Math.max(1, Math.min(20, input.limit)) : 5
        const snapshots = await getRecentMetricsSnapshots(supabase, 'orchestrator_run', limit)
        return { ok: true, payload: { snapshots } }
      }

      case 'list_pending_tasks': {
        const task_type = typeof input.task_type === 'string' ? input.task_type : null
        let q = supabase
          .from('seo_tasks')
          .select('*')
          .eq('status', 'pending')
          .order('created_at', { ascending: false })
          .limit(50)
        if (task_type) q = q.eq('task_type', task_type)
        const { data, error } = await q
        if (error) return { ok: false, payload: { error: error.message } }
        return { ok: true, payload: { rows: data ?? [] } }
      }

      case 'record_learning': {
        const scope   = String(input.scope ?? '').trim() as LearningScope
        const insight = String(input.insight ?? '').trim()
        if (!scope || !insight) {
          return { ok: false, payload: { error: 'record_learning requires scope and insight.' } }
        }
        const evidence = Array.isArray(input.evidence_task_ids)
          ? input.evidence_task_ids.map(String).filter(Boolean)
          : []
        const row = await recordLearning(supabase, {
          scope,
          insight,
          evidence_task_ids: evidence,
          created_by:        'chat_agent',
        })
        return { ok: true, payload: { learning_id: row.id, scope: row.scope, created_at: row.created_at } }
      }

      case 'list_learnings': {
        const scope = typeof input.scope === 'string' ? input.scope : undefined
        const limit = typeof input.limit === 'number' ? Math.max(1, Math.min(50, input.limit)) : 20
        const rows = await getRecentLearnings(supabase, {
          scopes: scope ? [scope] : undefined,
          limit,
        })
        return { ok: true, payload: { learnings: rows } }
      }

      // ── Strategist (State of Minuto) ─────────────────────────────────────
      case 'list_strategist_signals': {
        const kind   = typeof input.kind === 'string' ? input.kind : undefined
        const status = typeof input.status === 'string' ? input.status : undefined
        const limit  = typeof input.limit === 'number' ? Math.max(1, Math.min(100, input.limit)) : 25
        let q = supabase
          .from('strategist_signals')
          .select('id, kind, title, detail, status, blocked_decision, leverage, pr_url, fixer_note, decline_reason, created_at')
          .order('created_at', { ascending: false })
          .limit(limit)
        if (kind)   q = q.eq('kind', kind)
        if (status) q = q.eq('status', status)
        const { data, error } = await q
        if (error) return { ok: false, payload: { error: error.message } }
        return { ok: true, payload: { signals: data ?? [] } }
      }

      case 'get_strategic_brief': {
        const briefId = typeof input.brief_id === 'string' ? input.brief_id.trim() : ''
        let q = supabase
          .from('strategic_briefs')
          .select('id, week_start, summary, diagnosis, top_thesis, recommendations, out_of_hands, status, created_at')
        q = briefId
          ? q.eq('id', briefId)
          : q.order('week_start', { ascending: false }).order('created_at', { ascending: false })
        const { data, error } = await q.limit(1)
        if (error) return { ok: false, payload: { error: error.message } }
        if (!data || data.length === 0) return { ok: true, payload: { brief: null, note: 'no brief found' } }
        return { ok: true, payload: { brief: data[0] } }
      }

      case 'list_strategic_theses': {
        const status = typeof input.status === 'string' ? input.status : undefined
        const limit  = typeof input.limit === 'number' ? Math.max(1, Math.min(100, input.limit)) : 25
        let q = supabase
          .from('strategic_theses')
          .select('id, thesis, lever, success_metric, metric_baseline, check_date, status, outcome, created_at')
          .order('created_at', { ascending: false })
          .limit(limit)
        if (status) q = q.eq('status', status)
        const { data, error } = await q
        if (error) return { ok: false, payload: { error: error.message } }
        return { ok: true, payload: { theses: data ?? [] } }
      }

      case 'list_strategic_recommendations': {
        const briefId = typeof input.brief_id === 'string' ? input.brief_id : undefined
        const status  = typeof input.status === 'string' ? input.status : undefined
        const limit   = typeof input.limit === 'number' ? Math.max(1, Math.min(100, input.limit)) : 25
        let q = supabase
          .from('strategic_recommendations')
          .select('id, brief_id, title, rationale, action_type, success_metric, status, draft_ref, draft_error, created_at')
          .order('created_at', { ascending: false })
          .limit(limit)
        if (briefId) q = q.eq('brief_id', briefId)
        if (status)  q = q.eq('status', status)
        const { data, error } = await q
        if (error) return { ok: false, payload: { error: error.message } }
        return { ok: true, payload: { recommendations: data ?? [] } }
      }

      case 'create_signal': {
        const kind   = String(input.kind ?? '').trim()
        const title  = String(input.title ?? '').trim()
        const detail = String(input.detail ?? '').trim()
        const KINDS  = ['bug_report', 'feature_idea', 'capability_request']
        if (!KINDS.includes(kind) || !title || !detail) {
          return { ok: false, payload: { error: `create_signal requires kind ∈ {${KINDS.join(', ')}}, title, and detail` } }
        }
        // Stable-ish dedupe key so an accidental double-create collapses; the chat
        // origin is recorded in it. Slug the title, cap length.
        const slug = title.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 48)
        const dedupe_key = `chat-${slug || 'signal'}`
        const { data: existing } = await supabase
          .from('strategist_signals').select('id, status').eq('dedupe_key', dedupe_key).limit(1)
        if (existing && existing.length > 0) {
          const e = existing[0] as { id: string; status: string }
          return { ok: true, payload: { created: false, reason: `a signal with this title already exists (status=${e.status})`, signal_id: e.id } }
        }
        const { data, error } = await supabase
          .from('strategist_signals')
          .insert({
            kind, title, detail,
            evidence:   (input.evidence && typeof input.evidence === 'object') ? input.evidence : {},
            status:     'open',
            dedupe_key,
          })
          .select('id, kind, status')
          .single()
        if (error) return { ok: false, payload: { error: error.message } }
        return { ok: true, payload: { created: true, signal: data } }
      }

      case 'set_signal_status': {
        const signalId = String(input.signal_id ?? '').trim()
        const status   = String(input.status ?? '').trim()
        const allowed  = ['approved', 'declined', 'open']
        if (!signalId || !allowed.includes(status)) {
          return { ok: false, payload: { error: `set_signal_status requires signal_id and status ∈ {${allowed.join(', ')}}` } }
        }
        const patch: Record<string, unknown> = { status, updated_at: new Date().toISOString() }
        if (status === 'declined') {
          const reason = String(input.decline_reason ?? '').trim()
          if (!reason) return { ok: false, payload: { error: 'decline_reason is required when declining (the strategist reads it)' } }
          patch.decline_reason = reason
        }
        const { data, error } = await supabase
          .from('strategist_signals').update(patch).eq('id', signalId).select('id, status').single()
        if (error) return { ok: false, payload: { error: error.message } }
        return { ok: true, payload: { updated: data } }
      }

      case 'set_recommendation_status': {
        const recId   = String(input.rec_id ?? '').trim()
        const status  = String(input.status ?? '').trim()
        const allowed = ['approved', 'dismissed']
        if (!recId || !allowed.includes(status)) {
          return { ok: false, payload: { error: `set_recommendation_status requires rec_id and status ∈ {${allowed.join(', ')}}` } }
        }
        const { data, error } = await supabase
          .from('strategic_recommendations')
          .update({ status, updated_at: new Date().toISOString() }).eq('id', recId).select('id, status').single()
        if (error) return { ok: false, payload: { error: error.message } }
        return { ok: true, payload: { updated: data } }
      }

      case 'trigger_fixer': {
        const signalId = String(input.signal_id ?? '').trim()
        if (!signalId) return { ok: false, payload: { error: 'trigger_fixer requires signal_id' } }
        // Must be an actionable kind; ensure it's approved (the agent claims approved signals).
        const { data: sig, error: sigErr } = await supabase
          .from('strategist_signals').select('id, kind, status').eq('id', signalId).single()
        if (sigErr) return { ok: false, payload: { error: sigErr.message } }
        if (!sig) return { ok: false, payload: { error: 'signal not found' } }
        const ACTIONABLE_KINDS = ['bug_report', 'feature_idea', 'capability_request']
        if (!ACTIONABLE_KINDS.includes((sig as { kind: string }).kind)) {
          return { ok: false, payload: { error: `trigger_fixer only applies to ${ACTIONABLE_KINDS.join(' / ')} signals` } }
        }
        if ((sig as { status: string }).status !== 'approved') {
          const { error: upErr } = await supabase
            .from('strategist_signals').update({ status: 'approved', updated_at: new Date().toISOString() }).eq('id', signalId)
          if (upErr) return { ok: false, payload: { error: `could not approve signal: ${upErr.message}` } }
        }
        const token = Deno.env.get('GITHUB_DISPATCH_TOKEN')
        const repo  = Deno.env.get('GITHUB_REPO') ?? 'ErezMinuto/coffeeflow'
        if (!token) {
          return { ok: true, payload: { dispatched: false, signal_approved: true,
            note: `Signal approved. I can't start the fixer from here — GITHUB_DISPATCH_TOKEN isn't configured. Run it manually: \`gh workflow run fixer-agent.yml -f signal_id=${signalId} --repo ${repo}\` (or add the secret to enable one-click dispatch).` } }
        }
        const resp = await fetch(`https://api.github.com/repos/${repo}/actions/workflows/fixer-agent.yml/dispatches`, {
          method: 'POST',
          headers: {
            'Authorization':        `Bearer ${token}`,
            'Accept':               'application/vnd.github+json',
            'X-GitHub-Api-Version': '2022-11-28',
            'User-Agent':           'minuto-seo-chat',
            'Content-Type':         'application/json',
          },
          body: JSON.stringify({ ref: 'main', inputs: { signal_id: signalId } }),
        })
        if (resp.status === 204) {
          return { ok: true, payload: { dispatched: true, signal_approved: true,
            actions_url: `https://github.com/${repo}/actions/workflows/fixer-agent.yml`,
            note: 'Fixer dispatched. It will open a PR (it never deploys or merges); review and merge it there.' } }
        }
        const body = await resp.text()
        return { ok: false, payload: { dispatched: false, signal_approved: true,
          error: `GitHub dispatch failed: HTTP ${resp.status} ${body.slice(0, 300)}` } }
      }

      case 'supersede_learning': {
        const learning_id = String(input.learning_id ?? '').trim()
        const reason      = String(input.reason ?? '').trim()
        if (!learning_id || !reason) {
          return { ok: false, payload: { error: 'supersede_learning requires learning_id and reason.' } }
        }
        await supersedeLearning(supabase, learning_id, reason)
        return { ok: true, payload: { learning_id, status: 'superseded' } }
      }

      case 'list_pending_ig_posts': {
        // IG tasks that the worker prepared (creation_id set) but the admin
        // hasn't yet approved for publish. Surfaced for explicit approval.
        const { data, error } = await supabase
          .from('seo_tasks')
          .select('id, task_type, brief_data, result_data, created_at')
          .eq('task_type', 'instagram_post')
          .eq('status', 'completed')
          .order('created_at', { ascending: false })
          .limit(50)
        if (error) return { ok: false, payload: { error: error.message } }
        const queued = (data ?? []).filter((t: any) => {
          const r = (t.result_data ?? {}) as { ig_creation_id?: string; ig_media_id?: string }
          // Has a creation_id but no media_id = prepared, not yet published.
          return !!r.ig_creation_id && !r.ig_media_id
        })
        return {
          ok: true,
          payload: {
            count: queued.length,
            posts: queued.map((t: any) => ({
              task_id:        t.id,
              created_at:     t.created_at,
              ig_creation_id: t.result_data?.ig_creation_id,
              caption_preview: String(t.result_data?.caption ?? '').slice(0, 200),
              image_url:      t.result_data?.image_url,
              auto_publish_overridden: t.result_data?.auto_publish_overridden === true,
            })),
          },
        }
      }

      case 'publish_ig_post': {
        const task_id = String(input.task_id ?? '').trim()
        if (!task_id) return { ok: false, payload: { error: 'task_id required.' } }
        // Load the task + verify it's in a publishable state.
        const { data: task, error: loadErr } = await supabase
          .from('seo_tasks')
          .select('id, task_type, status, result_data')
          .eq('id', task_id)
          .maybeSingle()
        if (loadErr) return { ok: false, payload: { error: loadErr.message } }
        if (!task)   return { ok: false, payload: { error: `task ${task_id} not found.` } }
        if (task.task_type !== 'instagram_post') {
          return { ok: false, payload: { error: `task is task_type=${task.task_type}, not instagram_post.` } }
        }
        const r = (task.result_data ?? {}) as { ig_creation_id?: string; ig_media_id?: string }
        if (!r.ig_creation_id) {
          return { ok: false, payload: { error: 'task has no ig_creation_id — IG worker probably failed before preparing. Re-queue the task or inspect result_data.' } }
        }
        if (r.ig_media_id) {
          return { ok: false, payload: { error: `task already published (ig_media_id=${r.ig_media_id}). No-op.` } }
        }
        // Tell meta-publish to flip the prepared container live.
        const res = await fetch(`${SUPABASE_URL}/functions/v1/meta-publish`, {
          method:  'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${SERVICE_ROLE}`, apikey: SERVICE_ROLE },
          body:    JSON.stringify({ action: 'publish', creation_id: r.ig_creation_id }),
        })
        const json = await res.json().catch(() => ({})) as Record<string, unknown>
        if (!res.ok) {
          return { ok: false, payload: { error: `meta-publish ${res.status}: ${(json.error as string) ?? JSON.stringify(json).slice(0, 300)}` } }
        }
        // Patch the task's result_data with the new media_id + permalink so
        // future list_pending_ig_posts calls don't re-surface it.
        const patch = {
          ...(task.result_data as Record<string, unknown> ?? {}),
          ig_media_id:    json.media_id ?? json.id ?? null,
          ig_permalink:   json.permalink ?? null,
          published_at:   new Date().toISOString(),
          published_via:  'chat_agent_approval',
        }
        await supabase.from('seo_tasks').update({ result_data: patch }).eq('id', task_id)

        // ── PUBLISH-AS-VOTE LEARNING SIGNAL ──────────────────────────
        // If this task was part of an A/B experiment, the admin's choice
        // to publish THIS variation (and implicitly NOT publish the
        // sibling) is itself a learning signal — a taste vote. Record it
        // as a learning so future cycles bias toward the chosen
        // variation's style. NOT real engagement data; that comes later
        // when meta-sync ingests the live post's metrics + the experiment
        // evaluator scores it. This is the human-preference layer that
        // shapes captions before any real-world data exists.
        try {
          const { data: taskFull } = await supabase
            .from('seo_tasks')
            .select('experiment_id, variation_label')
            .eq('id', task_id)
            .maybeSingle()
          if (taskFull?.experiment_id && taskFull.variation_label) {
            // Look up the experiment + other variations to find the loser(s).
            const { data: siblings } = await supabase
              .from('seo_tasks')
              .select('id, variation_label')
              .eq('experiment_id', taskFull.experiment_id)
              .neq('id', task_id)
            const losers = (siblings ?? []).map((s: any) => s.variation_label).filter(Boolean)
            const { data: exp } = await supabase
              .from('seo_experiments')
              .select('hypothesis, task_type')
              .eq('id', taskFull.experiment_id)
              .maybeSingle()
            if (losers.length > 0 && exp) {
              await recordLearning(supabase, {
                scope:             'experiment_winner',
                insight:           `Admin-preference signal (NOT real engagement): for the ${exp.task_type} experiment "${(exp.hypothesis ?? '').slice(0, 100)}", the admin chose to publish variation '${taskFull.variation_label}' over alternatives [${losers.join(', ')}]. Provisional rule until real-world metrics from meta-sync land in the experiment evaluator.`,
                evidence_task_ids: [task_id],
                created_by:        'chat_agent',
              })
              console.log(`[handle-seo-chat] recorded publish-as-vote learning: ${taskFull.variation_label} > ${losers.join(', ')}`)
            }
          }
        } catch (e: any) {
          // Don't fail the publish if the learning-write fails — log + continue.
          console.warn(`[handle-seo-chat] publish-as-vote learning failed (publish still succeeded): ${e?.message ?? e}`)
        }

        return {
          ok: true,
          payload: {
            task_id,
            status:       'published',
            ig_media_id:  json.media_id ?? json.id ?? null,
            ig_permalink: json.permalink ?? null,
          },
        }
      }

      case 'ingest_url': {
        const url = String(input.url ?? '').trim()
        if (!url || !/^https?:\/\//.test(url)) {
          return { ok: false, payload: { error: 'ingest_url requires a full http(s) URL.' } }
        }
        try {
          const res = await fetch(url, {
            headers: { 'User-Agent': 'Mozilla/5.0 (compatible; MinutoOrganicAgent/1.0)' },
          })
          if (!res.ok) return { ok: false, payload: { error: `fetch HTTP ${res.status}` } }
          const html = await res.text()
          // Cheap text extraction (same as industry-intelligence-sync).
          const body = html
            .replace(/<script[\s\S]*?<\/script>/gi, '')
            .replace(/<style[\s\S]*?<\/style>/gi, '')
            .replace(/<[^>]+>/g, ' ')
            .replace(/\s+/g, ' ')
            .trim()
            .slice(0, 6000)
          if (body.length < 200) return { ok: false, payload: { error: 'page body too short after HTML strip (paywall, JS-heavy SPA, or PDF?). Try a different URL.' } }
          // Synthesize via Haiku — same prompt as the industry ingester.
          const synth = await callClaude({
            sourceFn: 'handle-seo-chat',
            model:  MODEL_CHAT_SYNTH,
            system: `You are Minuto's organic-marketing research analyst. Given a URL pasted by the admin, summarize it as an actionable insight for Minuto's organic stack (Hebrew SEO blog + Instagram + dynamic experiments). Output strict JSON only:\n{"insight":"2-4 sentences explaining WHAT the source argues + HOW Minuto could apply it","relevance":0.0-1.0,"tags":["tag1","tag2"]}`,
            messages: [{ role: 'user', content: `URL: ${url}\n\nBODY:\n${body}` }],
            maxTokens: 600,
            temperature: 0.3,
            timeoutMs: 30_000,
          })
          let parsed: { insight?: unknown; relevance?: unknown; tags?: unknown } = {}
          try { parsed = parseClaudeJson(synth.text) } catch { parsed = { insight: synth.text } }
          return {
            ok: true,
            payload: {
              url,
              insight:    typeof parsed.insight === 'string' ? parsed.insight : '(synth failed)',
              relevance:  typeof parsed.relevance === 'number' ? parsed.relevance : null,
              tags:       Array.isArray(parsed.tags) ? parsed.tags.map(String) : [],
              note:       'NOT yet recorded as a learning. If you want this remembered durably, call record_learning next with scope=industry_best_practice (or similar) + this insight verbatim.',
            },
          }
        } catch (e: any) {
          return { ok: false, payload: { error: `ingest failed: ${e?.message ?? e}` } }
        }
      }

      case 'list_system_thresholds': {
        const rows = await listSystemConfig(supabase)
        return { ok: true, payload: { count: rows.length, thresholds: rows } }
      }

      case 'update_system_threshold': {
        const key = String(input.key ?? '').trim()
        const reasoning = String(input.reasoning ?? '').trim()
        if (!key || !reasoning || input.new_value === undefined) {
          return { ok: false, payload: { error: 'update_system_threshold requires key, new_value, reasoning.' } }
        }
        await setSystemConfig(supabase, key, input.new_value, 'chat_agent', reasoning)
        return { ok: true, payload: { key, new_value: input.new_value, updated_at: new Date().toISOString(), audit: 'updated_by=chat_agent' } }
      }

      case 'queue_deep_research': {
        const question = String(input.question ?? '').trim()
        const scope    = String(input.scope ?? '').trim()
        const expected = String(input.expected_output ?? '').trim()
        if (!question || !scope || !expected) {
          return { ok: false, payload: { error: 'queue_deep_research requires question, scope, expected_output.' } }
        }
        const allowedScopes = ['geo_llmo', 'competitor_deep_dive', 'content_topic', 'audience_segment', 'channel_discovery', 'other']
        if (!allowedScopes.includes(scope)) {
          return { ok: false, payload: { error: `scope must be one of ${allowedScopes.join(' | ')}.` } }
        }
        const allowedOutput = ['recommendations', 'analysis', 'action_plan']
        if (!allowedOutput.includes(expected)) {
          return { ok: false, payload: { error: `expected_output must be one of ${allowedOutput.join(' | ')}.` } }
        }
        const maxTurns = typeof input.max_research_turns === 'number'
          ? Math.max(1, Math.min(8, Math.floor(input.max_research_turns)))
          : 5
        const newTask: NewSeoTask = {
          task_type:           'deep_research',
          brief_data:          { question, scope, expected_output: expected, max_research_turns: maxTurns },
          rationale:           `[chat] deep_research scope=${scope} output=${expected}`,
          orchestrator_run_id: crypto.randomUUID(),
        }
        const inserted = await insertTasks(supabase, [newTask])
        const row = inserted[0]
        const nudge = row?.id ? await nudgeWorker('research') : null
        return { ok: true, payload: { task_id: row?.id ?? null, status: row?.status ?? 'pending', worker_nudged: nudge } }
      }

      case 'approve_qa_attempt': {
        const task_id = String(input.task_id ?? '').trim()
        const attemptN = typeof input.attempt_number === 'number' ? Math.floor(input.attempt_number) : 0
        if (!task_id) return { ok: false, payload: { error: 'task_id required.' } }
        if (attemptN < 1) return { ok: false, payload: { error: 'attempt_number must be 1-based positive integer.' } }
        // Load + validate the task.
        const { data: task, error: tErr } = await supabase
          .from('seo_tasks')
          .select('id, task_type, status, parent_task_id, result_data')
          .eq('id', task_id)
          .maybeSingle()
        if (tErr) return { ok: false, payload: { error: tErr.message } }
        if (!task) return { ok: false, payload: { error: `task ${task_id} not found.` } }
        if (task.task_type !== 'visual_generation') {
          return { ok: false, payload: { error: `task is task_type=${task.task_type}, not visual_generation.` } }
        }
        const rd = (task.result_data ?? {}) as {
          destination?: string
          qa_attempts?: Array<{ attempt: number; image_url: string }>
          wp_post_id?: number
          approved_attempt?: number
          image_url?: string
          carousel_slides?: unknown[]
        }
        if (rd.destination !== 'blog_banner' && rd.destination !== 'ig_post') {
          return { ok: false, payload: { error: `task destination is '${rd.destination}' — only blog_banner and ig_post are supported.` } }
        }
        if (rd.approved_attempt) {
          return { ok: false, payload: { error: `task already has approved_attempt=${rd.approved_attempt}. Refusing double-approval.` } }
        }
        const attempts = Array.isArray(rd.qa_attempts) ? rd.qa_attempts : []
        const target = attempts.find(a => a.attempt === attemptN)
        if (!target) {
          return { ok: false, payload: { error: `attempt ${attemptN} not found in qa_attempts (have ${attempts.length} attempts).` } }
        }
        if (!target.image_url) {
          return { ok: false, payload: { error: `qa_attempts[${attemptN}] has no image_url.` } }
        }
        // IG destination: nothing to attach. The IG worker reads the parent's
        // result_data.image_url when it stages the post, so approving an
        // attempt means pointing image_url at that attempt and clearing the
        // QA flag. A QA-capped visual already defaults to its LAST attempt.
        if (rd.destination === 'ig_post') {
          if (task.status !== 'completed') {
            return { ok: false, payload: { error: `task status is '${task.status}' — the visual worker has not finished; nothing to approve yet.` } }
          }
          if (Array.isArray(rd.carousel_slides) && rd.carousel_slides.length > 0) {
            return { ok: false, payload: { error: 'this is a carousel visual — per-slide QA approval is not supported by this tool.' } }
          }
          const igPatch = {
            ...rd,
            image_url:               target.image_url,
            pre_approval_image_url:  rd.image_url ?? null,
            qa_passed:               true,
            review_required:         false,
            approved_attempt:        attemptN,
            approved_via_chat_at:    new Date().toISOString(),
          }
          const { error: igErr } = await supabase.from('seo_tasks').update({ result_data: igPatch }).eq('id', task_id)
          if (igErr) return { ok: false, payload: { error: `result_data write failed: ${igErr.message}` } }
          // A post already staged on Meta was prepared with the OLD image —
          // changing the parent doesn't touch it. Say so instead of implying
          // the swap reached it.
          const { data: igChildren } = await supabase
            .from('seo_tasks')
            .select('id, status')
            .eq('task_type', 'instagram_post')
            .eq('parent_task_id', task_id)
          const children = (igChildren ?? []) as Array<{ id: string; status: string }>
          const staged = children.filter(c => c.status === 'completed').map(c => c.id)
          const waiting = children.filter(c => c.status === 'pending' || c.status === 'processing').map(c => c.id)
          return {
            ok: true,
            payload: {
              task_id,
              destination:      'ig_post',
              approved_attempt: attemptN,
              image_url:        target.image_url,
              image_changed:    target.image_url !== rd.image_url,
              ig_posts_waiting: waiting,
              ig_posts_already_staged_with_previous_image: staged,
              note: staged.length > 0 && target.image_url !== rd.image_url
                ? `Approved. ${staged.length} IG post(s) were already staged with the previous image and are unchanged — queue a new instagram_post on this visual to use attempt ${attemptN}.`
                : waiting.length > 0
                  ? `Approved. ${waiting.length} pending IG post(s) will use this image when the IG worker stages them.`
                  : `Approved. No IG post references this visual yet — queue_task('instagram_post', parent_task_id='${task_id}') to stage one.`,
            },
          }
        }
        if (!WP_USERNAME || !WP_APP_PASSWORD) {
          return { ok: false, payload: { error: 'WP_BLOG_POST_USER_NAME / WP_BLOG_POST_PASS not configured — cannot attach.' } }
        }
        if (!rd.wp_post_id) {
          return { ok: false, payload: { error: 'task has no wp_post_id — cannot attach without a target post.' } }
        }
        // Attach via the shared helper (same code path the worker uses on QA pass).
        let mediaId: number
        try {
          mediaId = await attachFeaturedImage({
            wpUrl:       WP_URL,
            username:    WP_USERNAME,
            appPassword: WP_APP_PASSWORD,
            postId:      rd.wp_post_id,
            imageUrl:    target.image_url,
            titleHint:   `seo-banner-attempt-${attemptN}-task-${task_id.slice(0, 8)}`,
            sourceFn:    'handle-seo-chat',
            change:      { requested_by: 'chat', reason: `approve_qa_attempt: banner attempt ${attemptN} for task ${task_id}` },
          })
        } catch (e: any) {
          return { ok: false, payload: { error: `WP attach failed: ${e?.message ?? e}` } }
        }
        // Patch result_data — clear review_required, record approval audit trail.
        const patch = {
          ...rd,
          attached_media_id:      mediaId,
          review_required:        false,
          approved_attempt:       attemptN,
          approved_via_chat_at:   new Date().toISOString(),
          attach_skipped_reason:  null,
        }
        const { error: updErr } = await supabase.from('seo_tasks').update({ result_data: patch }).eq('id', task_id)
        if (updErr) return { ok: false, payload: { error: `attach succeeded (media_id=${mediaId}) but result_data write failed: ${updErr.message}` } }
        return {
          ok: true,
          payload: {
            task_id,
            attempt_approved:  attemptN,
            attached_media_id: mediaId,
            wp_post_id:        rd.wp_post_id,
            image_url:         target.image_url,
            note:              `Featured image set on WP post ${rd.wp_post_id}. Task marked approved; review_required cleared.`,
          },
        }
      }

      case 'list_industry_insights': {
        const limit = typeof input.limit === 'number' ? Math.max(1, Math.min(30, input.limit)) : 8
        const minRel = typeof input.min_relevance === 'number' ? input.min_relevance : 0.5
        const cat = typeof input.category_filter === 'string' ? input.category_filter : null
        let q = supabase
          .from('industry_articles')
          .select('source_name, source_category, title, url, insight, relevance, tags, summarized_at')
          .not('summarized_at', 'is', null)
          .gte('relevance', minRel)
          .order('relevance', { ascending: false })
          .order('summarized_at', { ascending: false })
          .limit(limit)
        if (cat) q = q.eq('source_category', cat)
        const { data, error } = await q
        if (error) return { ok: false, payload: { error: error.message } }
        return { ok: true, payload: { count: (data ?? []).length, insights: data ?? [] } }
      }

      case 'query_customers': {
        const filters = parseCustomerFilters(input)
        if (!hasAnyFilter(filters)) {
          return { ok: false, payload: { error: 'query_customers needs at least one filter (bought_category, not_bought_category, segment, last_order_days_ago_min/max, min/max_total_spent_ils, min_order_count, opted_in_only).' } }
        }
        const sel = await selectCustomers(supabase, filters)
        if (!sel.ok) return { ok: false, payload: { error: sel.error } }
        const all = sel.data.customers
        const limit = Math.max(1, Math.min(500, typeof input.limit === 'number' ? Math.floor(input.limit) : 25))
        const optedInReachable = all.filter(c => c.opted_in).length
        const totalValue = all.reduce((s, c) => s + c.total_spent_ils, 0)
        const segmentBreakdown: Record<string, number> = {}
        for (const c of all) { const k = c.segment ?? 'unscored'; segmentBreakdown[k] = (segmentBreakdown[k] ?? 0) + 1 }
        return {
          ok: true,
          payload: {
            total_matched:      all.length,
            opted_in_reachable: optedInReachable,
            total_value_ils:    Math.round(totalValue),
            segment_breakdown:  segmentBreakdown,
            filters,
            warnings:           sel.data.warnings,
            sample_count:       Math.min(limit, all.length),
            sample_truncated:   all.length > limit,
            sample:             all.slice(0, limit),
            hint: 'This is READ-ONLY. To make it a sendable segment, call create_email_segment({name, filters}) with these SAME filters — the full list is re-queried server-side (no need to pass emails through chat). Confirm the name + audience with Erez first.',
          },
        }
      }

      case 'create_email_segment': {
        const name = typeof input.name === 'string' ? input.name.trim() : ''
        if (!name) return { ok: false, payload: { error: 'create_email_segment requires a non-empty name.' } }
        if (/^rfm_/i.test(name)) {
          return { ok: false, payload: { error: `"${name}" collides with the reserved rfm_* namespace (rfm-sync clears + repopulates those groups nightly, so your members would be wiped). Choose a different name.` } }
        }
        const description = typeof input.description === 'string' && input.description.trim() ? input.description.trim() : null
        const replaceIfExists = input.replace_if_exists === true

        // Resolve members: explicit customer_list OR filters (server-side query).
        let members: Array<{ email: string; name: string | null }> = []
        let sourceNote = ''
        if (Array.isArray(input.customer_list) && input.customer_list.length > 0) {
          const seen = new Set<string>()
          for (const item of input.customer_list as unknown[]) {
            let email = ''
            let nm: string | null = null
            if (typeof item === 'string') {
              email = item
            } else if (item && typeof item === 'object') {
              email = String((item as Record<string, unknown>).email ?? '')
              const rawName = (item as Record<string, unknown>).name
              nm = typeof rawName === 'string' && rawName.trim() ? rawName.trim() : null
            }
            email = email.trim().toLowerCase()
            if (!email || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email) || seen.has(email)) continue
            seen.add(email)
            members.push({ email, name: nm })
          }
          sourceNote = `explicit customer_list (${members.length} valid unique emails)`
        } else {
          const filters = parseCustomerFilters(
            input.filters && typeof input.filters === 'object' ? input.filters as Record<string, unknown> : input,
          )
          if (!hasAnyFilter(filters)) {
            return { ok: false, payload: { error: 'create_email_segment needs either customer_list[] or filters{} (bought_category, not_bought_category, segment, last_order_days_ago_min/max, min/max_total_spent_ils, min_order_count, opted_in_only).' } }
          }
          const sel = await selectCustomers(supabase, filters)
          if (!sel.ok) return { ok: false, payload: { error: sel.error } }
          members = sel.data.customers.map(c => ({ email: c.email, name: c.name }))
          sourceNote = `filters ${JSON.stringify(filters)}`
        }
        if (members.length === 0) {
          return { ok: false, payload: { error: `no customers matched (${sourceNote}). Segment not created.` } }
        }

        // Existing group? (contact_groups.name is not unique — match exactly.)
        const { data: existingRows, error: exErr } = await supabase
          .from('contact_groups')
          .select('id')
          .eq('name', name)
          .limit(1)
        if (exErr) return { ok: false, payload: { error: `contact_groups lookup failed: ${exErr.message}` } }
        let groupId: number
        let replaced = false
        if (existingRows && existingRows.length > 0) {
          groupId = (existingRows[0] as { id: number }).id
          if (!replaceIfExists) {
            return { ok: false, payload: { error: `a contact group named "${name}" already exists (id=${groupId}). Pass replace_if_exists:true to overwrite its members, or choose a new name.` } }
          }
          await supabase.from('contact_group_members').delete().eq('group_id', groupId)
          await supabase.from('contact_groups').update({ description, updated_at: new Date().toISOString() }).eq('id', groupId)
          replaced = true
        } else {
          const { data: created, error: cErr } = await supabase
            .from('contact_groups')
            .insert({ name, description })
            .select('id')
            .single()
          if (cErr) return { ok: false, payload: { error: `contact_groups insert failed: ${cErr.message}` } }
          groupId = (created as { id: number }).id
        }

        // Insert members in batches. UNIQUE(group_id,email) → ignore dupes.
        for (let i = 0; i < members.length; i += 500) {
          const batch = members.slice(i, i + 500).map(m => ({ group_id: groupId, email: m.email, name: m.name }))
          const { error: insErr } = await supabase
            .from('contact_group_members')
            .upsert(batch, { onConflict: 'group_id,email', ignoreDuplicates: true })
          if (insErr) {
            return { ok: false, payload: { error: `member insert failed at batch offset ${i}: ${insErr.message}`, segment_id: groupId } }
          }
        }

        // Reachability: a send intersects the group with opted-in contacts.
        const optedIn = await optedInEmailSet(supabase)
        const reachable = members.filter(m => optedIn.has(m.email)).length

        return {
          ok: true,
          payload: {
            segment_id:         groupId,
            name,
            replaced,
            members_total:      members.length,
            opted_in_reachable: reachable,
            not_opted_in:       members.length - reachable,
            source:             sourceNote,
            needs_human:        reachable === 0,
            note: reachable === 0
              ? `Segment "${name}" created (${members.length} members), but NONE are opted-in in marketing_contacts. A campaign send intersects the group with opted-in contacts, so as-is this segment reaches 0 people. needs_human: import/opt-in these customers (set marketing_contacts.opted_in=true, respecting consent) before sending.`
              : `Segment "${name}" is live as a contact group. Send by targeting groupName="${name}" in the Marketing dashboard / generate-campaign — it is intersected with opted-in contacts at send time, so ${reachable} of ${members.length} are currently reachable. Nothing has been sent.`,
          },
        }
      }

      default:
        return { ok: false, payload: { error: `unknown tool: ${name}` } }
    }
  } catch (e: any) {
    return { ok: false, payload: { error: e?.message ?? String(e) } }
  }
}

// ── Translate stored chat_messages → Anthropic messages array ──────────
// Stored rows look like:
//   { role: 'user',      content: 'text', tool_calls: null }
//   { role: 'assistant', content: 'text', tool_calls: [{id, name, input}, ...] | null }
//   { role: 'tool',      content: '{json result}', tool_call_id: 'toolu_xxx' }
//   { role: 'system',    content: '...' }  ← skipped (handled via system prompt)
//
// Anthropic wants:
//   { role: 'user',      content: 'text' | [tool_result blocks, ...] }
//   { role: 'assistant', content: 'text' | [text+tool_use blocks, ...] }
//
// We group consecutive 'tool' rows into a single user message with
// multiple tool_result blocks (Anthropic's preferred shape).

interface StoredMsg {
  role:         'user' | 'assistant' | 'tool' | 'system'
  content:      string
  tool_calls:   unknown
  tool_call_id: string | null
}

function storedToApiMessages(stored: StoredMsg[]): ApiChatMessage[] {
  const out: ApiChatMessage[] = []
  let pendingToolResults: MessageContentBlock[] = []
  // Track tool_use IDs emitted in the most-recent assistant turn so we
  // can detect orphans — i.e. an assistant tool_use whose matching
  // tool_result row never got persisted (typically because the prior
  // server invocation crashed inside executeTool before writeBack).
  // Without this, every subsequent chat send 400s at Anthropic with
  // "tool_use_id X has no tool_result", surfaced to the UI as a 500.
  // We patch in synthetic is_error tool_result blocks for any missing
  // IDs at the next non-tool boundary.
  let lastAssistantToolUseIds: string[] = []

  // The newest-50 window usually starts mid-turn: one heavy turn writes ~10
  // rows (user + an assistant/tool pair per loop), so the oldest rows in the
  // window are often an assistant tool_use or a tool result whose user
  // message fell outside it. Gemini rejects a history whose first turn is a
  // function call ("function call turn comes immediately after a user turn")
  // — every send in that session then failed until enough new rows pushed
  // the window onto a user row. Start the replay at the first user row.
  const firstUser = stored.findIndex(m => m.role === 'user')
  stored = firstUser >= 0 ? stored.slice(firstUser) : stored

  // Reconcile the accumulated tool_result blocks against the
  // immediately-preceding assistant turn's tool_use ids, then flush them
  // as one user message. Enforces BIDIRECTIONAL integrity — both failure
  // modes 400 at Anthropic, and both are caused by the newest-50 window
  // slicing through a tool_use↔tool_result pair:
  //   1. tool_use with NO tool_result  → synthesize an is_error result
  //      (its result row was never persisted, or fell after the window).
  //   2. tool_result with NO matching tool_use  → DROP it (its tool_use
  //      turn fell BEFORE the window, or the row is corrupt). Without this
  //      the orphan gets carried forward and flushed alongside a later
  //      turn's valid results → "unexpected tool_use_id in tool_result".
  // ALWAYS clears state (no early return) so orphans never carry forward.
  function patchOrphansAndFlush() {
    const validIds = new Set(lastAssistantToolUseIds)
    // Keep only tool_results that correspond to the preceding assistant's
    // tool_use ids; drop orphans.
    const kept = pendingToolResults.filter(
      (b): b is Extract<MessageContentBlock, { type: 'tool_result' }> =>
        b.type === 'tool_result' && validIds.has(b.tool_use_id),
    )
    // Synthesize is_error results for any tool_use that never got a row.
    const seen = new Set(kept.map(b => b.tool_use_id))
    for (const id of lastAssistantToolUseIds) {
      if (seen.has(id)) continue
      kept.push({
        type:        'tool_result',
        tool_use_id: id,
        content:     JSON.stringify({ error: 'tool execution was interrupted; no result was persisted' }),
        is_error:    true,
      })
    }
    pendingToolResults     = []
    lastAssistantToolUseIds = []
    if (kept.length > 0) out.push({ role: 'user', content: kept })
  }

  for (const m of stored) {
    if (m.role === 'system') continue

    if (m.role === 'tool') {
      pendingToolResults.push({
        type:        'tool_result',
        tool_use_id: m.tool_call_id ?? '',
        content:     m.content,
      })
      continue
    }

    // Non-tool row → close out the previous assistant turn's tool cycle.
    // If the prior assistant emitted tool_use blocks, every one of them
    // needs a tool_result before we move on; patch orphans first.
    patchOrphansAndFlush()

    if (m.role === 'user') {
      out.push({ role: 'user', content: m.content })
      continue
    }

    if (m.role === 'assistant') {
      const blocks: MessageContentBlock[] = []
      if (m.content && m.content.length > 0) {
        blocks.push({ type: 'text', text: m.content })
      }
      const calls = Array.isArray(m.tool_calls) ? m.tool_calls : []
      for (const c of calls as Array<{ id: string; name: string; input: Record<string, unknown> }>) {
        blocks.push({ type: 'tool_use', id: c.id, name: c.name, input: c.input ?? {} })
      }
      // If nothing accumulated, the assistant turn was empty — skip
      // rather than send a zero-block message (Anthropic rejects it).
      if (blocks.length === 0) continue
      // Track new tool_use IDs so we can detect orphans at the next
      // non-tool boundary.
      lastAssistantToolUseIds = blocks
        .filter((b): b is Extract<MessageContentBlock, { type: 'tool_use' }> => b.type === 'tool_use')
        .map(b => b.id)
      // If only a single text block, simplify to string content.
      if (blocks.length === 1 && blocks[0].type === 'text') {
        out.push({ role: 'assistant', content: blocks[0].text })
      } else {
        out.push({ role: 'assistant', content: blocks })
      }
      continue
    }
  }

  // Trailing patch — if history ENDS on an assistant tool_use turn (no
  // following tool/user row to trigger patchOrphansAndFlush), still emit
  // synthetic tool_results so the next API call has a valid sequence.
  patchOrphansAndFlush()
  return out
}

// ── Build the system prompt with live context block ────────────────────

async function buildSystemPrompt(supabase: SupabaseClient): Promise<string> {
  // Most-recent orchestrator snapshot + 10 most-recent tasks + 20 most-
  // recent active learnings (cross-session memory). All three are read
  // fresh on every chat turn so the agent always sees the latest state.
  const [snapshots, recentTasks, learnings, pendingExp, stratBrief, openSignals, activeTheses, proposedRecs] = await Promise.all([
    getRecentMetricsSnapshots(supabase, 'orchestrator_run', 1),
    getRecentTasks(supabase, new Date(Date.now() - 30 * 24 * 3600 * 1000).toISOString(), 10),
    getRecentLearnings(supabase, { limit: 20 }),
    // Pending dynamic_experiments are admin-action-required and can sit in the
    // queue for days. Surface them in EVERY chat turn's context so the agent
    // proactively raises them with Erez (rather than only when he asks).
    supabase
      .from('seo_tasks')
      .select('id, created_at, rationale, brief_data')
      .eq('task_type', 'dynamic_experiment')
      .eq('status', 'pending')
      .order('created_at', { ascending: true })
      .limit(20)
      .then(r => r.data ?? [])
      .then(rows => rows as Array<{ id: string; created_at: string; rationale: string | null; brief_data: unknown }>),
    // Strategist (State of Minuto) — proactive awareness so the agent can speak
    // to what the strategist found/decided without being asked. Details on tool
    // call (list_strategist_signals / get_strategic_brief / list_strategic_*).
    supabase.from('strategic_briefs').select('id, week_start, summary, top_thesis')
      .order('week_start', { ascending: false }).order('created_at', { ascending: false }).limit(1)
      .then(r => (r.data ?? [])[0] as { id: string; week_start: string; summary: string; top_thesis: string | null } | undefined),
    supabase.from('strategist_signals').select('id, kind, title, status')
      .eq('status', 'open').order('created_at', { ascending: false }).limit(15)
      .then(r => (r.data ?? []) as Array<{ id: string; kind: string; title: string; status: string }>),
    supabase.from('strategic_theses').select('id', { count: 'exact', head: true }).eq('status', 'active')
      .then(r => r.count ?? 0),
    supabase.from('strategic_recommendations').select('id', { count: 'exact', head: true }).eq('status', 'proposed')
      .then(r => r.count ?? 0),
  ])

  const snapBlock = snapshots[0]
    ? `Last orchestrator snapshot (${snapshots[0].logged_at}):\n${JSON.stringify(snapshots[0].metrics_payload).slice(0, 4000)}`
    : '(no orchestrator snapshots yet)'

  const tasksBlock = recentTasks.length === 0
    ? '(no recent tasks)'
    : recentTasks.map((t: SeoTaskRow) => {
        const brief = JSON.stringify(t.brief_data).slice(0, 200)
        return `  [${t.status.toUpperCase()}] ${t.id} — ${t.task_type}${t.task_subtype ? ':' + t.task_subtype : ''} — ${t.rationale ?? ''} | brief: ${brief}`
      }).join('\n')

  // Standing insights — the closest thing to "memory" the LLM gets. Each
  // row was either recorded via record_learning during a prior chat OR
  // written by the orchestrator from its self_reflection. Grouped by
  // scope so the agent can scan them quickly.
  const learningsBlock = learnings.length === 0
    ? '(no learnings recorded yet — use record_learning to teach me durable rules)'
    : groupLearningsForPrompt(learnings)

  const approvalsBlock = pendingExp.length === 0
    ? '(none waiting)'
    : pendingExp.map((t) => {
        const b = (typeof t.brief_data === 'string'
          ? (() => { try { return JSON.parse(t.brief_data as string) } catch { return {} } })()
          : (t.brief_data ?? {})) as Record<string, unknown>
        const desc = String(b.description ?? t.rationale ?? '').slice(0, 220)
        const age = t.created_at ? `since ${t.created_at.slice(0, 10)}` : ''
        return `  ⚠️ [${t.id}] ${age} — ${desc}`
      }).join('\n')

  // Strategist state — compact pointer so the agent knows what the autonomous
  // strategist has on file. Full detail via the strategist read tools.
  const strategistBlock = [
    stratBrief
      ? `Latest brief (week ${stratBrief.week_start}, ${stratBrief.id.slice(0, 8)}): ${stratBrief.summary}` +
        (stratBrief.top_thesis ? `\n  Top bet: ${stratBrief.top_thesis}` : '')
      : '(no brief yet)',
    openSignals.length === 0
      ? 'Open signals: none.'
      : `Open signals (awaiting your call — approve/decline, or trigger_fixer to fix/build it — bug_report/feature_idea/capability_request):\n` +
        openSignals.map(s => `  • [${s.kind}] ${s.title} (${s.id.slice(0, 8)})`).join('\n'),
    `Active theses: ${activeTheses} · Recommendations awaiting approval: ${proposedRecs}`,
  ].join('\n')

  return `${CHAT_SYSTEM_PROMPT}

=== STANDING INSIGHTS (cross-session memory — apply unless explicitly overridden) ===

${learningsBlock}

=== PENDING APPROVALS (dynamic_experiments awaiting Erez's decision — proactively raise these with him; he may not know they're here. Resolve via approve_dynamic_experiment or cancel_task) ===

${approvalsBlock}

=== STRATEGIST (State of Minuto — the autonomous weekly strategist's current state) ===

${strategistBlock}

=== LIVE CONTEXT (refreshed on each chat turn) ===

${snapBlock}

10 most-recent seo_tasks (newest first):
${tasksBlock}`
}

// Render the learnings list in a scope-grouped, compact form. Keeping
// each line short — the agent doesn't need full evidence_task_ids in
// prompt context; it can call list_learnings() if it wants details.
function groupLearningsForPrompt(rows: LearningRow[]): string {
  const grouped: Record<string, string[]> = {}
  for (const r of rows) {
    const scope = r.scope || 'other'
    if (!grouped[scope]) grouped[scope] = []
    grouped[scope].push(`  • [${r.id.slice(0, 8)}] ${r.insight}`)
  }
  return Object.entries(grouped)
    .map(([scope, lines]) => `${scope}:\n${lines.join('\n')}`)
    .join('\n\n')
}

// ── HTTP entry point ───────────────────────────────────────────────────

serve(async (req: Request): Promise<Response> => {
  // The admin chat's tools publish to Instagram, write FAQs to the live site,
  // change system_config and dispatch the fixer, so only an admin may drive it.
  // The gateway's verify_jwt alone still admits the public anon key.
  if (req.method !== 'OPTIONS' && !(await hasRole(req, ['admin']))) return forbidden(CORS_HEADERS)
  // ── Approve / reject / undo a live site change (no model involved) ────────
  // Sent by the approvals inbox. Only a signed-in admin's own click counts as
  // an approval — the service key is refused here, so nothing automated can
  // approve on the owner's behalf.
  if (req.method === 'POST') {
    const b = await req.clone().json().catch(() => ({} as Record<string, unknown>))
    if (typeof b?.action === 'string' && SITE_CHANGE_ACTIONS.has(b.action)) {
      const token = (req.headers.get('authorization') ?? '').match(/^Bearer\s+(.+)$/i)?.[1]?.trim() ?? ''
      const approver = token ? jwtSub(token) : null
      if ((await callerRole(req)) !== 'admin' || !approver) return forbidden(CORS_HEADERS)
      const r = await handleSiteChangeAction(b.action, b as Record<string, unknown>, approver, createSupabase())
      return jsonResponse(r.body, r.status)
    }
  }
  // ── Gemini probe (READ-ONLY diagnostic) ───────────────────────────────────
  // Flipping MODEL_CHAT to Gemini produced success:true with a fallback reply,
  // zero tokens and NO cost-ledger row — i.e. the call threw before logCost.
  // The thrown message never reaches the client, so this surfaces it.
  //
  // The model id is not the suspect: the research backtest ran the same
  // gemini-3.1-pro-preview and got a real answer. The difference is that the
  // chat sends 41 functionDeclarations where the backtest sent google_search.
  {
    const b = await req.clone().json().catch(() => ({} as Record<string, unknown>))
    if (b?.action === 'probe_gemini') {
      const key = Deno.env.get('GEMINI_API_KEY') ?? ''
      const model = String(b.model ?? 'gemini-3.1-pro-preview')
      const nTools = Math.max(0, Math.min(60, Number(b.tools) || 0))
      const decls = Array.from({ length: nTools }, (_, i) => ({
        name: `probe_tool_${i}`,
        description: `Probe tool ${i} — checks how many declarations the request tolerates.`,
        parameters: { type: 'object', properties: { q: { type: 'string', description: 'query' } }, required: ['q'] },
      }))
      const body: Record<string, unknown> = {
        contents: [{ role: 'user', parts: [{ text: 'Reply with the single word OK.' }] }],
        generationConfig: { maxOutputTokens: 32, thinkingConfig: { thinkingBudget: 0 } },
      }
      if (nTools > 0) body.tools = [{ functionDeclarations: decls }]
      const r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${key}`,
        { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
      const j = await r.json().catch(() => ({}))
      return jsonResponse({
        model, tools_sent: nTools, http: r.status,
        error: j?.error?.message ?? null,
        text: (j?.candidates?.[0]?.content?.parts ?? []).map((p: any) => p.text ?? '').join('').slice(0, 120) || null,
        finish: j?.candidates?.[0]?.finishReason ?? null,
      })
    }
  }

  if (req.method === 'OPTIONS') return new Response(null, { headers: CORS_HEADERS })
  if (req.method !== 'POST')    return jsonResponse({ error: 'POST only' }, 405)

  let body: {
    session_id?:      string
    user_message?:    string
    message_history?: StoredMsg[]
  } = {}
  try { body = await req.json() } catch {
    return jsonResponse({ error: 'invalid JSON body' }, 400)
  }

  const sessionId   = (body.session_id   ?? '').trim()
  const userMessage = (body.user_message ?? '').trim()
  if (!sessionId)   return jsonResponse({ error: 'session_id required' }, 400)
  if (!userMessage) return jsonResponse({ error: 'user_message required' }, 400)

  console.log(`[handle-seo-chat] session=${sessionId} msg="${userMessage.slice(0, 80)}"`)

  // Declared at outer scope so the catch block can use it to surface
  // errors as a system chat_messages row visible to the admin.
  const supabase = createSupabase()

  try {

    // 1. Persist the user message first so it's durable even if Claude fails.
    await appendChatMessage(supabase, {
      session_id: sessionId,
      role:       'user',
      content:    userMessage,
    })

    // 2. Load chat history. Front-end override wins if supplied.
    const stored: StoredMsg[] = body.message_history && Array.isArray(body.message_history)
      ? body.message_history
      : await getChatHistory(supabase, sessionId, 50)

    let apiMessages = storedToApiMessages(stored)

    // 3. Build system prompt with live context.
    const systemPrompt = await buildSystemPrompt(supabase)

    // 4. Tool-use loop.
    let loops = 0
    let finalText = ''
    let lastUsage = { input: 0, output: 0, cache_read: 0 }
    const loopStartedAt = Date.now()
    let ranOutOfTime = false
  let modelError: string | null = null
    // What ran this turn, for a readable fallback when the loop cap hits.
    const turnToolLog: Array<{ name: string; ok: boolean; result: string }> = []

    while (loops < MAX_TOOL_LOOPS) {
      // Wall-clock guard: never start a Claude call that could push us past
      // the gateway's 150s ceiling (which would manifest as a FunctionsFetch
      // Error with no body). Stop gracefully and let the admin continue.
      const remainingMs = CHAT_LOOP_BUDGET_MS - (Date.now() - loopStartedAt)
      if (remainingMs < MIN_CALL_BUDGET_MS) {
        ranOutOfTime = true
        break
      }
      loops++
      let res
      try {
        res = await callClaude({
          sourceFn: 'handle-seo-chat',
          model:    MODEL_CHAT,
          system:   systemPrompt,
          messages: apiMessages,
          tools:    TOOL_DEFINITIONS,
          maxTokens:   isGeminiModel(MODEL_CHAT) ? MAX_OUTPUT_TOKENS_CHAT_THINKING : MAX_OUTPUT_TOKENS_CHAT,
          temperature: 0.3,
          // Cache the (system + tools) prefix — ~30 tool schemas + the
          // chat prompt is 5-10K input tokens. First call in the turn
          // pays full cost; calls 2-N hit the 5-min cache and respond
          // several×faster, which is exactly the failure mode the agent
          // was hitting ("running out of time" on multi-round turns).
          cachePrefix: true,
          // Size the call to the remaining budget (cap 90s) so one slow call
          // can't overrun the loop budget.
          timeoutMs: Math.min(90_000, remainingMs - 5_000),
        })
      } catch (callErr: any) {
        // The call itself threw — typically the AbortController firing
        // when Claude takes longer than its sized timeout (manifested to
        // the UI as a 500 with "The signal has been aborted"). Treat like
        // a graceful budget-stop: don't crash the whole turn, just stop
        // looping and let the admin continue. Anything done in PRIOR
        // iterations (tool results, persisted messages) is already saved.
        // Only an ABORT is a budget stop. Anything else — a 400 from the
        // provider, a bad model id, a rejected request shape — is a real
        // failure and must not be dressed up as "I ran out of time".
        //
        // That disguise cost real debugging: flipping MODEL_CHAT to Gemini
        // returned success:true with the out-of-time message, zero tokens and
        // no cost-ledger row, while the actual cause was a 400 reading
        // "Budget 0 is invalid. This model only works in thinking mode."
        const isAbort = callErr?.name === 'AbortError'
          || /abort|timed? ?out|signal/i.test(String(callErr?.message ?? ''))
        if (!isAbort) {
          console.error(`[handle-seo-chat] model call FAILED on loop ${loops}: ${callErr?.message ?? callErr}`)
          modelError = String(callErr?.message ?? callErr).slice(0, 300)
          break
        }
        console.warn(`[handle-seo-chat] callClaude threw on loop ${loops} (treating as budget-stop): ${callErr?.message ?? callErr}`)
        ranOutOfTime = true
        break
      }
      lastUsage = {
        input:      res.inputTokens,
        output:     res.outputTokens,
        cache_read: res.cacheReadTokens,
      }
      // Per-loop timing + cache-hit telemetry so we can verify caching is
      // actually firing (cache_read > 0 from loop 2 onward). Cheap log
      // line — no PII, just numbers.
      console.log(`[handle-seo-chat] loop=${loops} elapsed=${Date.now() - loopStartedAt}ms in=${res.inputTokens} out=${res.outputTokens} cache_read=${res.cacheReadTokens} cache_write=${res.cacheCreationTokens}`)

      const toolUses = res.content.filter(
        (b): b is Extract<MessageContentBlock, { type: 'tool_use' }> => b.type === 'tool_use',
      )
      const assistantText = res.text
      const elapsedMs = Date.now() - loopStartedAt

      // 4a. Persist this assistant turn. Always persist — even if it's
      // a pure tool_use turn — so the front-end can render the
      // "calling X tool" hint and history is faithful.
      //
      // Telemetry note: we stash per-loop elapsed_ms + cache stats in
      // metadata. Lets us diagnose 'running out of time' without log
      // scraping — just SELECT metadata FROM chat_messages WHERE
      // session_id='...' AND role='assistant' to see per-loop timing
      // + cache_read (verifies prompt-caching is actually firing).
      await appendChatMessage(supabase, {
        session_id: sessionId,
        role:       'assistant',
        content:    assistantText,
        tool_calls: toolUses.length > 0
          ? toolUses.map(t => ({ id: t.id, name: t.name, input: t.input }))
          : null,
        metadata: {
          model:                res.model,
          stop_reason:          res.stop_reason,
          input_tokens:         res.inputTokens,
          output_tokens:        res.outputTokens,
          cache_read_tokens:    res.cacheReadTokens,
          cache_write_tokens:   res.cacheCreationTokens,
          loop_iteration:       loops,
          elapsed_ms_at_loop:   elapsedMs,
          tools_requested:      toolUses.map(t => t.name),
        },
      })

      // Mirror the assistant turn back into apiMessages so the next
      // Claude call sees its own tool_use blocks (required by the API).
      // The raw content, not a text+tool_use rebuild: Opus 5.5 returns
      // thinking blocks that must be passed back unchanged within the loop.
      const echoBlocks: MessageContentBlock[] = res.content.length > 0 ? res.content : []
      if (echoBlocks.length === 0 && assistantText.length > 0) echoBlocks.push({ type: 'text', text: assistantText })
      if (echoBlocks.length > 0) {
        apiMessages.push({
          role: 'assistant',
          content: echoBlocks.length === 1 && echoBlocks[0].type === 'text'
            ? echoBlocks[0].text
            : echoBlocks,
        })
      }

      // 4b. Terminal cases — stop looping.
      //  • no tool calls            → the model is answering; we're done
      //  • stop_reason 'end_turn'   → model signalled completion
      //  • stop_reason 'max_tokens' WITH no tool calls → the model was cut
      //    off mid-prose (almost always drafting an article body straight
      //    into the chat). Don't dump the truncated half-article — return a
      //    short nudge to route long-form to the writer worker instead.
      const hitTokenCap = res.stop_reason === 'max_tokens'
      if (toolUses.length === 0) {
        finalText = hitTokenCap
          ? `(I started drafting something too long to finish in a single chat turn. For a full article body, tell me to "queue the writer for post <id>" — the writer worker is built for long-form and returns a fresh WP draft. I keep edit_post for small fixes only.)`
          : assistantText
        break
      }
      if (res.stop_reason === 'end_turn') {
        finalText = assistantText
        break
      }

      // 4c. Execute each tool call, persist results, push them as a
      // tool_result content-block batch on the next user message.
      // CRITICAL: every assistant tool_use we persisted in 4a MUST be
      // matched by a persisted tool_result row, otherwise the next
      // request to this session replays an orphan tool_use and 400s at
      // Anthropic. Wrap each call so even a throw inside executeTool or
      // appendChatMessage(tool) still yields a synthetic error result
      // row — no orphan tool_use ever stays in the DB.
      const toolResultBlocks: MessageContentBlock[] = []
      for (const call of toolUses) {
        console.log(`[handle-seo-chat] tool=${call.name} input=${JSON.stringify(call.input).slice(0, 200)}`)
        let contentStr = ''
        let isError = false
        if (hitTokenCap) {
          // The response was truncated at the output cap, so this tool_use's
          // input is likely partial/invalid — executing it could write a
          // half-finished article to WordPress. Refuse and steer the model
          // to the writer worker. We still persist a matching tool_result so
          // the assistant tool_use isn't left orphaned on the next replay.
          isError = true
          contentStr = JSON.stringify({
            error:  'OUTPUT_TRUNCATED',
            detail: `Your response hit the length cap, so "${call.name}" was NOT executed — its input was cut off. You were almost certainly writing a full article body inline, which a chat turn cannot fit. NEVER draft a full body in chat. To write or rewrite a full article body, call queue_task('text_generation', {keyword, title, key_points, products_to_mention, ...}) — the writer worker has the budget for long-form and returns a NEW WP draft. Reserve edit_post for SMALL inserts only (a section, links, a paragraph). Re-issue your intent now as queue_task.`,
          })
          console.warn(`[handle-seo-chat] refused truncated tool=${call.name} (stop_reason=max_tokens) — steering to writer worker`)
        } else {
          try {
            const result = await executeTool(
              supabase,
              call.name as ChatToolName,
              call.input ?? {},
            )
            contentStr = JSON.stringify(result.payload)
            isError = !result.ok
          } catch (toolErr: any) {
            console.error(`[handle-seo-chat] executeTool(${call.name}) threw:`, toolErr?.message ?? toolErr)
            contentStr = JSON.stringify({ error: toolErr?.message ?? String(toolErr) })
            isError = true
          }
        }
        // Persist tool_result row — failure here gets logged but doesn't
        // skip the in-memory toolResultBlocks push (Anthropic still needs
        // the matching block for this turn to succeed). Worst case the
        // DB row is missing; next session load will patch with a
        // synthetic orphan-tool_result via storedToApiMessages.
        try {
          await appendChatMessage(supabase, {
            session_id:   sessionId,
            role:         'tool',
            content:      contentStr,
            tool_call_id: call.id,
            metadata:     { tool_name: call.name, ok: !isError },
          })
        } catch (persistErr: any) {
          console.error(`[handle-seo-chat] appendChatMessage(tool) failed for ${call.id}:`, persistErr?.message ?? persistErr)
        }
        turnToolLog.push({ name: call.name, ok: !isError, result: contentStr })
        toolResultBlocks.push({
          type:        'tool_result',
          tool_use_id: call.id,
          content:     contentStr,
          is_error:    isError,
        })
      }
      apiMessages.push({ role: 'user', content: toolResultBlocks })
    }

    // A model error breaks the loop WITHOUT setting ranOutOfTime, so it must
    // be checked on its own — otherwise the turn returns success with empty
    // text, nothing is persisted, and the admin just sees no reply.
    if ((ranOutOfTime || modelError) && !finalText) {
      // Hit the wall-clock budget mid-task. Whatever tool calls already ran
      // are persisted (and committed live, e.g. an FAQ write), so this is a
      // safe stopping point — the admin just continues.
      if (modelError) {
        finalText = `(The model call failed: ${modelError})`
      } else       finalText = `(I ran out of time for this turn after completing the steps above — anything still pending wasn't started. Say "continue" and I'll pick up where I left off.)`
      await appendChatMessage(supabase, {
        session_id: sessionId,
        role:       'system',
        content:    finalText,
      })
    } else if (loops >= MAX_TOOL_LOOPS && !finalText) {
      // Out of tool rounds. Rather than a bare "please rephrase", give the
      // model one last call to report what it found, told not to use tools.
      // Any tool_use it emits anyway is dropped (never executed or persisted,
      // so no orphan tool_use lands in history). If that call can't run or
      // returns nothing, fall back to a plain list of what ran this turn.
      const remainingMs = CHAT_LOOP_BUDGET_MS - (Date.now() - loopStartedAt)
      let wrapUpFromModel = false
      if (remainingMs >= MIN_CALL_BUDGET_MS) {
        try {
          const lastUser = apiMessages[apiMessages.length - 1]
          const stopNote: MessageContentBlock = {
            type: 'text',
            text: `[system] Tool budget for this turn is used up (${MAX_TOOL_LOOPS} rounds). Do NOT call any tools. In 1-3 plain sentences tell Erez the current state of what he asked about, based only on the tool results above, and ask how he wants to proceed.`,
          }
          const wrapUpMessages = lastUser && lastUser.role === 'user' && Array.isArray(lastUser.content)
            ? [...apiMessages.slice(0, -1), { ...lastUser, content: [...lastUser.content, stopNote] }]
            : [...apiMessages, { role: 'user' as const, content: [stopNote] }]
          const wrap = await callClaude({
            sourceFn:    'handle-seo-chat',
            model:       MODEL_CHAT,
            system:      systemPrompt,
            messages:    wrapUpMessages,
            tools:       TOOL_DEFINITIONS,
            maxTokens:   isGeminiModel(MODEL_CHAT) ? MAX_OUTPUT_TOKENS_CHAT_THINKING : MAX_OUTPUT_TOKENS_CHAT,
            temperature: 0.3,
            cachePrefix: true,
            timeoutMs:   Math.min(60_000, remainingMs - 5_000),
          })
          finalText = (wrap.text ?? '').trim()
          if (finalText) wrapUpFromModel = true
        } catch (wrapErr: any) {
          console.warn(`[handle-seo-chat] loop-cap wrap-up call failed: ${wrapErr?.message ?? wrapErr}`)
        }
      }
      if (!finalText) {
        const lines = turnToolLog.slice(-6).map(t => `• ${t.name} ${t.ok ? '✓' : '✗'} ${t.result.replace(/\s+/g, ' ').slice(0, 160)}`)
        finalText = `(I used all ${MAX_TOOL_LOOPS} tool rounds without reaching an answer. Last steps:\n${lines.join('\n')}\nTell me which of these to follow up on.)`
      }
      // A model-written answer is a real assistant turn (replayed as context
      // next time); the fallback list stays a system notice.
      await appendChatMessage(supabase, {
        session_id: sessionId,
        role:       wrapUpFromModel ? 'assistant' : 'system',
        content:    finalText,
      })
    }

    // 5. Return final text + fresh history for front-end re-render.
    const newHistory = await getChatHistory(supabase, sessionId, 50)
    return jsonResponse({
      success:     true,
      assistant_text: finalText,
      session_id:  sessionId,
      tool_loops:  loops,
      tokens:      lastUsage,
      history:     newHistory,
    })
  } catch (e: any) {
    const msg = e?.message ?? String(e)
    console.error('[handle-seo-chat] failed:', msg)
    console.error(e?.stack ?? '')
    // Surface the actual server-side error directly into the chat thread
    // as a system message. The frontend's realtime subscription on
    // chat_messages INSERT picks it up immediately so the admin sees
    // WHAT broke instead of an opaque "non-2xx" — even if the Supabase
    // SDK swallows the response body. Best-effort; failure to write is
    // logged but doesn't change the user-visible behavior.
    if (sessionId) {
      try {
        await appendChatMessage(supabase, {
          session_id: sessionId,
          role:       'system',
          content:    `⚠️ Chat handler errored: ${msg.slice(0, 1500)}`,
          metadata:   { type: 'handler_error', stack: (e?.stack ?? '').slice(0, 2000) },
        })
      } catch (writeErr: any) {
        console.error('[handle-seo-chat] failed to write error to chat:', writeErr?.message ?? writeErr)
      }
    }
    return jsonResponse({ error: msg }, 500)
  }
})

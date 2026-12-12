// "Approve and publish" for an Instagram visual in the approvals inbox
// (owner, 2026-12-12).
//
// Before this, approving a visual that failed QA only cleared its review flag
// ("mark as checked"), and nothing posted it. The owner then asked the chat,
// and the chat posted a different, older visual (ig_visual_link.ts). Now the
// click files the instagram_post for THIS visual, with THIS visual's caption.
// The post is still only prepared on Meta: it appears in the inbox with
// "publish" for the final click, as every Instagram post does.
//
//   { action: 'visual_task.publish', task_id, confirm_old_or_reused? }
//
// Signed-in admin only (routed like site_change.*, never the service key).
// A visual that is older than 48 h, or already has a post, is answered with
// needs_confirm + the reasons; the inbox asks and sends confirm_old_or_reused.

import type { SupabaseClient } from 'https://esm.sh/@supabase/supabase-js@2.116.0'
import { checkVisualForPost, mediaTypeFor, type PostRow, type VisualRow } from './ig_visual_link.ts'

export const VISUAL_PUBLISH_ACTION = 'visual_task.publish'

export interface PublishResult { status: number; body: Record<string, unknown> }

export async function publishVisual(
  body: Record<string, unknown>, approver: string, supabase: SupabaseClient,
  nudgeIg: () => Promise<unknown>,
): Promise<PublishResult> {
  const taskId = typeof body.task_id === 'string' ? body.task_id.trim() : ''
  if (!taskId) return { status: 400, body: { ok: false, error: 'task_id required' } }
  const { data: visual, error: vErr } = await supabase.from('seo_tasks')
    .select('id, task_type, status, created_at, brief_data, result_data').eq('id', taskId).maybeSingle()
  if (vErr) return { status: 500, body: { ok: false, error: vErr.message } }
  const { data: posts, error: pErr } = await supabase.from('seo_tasks')
    .select('id, status, created_at, result_data').eq('task_type', 'instagram_post').eq('parent_task_id', taskId)
  if (pErr) return { status: 500, body: { ok: false, error: pErr.message } }

  const v = visual as VisualRow | null
  const check = checkVisualForPost(v, (posts ?? []) as PostRow[], Date.now(), { allowOldOrReused: body.confirm_old_or_reused === true })
  if (check.problems.length) return { status: 422, body: { ok: false, error: check.problems.join('; ') } }
  if (check.warnings.length) return { status: 409, body: { ok: false, needs_confirm: true, warnings: check.warnings, error: check.warnings.join('; ') } }

  const bd = (v!.brief_data ?? {}) as Record<string, unknown>
  const caption = typeof bd.caption_he === 'string' ? bd.caption_he.trim() : ''
  if (!caption) return { status: 422, body: { ok: false, error: 'this visual has no caption_he to post with; use "guide the agent" to write one' } }
  const media_type = mediaTypeFor(v!)
  const now = new Date().toISOString()

  const { data: inserted, error: iErr } = await supabase.from('seo_tasks').insert({
    task_type: 'instagram_post',
    parent_task_id: v!.id,
    depends_on: [],
    brief_data: { caption_he: caption, media_type, ...(Array.isArray(bd.hashtags) ? { hashtags: bd.hashtags } : {}) },
    rationale: `[inbox] owner approved visual ${v!.id} for posting${(v!.result_data ?? {}).qa_passed === false ? ' despite failed QA' : ''}`,
    // Same marker as chat-queued tasks: no orchestrator run made this.
    orchestrator_run_id: crypto.randomUUID(),
  }).select('id').single()
  if (iErr) return { status: 500, body: { ok: false, error: `could not queue the post: ${iErr.message}` } }

  const rd = (v!.result_data ?? {}) as Record<string, unknown>
  const { error: uErr } = await supabase.from('seo_tasks').update({
    result_data: { ...rd, review_required: false, approved_for_post_via_ui_at: now, approved_for_post_by: approver, ig_post_task_id: inserted.id },
  }).eq('id', v!.id)
  // The post is queued either way; a stale flag only leaves the visual in the inbox.
  if (uErr) console.warn(`[visual_task.publish] post ${inserted.id} queued, but clearing the visual's review flag failed: ${uErr.message}`)

  const nudge = await nudgeIg().catch((e) => ({ ok: false, error: e instanceof Error ? e.message : String(e) }))
  return { status: 200, body: { ok: true, ig_task_id: inserted.id, media_type, worker_nudged: nudge } }
}

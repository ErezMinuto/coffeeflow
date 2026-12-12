// Which visual an Instagram post publishes (owner, 2026-12-12).
//
// On 2026-12-11 the admin chat queued a story post on a visual from 2026-12-05
// (a Jungle Java bag) while it was talking about the Kenya visual of the night
// before: it found an old post whose brief named Kenya, followed that post's
// parent, and queue_task took any parent_task_id. This module is the check
// both paths share before an instagram_post is linked to a visual:
//   • the approvals inbox's "approve and publish" (visual_publish.ts)
//   • the chat's queue_task (index.ts)
// and the summary the chat sees of recent visuals (buildSystemPrompt).

export const MAX_VISUAL_AGE_HOURS = 48

export interface VisualRow {
  id: string
  task_type: string
  status: string
  created_at: string
  brief_data: Record<string, unknown> | null
  result_data: Record<string, unknown> | null
}

export interface PostRow {
  id: string
  status: string
  created_at: string
  result_data: Record<string, unknown> | null
}

export type PostState = 'waiting' | 'in_inbox' | 'published' | 'closed'

// What an existing post on a visual means for a new one. 'closed' (failed,
// cancelled, rejected, or prepared and never published) does not block a new
// post; the others do.
export function postState(p: PostRow): PostState {
  const rd = p.result_data ?? {}
  if (p.status === 'pending' || p.status === 'in_progress') return 'waiting'
  if (p.status !== 'completed') return 'closed'
  if (rd.ig_media_id || rd.published_via_ui_at || rd.published_at) return 'published'
  if (rd.review_required === true) return 'in_inbox'
  return 'closed'
}

const STATE_TEXT: Record<Exclude<PostState, 'closed'>, string> = {
  waiting: 'is already queued',
  in_inbox: 'is already waiting for approval in the inbox',
  published: 'was already published',
}

function str(v: unknown): string | null {
  return typeof v === 'string' && v.trim() ? v.trim() : null
}

function images(rd: Record<string, unknown>): string[] {
  const slides = Array.isArray(rd.carousel_slides) ? rd.carousel_slides as Array<Record<string, unknown>> : []
  const urls = slides.map(s => str(s?.image_url)).filter((u): u is string => !!u)
  const one = str(rd.image_url)
  return urls.length ? urls : one ? [one] : []
}

export interface VisualSummary {
  visual_task_id: string
  created_at: string
  age_hours: number
  product: string | null
  moment: string | null
  shot_type: string | null
  aspect: string | null
  destination: string | null
  image_url: string | null
  slides: number
  qa_passed: boolean | null
  review: 'flagged' | 'marked_checked' | 'rejected' | 'clear'
  caption_he: string | null
  posts: Array<{ id: string; state: PostState }>
}

export function summarizeVisual(v: VisualRow, posts: PostRow[], now: number): VisualSummary {
  const bd = v.brief_data ?? {}
  const rd = v.result_data ?? {}
  const slots = ((rd.shot_slots ?? bd.shot_slots) ?? {}) as Record<string, unknown>
  const names = Array.isArray(slots.product_names) ? (slots.product_names as unknown[]).map(str).filter(Boolean).join(' + ') : null
  const imgs = images(rd)
  return {
    visual_task_id: v.id,
    created_at: v.created_at,
    age_hours: Math.round((now - new Date(v.created_at).getTime()) / 36e5),
    product: names || str(slots.product_name) || str(bd.product_name),
    moment: str(slots.moment),
    shot_type: str(rd.shot_type) ?? str(bd.shot_type),
    aspect: str(rd.aspect) ?? str(bd.aspect),
    destination: str(rd.destination) ?? str(bd.destination),
    image_url: imgs[0] ?? null,
    slides: Array.isArray(rd.carousel_slides) ? imgs.length : 0,
    qa_passed: typeof rd.qa_passed === 'boolean' ? rd.qa_passed : null,
    review: rd.review_required === true ? 'flagged'
      : rd.rejected_via_ui_at ? 'rejected'
      : rd.accepted_via_ui_at ? 'marked_checked' : 'clear',
    caption_he: str(bd.caption_he),
    posts: posts.map(p => ({ id: p.id, state: postState(p) })),
  }
}

export interface LinkOptions {
  // The admin asked for this exact older or already-posted visual.
  allowOldOrReused?: boolean
}

export interface LinkCheck {
  problems: string[]   // hard: never linkable
  warnings: string[]   // linkable only with allowOldOrReused
}

// Can a new instagram_post publish this visual?
export function checkVisualForPost(v: VisualRow | null, posts: PostRow[], now: number, opts: LinkOptions = {}): LinkCheck {
  const out: LinkCheck = { problems: [], warnings: [] }
  if (!v) { out.problems.push('the visual task does not exist'); return out }
  if (v.task_type !== 'visual_generation') out.problems.push(`task ${v.id} is a ${v.task_type}, not a visual_generation`)
  if (v.status !== 'completed') out.problems.push(`visual ${v.id} is ${v.status}, not completed`)
  if (!images(v.result_data ?? {}).length) out.problems.push(`visual ${v.id} has no image`)
  if ((v.result_data ?? {}).rejected_via_ui_at) out.problems.push(`visual ${v.id} was rejected in the inbox`)
  for (const p of posts) {
    const s = postState(p)
    if (s !== 'closed') out.warnings.push(`visual ${v.id} ${STATE_TEXT[s]} (instagram_post ${p.id})`)
  }
  const ageH = (now - new Date(v.created_at).getTime()) / 36e5
  if (ageH > MAX_VISUAL_AGE_HOURS) out.warnings.push(`visual ${v.id} is ${Math.round(ageH)} hours old (from ${v.created_at.slice(0, 10)})`)
  if (opts.allowOldOrReused) return { problems: out.problems, warnings: [] }
  return out
}

// The media type a post of this visual takes.
export function mediaTypeFor(v: VisualRow): 'story' | 'feed_image' | 'feed_carousel' {
  const rd = v.result_data ?? {}
  if (Array.isArray(rd.carousel_slides) && rd.carousel_slides.length > 1) return 'feed_carousel'
  const aspect = str(rd.aspect) ?? str((v.brief_data ?? {}).aspect)
  return aspect === 'story' ? 'story' : 'feed_image'
}

// One line per visual for the chat's system prompt.
export function visualLine(s: VisualSummary): string {
  const posts = s.posts.length ? s.posts.map(p => `${p.state} ${p.id}`).join(', ') : 'no post'
  const qa = s.qa_passed === null ? 'qa ?' : s.qa_passed ? 'qa passed' : 'qa FAILED'
  return `  ${s.visual_task_id} | ${s.created_at.slice(0, 16)} (${s.age_hours}h ago) | ${s.aspect ?? '?'} ${s.shot_type ?? ''}` +
    ` | product: ${s.product ?? 'none'}${s.moment ? ` | moment: ${s.moment}` : ''} | ${qa}, review ${s.review}` +
    ` | posts: ${posts} | image: ${s.image_url ?? 'none'}`
}

// One render, one post. Whether a completed IG visual may still parent a new
// instagram_post.
//
// Every instagram_post spends its visual, WHATEVER its status. The checks
// used to skip failed posts, but a post the owner cancels in chat ("Already
// published manually") or rejects is marked failed too. So the cancelled
// visual looked unused again and the mission re-posted the same image:
// visual cbfb53e2 (rendered 2026-11-23) went out as the story on 11-23, 11-25
// and 11-26.
//
// A visual also goes stale. Orphan recovery only offers today's renders, so
// anything older than MAX_VISUAL_AGE_HOURS is yesterday's image and must not
// become today's post.

export const MAX_VISUAL_AGE_HOURS = 24

export interface PriorPost { id: string; status: string; media_type: string | null }

/** Why this visual can't parent another instagram_post, or null when it can. */
export function visualReuseReason(
  priorPosts: PriorPost[],
  visualCreatedAt: string | null,
  now: Date = new Date(),
): string | null {
  const prior = priorPosts[0]
  if (prior) {
    const how = prior.status === 'failed' ? ' (cancelled or failed; the image was still used)' : ''
    return `already has an instagram_post (${prior.media_type ?? 'post'}, ${prior.id}${how})`
  }
  if (visualCreatedAt) {
    const ageH = (now.getTime() - new Date(visualCreatedAt).getTime()) / 3_600_000
    if (Number.isFinite(ageH) && ageH > MAX_VISUAL_AGE_HOURS) {
      return `was rendered ${Math.round(ageH)}h ago (${visualCreatedAt.slice(0, 10)}); a post uses a render from the last ${MAX_VISUAL_AGE_HOURS}h`
    }
  }
  return null
}

/**
 * How the mission's sub-task list shows a COMPLETED IG visual that has no
 * instagram_post yet. It used to show "(awaiting admin review)" whenever the
 * visual QA flagged the render, and the mission read that as "today's story is
 * posted and waiting in the review queue". On 2026-12-08..09 it wrote that
 * note every tick and queued nothing, for a visual rendered on 12-07 that was
 * never posted (and, past 24h, never could be). Stories stopped for days.
 */
export function unpostedVisualLabel(
  visualCreatedAt: string | null,
  reviewRequired: boolean,
  now: Date = new Date(),
): string {
  if (visualCreatedAt) {
    const ageH = (now.getTime() - new Date(visualCreatedAt).getTime()) / 3_600_000
    if (Number.isFinite(ageH) && ageH > MAX_VISUAL_AGE_HOURS) {
      return `EXPIRED — rendered ${visualCreatedAt.slice(0, 10)} and never posted. It is NOT a story or a post, counts toward no quota and can no longer be posted`
    }
  }
  return `RENDERED, NOT POSTED — this is only an image, not a story or a post. It counts toward no quota until you queue an instagram_post with parent_task_id set to it` +
    (reviewRequired ? ' (visual QA flagged it; prefer a fresh render)' : '')
}

/**
 * The progress notes the next step sees (the last 12). While today's story is
 * still due, only the worker's own guard notes (they start with "(") are
 * kept: the model's free-text notes are what told it, tick after tick, that a
 * story it never posted was done (2026-12-08..09).
 */
export function visibleProgressNotes(notes: string[], storyDue: boolean): string {
  const last = notes.slice(-12)
  if (!storyDue) return last.map(n => `- ${n}`).join('\n') || '(none yet)'
  const guards = last.filter(n => n.trim().startsWith('('))
  return [
    "(your earlier notes are hidden: today's story is still due. Work from the IG CADENCE counts and the sub-task list.)",
    ...guards.map(n => `- ${n}`),
  ].join('\n')
}

/**
 * Whether this step must act rather than note. True when today's story is
 * still due and nothing of the mission's is rendering: the step's job is then
 * to queue (the story visual, or the post for a finished one), never to wait.
 * gemini-2.5-flash, thinking off, makes ONE tool call per step, and from
 * 2026-12-03 it kept choosing note_progress ("I will queue today's story…")
 * over queue_subtask, so the story was planned on every tick and never queued.
 * On such a step the model is offered queue_subtask alone.
 */
export function mustQueueThisStep(storyDue: boolean, inflight: number): boolean {
  return storyDue && inflight === 0
}

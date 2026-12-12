// An instagram_post brief describes the POST, never the image (owner, 2026-12-12).
//
// The image is the parent visual's; organic-worker-instagram reads only the
// post fields (caption_he, hashtags, media_type, cta, product_reference,
// publish_strategy, the strategist loop fields). On 2026-12-05 the mission
// wrote a story post whose brief also carried shot_slots / scene_brief for a
// Kenya AA+ bag on a balcony, while its parent visual (6133fd01) was a Jungle
// Java bag on a breakfast table. The post itself was right (Jungle Java image,
// the caption written with it), but the stray fields made the post read as
// "the Kenya story", and on 2026-12-11 the admin chat followed them and posted
// that old Jungle Java image as today's Kenya story.
//
// So: strip the visual's fields from a post brief before it is inserted, and
// say so in the mission's notes, naming a product mismatch when there is one.

// Fields that belong to a visual_generation brief, never to a post.
export const VISUAL_ONLY_FIELDS = [
  'scene_brief', 'shot_type', 'shot_slots', 'planned_shot', 'render_mode', 'product_name', 'product_names',
  'aspect', 'destination', 'slides', 'use_reference', 'reference_image_url', 'art_direction',
] as const

export interface StripResult {
  brief: Record<string, unknown>
  removed: string[]
  note: string | null   // for the mission's progress notes; null when nothing was removed
}

function productOf(fields: Record<string, unknown>): string | null {
  const slots = (fields.shot_slots ?? {}) as Record<string, unknown>
  const names = Array.isArray(slots.product_names) ? (slots.product_names as unknown[]).filter(x => typeof x === 'string' && x.trim()) as string[] : []
  if (names.length) return names.join(' + ')
  for (const v of [slots.product_name, fields.product_name]) if (typeof v === 'string' && v.trim()) return v.trim()
  return null
}

// `parentVisualBrief`: the parent visual's brief_data (null if unknown).
export function stripVisualFields(brief: Record<string, unknown>, parentVisualBrief: Record<string, unknown> | null): StripResult {
  const out: Record<string, unknown> = { ...brief }
  const removed: string[] = []
  for (const k of VISUAL_ONLY_FIELDS) if (k in out) { removed.push(k); delete out[k] }
  if (!removed.length) return { brief: out, removed, note: null }
  const named = productOf(brief)
  const shown = parentVisualBrief ? productOf(parentVisualBrief) : null
  const mismatch = named && named !== shown
    ? ` They named "${named}", but the parent visual shows ${shown ? `"${shown}"` : 'no product'}: the post publishes the PARENT's image and caption, so check you parented the visual you meant.`
    : ''
  return {
    brief: out, removed,
    note: `(instagram_post: removed ${removed.join(', ')} from the post brief. A post brief holds only caption/hashtags/media_type; the image is the parent visual's.${mismatch})`,
  }
}

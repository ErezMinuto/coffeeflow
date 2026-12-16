// The format of an IG post (story vs feed) comes from what was RENDERED, not
// from what the model remembered to write.
//
// On 2026-12-14 the cadence mission queued "today's story" with no `aspect` on
// the visual and no `media_type` on the post. Each worker filled the gap with
// its own default: seo-worker-visual rendered a 9:16 story (`aspect ?? 'story'`),
// organic-worker-instagram published a feed post (`media_type ?? 'feed_image'`).
// The story went out as a feed post, the cadence counted 0 stories, and the
// mission stopped making stories.
//
// So: an IG visual must say its aspect, and a post's media_type is set from
// its parent visual.

export type PostMediaType = 'story' | 'feed_image' | 'feed_carousel'

export const IG_VISUAL_ASPECTS = ['story', 'feed_square', 'feed_portrait', 'reel_cover'] as const

function str(v: unknown): string | null {
  return typeof v === 'string' && v.trim() ? v.trim().toLowerCase() : null
}

// Why an IG visual brief (no slides) can't be queued, or null if it can.
export function igVisualAspectProblem(brief: Record<string, unknown>): string | null {
  const aspect = str(brief.aspect)
  if (aspect && (IG_VISUAL_ASPECTS as readonly string[]).includes(aspect)) return null
  return `(did NOT queue the IG visual — brief_data.aspect is ${aspect ? `"${aspect}", which is not an aspect` : 'missing'}. ` +
    `Set aspect:"story" for the story (9:16), aspect:"feed_square" for a feed post (1:1).)`
}

// The media type a post of this visual takes. Same rule as the admin chat's
// mediaTypeFor (handle-seo-chat/ig_visual_link.ts), plus the visual worker's
// default: a brief with no aspect renders as a story. null when nothing is
// known about the parent (lookup failed).
export function renderedMediaType(
  brief: Record<string, unknown> | null, result: Record<string, unknown> | null,
): PostMediaType | null {
  if (!brief && !result) return null
  const rd = result ?? {}
  const bd = brief ?? {}
  if (Array.isArray(rd.carousel_slides) && rd.carousel_slides.length > 1) return 'feed_carousel'
  if (Array.isArray(bd.slides) && bd.slides.length > 0) return 'feed_carousel'
  const aspect = str(rd.aspect) ?? str(bd.aspect) ?? 'story'
  return aspect === 'story' ? 'story' : 'feed_image'
}

// The post's media_type: the parent visual's format wins. A note says so when
// the model left it out or asked for something else.
export function resolvePostMediaType(
  asked: unknown, rendered: PostMediaType | null,
): { media_type: string | null; note: string | null } {
  const a = str(asked)
  if (!rendered) return { media_type: a, note: null }
  if (a === rendered) return { media_type: rendered, note: null }
  const what = rendered === 'story' ? 'a 9:16 story render' : rendered === 'feed_carousel' ? 'a carousel' : 'a feed render'
  return {
    media_type: rendered,
    note: a
      ? `(instagram_post: media_type "${a}" changed to "${rendered}" — its parent visual is ${what}, and the post takes the visual's format.)`
      : `(instagram_post: media_type was missing; set to "${rendered}" from its parent visual, ${what}.)`,
  }
}

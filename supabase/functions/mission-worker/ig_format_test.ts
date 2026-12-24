import { assert, assertEquals } from 'https://deno.land/std@0.224.0/assert/mod.ts'
import { igVisualAspectProblem, renderedMediaType, resolvePostMediaType } from './ig_format.ts'

Deno.test('2026-12-14 regression: a post with no media_type on a story render becomes a story', () => {
  // visual b85e8718: brief had no aspect, the worker rendered it as a story
  const rendered = renderedMediaType({ caption_he: 'x', shot_type: 'finished_drink', destination: 'ig_post' }, { aspect: 'story' })
  assertEquals(rendered, 'story')
  const r = resolvePostMediaType(undefined, rendered)
  assertEquals(r.media_type, 'story')
  assert(r.note!.includes('missing'), r.note!)
})

Deno.test('a brief with no aspect and no result yet counts as a story (the visual worker default)', () => {
  assertEquals(renderedMediaType({ destination: 'ig_post' }, null), 'story')
})

Deno.test('feed and carousel renders', () => {
  assertEquals(renderedMediaType({ aspect: 'feed_square' }, { aspect: 'feed_square' }), 'feed_image')
  assertEquals(renderedMediaType({ aspect: 'feed_portrait', slides: [{}, {}] }, null), 'feed_carousel')
  assertEquals(renderedMediaType({ aspect: 'feed_portrait' }, { carousel_slides: ['a', 'b'] }), 'feed_carousel')
  assertEquals(renderedMediaType(null, null), null)
})

Deno.test('the rendered format wins over a conflicting media_type', () => {
  const r = resolvePostMediaType('feed_image', 'story')
  assertEquals(r.media_type, 'story')
  assert(r.note!.includes('"feed_image" changed to "story"'), r.note!)
  assertEquals(resolvePostMediaType('story', 'feed_image').media_type, 'feed_image')
})

Deno.test('a matching media_type is kept without a note; unknown parent keeps what was asked', () => {
  assertEquals(resolvePostMediaType('Story', 'story'), { media_type: 'story', note: null })
  assertEquals(resolvePostMediaType('feed_image', null), { media_type: 'feed_image', note: null })
  assertEquals(resolvePostMediaType(undefined, null), { media_type: null, note: null })
})

Deno.test('an IG visual must name a real aspect', () => {
  assertEquals(igVisualAspectProblem({ aspect: 'story' }), null)
  assertEquals(igVisualAspectProblem({ aspect: 'Feed_Square' }), null)
  assert(igVisualAspectProblem({})!.includes('missing'))
  assert(igVisualAspectProblem({ aspect: 'blog_banner' })!.includes('"blog_banner"'))
})

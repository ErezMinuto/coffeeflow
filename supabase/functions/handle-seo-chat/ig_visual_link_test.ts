import { assert, assertEquals } from 'https://deno.land/std@0.224.0/assert/mod.ts'
import { checkVisualForPost, mediaTypeFor, postState, summarizeVisual, visualLine, type PostRow, type VisualRow } from './ig_visual_link.ts'

const NOW = Date.parse('2026-12-11T14:56:00Z')
const visual = (over: Partial<VisualRow> = {}, rd: Record<string, unknown> = {}): VisualRow => ({
  id: 'v-kenya', task_type: 'visual_generation', status: 'completed', created_at: '2026-12-10T22:33:00Z',
  brief_data: { aspect: 'story', destination: 'ig_post', caption_he: 'בוקר', shot_slots: { product_name: 'Kenya AA+', moment: 'balcony at sunrise' } },
  result_data: { image_url: 'https://x/kenya.jpg', qa_passed: false, review_required: true, aspect: 'story', shot_type: 'bag_hero', ...rd },
  ...over,
})
const post = (status: string, rd: Record<string, unknown> = {}): PostRow => ({ id: `p-${status}`, status, created_at: '2026-12-05T12:13:00Z', result_data: rd })

Deno.test('post state: only queued, in-inbox and published posts block', () => {
  assertEquals(postState(post('pending')), 'waiting')
  assertEquals(postState(post('in_progress')), 'waiting')
  assertEquals(postState(post('completed', { review_required: true })), 'in_inbox')
  assertEquals(postState(post('completed', { ig_media_id: '1' })), 'published')
  assertEquals(postState(post('completed', { published_via_ui_at: 'x' })), 'published')
  assertEquals(postState(post('completed', { review_required: false, rejected_via_ui_at: 'x' })), 'closed')
  assertEquals(postState(post('failed')), 'closed')
})

Deno.test('a fresh visual that failed QA can be posted', () => {
  assertEquals(checkVisualForPost(visual(), [], NOW), { problems: [], warnings: [] })
})

Deno.test('2026-12-11 regression: the 6-day-old Jungle Java visual is refused without confirmation', () => {
  const jungle = visual({ id: 'v-jungle', created_at: '2026-12-05T11:53:00Z' })
  const c = checkVisualForPost(jungle, [post('failed', { cancelled_via_chat_at: 'x' })], NOW)
  assertEquals(c.problems, [])
  assertEquals(c.warnings.length, 1)
  assert(c.warnings[0].includes('hours old'))
  assertEquals(checkVisualForPost(jungle, [], NOW, { allowOldOrReused: true }).warnings, [])
})

Deno.test('an already-posted visual needs confirmation; hard problems never pass', () => {
  assert(checkVisualForPost(visual(), [post('completed', { ig_media_id: '9' })], NOW).warnings[0].includes('already published'))
  assert(checkVisualForPost(visual(), [post('completed', { review_required: true })], NOW).warnings[0].includes('inbox'))
  assert(checkVisualForPost(null, [], NOW).problems.length === 1)
  for (const v of [visual({ status: 'failed' }), visual({ task_type: 'text_generation' }), visual({}, { image_url: null }), visual({}, { rejected_via_ui_at: 'x' })]) {
    assert(checkVisualForPost(v, [], NOW, { allowOldOrReused: true }).problems.length >= 1, JSON.stringify(v))
  }
})

Deno.test('media type follows the visual', () => {
  assertEquals(mediaTypeFor(visual()), 'story')
  assertEquals(mediaTypeFor(visual({ brief_data: {} }, { aspect: 'feed_square' })), 'feed_image')
  assertEquals(mediaTypeFor(visual({}, { carousel_slides: [{ image_url: 'a' }, { image_url: 'b' }] })), 'feed_carousel')
})

Deno.test('summary and context line name the product, moment and posts', () => {
  const s = summarizeVisual(visual(), [post('completed', { ig_media_id: '1' })], NOW)
  assertEquals(s.product, 'Kenya AA+')
  assertEquals(s.moment, 'balcony at sunrise')
  assertEquals(s.age_hours, 16)
  assertEquals(s.review, 'flagged')
  assertEquals(s.qa_passed, false)
  const line = visualLine(s)
  for (const x of ['v-kenya', 'Kenya AA+', 'balcony at sunrise', 'qa FAILED', 'published p-completed', 'https://x/kenya.jpg']) assert(line.includes(x), x)
  assert(visualLine(summarizeVisual(visual(), [], NOW)).includes('posts: no post'))
  assertEquals(summarizeVisual(visual({}, { review_required: false, accepted_via_ui_at: 'x' }), [], NOW).review, 'marked_checked')
  assertEquals(summarizeVisual(visual({ brief_data: { shot_slots: { product_names: ['A', 'B'] } } }), [], NOW).product, 'A + B')
})

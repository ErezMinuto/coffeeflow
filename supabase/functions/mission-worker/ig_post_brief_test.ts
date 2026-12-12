import { assert, assertEquals } from 'https://deno.land/std@0.224.0/assert/mod.ts'
import { stripVisualFields } from './ig_post_brief.ts'

const JUNGLE = { caption_he: 'שקית הקפה שלנו על שולחן הבוקר', shot_type: 'bag_hero', shot_slots: { product_name: 'Jungle Java', moment: 'breakfast table' } }

Deno.test('2026-12-05 regression: the Kenya fields are stripped from a post parented on Jungle Java, with a mismatch note', () => {
  const brief = {
    caption_he: 'x', media_type: 'story', hashtags: ['#a'],
    shot_type: 'bag_hero', destination: 'ig_post', scene_brief: 'balcony at sunrise',
    shot_slots: { product_name: 'Kenya AA+', moment: 'the bag on a balcony at sunrise' },
  }
  const r = stripVisualFields(brief, JUNGLE)
  assertEquals(r.brief, { caption_he: 'x', media_type: 'story', hashtags: ['#a'] })
  assertEquals(r.removed.sort(), ['destination', 'scene_brief', 'shot_slots', 'shot_type'])
  assert(r.note!.includes('"Kenya AA+"') && r.note!.includes('"Jungle Java"'), r.note!)
  assertEquals(brief.shot_type, 'bag_hero')   // input not mutated
})

Deno.test('a clean post brief is untouched and gets no note', () => {
  const brief = { caption_he: 'x', media_type: 'feed_image', hashtags: [], cta: 'c', product_reference: { name: 'n', permalink: 'p' }, publish_strategy: 'queue_for_review' }
  const r = stripVisualFields(brief, JUNGLE)
  assertEquals(r.brief, brief)
  assertEquals(r.removed, [])
  assertEquals(r.note, null)
})

Deno.test('stray fields that name the same product (or none) are stripped without a mismatch claim', () => {
  const same = stripVisualFields({ caption_he: 'x', shot_slots: { product_name: 'Jungle Java' } }, JUNGLE)
  assert(same.note && !same.note.includes('but the parent'))
  const none = stripVisualFields({ caption_he: 'x', aspect: 'story' }, JUNGLE)
  assertEquals(none.removed, ['aspect'])
  assert(none.note && !none.note.includes('but the parent'))
})

Deno.test('a named product with an unknown or product-free parent is reported', () => {
  assert(stripVisualFields({ product_name: 'Kenya AA+' }, null).note!.includes('shows no product'))
  assert(stripVisualFields({ shot_slots: { product_names: ['A', 'B'] } }, { shot_slots: { product_names: ['A'] } }).note!.includes('"A + B"'))
})

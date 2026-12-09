import { assertEquals, assertStringIncludes } from 'https://deno.land/std@0.168.0/testing/asserts.ts'
import { mustQueueThisStep, unpostedVisualLabel, visibleProgressNotes, visualReuseReason } from './visual_reuse.ts'

const now = new Date('2026-11-26T00:03:00Z')

Deno.test('fresh, unposted visual may be posted', () => {
  assertEquals(visualReuseReason([], '2026-11-25T23:50:00Z', now), null)
})

Deno.test('a visual with a live post is spent', () => {
  const r = visualReuseReason([{ id: 'p1', status: 'completed', media_type: 'story' }], '2026-11-25T23:50:00Z', now)
  assertStringIncludes(r ?? '', 'already has an instagram_post (story, p1)')
})

Deno.test('a post cancelled in chat (status failed) still spends the visual', () => {
  // The 2026-11-23..26 repeat: the cancelled post left the image looking unused.
  const r = visualReuseReason([{ id: 'p2', status: 'failed', media_type: 'story' }], '2026-11-25T23:50:00Z', now)
  assertStringIncludes(r ?? '', 'cancelled or failed')
})

Deno.test('a render older than 24h is stale even if never posted', () => {
  const r = visualReuseReason([], '2026-11-23T01:03:04Z', now)
  assertStringIncludes(r ?? '', 'rendered 71h ago')
})

Deno.test('unknown render time does not block', () => {
  assertEquals(visualReuseReason([], null, now), null)
})

Deno.test('an unposted render is never described as awaiting review', () => {
  const l = unpostedVisualLabel('2026-11-25T23:50:00Z', true, now)
  assertStringIncludes(l, 'RENDERED, NOT POSTED')
  assertStringIncludes(l, 'counts toward no quota')
  assertEquals(l.includes('awaiting admin review'), false)
})

Deno.test('an unposted render older than 24h is shown as expired', () => {
  // The 2026-12-08..09 stall: visual d7b5828c from 12-07 read as "today's story".
  const l = unpostedVisualLabel('2026-12-07T22:43:02Z', true, new Date('2026-12-09T05:03:00Z'))
  assertStringIncludes(l, 'EXPIRED — rendered 2026-12-07')
})

Deno.test('while the story is due, the model\'s own "story is done" notes are hidden', () => {
  const notes = [
    "Today's required daily Instagram story visual (d7b5828c) has rendered and is awaiting admin review. All cadence requirements are satisfied.",
    '(did NOT queue the story visual — its scene is 82% the same as the story scene of 2026-12-07.)',
  ]
  const out = visibleProgressNotes(notes, true)
  assertEquals(out.includes('d7b5828c'), false)
  assertStringIncludes(out, '(did NOT queue the story visual')
  assertStringIncludes(out, 'notes are hidden')
})

Deno.test('when no story is due, the last 12 notes show as before', () => {
  const notes = Array.from({ length: 15 }, (_, i) => `note ${i}`)
  const out = visibleProgressNotes(notes, false)
  assertEquals(out.split('\n').length, 12)
  assertStringIncludes(out, '- note 14')
  assertEquals(out.includes('note 2\n'), false)
  assertEquals(visibleProgressNotes([], false), '(none yet)')
})

Deno.test('a due story with nothing rendering must be queued, not noted', () => {
  assertEquals(mustQueueThisStep(true, 0), true)
  assertEquals(mustQueueThisStep(true, 1), false)   // its visual is rendering: waiting is right
  assertEquals(mustQueueThisStep(false, 0), false)  // story done: note/feed logic as before
})

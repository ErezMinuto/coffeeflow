import { assert, assertEquals } from 'https://deno.land/std@0.224.0/assert/mod.ts'
import { notesForToday, stampNote, storyAlertDue } from './story_daily.ts'

const NOW = new Date('2026-12-15T05:10:00Z')

Deno.test('notes are stamped once with the UTC minute', () => {
  const s = stampNote('waiting', NOW)
  assertEquals(s, '[2026-12-15 05:10Z] waiting')
  assertEquals(stampNote(s, new Date('2026-12-16T00:00:00Z')), s)
})

Deno.test('2026-12-15 regression: yesterday\'s "story posted" note is not shown today', () => {
  const notes = [
    "Today's story visual (b85e8718) was successfully posted (84c6b9f1).",          // unstamped, old
    stampNote("Today's story requirement is fully satisfied.", new Date('2026-12-14T23:50:00Z')),
    stampNote('Queued the story visual.', new Date('2026-12-15T00:03:00Z')),
  ]
  assertEquals(notesForToday(notes, NOW), ['[2026-12-15 00:03Z] Queued the story visual.'])
})

Deno.test('the missing-story alert fires once a day, from 14:00 UTC, only while the story is missing', () => {
  const afternoon = new Date('2026-12-15T14:00:00Z')
  assert(!storyAlertDue(1, NOW, undefined))                 // morning: too early
  assert(storyAlertDue(1, afternoon, undefined))
  assert(storyAlertDue(1, afternoon, '2026-12-14'))         // alerted yesterday, not today
  assert(!storyAlertDue(1, afternoon, '2026-12-15'))        // already alerted today
  assert(!storyAlertDue(0, afternoon, undefined))           // story queued: no alert
})

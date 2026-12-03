// deno test supabase/functions/organic-orchestrator/health_gate_test.ts

import { assertEquals } from 'https://deno.land/std@0.168.0/testing/asserts.ts'
import { healthBlockedIndexes, type GateTask } from './health_gate.ts'

const art = (title: string, extra: Record<string, unknown> = {}): GateTask =>
  ({ task_type: 'text_generation', brief_data: { title, keyword: title, key_points: [], ...extra } })

Deno.test('a health article and everything hanging off it are blocked; others are not', () => {
  const tasks: GateTask[] = [
    art('האם קפה בריא? כל מה שצריך לדעת'),                        // 0 blocked
    { task_type: 'visual_generation', parent_task_index: 0 },     // 1 its banner → blocked
    art('מדריך V60 מקצועי'),                                      // 2 fine
    { task_type: 'visual_generation', parent_task_index: 2 },     // 3 fine
    { task_type: 'instagram_post', depends_on_index: 1 },         // 4 hangs off the banner → blocked
  ]
  const b = healthBlockedIndexes(tasks)
  assertEquals([...b.keys()].sort(), [0, 1, 4])
  assertEquals(b.get(1)?.root, 0)
  assertEquals(b.get(4)?.root, 0)
})

Deno.test('a health key point blocks the article even with a neutral title', () => {
  const b = healthBlockedIndexes([art('קפה שחור: המדריך המלא', { key_points: ['איך מכינים', 'כמה קלוריות יש בכוס'] })])
  assertEquals(b.get(0)?.term, 'קלוריות')
})

Deno.test('only articles are screened (an IG caption is not a blog post)', () => {
  const b = healthBlockedIndexes([{ task_type: 'instagram_post', brief_data: { title: 'קפה ובריאות' } }])
  assertEquals(b.size, 0)
})

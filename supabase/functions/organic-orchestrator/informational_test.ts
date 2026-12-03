// deno test supabase/functions/organic-orchestrator/informational_test.ts

import { assertEquals } from 'https://deno.land/std@0.168.0/testing/asserts.ts'
import { informationalIndexes, type EmittedLike } from './informational.ts'

const rec = (extra: Partial<EmittedLike> = {}): EmittedLike =>
  ({ task_type: 'dynamic_experiment', brief_data: { approval_required: false }, ...extra })
const sorted = (s: Set<number>) => [...s].sort((a, b) => a - b)

Deno.test('records marked approval_required:false are closed; proposals and other tasks are not', () => {
  const tasks: EmittedLike[] = [
    rec(),                                                                        // 0 blog_paused-style record
    { task_type: 'dynamic_experiment', brief_data: { approval_required: true } },  // 1 real proposal
    { task_type: 'dynamic_experiment', brief_data: {} },                           // 2 flag missing → keep
    { task_type: 'text_generation', brief_data: { approval_required: false } },    // 3 not an experiment
  ]
  assertEquals(sorted(informationalIndexes(tasks)), [0])
})

Deno.test('a record an active task waits on stays pending', () => {
  const tasks: EmittedLike[] = [
    rec(),                                                // 0 brand-guard-blocked visual
    { task_type: 'instagram_post', parent_task_index: 0 }, // 1 still active, waits on 0
    rec(),                                                // 2
    { task_type: 'text_generation', depends_on_index: 2 }, // 3 still active, depends on 2
  ]
  assertEquals(sorted(informationalIndexes(tasks)), [])
})

Deno.test('a paused chain (all records) is closed together', () => {
  const tasks: EmittedLike[] = [
    rec(),                          // 0 paused blog post
    rec({ parent_task_index: 0 }),  // 1 its paused banner
    rec({ parent_task_index: 1 }),  // 2 its paused IG post
  ]
  assertEquals(sorted(informationalIndexes(tasks)), [0, 1, 2])
})

Deno.test('keeping one record pending keeps the records it waits on pending too', () => {
  const tasks: EmittedLike[] = [
    rec(),                                                                                       // 0
    { task_type: 'dynamic_experiment', brief_data: { approval_required: true }, parent_task_index: 0 }, // 1 proposal waits on 0
    rec(),                                                                                       // 2 unrelated
  ]
  assertEquals(sorted(informationalIndexes(tasks)), [2])
})

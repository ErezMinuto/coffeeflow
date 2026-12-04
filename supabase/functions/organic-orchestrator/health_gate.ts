// Planning gate for the owner's rule: no health content on the blog.
//
// A planned article (text_generation) whose keyword, title or key points are
// about health is not queued. Like the blog pause, everything hanging off it
// (its banner visual, any dependant) is held back too, so no banner is
// rendered for an article that will never be written.

import { firstHealthHit } from '../_shared/health_topics.ts'

export type GateTask = {
  task_type: string
  brief_data?: unknown
  parent_task_index?: number | null
  depends_on_index?: number | null
}

export type HealthBlock = { term: string; text: string; root: number }

export function healthBlockedIndexes(tasks: GateTask[]): Map<number, HealthBlock> {
  const out = new Map<number, HealthBlock>()
  tasks.forEach((t, i) => {
    if (t.task_type !== 'text_generation') return
    const b = (t.brief_data ?? {}) as Record<string, unknown>
    const points = Array.isArray(b.key_points) ? b.key_points : []
    const hit = firstHealthHit([b.title, b.keyword, b.topic, ...points])
    if (hit) out.set(i, { ...hit, root: i })
  })
  let grew = out.size > 0
  while (grew) {
    grew = false
    tasks.forEach((t, i) => {
      if (out.has(i)) return
      for (const ref of [t.parent_task_index, t.depends_on_index]) {
        if (typeof ref === 'number' && out.has(ref)) {
          out.set(i, { ...out.get(ref)!, root: out.get(ref)!.root })
          grew = true
          return
        }
      }
    })
  }
  return out
}

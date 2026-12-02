// Which emitted tasks are records to close at once rather than proposals to
// leave pending for the owner.
//
// A guard that refuses a task turns it into a dynamic_experiment. It marks the
// ones that need no decision with brief_data.approval_required === false
// (blog_paused, brand_guard_block, story_theme_block, a cannibalization
// conflict that was already re-picked). Those are closed straight away.
//
// One exception keeps today's behaviour: a record that another still-active
// task waits on (parent_task_index / depends_on_index) stays pending, because
// completing it could release that task without the output it waits for.
// "Still active" = not itself being closed: blog_paused pauses a whole chain,
// so a paused parent with only paused children is closed with them.

export type EmittedLike = {
  task_type: string
  brief_data?: unknown
  parent_task_index?: number | null
  depends_on_index?: number | null
}

export function informationalIndexes(tasks: EmittedLike[]): Set<number> {
  const out = new Set<number>()
  tasks.forEach((t, i) => {
    const brief = (t.brief_data ?? {}) as Record<string, unknown>
    if (t.task_type === 'dynamic_experiment' && brief.approval_required === false) out.add(i)
  })
  // Drop any record an active task depends on; repeat, since dropping one can
  // make its own parent "depended on by an active task".
  let changed = true
  while (changed) {
    changed = false
    tasks.forEach((t, i) => {
      if (out.has(i)) return
      for (const ref of [t.parent_task_index, t.depends_on_index]) {
        if (typeof ref === 'number' && out.has(ref)) { out.delete(ref); changed = true }
      }
    })
  }
  return out
}

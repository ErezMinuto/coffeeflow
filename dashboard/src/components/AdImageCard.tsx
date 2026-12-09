import { useEffect, useState } from 'react'
import { supabase } from '../lib/supabase'
import { Loader2, ExternalLink, AlertCircle } from 'lucide-react'

// The live card for a make_ad_image render in the brain chat.
//
// The brain only runs when the owner sends a message, so it can never come
// back by itself to say "the image is ready". This card does that instead: it
// watches the render (seo_tasks, visual_generation) and shows the finished
// image here, with buttons that fill the composer with the owner's answer.
// The rules mirror adImageUrlFrom in marketing-advisor/ad_image.ts, which is
// what draft_meta_campaign enforces on the server.

const POLL_MS = 20_000
// A render takes 3-5 minutes; past this something is stuck, so stop asking.
const GIVE_UP_MS = 30 * 60_000

type View =
  | { kind: 'rendering' }
  | { kind: 'ready'; url: string; qaPassed: boolean }
  | { kind: 'failed'; why: string }
  | { kind: 'stuck' }

interface TaskRow { status: string; error_msg: string | null; result_data: Record<string, unknown> | null; created_at: string }

export function viewFor(task: TaskRow | null, now = Date.now()): View {
  if (!task) return { kind: 'failed', why: 'המשימה לא נמצאה' }
  if (task.status === 'pending' || task.status === 'processing') {
    return now - new Date(task.created_at).getTime() > GIVE_UP_MS ? { kind: 'stuck' } : { kind: 'rendering' }
  }
  if (task.status !== 'completed') return { kind: 'failed', why: task.error_msg?.slice(0, 120) || `סטטוס ${task.status}` }
  const rd = task.result_data ?? {}
  const url = typeof rd.image_url === 'string' ? rd.image_url : ''
  if (rd.carousel || !/^https:\/\//.test(url)) return { kind: 'failed', why: 'הרינדור הסתיים בלי תמונה אחת' }
  return { kind: 'ready', url, qaPassed: rd.qa_passed === true }
}

const CARD = 'mt-2 block w-full max-w-[320px] rounded-lg border border-surface-200 bg-white p-2.5 text-[12.5px] text-surface-700 text-right'

export function AdImageCard({ taskId, onDraft }: { taskId: string; onDraft: (text: string) => void }) {
  const [view, setView] = useState<View>({ kind: 'rendering' })
  const [loadError, setLoadError] = useState(false)

  useEffect(() => {
    let alive = true
    let timer: ReturnType<typeof setTimeout> | undefined
    async function check() {
      const { data, error } = await supabase
        .from('seo_tasks')
        .select('status, error_msg, result_data, created_at')
        .eq('id', taskId)
        .maybeSingle()
      if (!alive) return
      if (error) {
        // A network blip: keep the last view and try again on the next tick.
        setLoadError(true)
        timer = setTimeout(check, POLL_MS)
        return
      }
      setLoadError(false)
      const next = viewFor((data ?? null) as TaskRow | null)
      setView(next)
      if (next.kind === 'rendering') timer = setTimeout(check, POLL_MS)
    }
    check()
    return () => { alive = false; if (timer) clearTimeout(timer) }
  }, [taskId])

  if (view.kind === 'rendering') {
    return (
      <div className={CARD} role="status">
        <span className="inline-flex items-center gap-1.5 font-medium">
          <Loader2 size={14} aria-hidden="true" className="animate-spin text-surface-500 shrink-0" />
          התמונה למודעה בהכנה · תופיע כאן כשתהיה מוכנה
        </span>
        <p className="mt-1 text-[12px] text-surface-500">
          {loadError ? 'אין חיבור כרגע, מנסה שוב…' : 'בדרך כלל 3-5 דקות. אין צורך לשאול, הכרטיס מתעדכן לבד.'}
        </p>
      </div>
    )
  }

  if (view.kind === 'stuck' || view.kind === 'failed') {
    return (
      <div className={CARD} role="status">
        <span className="inline-flex items-center gap-1.5 font-medium text-danger">
          <AlertCircle size={14} aria-hidden="true" className="shrink-0" />
          {view.kind === 'stuck' ? 'התמונה לא הגיעה אחרי 30 דקות' : 'התמונה לא נוצרה'}
        </span>
        {view.kind === 'failed' && <p dir="auto" className="mt-1 text-[12px] text-surface-500 break-words">{view.why}</p>}
        <button
          type="button"
          onClick={() => onDraft(`התמונה למודעה (visual_task_id ${taskId}) לא נוצרה. תכין תמונה חדשה.`)}
          className="btn-secondary mt-2 h-8 px-2.5 text-[12.5px]"
        >
          לבקש תמונה חדשה
        </button>
      </div>
    )
  }

  return (
    <div className={CARD}>
      <a href={view.url} target="_blank" rel="noopener noreferrer" className="block overflow-hidden rounded-md border border-surface-200">
        <img src={view.url} alt="התמונה שנוצרה למודעה" className="block w-full h-auto" loading="lazy" />
      </a>
      <div className="mt-2 flex items-center gap-1.5 font-medium">
        {view.qaPassed
          ? <span>התמונה מוכנה</span>
          : <span className="text-warn">מוכנה, אבל בקרת האיכות סימנה אותה. כדאי לבדוק מקרוב.</span>}
        <a href={view.url} target="_blank" rel="noopener noreferrer" aria-label="פתיחת התמונה בגודל מלא" className="ms-auto text-surface-400 [@media(hover:hover)]:hover:text-surface-700">
          <ExternalLink size={14} aria-hidden="true" />
        </a>
      </div>
      <div className="mt-2 flex flex-wrap gap-2">
        <button
          type="button"
          onClick={() => onDraft(`התמונה מאושרת (visual_task_id ${taskId}). אפשר להמשיך לטיוטת הקמפיין.`)}
          className="btn-primary h-8 px-2.5 text-[12.5px]"
        >
          מאשר את התמונה
        </button>
        <button
          type="button"
          onClick={() => onDraft(`התמונה (visual_task_id ${taskId}) לא מתאימה. תכין אחרת: `)}
          className="btn-secondary h-8 px-2.5 text-[12.5px]"
        >
          תמונה אחרת
        </button>
      </div>
    </div>
  )
}

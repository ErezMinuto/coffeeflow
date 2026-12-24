// Pages the strategist must leave alone (owner, 2026-12-24: "I don't want any
// recommendation on a page we already changed").
//
// A page is locked once any change to it was applied (or is approved and on its
// way), or once the owner rejected a proposal for it. The lock covers the whole
// page, not one field, and has no end date. Only the strategist's own ideas are
// blocked: a change the owner asks for in the admin chat does not pass here.
import { selectAll } from '../_shared/select_all.ts'
import { pageKey as targetKey } from '../_shared/site_release.ts'
import { pageKey as urlKey } from './seo_audit_analysis.ts'

const LOCKING = ['queued', 'applying', 'applied', 'undone', 'rejected']

export interface ChangedPages {
  /** 'post:<id>' or 'term:<id>' (a category). */
  targets: ReadonlySet<string>
  /** URL paths, as pageKey() in seo_audit_analysis.ts writes them. */
  urls: ReadonlySet<string>
}

// deno-lint-ignore no-explicit-any
type Db = { from(table: string): any }

/** Throws when the change log cannot be read: callers must then not recommend. */
export async function readChangedPages(supabase: Db): Promise<ChangedPages> {
  const rows = await selectAll<{ target_type: string; target_id: number; target_url: string | null }>(
    (from, to) => supabase.from('site_change_log').select('target_type, target_id, target_url').in('status', LOCKING).order('id').range(from, to),
    { label: 'changed pages' },
  )
  return {
    targets: new Set(rows.map((r) => targetKey(r.target_type, Number(r.target_id)))),
    urls: new Set(rows.filter((r) => r.target_url).map((r) => urlKey(r.target_url))),
  }
}

export const isChangedTarget = (c: ChangedPages, targetType: string, targetId: number): boolean => c.targets.has(targetKey(targetType, targetId))
export const isChangedUrl = (c: ChangedPages, url: string): boolean => c.urls.has(urlKey(url))

export const CHANGED_PAGE_RULE = 'this page was already changed (or the owner rejected a change to it): owner rule, no more recommendations for it. Do not retry and do not advise it in the brief; pick a page that was never changed'

/** minuto.co.il page addresses written inside a text. */
function urlsIn(text: string): string[] {
  return [...text.matchAll(/https?:\/\/(?:www\.)?minuto\.co\.il\/[^\s"'<>)\]]+/gi)].map((m) => m[0].replace(/[.,;:!?]+$/, ''))
}

const EDIT_ADVICE = /\b(refresh|rewrite|retitle|re-title|expand|update|optimi[sz]e|improve|lengthen|edit)\b[^.\n]{0,80}\b(page|post|guide|article|category|description|title|text|faq|snippet|meta)\b|(לרענן|רענון|לעדכן|עדכון|לשכתב|שכתוב|להרחיב|הרחבת|לשפר|שיפור)[^.\n]{0,60}(דף|עמוד|מאמר|מדריך|פוסט|קטגוריה|קטגוריית|תיאור|כותרת|טקסט)/i

interface Rec { title?: string; rationale?: string; action_type?: string; page_url?: unknown }

/**
 * Problems with free-text advice (action_type none) about editing a page
 * ([] = fine). It must name the page in page_url, so the lock can be checked.
 */
export function editAdviceProblems(recs: readonly Rec[], changed: ChangedPages): string[] {
  const out: string[] = []
  for (const [i, r] of recs.entries()) {
    if ((r.action_type ?? 'none') !== 'none') continue
    const at = `recommendations[${i}] "${r.title ?? ''}"`
    const text = `${r.title ?? ''}\n${r.rationale ?? ''}`
    const page = typeof r.page_url === 'string' ? r.page_url.trim() : ''
    const urls = [...(page ? [page] : []), ...urlsIn(text)]
    if (urls.some((u) => isChangedUrl(changed, u))) out.push(`${at}: ${CHANGED_PAGE_RULE}. Remove this recommendation`)
    else if (!page && EDIT_ADVICE.test(text)) out.push(`${at}: advice to edit an existing page must give its full address in page_url (a page that was already changed is refused)`)
  }
  return out
}

export const NO_CHANGE_FIX = 'No change suggested: this page was already changed, so it is only being measured.'

/**
 * Audit findings report what the data shows, and some signals must be answered
 * even on a locked page. So the finding stays, but changed pages leave its page
 * list, and a finding only about changed pages loses its suggested fix.
 */
export function withoutChangedPages<T extends { pages: string[]; fix: string }>(findings: readonly T[], changed: ChangedPages): T[] {
  return findings.map((f) => {
    const open = f.pages.filter((p) => !isChangedUrl(changed, p))
    const fixNamesChanged = urlsIn(f.fix).some((u) => isChangedUrl(changed, u))
    if (open.length === f.pages.length && !fixNamesChanged) return f
    return { ...f, pages: open, fix: !open.length || fixNamesChanged ? NO_CHANGE_FIX : f.fix }
  })
}

/**
 * Resend Audience push for the public form flow (newsletter + callback).
 *
 * Kept apart from index.ts (which throws at import time without its env
 * secrets) so it can be unit-tested with a fake fetch.
 *
 * Why the PATCH: a person who clicked the unsubscribe link has
 * `unsubscribed: true` on their Resend contact (generate-campaign's
 * handleUnsubscribe). If they later sign up on the form again, the audience
 * POST answers 422 "already exists" and does NOT clear that flag, so Resend
 * keeps them unsubscribed and the next sync-resend-contacts run flips
 * marketing_contacts.opted_in back to false — their re-subscribe is lost.
 * Submitting the form is explicit consent, so on "already exists" we PATCH
 * the contact back to `unsubscribed: false`.
 *
 * Resend's contact update endpoint is TOP-LEVEL `/contacts/{email}`; the
 * audience-nested `/audiences/{aid}/contacts/{email}` path returns 404 even
 * for contacts that exist (see unsubscribeInResend in generate-campaign).
 *
 * Only the form flow calls this. Do not reuse it from sync or import paths:
 * those have no fresh consent and must never re-subscribe anyone.
 */

export interface PushOptions {
  apiKey: string
  audienceId: string
  fetchFn?: typeof fetch
  /** Wait before the one PATCH retry. Tests pass 0. */
  retryDelayMs?: number
}

export interface PushResult {
  ok: boolean
  /** true when an existing contact was PATCHed back to unsubscribed:false */
  resubscribed?: boolean
  /** Which request failed: the audience POST, or the re-subscribe PATCH. */
  step?: 'post' | 'patch'
  /** PATCH attempts made (1, or 2 after a retry). */
  patchAttempts?: number
  error?: string
}

/** Worth one more try: rate limit, Resend server error, or a network error. */
const isTransient = (status: number) => status === 429 || status >= 500

const DUPLICATE_RE = /already.*exist|duplicate/i

export async function pushToResendAudience(
  email: string,
  name: string | undefined,
  opts: PushOptions,
): Promise<PushResult> {
  // Best-effort: a network error must not fail the whole form submission.
  try {
    return await push(email, name, opts)
  } catch (e) {
    return { ok: false, step: 'post', error: `Resend audience POST failed: ${(e as Error)?.message ?? e}` }
  }
}

async function push(email: string, name: string | undefined, opts: PushOptions): Promise<PushResult> {
  if (!opts.apiKey) return { ok: false, error: 'RESEND_API_KEY not configured' }
  const fetchFn = opts.fetchFn ?? fetch
  const headers = {
    Authorization: `Bearer ${opts.apiKey}`,
    'Content-Type': 'application/json',
  }
  const nameParts = (name ?? '').trim().split(/\s+/).filter(Boolean)

  const res = await fetchFn(`https://api.resend.com/audiences/${opts.audienceId}/contacts`, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      email,
      first_name: nameParts[0] ?? '',
      last_name: nameParts.slice(1).join(' '),
      unsubscribed: false,
    }),
  })
  if (res.ok) return { ok: true }
  const text = await res.text().catch(() => '')
  if (!(res.status === 422 && DUPLICATE_RE.test(text))) {
    return { ok: false, step: 'post', error: `Resend audience POST ${res.status}: ${text.slice(0, 200)}` }
  }

  // Existing contact: the POST did not touch its unsubscribed flag. Clear it.
  // If this fails, Resend keeps the contact unsubscribed and the next
  // sync-resend-contacts opts them out again, so a transient failure gets one
  // retry and a final failure is reported with step 'patch' for the caller to log.
  let lastError = ''
  for (let attempt = 1; attempt <= 2; attempt++) {
    if (attempt === 2) await new Promise(r => setTimeout(r, opts.retryDelayMs ?? 1000))
    let status = 0
    try {
      const patch = await fetchFn(
        `https://api.resend.com/contacts/${encodeURIComponent(email)}`,
        { method: 'PATCH', headers, body: JSON.stringify({ unsubscribed: false }) },
      )
      if (patch.ok) return { ok: true, resubscribed: true, patchAttempts: attempt }
      status = patch.status
      const ptext = await patch.text().catch(() => '')
      lastError = `Resend contact PATCH ${patch.status}: ${ptext.slice(0, 200)}`
    } catch (e) {
      lastError = `Resend contact PATCH failed: ${(e as Error)?.message ?? e}`
    }
    if (status && !isTransient(status)) return { ok: false, step: 'patch', patchAttempts: attempt, error: lastError }
  }
  return { ok: false, step: 'patch', patchAttempts: 2, error: lastError }
}

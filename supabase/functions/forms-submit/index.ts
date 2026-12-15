/**
 * CoffeeFlow — Public form submission endpoint
 *
 * Replaces the Flashy form action URL on minuto.co.il. Four form types
 * supported, controlled by `body.type`:
 *
 *   newsletter — single-email subscription:
 *      • adds to marketing_contacts (opted_in=true, source='newsletter_form')
 *      • sends a light welcome email
 *
 *   contact — customer-service inquiry (name + email + phone + message):
 *      • forwards the message to info@minuto.co.il
 *      • sends an acknowledgment email to the customer
 *      • does NOT add to marketing_contacts (consent text is contact-only)
 *
 *   callback — "we'll call you back" inquiry (name + email + phone + message):
 *      • forwards the message to info@minuto.co.il
 *      • sends an acknowledgment email to the customer
 *      • adds to marketing_contacts (consent text covers marketing)
 *      • sends a light welcome email
 *
 *   cancel_order — order cancellation request (name + email + phone +
 *                  order_id + message):
 *      • forwards to info@minuto.co.il with order_id in the subject so
 *        customer service can triage cancellations from the inbox
 *      • sends an acknowledgment email to the customer
 *      • does NOT add to marketing_contacts (the legal disclaimer on the
 *        form says "info used solely for handling the cancellation request")
 *      • does NOT send a welcome email (same reason)
 *
 * Every submission is logged to form_submissions for audit. The handler
 * is permissive on input validation (required fields per type) and
 * tolerant of network blips (best-effort sends, log failures, never
 * block the customer's UI on a slow downstream).
 *
 * Public endpoint: no auth required. Deploy with --no-verify-jwt.
 *
 * Anti-spam: lightweight honeypot field (`website` — bots fill it,
 * humans don't) + basic email format validation. Heavier rate limiting
 * deferred to a follow-up if abuse is observed.
 */

import { serve } from 'https://deno.land/std@0.168.0/http/server.ts'
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2.116.0'
import { pushToResendAudience } from './resend_audience.ts'
import { createLogger } from '../_shared/logger.ts'

const SUPA_URL  = Deno.env.get('SUPABASE_URL')!
const SUPA_KEY  = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!
const RESEND_KEY = Deno.env.get('RESEND_API_KEY') ?? ''
const SENDER_EMAIL = Deno.env.get('SENDER_EMAIL') ?? 'info@minuto.co.il'
const INBOX_EMAIL = Deno.env.get('FORMS_INBOX_EMAIL') ?? 'info@minuto.co.il'
const DEFAULT_LOGO_URL = Deno.env.get('MINUTO_LOGO_URL') ?? 'https://www.minuto.co.il/content/uploads/2025/03/Frame-14.png'
// Resend Audience id used by generate-campaign for bulk sends. New form
// signups need to land here too, otherwise they'd be in marketing_contacts
// (Supabase) but invisible to the bulk-send pipeline that reads from the
// Resend Audience until someone runs sync-resend-contacts.
//
// No hardcoded fallback — fail loudly if the secret is missing instead of
// silently writing to whatever audience id was previously baked in. Easier
// to spot misconfigurations and prevents fork/prod cross-contamination.
const RESEND_AUDIENCE_ID = Deno.env.get('RESEND_AUDIENCE_ID')
if (!RESEND_AUDIENCE_ID) throw new Error('RESEND_AUDIENCE_ID secret is required')

const CORS = {
  'Access-Control-Allow-Origin':  '*',  // public form endpoint, intentionally open
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
}

// Legacy Clerk user_id pinned to ownership of marketing_contacts rows.
// Already a Supabase secret (verified via secrets list); previously this
// file hardcoded it as a copy. Now reads from the same source as every
// other function so a single edit propagates everywhere.
const COFFEEFLOW_USER_ID = Deno.env.get('COFFEEFLOW_USER_ID')
if (!COFFEEFLOW_USER_ID) throw new Error('COFFEEFLOW_USER_ID secret is required')

type FormType = 'newsletter' | 'contact' | 'callback' | 'cancel_order'

interface SubmitPayload {
  type: FormType
  email: string
  name?: string
  phone?: string
  message?: string
  // Order number for cancel_order submissions — required for that type,
  // ignored for the others.
  order_id?: string
  consent: boolean
  // Honeypot — must be empty/absent. Bots auto-fill all input fields.
  website?: string
}

// ── Validation ──────────────────────────────────────────────────────────────

function isValidEmail(s: string): boolean {
  // Permissive RFC-ish check; we don't want to reject edge cases that
  // major email providers accept. Stricter validation happens at Resend.
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(s.trim())
}

function validatePayload(p: any): { ok: true; payload: SubmitPayload } | { ok: false; error: string } {
  if (!p || typeof p !== 'object') return { ok: false, error: 'Body must be JSON object' }
  const type = String(p.type ?? '').toLowerCase()
  if (!['newsletter', 'contact', 'callback', 'cancel_order'].includes(type)) {
    return { ok: false, error: `type must be one of: newsletter, contact, callback, cancel_order (got "${type}")` }
  }
  const email = String(p.email ?? '').trim().toLowerCase()
  if (!isValidEmail(email)) return { ok: false, error: 'Invalid email format' }

  // Honeypot: bots fill everything, including hidden fields
  if (p.website && String(p.website).trim().length > 0) {
    return { ok: false, error: 'Spam detected (honeypot triggered)' }
  }

  if (p.consent !== true) return { ok: false, error: 'Consent checkbox must be checked' }

  // Per-type field requirements
  if (type === 'contact' || type === 'callback' || type === 'cancel_order') {
    if (!p.name || String(p.name).trim().length === 0) {
      return { ok: false, error: `name required for ${type}` }
    }
    if (!p.message || String(p.message).trim().length === 0) {
      return { ok: false, error: `message required for ${type}` }
    }
    // phone is encouraged but not required (some forms make it optional)
  }
  if (type === 'cancel_order') {
    if (!p.order_id || String(p.order_id).trim().length === 0) {
      return { ok: false, error: 'order_id required for cancel_order' }
    }
  }

  return {
    ok: true,
    payload: {
      type: type as FormType,
      email,
      name: p.name ? String(p.name).trim() : undefined,
      phone: p.phone ? String(p.phone).trim() : undefined,
      message: p.message ? String(p.message).trim() : undefined,
      order_id: p.order_id ? String(p.order_id).trim() : undefined,
      consent: true,
    }
  }
}

// ── Email rendering ─────────────────────────────────────────────────────────

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

// Clean house design (approved 2026-10-25, same as the automation and
// campaign emails): white 560px card on #F7F7F7, logo over a hairline,
// right-aligned #3C4A2C headline, quiet centered footer. No gradients/emoji.
const EMAIL_FONT = "'Heebo', Arial, Helvetica, sans-serif"

function brandEmailHtml(title: string, logoUrl: string, headline: string, contentRows: string, footerNote: string): string {
  return `<!DOCTYPE html>
<html lang="he" dir="rtl">
<head>
<meta charset="UTF-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light only"><meta name="supported-color-schemes" content="light">
<title>${title}</title>
<link href="https://fonts.googleapis.com/css2?family=Heebo:wght@400;700&display=swap" rel="stylesheet">
</head>
<body style="margin:0; padding:0; background:#F7F7F7; font-family:${EMAIL_FONT}; color:#333333;">
<table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" style="background:#F7F7F7;">
<tr><td align="center" style="padding:32px 12px;">
  <table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" style="max-width:560px; background:#FFFFFF;">
    <tr><td align="center" style="padding:28px 32px 22px; border-bottom:1px solid #E6E6E6;">
      <a href="https://www.minuto.co.il"><img src="${escapeHtml(logoUrl)}" alt="Minuto Café Roastery" width="132" style="display:block; width:132px; max-width:132px; height:auto; border:0;"></a>
    </td></tr>
    <tr><td style="padding:36px 40px 36px; text-align:right;">
      <h1 style="margin:0 0 20px; font-family:${EMAIL_FONT}; font-size:26px; line-height:1.3; font-weight:700; color:#3C4A2C; text-align:right;">${headline}</h1>
${contentRows}
      <p style="margin:28px 0 0; font-size:16px; line-height:1.75; color:#333333;">שיהיה בכיף,<br>מינוטו קפה</p>
    </td></tr>
  </table>
  <table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" style="max-width:560px;">
    <tr><td align="center" style="padding:24px 32px ${footerNote ? '8px' : '24px'}; font-family:${EMAIL_FONT}; font-size:13px; line-height:1.8; color:#555555;">
      מינוטו קפה בע״מ · בית קלייה ספשלטי · אחד העם 22, רחובות<br>
      <a href="tel:+972544490486" style="color:#555555;">054-4490486</a> · <a href="mailto:info@minuto.co.il" style="color:#555555;">info@minuto.co.il</a> · <a href="https://www.minuto.co.il" style="color:#555555;">minuto.co.il</a> · <a href="https://www.instagram.com/minuto_coffee/" style="color:#555555;">Instagram</a>
    </td></tr>${footerNote ? `
    <tr><td align="center" style="padding:4px 32px 24px; font-family:${EMAIL_FONT}; font-size:12px; line-height:1.8; color:#666666;">
      ${footerNote}
    </td></tr>` : ''}
  </table>
</td></tr>
</table>
</body>
</html>`
}

const EMAIL_P = 'margin:0 0 16px; font-size:16px; line-height:1.75; color:#333333;'

/**
 * Light welcome email used for newsletter + callback signups. Different
 * from the first-purchase welcome — no coupon (we save that for actual
 * buyers), shorter copy, just sets expectations for what the subscriber
 * will get.
 */
function renderWelcomeEmail(firstName: string, logoUrl: string): { subject: string; html: string } {
  const greeting = firstName.trim() ? `היי ${escapeHtml(firstName.trim())},` : 'היי,'
  const subject = 'תודה שנרשמת לעדכונים של מינוטו'
  const html = brandEmailHtml('תודה ממינוטו', logoUrl, 'תודה שנרשמת', `
      <p style="${EMAIL_P}">${greeting}</p>
      <p style="${EMAIL_P}">תודה שהצטרפת לרשימת התפוצה שלנו. כל כמה שבועות נשלח עדכונים על פולים חדשים מבית הקלייה, מאמרים על קפה ספשלטי, וטיפים להכנת קפה ביתי.</p>
      <p style="margin:0; font-size:16px; line-height:1.75; color:#333333;">בלי ספאם, רק תוכן שיעניין אותך.</p>`, '')
  return { subject, html }
}

/**
 * Acknowledgment email for contact / callback / cancel_order submissions.
 * Tells the customer we received their message and someone will reply.
 * Echoes the message back so they have a record. The variant string
 * controls subject + intro copy.
 */
function renderAckEmail(
  firstName: string,
  message: string,
  variant: 'contact' | 'callback' | 'cancel_order',
  logoUrl: string,
  orderId?: string,
): { subject: string; html: string } {
  const greeting = firstName.trim() ? `היי ${escapeHtml(firstName.trim())},` : 'היי,'
  const subject =
    variant === 'callback'   ? 'קיבלנו את פנייתך, נחזור אליך בהקדם' :
    variant === 'cancel_order' ? `קיבלנו את בקשת הביטול${orderId ? ` להזמנה #${escapeHtml(orderId)}` : ''}` :
                                 'קיבלנו את הודעתך, נענה בקרוב'
  const introLine =
    variant === 'callback'   ? 'תודה על פנייתך. קיבלנו את הפרטים שלך, וניצור איתך קשר בהקדם האפשרי.' :
    variant === 'cancel_order' ? `תודה שפנית אלינו. קיבלנו את בקשת הביטול${orderId ? ` להזמנה <strong>#${escapeHtml(orderId)}</strong>` : ''}, וצוות שירות הלקוחות שלנו יטפל בפנייתך בהקדם האפשרי בתוך מסגרת הזמן הקבועה בחוק.` :
                                 'תודה שכתבת אלינו. קיבלנו את הודעתך, ונענה אישית בקרוב.'
  const html = brandEmailHtml('קיבלנו את פנייתך', logoUrl, escapeHtml(subject), `
      <p style="${EMAIL_P}">${greeting}</p>
      <p style="margin:0 0 24px; font-size:16px; line-height:1.75; color:#333333;">${introLine}</p>
      <table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" style="border-top:1px solid #E6E6E6; border-bottom:1px solid #E6E6E6;">
        <tr><td style="padding:16px 0; text-align:right; font-family:${EMAIL_FONT}; font-size:14px; line-height:1.75; color:#555555;">
          <strong style="color:#3C4A2C; display:block; margin-bottom:6px;">ההודעה שקיבלנו:</strong>
          <div style="white-space:pre-wrap;">${escapeHtml(message)}</div>
        </td></tr>
      </table>`, '')
  return { subject, html }
}

/**
 * Forward email sent to info@minuto.co.il — plain, business-style, easy
 * to scan in inbox. Includes all submitted fields + the form type so
 * the team can route the response.
 */
function renderForwardEmail(payload: SubmitPayload): { subject: string; html: string } {
  const labelByType: Record<FormType, string> = {
    newsletter: 'הרשמה לניוזלטר',
    contact: 'פנייה דרך טופס "צור קשר"',
    callback: 'בקשה לחזרה ("חזור אליי")',
    cancel_order: 'בקשת ביטול עסקה',
  }
  // Cancel-order forwards put the order number in the subject so the
  // customer-service inbox can sort/search by it without opening the mail.
  const subject = payload.type === 'cancel_order' && payload.order_id
    ? `[${labelByType[payload.type]} #${payload.order_id}] ${payload.name ?? payload.email}`
    : `[${labelByType[payload.type]}] ${payload.name ?? payload.email}`
  const messageLabel = payload.type === 'cancel_order' ? 'סיבת ביטול' : 'הודעה'
  const lines = [
    `<strong>סוג טופס:</strong> ${escapeHtml(labelByType[payload.type])}`,
    payload.name ? `<strong>שם:</strong> ${escapeHtml(payload.name)}` : null,
    `<strong>אימייל:</strong> <a href="mailto:${escapeHtml(payload.email)}">${escapeHtml(payload.email)}</a>`,
    payload.phone ? `<strong>טלפון:</strong> <a href="tel:${escapeHtml(payload.phone)}">${escapeHtml(payload.phone)}</a>` : null,
    payload.order_id ? `<strong>מספר הזמנה:</strong> #${escapeHtml(payload.order_id)}` : null,
    payload.message ? `<strong>${messageLabel}:</strong><br><div style="white-space: pre-wrap; background: #f6f3ee; padding: 12px; border-right: 3px solid #6A7D45;">${escapeHtml(payload.message)}</div>` : null,
  ].filter(Boolean)
  const html = `<!DOCTYPE html><html dir="rtl" lang="he"><body style="font-family: Arial, sans-serif; padding: 20px; line-height: 1.6;">
  <h2 style="color: #3D4A2E;">${escapeHtml(labelByType[payload.type])}</h2>
  ${lines.map(l => `<p>${l}</p>`).join('\n')}
  <hr style="margin: 24px 0; border: none; border-top: 1px solid #ddd;" />
  <p style="font-size: 12px; color: #888;">מקור: minuto.co.il · התקבל: ${new Date().toISOString()}</p>
</body></html>`
  return { subject, html }
}

// ── Email send helper ───────────────────────────────────────────────────────

async function sendEmail(
  to: string, subject: string, html: string, replyTo?: string
): Promise<{ ok: true; id: string } | { ok: false; error: string }> {
  if (!RESEND_KEY) return { ok: false, error: 'RESEND_API_KEY not configured' }
  const body: Record<string, any> = {
    from: `Minuto <${SENDER_EMAIL}>`,
    to: [to],
    subject,
    html,
  }
  if (replyTo) body.reply_to = replyTo
  const res = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${RESEND_KEY}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(body),
  })
  if (!res.ok) {
    const t = await res.text()
    return { ok: false, error: `Resend ${res.status}: ${t.slice(0, 300)}` }
  }
  const data = await res.json()
  return { ok: true, id: data?.id ?? '' }
}

// ── Per-type processors ─────────────────────────────────────────────────────

async function addToMarketingContacts(
  supabase: any, email: string, name: string | undefined, phone: string | undefined, source: string
): Promise<void> {
  // Verified by query: the actual unique constraint on marketing_contacts
  // is just `UNIQUE (email)`, not `(user_id, email)`. The dashboard's
  // context.tsx has a comment claiming the latter — that comment is
  // stale. Using onConflict:'email' to match the real constraint.
  //
  // user_id is still set to the legacy Clerk pin so existing tooling
  // (generate-campaign etc) that may filter by user_id continues to
  // see these rows.
  const payload: Record<string, any> = {
    user_id: COFFEEFLOW_USER_ID,
    email,
    source,
    opted_in: true,
    updated_at: new Date().toISOString(),
  }
  if (name) payload.name = name
  if (phone) payload.phone = phone
  const { error } = await supabase
    .from('marketing_contacts')
    .upsert(payload, { onConflict: 'email' })
  if (error) {
    console.warn(`[forms-submit] marketing_contacts upsert failed for ${email}: ${error.message}`)
    throw error
  }
}

// ── HTTP entry point ────────────────────────────────────────────────────────

serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: CORS })

  if (req.method !== 'POST') {
    return new Response(JSON.stringify({ error: 'POST only' }), {
      status: 405, headers: { ...CORS, 'Content-Type': 'application/json' }
    })
  }

  let raw: any
  try {
    raw = await req.json()
  } catch {
    return new Response(JSON.stringify({ error: 'Body must be valid JSON' }), {
      status: 400, headers: { ...CORS, 'Content-Type': 'application/json' }
    })
  }

  const validation = validatePayload(raw)
  if (!validation.ok) {
    return new Response(JSON.stringify({ error: validation.error }), {
      status: 400, headers: { ...CORS, 'Content-Type': 'application/json' }
    })
  }

  const payload = validation.payload
  const supabase = createClient(SUPA_URL, SUPA_KEY)

  // Best-effort capture of IP + UA for spam triage. Cloudflare/Supabase
  // typically forward the real client IP via x-forwarded-for / cf-
  // connecting-ip — try those before falling back.
  const ip =
    req.headers.get('cf-connecting-ip') ??
    (req.headers.get('x-forwarded-for') ?? '').split(',')[0].trim() ??
    null
  const ua = req.headers.get('user-agent') ?? null

  // Insert audit log first — even if downstream sends fail, we have a
  // record of the submission. Status fields get updated as we progress.
  const { data: logRow, error: logErr } = await supabase
    .from('form_submissions')
    .insert({
      form_type: payload.type,
      email: payload.email,
      name: payload.name ?? null,
      phone: payload.phone ?? null,
      message: payload.message ?? null,
      order_id: payload.order_id ?? null,
      consent_given: payload.consent,
      ip_address: ip,
      user_agent: ua,
      status: 'received',
    })
    .select('id')
    .single()

  if (logErr || !logRow) {
    console.error(`[forms-submit] audit log insert failed: ${logErr?.message}`)
    // Continue anyway — better to deliver the message than lose the customer.
  }

  const logId = logRow?.id

  // system_logs run for this submission. Mailing-list failures are logged as
  // errors here so `./scripts/logs.sh errors` shows them; a console line alone
  // ages out and nobody reads it.
  const log = createLogger('forms-submit')
  // Mailing-list problems, stored in form_submissions.error_msg too.
  const listErrors: string[] = []

  const result = {
    ok: true,
    type: payload.type,
    forward_sent: false,
    ack_sent: false,
    welcome_sent: false,
    added_to_list: false,
    resend_synced: false,
    run_id: log.runId,
  }

  try {
    // 1. Forward to inbox (contact + callback + cancel_order)
    if (payload.type === 'contact' || payload.type === 'callback' || payload.type === 'cancel_order') {
      const fwd = renderForwardEmail(payload)
      const r = await sendEmail(INBOX_EMAIL, fwd.subject, fwd.html, payload.email)
      if (r.ok) result.forward_sent = true
      else console.warn(`[forms-submit] forward send failed: ${r.error}`)
    }

    // 2. Acknowledgment to customer (contact + callback + cancel_order)
    if (payload.type === 'contact' || payload.type === 'callback' || payload.type === 'cancel_order') {
      const ack = renderAckEmail(
        payload.name ?? '',
        payload.message ?? '',
        payload.type,
        DEFAULT_LOGO_URL,
        payload.order_id,
      )
      const r = await sendEmail(payload.email, ack.subject, ack.html)
      if (r.ok) result.ack_sent = true
      else console.warn(`[forms-submit] ack send failed: ${r.error}`)
    }

    // 3. Add to marketing list (newsletter + callback)
    //    Two writes, both idempotent on email:
    //      a) Supabase marketing_contacts — our source of truth, used
    //         for owner-facing dashboards and audience filtering.
    //      b) Resend Audience — what generate-campaign actually sends to
    //         when running bulk campaigns. Without this step, new
    //         subscribers would sit in our DB but be invisible to the
    //         bulk-send pipeline until a manual reconcile.
    //    Both writes are best-effort independent; one failing doesn't
    //    block the other.
    if (payload.type === 'newsletter' || payload.type === 'callback') {
      try {
        await addToMarketingContacts(
          supabase,
          payload.email,
          payload.name,
          payload.phone,
          `${payload.type}_form`,
        )
        result.added_to_list = true
      } catch (e: any) {
        listErrors.push(`marketing_contacts: ${e.message}`)
        log.error('list.add_failed', `marketing_contacts upsert failed for ${payload.email}`, {
          email: payload.email, form_type: payload.type, form_submission_id: logId ?? null,
        }, e)
      }
      // Failure is non-fatal: marketing_contacts is the source of truth and
      // a later sync-resend-contacts run reconciles. An existing contact is
      // PATCHed back to unsubscribed:false — the form is explicit consent
      // (see resend_audience.ts).
      const r = await pushToResendAudience(payload.email, payload.name, {
        apiKey: RESEND_KEY,
        audienceId: RESEND_AUDIENCE_ID,
      })
      if (r.ok) {
        result.resend_synced = true
        if (r.resubscribed) log.info('resend.resubscribed', `re-subscribed existing Resend contact ${payload.email}`, {
          email: payload.email, patch_attempts: r.patchAttempts ?? 1,
        })
      } else {
        // A failed PATCH leaves the contact unsubscribed in Resend, so the next
        // sync-resend-contacts opts them out again. A failed POST leaves a new
        // contact out of Resend, and the sync deletes contacts Resend lacks.
        // Either way the sign-up is lost unless someone fixes it in Resend.
        const event = r.step === 'patch' ? 'resend.resubscribe_failed' : 'resend.push_failed'
        listErrors.push(`resend ${r.step ?? 'post'}: ${r.error}`)
        log.error(event, `Resend ${r.step === 'patch' ? 're-subscribe' : 'audience push'} failed for ${payload.email}: ${r.error}`, {
          email: payload.email, form_type: payload.type, step: r.step ?? 'post',
          patch_attempts: r.patchAttempts ?? null, form_submission_id: logId ?? null,
          fix: 'set the contact to subscribed in Resend (Audience → contact), or the next sync opts it out / deletes it',
        })
      }
    }

    // 4. Welcome email (newsletter + callback)
    if (payload.type === 'newsletter' || payload.type === 'callback') {
      const welcome = renderWelcomeEmail(payload.name ?? '', DEFAULT_LOGO_URL)
      const r = await sendEmail(payload.email, welcome.subject, welcome.html)
      if (r.ok) result.welcome_sent = true
      else console.warn(`[forms-submit] welcome send failed: ${r.error}`)
    }

    // 5. Update audit log with final status
    if (logId) {
      await supabase.from('form_submissions').update({
        status: 'processed',
        forward_sent: result.forward_sent,
        ack_sent: result.ack_sent,
        added_to_list: result.added_to_list,
        error_msg: listErrors.length ? listErrors.join(' | ').slice(0, 1000) : null,
      }).eq('id', logId)
    }
    await log.finish(listErrors.length ? 'partial' : 'success', {
      type: payload.type, form_submission_id: logId ?? null,
      added_to_list: result.added_to_list, resend_synced: result.resend_synced,
      forward_sent: result.forward_sent, ack_sent: result.ack_sent, welcome_sent: result.welcome_sent,
    })
  } catch (e: any) {
    console.error(`[forms-submit] processing error: ${e.message}`)
    log.error('run.throw', 'form processing threw', { type: payload.type, form_submission_id: logId ?? null }, e)
    await log.finish('error', { type: payload.type, form_submission_id: logId ?? null })
    if (logId) {
      await supabase.from('form_submissions').update({
        status: 'failed',
        error_msg: e.message,
      }).eq('id', logId)
    }
    return new Response(JSON.stringify({ ok: false, error: 'Internal error processing form', run_id: log.runId }), {
      status: 500, headers: { ...CORS, 'Content-Type': 'application/json' }
    })
  }

  return new Response(JSON.stringify(result), {
    headers: { ...CORS, 'Content-Type': 'application/json' }
  })
})

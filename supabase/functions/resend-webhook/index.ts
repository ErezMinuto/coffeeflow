/**
 * Resend Webhook Handler
 * Receives email events from Resend (opens, clicks, bounces, etc.)
 * and stores them in campaign_events table + updates campaign stats.
 *
 * Register this URL in Resend dashboard:
 *   https://<project>.supabase.co/functions/v1/resend-webhook
 *
 * Events handled: email.sent, email.delivered, email.opened,
 *   email.clicked, email.bounced, email.complained
 *
 * Also the invoice inbox: an `email.received` addressed to
 * invoices@in.minuto.co.il (INVOICE_INBOX_ADDRESS) is answered 200 at once and
 * its attachments are stored as supplier invoices in the background —
 * see inbound_invoices.ts. Other received mail is logged as before.
 */

import { serve } from "https://deno.land/std@0.168.0/http/server.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2.116.0";
import { constantTimeEqual } from "../_shared/constant_time.ts";
import { createLogger } from "../_shared/logger.ts";
import { DEFAULT_INBOX, handleInboundInvoices, isForInbox } from "./inbound_invoices.ts";
import { mirrorOptoutToResend, OPTOUT_CONFIG_KEY, parseOptoutConfig } from "./resend_optout.ts";

const SUPA_URL              = Deno.env.get("SUPABASE_URL")              ?? "";
const SUPA_KEY              = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";
const RESEND_WEBHOOK_SECRET = Deno.env.get("RESEND_WEBHOOK_SECRET")     ?? "";
const RESEND_API_KEY        = Deno.env.get("RESEND_API_KEY")            ?? "";
const ANTHROPIC_API_KEY     = Deno.env.get("ANTHROPIC_API_KEY")         ?? "";
const INVOICE_INBOX         = Deno.env.get("INVOICE_INBOX_ADDRESS")     || DEFAULT_INBOX;

const supabase = createClient(SUPA_URL, SUPA_KEY);

// ── Svix signature verification ───────────────────────────────────────────────
// Resend uses Svix to sign webhooks.  Secret format: "whsec_<base64>".
// Signed payload = "<svix-id>.<svix-timestamp>.<raw-body>"
// Signature     = HMAC-SHA256(signedPayload, rawSecret) → base64
async function verifyResendSignature(req: Request, rawBody: string): Promise<boolean> {
  if (!RESEND_WEBHOOK_SECRET) return false;          // secret not configured → deny
  const svixId        = req.headers.get("svix-id")        ?? "";
  const svixTimestamp = req.headers.get("svix-timestamp") ?? "";
  const svixSig       = req.headers.get("svix-signature") ?? "";
  if (!svixId || !svixTimestamp || !svixSig) return false;

  // Reject payloads older than 5 minutes (replay protection)
  const ts = parseInt(svixTimestamp, 10);
  if (Math.abs(Date.now() / 1000 - ts) > 300) return false;

  // Decode the raw secret (strip "whsec_" prefix, base64-decode)
  const rawSecret = Uint8Array.from(
    atob(RESEND_WEBHOOK_SECRET.replace(/^whsec_/, "")),
    c => c.charCodeAt(0),
  );

  const key = await crypto.subtle.importKey(
    "raw", rawSecret, { name: "HMAC", hash: "SHA-256" }, false, ["sign"],
  );

  const signed    = new TextEncoder().encode(`${svixId}.${svixTimestamp}.${rawBody}`);
  const sigBytes  = await crypto.subtle.sign("HMAC", key, signed);
  const computed  = btoa(String.fromCharCode(...new Uint8Array(sigBytes)));

  // svix-signature header may contain multiple "v1,<base64>" signatures
  const received = svixSig.split(" ").map(s => s.replace(/^v1,/, ""));
  return received.some(r => constantTimeEqual(r, computed));
}

// Map ALL Resend event types to our stored types
const EVENT_MAP: Record<string, string> = {
  "email.sent": "sent",
  "email.delivered": "delivered",
  "email.opened": "opened",
  "email.clicked": "clicked",
  "email.bounced": "bounced",
  "email.complained": "complained",
  "email.delivery_delayed": "delayed",
  "email.failed": "failed",
  "email.scheduled": "scheduled",
  "email.suppressed": "suppressed",
  "email.received": "received",
  // Contact events (from Resend's audience/contacts feature)
  "contact.created": "contact_created",
  "contact.updated": "contact_updated",
  "contact.deleted": "contact_deleted",
  // Domain events
  "domain.created": "domain_created",
  "domain.updated": "domain_updated",
  "domain.deleted": "domain_deleted",
};

// Which events increment which campaign counter
const STAT_COLUMN: Record<string, string> = {
  opened: "open_count",
  clicked: "click_count",
  bounced: "bounce_count",
};

// Marks a complained / hard-bounced contact unsubscribed in Resend too, behind
// ops_profile 'resend_optout_mirror' (missing row = off, dry_run by default).
// Logs Resend's previous flag to system_logs, which is the undo record.
async function mirrorOptout(email: string, reason: string, resendEmailId: string): Promise<void> {
  const { data: cfgRow, error: cfgErr } = await supabase
    .from("ops_profile").select("value").eq("key", OPTOUT_CONFIG_KEY).maybeSingle();
  if (cfgErr) {
    console.error("resend_optout_mirror: ops_profile read failed:", cfgErr.message);
    return;
  }
  const cfg = parseOptoutConfig(cfgRow?.value);
  if (!cfg.enabled) return;
  const log = createLogger("resend-webhook");
  const r = await mirrorOptoutToResend(email, cfg, { apiKey: RESEND_API_KEY });
  const summary = {
    email, reason, resend_email_id: resendEmailId, dry_run: cfg.dryRun,
    outcome: r.outcome, previous_unsubscribed: r.previous,
  };
  if (r.outcome === "error") {
    log.error("optout.mirror_failed", r.error ?? "Resend opt-out mirror failed", summary);
    await log.finish("error", summary);
  } else {
    log.info(`optout.${r.outcome}`, `Resend opt-out mirror: ${r.outcome}`, summary);
    await log.finish("success", summary);
  }
}

serve(async (req) => {
  if (req.method === "OPTIONS") {
    return new Response("ok", { status: 200 });
  }

  if (req.method !== "POST") {
    return new Response("Method not allowed", { status: 405 });
  }

  try {
    // ── Svix signature verification ─────────────────────────────────────────
    const rawBody = await req.text();
    const valid   = await verifyResendSignature(req, rawBody);
    if (!valid) {
      console.error("Resend webhook: invalid or missing Svix signature");
      return new Response("Unauthorized", { status: 401 });
    }

    const payload = JSON.parse(rawBody);
    console.log("Resend webhook:", payload.type, JSON.stringify(payload.data?.email_id || "").slice(0, 50));

    // ── invoice inbox ───────────────────────────────────────────────────────
    // Reading each attachment with Claude can outlast Resend's delivery
    // timeout (which would retry the email), so answer now and work after.
    if (payload.type === "email.received" && payload.data?.email_id &&
        isForInbox(payload.data, INVOICE_INBOX)) {
      const log = createLogger("resend-webhook");
      const emailId = String(payload.data.email_id);
      log.info("inbox.received", `email from ${payload.data.from ?? "?"}`, {
        email_id: emailId, from: payload.data.from ?? null,
        attachments: Array.isArray(payload.data.attachments) ? payload.data.attachments.length : 0,
      });
      const work = (async () => {
        try {
          const r = await handleInboundInvoices(emailId, {
            supabase, log, resendKey: RESEND_API_KEY, anthropicKey: ANTHROPIC_API_KEY,
          });
          const summary = { email_id: emailId, stored: r.stored, skipped: r.skipped, failed: r.failed };
          if (r.code === "stored") await log.finish("success", summary);
          else if (r.code === "partial") await log.finish("partial", summary);
          else if (r.failed) await log.finish("error", summary);              // a real failure
          else await log.finish("error", { ...summary, code: r.code });        // a handled refusal
        } catch (e) {
          log.error("inbox.throw", "invoice inbox aborted", { email_id: emailId }, e);
          await log.finish("error", { email_id: emailId });
        }
      })();
      // deno-lint-ignore no-explicit-any
      const rt = (globalThis as any).EdgeRuntime;
      if (rt?.waitUntil) rt.waitUntil(work); else await work;
      return new Response(JSON.stringify({ ok: true, invoice_inbox: true, run_id: log.runId }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }

    const eventType = EVENT_MAP[payload.type];
    if (!eventType) {
      console.log("Ignoring unhandled event type:", payload.type);
      return new Response(JSON.stringify({ ok: true, skipped: true }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }

    const data = payload.data || {};
    const resendEmailId = data.email_id || data.id || null;
    const recipientEmail = Array.isArray(data.to) ? data.to[0] : (data.to || "");

    if (!resendEmailId) {
      console.log("No email_id in payload, skipping");
      return new Response(JSON.stringify({ ok: true, skipped: true }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }

    // 1. Look up the original send event to find campaign_id and user_id
    const { data: sendEvent } = await supabase
      .from("campaign_events")
      .select("campaign_id, user_id")
      .eq("resend_email_id", resendEmailId)
      .eq("event_type", "sent")
      .limit(1)
      .single();

    const campaignId = sendEvent?.campaign_id || null;
    const userId = sendEvent?.user_id || "unknown";

    // 2. Dedup check — don't insert duplicate events
    if (eventType !== "sent") {
      const { data: existing } = await supabase
        .from("campaign_events")
        .select("id")
        .eq("resend_email_id", resendEmailId)
        .eq("event_type", eventType)
        .limit(1);

      if (existing && existing.length > 0) {
        console.log("Duplicate event, skipping:", resendEmailId, eventType);
        return new Response(JSON.stringify({ ok: true, duplicate: true }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
    }

    // 3. Build event data (extra info depending on event type)
    const eventData: Record<string, unknown> = {};
    if (eventType === "clicked" && data.click?.link) {
      eventData.link = data.click.link;
    }
    if (eventType === "bounced" && data.bounce) {
      eventData.bounce_type = data.bounce.type;
      eventData.bounce_message = data.bounce.message;
    }
    if (eventType === "complained") {
      eventData.complaint = true;
    }

    // 4. Insert event
    const { error: insertErr } = await supabase
      .from("campaign_events")
      .insert({
        user_id: userId,
        campaign_id: campaignId,
        resend_email_id: resendEmailId,
        event_type: eventType,
        recipient_email: recipientEmail,
        event_data: Object.keys(eventData).length > 0 ? eventData : null,
      });

    if (insertErr) {
      console.error("Insert error:", insertErr.message);
    }

    // 4b. No sent row yet: a large send writes them batch by batch, and Resend
    // can report an email before its batch's rows land. Look again now that
    // this event is stored. generate-campaign adopts orphans right after it
    // writes the sent rows, so whichever of the two runs second links the
    // event; the UPDATE only claims a row still NULL, so one side counts it.
    let linkedCampaignId = campaignId;
    if (!campaignId && !insertErr && eventType !== "sent") {
      const { data: lateSend } = await supabase
        .from("campaign_events")
        .select("campaign_id, user_id")
        .eq("resend_email_id", resendEmailId)
        .eq("event_type", "sent")
        .not("campaign_id", "is", null)
        .limit(1)
        .maybeSingle();
      if (lateSend?.campaign_id) {
        const { data: claimed } = await supabase
          .from("campaign_events")
          .update({ campaign_id: lateSend.campaign_id, user_id: lateSend.user_id })
          .eq("resend_email_id", resendEmailId)
          .eq("event_type", eventType)
          .is("campaign_id", null)
          .select("id");
        if (Array.isArray(claimed) && claimed.length > 0) linkedCampaignId = lateSend.campaign_id;
      }
    }

    // 5. Update campaign aggregate stats
    const statCol = STAT_COLUMN[eventType];
    if (statCol && linkedCampaignId) {
      // Incremented in the database: a read-then-write here lost counts when
      // Resend delivered two events for the same campaign at once.
      const { error: statErr } = await supabase.rpc("increment_campaign_stat", {
        p_campaign_id: linkedCampaignId,
        p_column: statCol,
      });
      if (statErr) {
        console.error("Stat increment error:", statErr.message);
      }
    }

    // 6. Auto-unsubscribe on a complaint or a hard bounce.
    // Resend sends "Permanent" / "Transient"; compare case-insensitively
    // (a case-sensitive check never matched, so hard bounces stayed opted in).
    const bounceType = String(data.bounce?.type || "").toLowerCase();
    const optOutReason =
      eventType === "complained" ? "complaint"
      : eventType === "bounced" && (bounceType === "hard" || bounceType === "permanent") ? "hard_bounce"
      : null;
    if (optOutReason && recipientEmail) {
      const email = recipientEmail.toLowerCase().trim();
      console.log(`Auto-unsubscribing (${optOutReason}):`, recipientEmail);
      await supabase
        .from("marketing_contacts")
        .update({ opted_in: false, updated_at: new Date().toISOString() })
        .eq("email", email);

      // 7. Mirror it into Resend (ops_profile 'resend_optout_mirror', see
      // resend_optout.ts). Best-effort: a throw here (logger, config read)
      // must not turn into a 500, which would make Resend retry the event.
      try {
        await mirrorOptout(email, optOutReason, resendEmailId);
      } catch (e) {
        console.error("resend_optout_mirror: aborted:", (e as Error)?.message ?? e);
      }
    }

    return new Response(JSON.stringify({ ok: true, event: eventType }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  } catch (e: any) {
    console.error("Webhook error:", e.message);
    return new Response(JSON.stringify({ error: e.message }), {
      status: 500,
      headers: { "Content-Type": "application/json" },
    });
  }
});

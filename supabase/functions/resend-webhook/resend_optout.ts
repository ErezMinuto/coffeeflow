// Mirror a spam complaint / permanent bounce opt-out into Resend.
//
// resend-webhook sets marketing_contacts.opted_in = false on those events, but
// Resend kept the contact subscribed. PR #609 stopped sync-resend-contacts from
// re-opting them in, and generate-campaign's send-time blocklist (#608) drops
// them, but Resend itself still showed them subscribed. This marks the Resend
// contact unsubscribed too, so both sides agree.
//
// That was skipped in #609 because a later newsletter re-subscribe couldn't
// clear Resend's flag; forms-submit now PATCHes unsubscribed:false on an
// existing contact (#611), so a genuine re-subscribe still wins.
//
// Behind ops_profile 'resend_optout_mirror' ({enabled, dry_run}); a missing row
// or a bad value means off, and dry_run defaults to true. Live mode reads the
// contact first so the old value is in the log (undo = PATCH it back).
//
// Resend's contact endpoints are TOP-LEVEL `/contacts/{email}`; the
// audience-nested path 404s for existing contacts (see generate-campaign's
// unsubscribeInResend).

export const OPTOUT_CONFIG_KEY = "resend_optout_mirror";

export interface OptoutConfig { enabled: boolean; dryRun: boolean }

export function parseOptoutConfig(value: unknown): OptoutConfig {
  const v = (value && typeof value === "object") ? value as Record<string, unknown> : {};
  return { enabled: v.enabled === true, dryRun: v.dry_run !== false };
}

export type OptoutOutcome =
  | "off"              // switch off: nothing read or written
  | "not_found"        // Resend has no such contact: already not receiving mail
  | "already"          // Resend already has it unsubscribed
  | "would_unsubscribe" // dry run: would PATCH
  | "unsubscribed"     // PATCHed unsubscribed:true
  | "error";

export interface OptoutResult {
  outcome: OptoutOutcome;
  /** Resend's unsubscribed flag before this ran (null when unknown). */
  previous: boolean | null;
  error?: string;
}

export async function mirrorOptoutToResend(
  email: string,
  cfg: OptoutConfig,
  opts: { apiKey: string; fetchFn?: typeof fetch },
): Promise<OptoutResult> {
  if (!cfg.enabled) return { outcome: "off", previous: null };
  if (!opts.apiKey) return { outcome: "error", previous: null, error: "RESEND_API_KEY not configured" };
  const fetchFn = opts.fetchFn ?? fetch;
  const url = `https://api.resend.com/contacts/${encodeURIComponent(email.toLowerCase().trim())}`;
  const headers = { Authorization: `Bearer ${opts.apiKey}`, "Content-Type": "application/json" };
  try {
    const get = await fetchFn(url, { method: "GET", headers });
    if (get.status === 404) { await get.body?.cancel(); return { outcome: "not_found", previous: null }; }
    if (!get.ok) {
      const t = await get.text().catch(() => "");
      return { outcome: "error", previous: null, error: `Resend contact GET ${get.status}: ${t.slice(0, 200)}` };
    }
    const contact = await get.json().catch(() => null);
    if (typeof contact?.unsubscribed !== "boolean") {
      return { outcome: "error", previous: null, error: "Resend contact GET: no unsubscribed flag in response" };
    }
    const previous: boolean = contact.unsubscribed;
    if (previous) return { outcome: "already", previous };
    if (cfg.dryRun) return { outcome: "would_unsubscribe", previous };

    const patch = await fetchFn(url, { method: "PATCH", headers, body: JSON.stringify({ unsubscribed: true }) });
    if (patch.ok) { await patch.body?.cancel(); return { outcome: "unsubscribed", previous }; }
    const t = await patch.text().catch(() => "");
    return { outcome: "error", previous, error: `Resend contact PATCH ${patch.status}: ${t.slice(0, 200)}` };
  } catch (e) {
    return { outcome: "error", previous: null, error: `Resend request failed: ${(e as Error)?.message ?? e}` };
  }
}

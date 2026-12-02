// Addresses that must never receive a campaign again, whatever opted_in says.
//
// resend-webhook sets marketing_contacts.opted_in = false on a spam complaint or
// a permanent bounce, but only in our table. Other writers can set it back to
// true (a contact import, a form sign-up, a sync from Resend, which still shows
// those addresses as subscribed). The evidence that matters is the event
// itself, which stays in campaign_events, so the send reads it from there and
// drops these addresses from every audience path (dropBlocked). It refuses to
// send if the list cannot be read.
//
// The sync's own rule (never flip opted_in from false back to true) is in
// contact_sync.ts (PR #609); this is the guard at send time.

export type BlockEvent = { event_type: string; recipient_email: string | null; event_data: unknown };

// A complaint always blocks; a bounce only when Resend calls it permanent.
// Resend sends "Permanent" / "Transient"; older code wrote "hard".
export function isBlockingEvent(ev: BlockEvent): boolean {
  if (ev.event_type === "complained") return true;
  if (ev.event_type !== "bounced") return false;
  const data = (ev.event_data ?? {}) as Record<string, unknown>;
  const t = String(data.bounce_type ?? "").toLowerCase();
  return t === "permanent" || t === "hard";
}

export const normEmail = (e: unknown): string => String(e ?? "").toLowerCase().trim();

// null = the read failed; callers must not treat that as "nobody is blocked".
// deno-lint-ignore no-explicit-any
export async function loadBlockedEmails(supabase: any): Promise<Set<string> | null> {
  const out = new Set<string>();
  for (let from = 0; ; from += 1000) {
    const { data, error } = await supabase
      .from("campaign_events")
      .select("event_type, recipient_email, event_data")
      .in("event_type", ["complained", "bounced"])
      .order("id")
      .range(from, from + 999);
    if (error) { console.error("loadBlockedEmails:", error.message); return null; }
    const rows: BlockEvent[] = Array.isArray(data) ? data : [];
    for (const ev of rows) {
      const e = normEmail(ev.recipient_email);
      if (e && isBlockingEvent(ev)) out.add(e);
    }
    if (rows.length < 1000) return out;
  }
}

// Send: drop blocked addresses from the audience.
export function dropBlocked<T extends { email: string }>(
  recipients: T[], blocked: Set<string>,
): { recipients: T[]; dropped: number } {
  const out = recipients.filter(r => !blocked.has(normEmail(r.email)));
  return { recipients: out, dropped: recipients.length - out.length };
}

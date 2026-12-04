// Recording a campaign's "sent" events, one Resend batch at a time.
//
// resend-webhook files each delivered/opened/clicked/bounced event under the
// campaign of the matching "sent" row (looked up by resend_email_id). Resend
// starts reporting within seconds of a batch, so when the sent rows were only
// written after the LAST batch, almost every event of a large send found no
// sent row and was stored with campaign_id NULL: the Black Friday campaign
// (#81, 3,628 emails) showed 28 delivered instead of 3,567.
//
// So the sender writes each batch's sent rows right after that batch, then
// adopts any event the webhook already stored for those emails without a
// campaign. The webhook does the mirror image (re-checks for the sent row after
// storing an orphan), so whichever side runs second links the event. The
// adoption is a conditional UPDATE (… WHERE campaign_id IS NULL), so only one
// side ever claims a row and its counter is incremented once.

// Which adopted events bump which campaign counter. Same map as resend-webhook.
export const STAT_COLUMN: Record<string, string> = {
  opened: "open_count",
  clicked: "click_count",
  bounced: "bounce_count",
};

export type SentRow = {
  user_id: string;
  campaign_id: number;
  resend_email_id: string;
  event_type: "sent";
  recipient_email: string;
};

export type RecordResult = { inserted: number; adopted: number; error: string | null };

// deno-lint-ignore no-explicit-any
export async function recordSentBatch(supabase: any, rows: SentRow[]): Promise<RecordResult> {
  if (rows.length === 0) return { inserted: 0, adopted: 0, error: null };
  const { campaign_id, user_id } = rows[0];

  const { error: insertErr } = await supabase.from("campaign_events").insert(rows);
  if (insertErr) return { inserted: 0, adopted: 0, error: `sent insert: ${insertErr.message}` };

  // Events Resend reported before the rows above existed. "sent" orphans are
  // left alone: they are the webhook's copy of a send already recorded here.
  const ids = rows.map(r => r.resend_email_id);
  const { data: adopted, error: adoptErr } = await supabase
    .from("campaign_events")
    .update({ campaign_id, user_id })
    .in("resend_email_id", ids)
    .is("campaign_id", null)
    .neq("event_type", "sent")
    .select("event_type");
  if (adoptErr) return { inserted: rows.length, adopted: 0, error: `adopt: ${adoptErr.message}` };

  const list: Array<{ event_type: string }> = Array.isArray(adopted) ? adopted : [];
  for (const row of list) {
    const col = STAT_COLUMN[row.event_type];
    if (!col) continue;
    const { error: statErr } = await supabase.rpc("increment_campaign_stat", {
      p_campaign_id: campaign_id,
      p_column: col,
    });
    if (statErr) console.error("Stat increment error:", statErr.message);
  }
  return { inserted: rows.length, adopted: list.length, error: null };
}

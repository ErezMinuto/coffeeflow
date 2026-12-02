// Google Ads conversion setup for the advisor prompts: which conversion
// actions exist, which purchase actions each campaign counts, and where
// purchases are double counted. Read from the tables and views google-sync
// fills in mode=settings (migration 20261202130000_google_conversion_goals).
//
// Why the advisor needs it: on 2026-12-02 two PURCHASE actions were in use
// (PixelYourSite and GA4). A campaign that counts both reports every purchase
// twice, so its conversions and ROAS are inflated and a CPA/ROAS-based
// recommendation would be wrong. The fix (which action stays primary) is the
// owner's decision in Google Ads; no advisor tool changes conversion actions.

import type { SupabaseClient } from "https://esm.sh/@supabase/supabase-js@2.116.0";

export interface ConversionActionInfo {
  name: string | null; category: string | null; status: string | null;
  origin: string | null; primary_for_goal: boolean | null; synced_at: string | null;
}
export interface DoubleCountInfo {
  campaign_id: string; campaign_name: string | null; campaign_status: string | null;
  purchase_actions: number; action_names: string[] | null;
}
export interface CountedInfo {
  campaign_id: string; campaign_name: string | null; campaign_status: string | null;
  action_name: string | null; category: string | null; counted_via: string | null;
}
export interface ConversionSetupInput {
  actions: ConversionActionInfo[] | null;   // null = could not be read
  doubleCounts: DoubleCountInfo[] | null;   // null = view missing / unreadable
  counted: CountedInfo[] | null;
  errors: string[];
  now: Date;
}

/** Older than this, the block says the setup may be out of date. */
export const STALE_AFTER_HOURS = 48;
const MAX_ACTIONS = 25;
const MAX_CAMPAIGNS = 15;

const campaignLabel = (name: string | null, id: string) => name ? `"${name}"` : `campaign ${id}`;

export function buildConversionSetupBlock(input: ConversionSetupInput): string {
  const lines: string[] = [];
  const actions = (input.actions ?? []).filter((a) => a.status === "ENABLED");

  // Freshness first: a stale table looks exactly like a current one.
  const newest = (input.actions ?? []).map((a) => a.synced_at).filter((s): s is string => !!s).sort().pop();
  if (input.actions === null) {
    lines.push("  Conversion actions could not be read. Treat the conversion setup as UNKNOWN.");
  } else if (!newest) {
    lines.push("  No conversion actions synced yet. Treat the conversion setup as UNKNOWN.");
  } else {
    const ageH = (input.now.getTime() - new Date(newest).getTime()) / 3_600_000;
    lines.push(`  Last synced ${newest.slice(0, 16).replace("T", " ")} UTC${ageH > STALE_AFTER_HOURS
      ? ` — ${Math.round(ageH / 24)} days ago, MAY BE OUT OF DATE; say so if you rely on it`
      : ""}.`);
  }

  // Double counting: the one finding that changes how every Google number reads.
  if (input.doubleCounts === null) {
    lines.push("  Per-campaign double counting: not available yet (conversion goals not synced).");
  } else if (input.doubleCounts.length > 0) {
    lines.push("  ⚠ PURCHASES DOUBLE COUNTED. These campaigns count more than one PURCHASE action, so their reported conversions, conversion value and ROAS are inflated (up to 2x) and CPA is understated:");
    for (const d of input.doubleCounts.slice(0, MAX_CAMPAIGNS)) {
      lines.push(`    • ${campaignLabel(d.campaign_name, d.campaign_id)}${d.campaign_status ? ` (${d.campaign_status})` : ""}: ${d.purchase_actions} purchase actions — ${(d.action_names ?? []).join(" + ")}`);
    }
    lines.push("    Say this whenever you quote these campaigns' conversions, ROAS or CPA, and prefer first-party revenue (MFlow / attributed orders) for them. Which purchase action stays primary is the owner's decision in Google Ads: recommend that they choose one, never claim to have changed it.");
  } else {
    lines.push("  No campaign counts more than one PURCHASE action (no purchase double counting).");
  }

  // Which purchase action each live campaign optimizes on.
  if (input.counted !== null) {
    const byCampaign = new Map<string, { label: string; names: Set<string> }>();
    for (const c of input.counted) {
      if (c.category !== "PURCHASE" || c.campaign_status !== "ENABLED") continue;
      const e = byCampaign.get(c.campaign_id) ?? { label: campaignLabel(c.campaign_name, c.campaign_id), names: new Set<string>() };
      e.names.add(`${c.action_name ?? "?"}${c.counted_via?.startsWith("custom goal") ? " (via custom goal)" : ""}`);
      byCampaign.set(c.campaign_id, e);
    }
    if (byCampaign.size > 0) {
      lines.push("  Purchase action(s) counted per ENABLED campaign:");
      for (const e of [...byCampaign.values()].slice(0, MAX_CAMPAIGNS)) lines.push(`    • ${e.label}: ${[...e.names].sort().join(" + ")}`);
    }
  }

  // Account-level list; categories tracked by more than one action are flagged.
  if (actions.length > 0) {
    const perCategory = new Map<string, number>();
    for (const a of actions) perCategory.set(a.category ?? "?", (perCategory.get(a.category ?? "?") ?? 0) + 1);
    lines.push("  Enabled conversion actions (Primary counts in Conversions where its goal is biddable; Secondary only in All conversions):");
    for (const a of actions.slice(0, MAX_ACTIONS)) {
      lines.push(`    • ${a.name ?? "?"} — ${a.category ?? "?"} — ${a.primary_for_goal ? "Primary" : "Secondary"}${a.origin ? ` — ${a.origin}` : ""}`);
    }
    if (actions.length > MAX_ACTIONS) lines.push(`    • …and ${actions.length - MAX_ACTIONS} more`);
    const dupes = [...perCategory.entries()].filter(([, n]) => n > 1).map(([c, n]) => `${c} (${n})`);
    if (dupes.length > 0) {
      lines.push(`  Tracked by more than one action: ${dupes.join(", ")}. Harmless while only one of them counts in a campaign; double counting if two do.`);
    }
  }

  if (input.errors.length > 0) lines.push(`  (partly unavailable: ${input.errors.join("; ").slice(0, 300)})`);
  return lines.join("\n");
}

/** Reads the synced tables and returns the prompt block. Never throws. */
export async function fetchConversionSetupBlock(supabase: SupabaseClient, now = new Date()): Promise<string> {
  const errors: string[] = [];
  type Res = { data: unknown[] | null; error: { message: string } | null };
  let actionsRes: Res, doubleRes: Res, countedRes: Res;
  try {
    [actionsRes, doubleRes, countedRes] = await Promise.all([
      supabase.from("google_conversion_actions")
        .select("name, category, status, origin, primary_for_goal, synced_at")
        .order("category").order("name").limit(200),
      supabase.from("google_purchase_double_count")
        .select("campaign_id, campaign_name, campaign_status, purchase_actions, action_names").limit(50),
      supabase.from("google_campaign_counted_conversions")
        .select("campaign_id, campaign_name, campaign_status, action_name, category, counted_via")
        .eq("category", "PURCHASE").limit(500),
    ]) as Res[];
  } catch (e: any) {
    // A throw (sync or async) must not break the advisor turn: report UNKNOWN.
    const failed: Res = { data: null, error: { message: String(e?.message ?? e) } };
    actionsRes = doubleRes = countedRes = failed;
  }
  if (actionsRes.error) errors.push(`conversion actions: ${actionsRes.error.message}`);
  if (doubleRes.error)  errors.push(`double count: ${doubleRes.error.message}`);
  if (countedRes.error) errors.push(`counted actions: ${countedRes.error.message}`);
  return buildConversionSetupBlock({
    actions:      actionsRes.error ? null : (actionsRes.data ?? []) as ConversionActionInfo[],
    doubleCounts: doubleRes.error  ? null : (doubleRes.data ?? []) as DoubleCountInfo[],
    counted:      countedRes.error ? null : (countedRes.data ?? []) as CountedInfo[],
    errors,
    now,
  });
}

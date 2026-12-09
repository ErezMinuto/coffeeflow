#!/usr/bin/env -S deno run --allow-net --allow-env --allow-read --allow-write
// ============================================================================
// resend-optout-backfill — mark in Resend the contacts we already opted out
// for a spam complaint or a permanent bounce. Dry run unless --apply.
// ============================================================================
//
//   deno run --allow-net --allow-env --allow-read --allow-write scripts/resend-optout-backfill.ts
//       dry run: lists who would change, reads only
//   … scripts/resend-optout-backfill.ts --apply [--backup <file>]
//       writes the backup file first, then PATCHes each contact unsubscribed:true
//   … scripts/resend-optout-backfill.ts --undo <file>
//       puts every contact the backup says was changed back to unsubscribed:false
//
// Who: every address with a complaint or permanent bounce in campaign_events
// (the same rule as generate-campaign's send-time blocklist) that is
// opted_in = false in marketing_contacts. An address someone opted back in
// here is left alone. When it was written, that was the 7 hard bounces that
// #608's migration opted out, which Resend still showed as subscribed.
//
// Needs SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY and RESEND_API_KEY (loaded
// by the session's secrets store). Output masks addresses; the backup file
// holds them in full (chmod 600, default under ~/.local/state/coffeeflow/).
//
// The live path from now on is resend-webhook (ops_profile
// 'resend_optout_mirror'); this is the one-off for opt-outs made before it.

import { isBlockingEvent, normEmail, type BlockEvent } from "../supabase/functions/generate-campaign/contact_blocklist.ts";
import { mirrorOptoutToResend } from "../supabase/functions/resend-webhook/resend_optout.ts";

const SUPA_URL = Deno.env.get("SUPABASE_URL") ?? "";
const SUPA_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";
const RESEND_KEY = Deno.env.get("RESEND_API_KEY") ?? "";

const args = Deno.args;
const flag = (name: string) => args.includes(name);
const opt = (name: string) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};

export const mask = (e: string) => {
  const [user, domain] = e.split("@");
  return `${(user ?? "").slice(0, 2)}***@${domain ?? "?"}`;
};

interface BackupEntry { email: string; previous_unsubscribed: boolean | null; outcome: string }

async function rest(path: string): Promise<unknown[]> {
  const res = await fetch(`${SUPA_URL}/rest/v1/${path}`, {
    headers: { apikey: SUPA_KEY, Authorization: `Bearer ${SUPA_KEY}` },
  });
  if (!res.ok) throw new Error(`GET ${path.split("?")[0]} ${res.status}: ${(await res.text()).slice(0, 200)}`);
  return await res.json();
}

async function loadTargets(): Promise<string[]> {
  const blocked = new Set<string>();
  for (let from = 0; ; from += 1000) {
    const rows = await rest(
      `campaign_events?select=event_type,recipient_email,event_data&event_type=in.(complained,bounced)` +
      `&order=id&offset=${from}&limit=1000`,
    ) as BlockEvent[];
    for (const ev of rows) {
      const e = normEmail(ev.recipient_email);
      if (e && isBlockingEvent(ev)) blocked.add(e);
    }
    if (rows.length < 1000) break;
  }
  const optedOut = new Set<string>();
  const list = [...blocked];
  for (let i = 0; i < list.length; i += 100) {
    const chunk = list.slice(i, i + 100).map((e) => `"${e.replace(/"/g, '\\"')}"`).join(",");
    const rows = await rest(
      `marketing_contacts?select=email&opted_in=eq.false&email=in.(${encodeURIComponent(chunk)})`,
    ) as Array<{ email: string }>;
    for (const r of rows) optedOut.add(normEmail(r.email));
  }
  return list.filter((e) => optedOut.has(e)).sort();
}

async function undo(file: string) {
  const entries = JSON.parse(await Deno.readTextFile(file)) as BackupEntry[];
  const toRestore = entries.filter((e) => e.outcome === "unsubscribed" && e.previous_unsubscribed === false);
  console.log(`Undo: ${toRestore.length} contact(s) back to unsubscribed:false`);
  let failed = 0;
  for (const e of toRestore) {
    const res = await fetch(`https://api.resend.com/contacts/${encodeURIComponent(e.email)}`, {
      method: "PATCH",
      headers: { Authorization: `Bearer ${RESEND_KEY}`, "Content-Type": "application/json" },
      body: JSON.stringify({ unsubscribed: false }),
    });
    await res.body?.cancel();
    console.log(`  ${res.ok ? "✓" : "✗"} ${mask(e.email)}${res.ok ? "" : ` (${res.status})`}`);
    if (!res.ok) failed++;
  }
  if (failed) Deno.exit(1);
}

async function main() {
  if (!SUPA_URL || !SUPA_KEY || !RESEND_KEY) {
    console.error("✗ needs SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY and RESEND_API_KEY (run ./scripts/secrets-doctor.sh)");
    Deno.exit(2);
  }
  const undoFile = opt("--undo");
  if (undoFile) return await undo(undoFile);

  const apply = flag("--apply");
  const targets = await loadTargets();
  console.log(`${apply ? "APPLY" : "DRY RUN"}: ${targets.length} address(es) opted out here for a complaint or permanent bounce`);

  // Dry run first in both modes, so the backup holds the state before any write.
  const before: BackupEntry[] = [];
  for (const email of targets) {
    const r = await mirrorOptoutToResend(email, { enabled: true, dryRun: true }, { apiKey: RESEND_KEY });
    before.push({ email, previous_unsubscribed: r.previous, outcome: r.outcome });
    console.log(`  ${mask(email)}  resend: ${r.outcome}${r.error ? ` (${r.error})` : ""}`);
  }
  const todo = before.filter((b) => b.outcome === "would_unsubscribe");
  const errors = before.filter((b) => b.outcome === "error").length;
  console.log(`→ ${todo.length} to mark unsubscribed in Resend, ${errors} error(s)`);
  if (!apply) {
    console.log("Nothing written. Re-run with --apply to write.");
    if (errors) Deno.exit(1);
    return;
  }
  if (todo.length === 0) return;

  const dir = `${Deno.env.get("HOME") ?? "."}/.local/state/coffeeflow`;
  const backup = opt("--backup") ??
    `${dir}/resend-optout-backfill-${new Date().toISOString().replace(/[:.]/g, "-")}.json`;
  if (!opt("--backup")) await Deno.mkdir(dir, { recursive: true });
  // Written before any PATCH, updated after each one: no backup → no write.
  const save = () => Deno.writeTextFile(backup, JSON.stringify(todo, null, 2), { mode: 0o600 });
  await save();
  console.log(`Backup: ${backup}`);

  let failed = 0;
  for (const entry of todo) {
    const r = await mirrorOptoutToResend(entry.email, { enabled: true, dryRun: false }, { apiKey: RESEND_KEY });
    entry.outcome = r.outcome;
    await save();
    console.log(`  ${r.outcome === "unsubscribed" ? "✓" : "✗"} ${mask(entry.email)}  ${r.outcome}${r.error ? ` (${r.error})` : ""}`);
    if (r.outcome === "error") failed++;
  }
  console.log(`Done: ${todo.length - failed} marked unsubscribed, ${failed} failed. Undo: --undo ${backup}`);
  if (failed) Deno.exit(1);
}

if (import.meta.main) await main();

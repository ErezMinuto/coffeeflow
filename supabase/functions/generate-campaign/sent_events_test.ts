// recordSentBatch against an in-memory campaign_events table.
//
//   deno test supabase/functions/generate-campaign/sent_events_test.ts

import { assertEquals } from "https://deno.land/std@0.168.0/testing/asserts.ts";
import { recordSentBatch, type SentRow } from "./sent_events.ts";

type Row = Record<string, unknown>;

// Just the query-builder calls recordSentBatch makes: insert, and
// update().in().is().neq().select(), plus rpc().
function fakeDb(initial: Row[], opts: { failInsert?: boolean } = {}) {
  const rows: Row[] = initial.map(r => ({ ...r }));
  const rpc: Array<{ p_campaign_id: number; p_column: string }> = [];
  const client = {
    from(_table: string) {
      return {
        insert(newRows: Row[]) {
          if (opts.failInsert) return Promise.resolve({ error: { message: "boom" } });
          rows.push(...newRows.map(r => ({ ...r })));
          return Promise.resolve({ error: null });
        },
        update(patch: Row) {
          const f: { ids: string[]; isNull: string[]; neq: Array<[string, unknown]> } = { ids: [], isNull: [], neq: [] };
          const q = {
            in(_c: string, ids: string[]) { f.ids = ids; return q; },
            is(c: string, _v: null) { f.isNull.push(c); return q; },
            neq(c: string, v: unknown) { f.neq.push([c, v]); return q; },
            select(_cols: string) {
              const hit = rows.filter(r =>
                f.ids.includes(r.resend_email_id as string) &&
                f.isNull.every(c => r[c] == null) &&
                f.neq.every(([c, v]) => r[c] !== v));
              for (const r of hit) Object.assign(r, patch);
              return Promise.resolve({ data: hit.map(r => ({ event_type: r.event_type })), error: null });
            },
          };
          return q;
        },
      };
    },
    rpc(_name: string, args: { p_campaign_id: number; p_column: string }) {
      rpc.push(args);
      return Promise.resolve({ error: null });
    },
  };
  return { client, rows, rpc };
}

const sent = (id: string): SentRow => ({
  user_id: "u1", campaign_id: 81, resend_email_id: id, event_type: "sent", recipient_email: `${id}@x.com`,
});

Deno.test("writes the batch's sent rows", async () => {
  const db = fakeDb([]);
  const r = await recordSentBatch(db.client, [sent("a"), sent("b")]);
  assertEquals(r, { inserted: 2, adopted: 0, error: null });
  assertEquals(db.rows.filter(x => x.event_type === "sent" && x.campaign_id === 81).length, 2);
  assertEquals(db.rpc.length, 0);
});

Deno.test("adopts events the webhook stored before the sent rows, and counts them once", async () => {
  const db = fakeDb([
    { resend_email_id: "a", event_type: "delivered", campaign_id: null, user_id: "unknown" },
    { resend_email_id: "a", event_type: "opened", campaign_id: null, user_id: "unknown" },
    { resend_email_id: "b", event_type: "clicked", campaign_id: null, user_id: "unknown" },
    { resend_email_id: "a", event_type: "sent", campaign_id: null, user_id: "unknown" },   // webhook's copy
    { resend_email_id: "z", event_type: "opened", campaign_id: null, user_id: "unknown" }, // other email
    { resend_email_id: "b", event_type: "bounced", campaign_id: 7, user_id: "u9" },        // already linked
  ]);
  const r = await recordSentBatch(db.client, [sent("a"), sent("b")]);
  assertEquals(r.adopted, 3);
  const linked = db.rows.filter(x => x.campaign_id === 81 && x.event_type !== "sent").map(x => `${x.resend_email_id}:${x.event_type}`);
  assertEquals(linked.sort(), ["a:delivered", "a:opened", "b:clicked"]);
  assertEquals(db.rows.find(x => x.event_type === "sent" && x.campaign_id === null)?.resend_email_id, "a"); // left alone
  assertEquals(db.rows.find(x => x.resend_email_id === "z")?.campaign_id, null);
  assertEquals(db.rows.find(x => x.event_type === "bounced")?.campaign_id, 7);
  assertEquals(db.rpc.map(c => c.p_column).sort(), ["click_count", "open_count"]);
  assertEquals(db.rpc.every(c => c.p_campaign_id === 81), true);

  // A second pass (e.g. resume) claims nothing more.
  const again = await recordSentBatch(db.client, [sent("a")]);
  assertEquals(again.adopted, 0);
  assertEquals(db.rpc.length, 2);
});

Deno.test("an insert failure is reported and nothing is adopted", async () => {
  const db = fakeDb([{ resend_email_id: "a", event_type: "opened", campaign_id: null }], { failInsert: true });
  const r = await recordSentBatch(db.client, [sent("a")]);
  assertEquals(r.inserted, 0);
  assertEquals(r.adopted, 0);
  assertEquals(r.error, "sent insert: boom");
  assertEquals(db.rows[0].campaign_id, null);
});

Deno.test("empty batch does nothing", async () => {
  const db = fakeDb([]);
  assertEquals(await recordSentBatch(db.client, []), { inserted: 0, adopted: 0, error: null });
});

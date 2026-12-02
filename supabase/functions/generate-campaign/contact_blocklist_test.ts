// deno test supabase/functions/generate-campaign/contact_blocklist_test.ts

import { assertEquals } from "https://deno.land/std@0.168.0/testing/asserts.ts";
import { blockOptIns, dropBlocked, isBlockingEvent, loadBlockedEmails } from "./contact_blocklist.ts";

Deno.test("complaints and permanent bounces block; transient bounces and other events don't", () => {
  const ev = (event_type: string, bounce_type?: string) =>
    ({ event_type, recipient_email: "a@x.com", event_data: bounce_type ? { bounce_type } : null });
  assertEquals(isBlockingEvent(ev("complained")), true);
  assertEquals(isBlockingEvent(ev("bounced", "Permanent")), true);   // what Resend sends
  assertEquals(isBlockingEvent(ev("bounced", "permanent")), true);
  assertEquals(isBlockingEvent(ev("bounced", "hard")), true);
  assertEquals(isBlockingEvent(ev("bounced", "Transient")), false);
  assertEquals(isBlockingEvent(ev("bounced")), false);
  assertEquals(isBlockingEvent(ev("opened")), false);
});

// Paged read of campaign_events, as PostgREST answers .range().
function fakeDb(events: Array<Record<string, unknown>>, fail = false) {
  return {
    from(_t: string) {
      const q = {
        select() { return q; },
        in() { return q; },
        order() { return q; },
        range(from: number, to: number) {
          if (fail) return Promise.resolve({ data: null, error: { message: "down" } });
          return Promise.resolve({ data: events.slice(from, to + 1), error: null });
        },
      };
      return q;
    },
  };
}

Deno.test("loads blocked addresses across pages, normalised", async () => {
  const events = [
    ...Array.from({ length: 1000 }, (_, i) => ({ event_type: "bounced", recipient_email: `t${i}@x.com`, event_data: { bounce_type: "Transient" } })),
    { event_type: "bounced", recipient_email: " Hard@X.com ", event_data: { bounce_type: "Permanent" } },
    { event_type: "complained", recipient_email: "spam@x.com", event_data: null },
  ];
  const set = await loadBlockedEmails(fakeDb(events));
  assertEquals(set && [...set].sort(), ["hard@x.com", "spam@x.com"]);
});

Deno.test("a failed read returns null, not an empty list", async () => {
  assertEquals(await loadBlockedEmails(fakeDb([], true)), null);
});

Deno.test("sync keeps blocked addresses opted out even when Resend says subscribed", () => {
  const blocked = new Set(["hard@x.com"]);
  const { rows, keptOut } = blockOptIns([
    { email: "Hard@x.com", opted_in: true, source: "resend" },
    { email: "ok@x.com", opted_in: true, source: "resend" },
    { email: "gone@x.com", opted_in: false, source: "resend" },
  ], blocked);
  assertEquals(rows.map(r => [r.email, r.opted_in]), [["Hard@x.com", false], ["ok@x.com", true], ["gone@x.com", false]]);
  assertEquals(keptOut, 1);
  assertEquals(rows[0].source, "resend");
});

Deno.test("send drops blocked recipients", () => {
  const { recipients, dropped } = dropBlocked(
    [{ email: "ok@x.com" }, { email: "SPAM@x.com", name: "S" }], new Set(["spam@x.com"]));
  assertEquals(recipients, [{ email: "ok@x.com" }]);
  assertEquals(dropped, 1);
});

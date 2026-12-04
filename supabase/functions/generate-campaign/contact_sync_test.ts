import { assertEquals } from "https://deno.land/std@0.168.0/testing/asserts.ts";
import { syncedOptedIn } from "./contact_sync.ts";

Deno.test("an address opted out here (complaint / hard bounce) is not re-opted in by a subscribed Resend contact", () => {
  assertEquals(syncedOptedIn(false, true), false);
});

Deno.test("an unsubscribe in Resend opts the contact out", () => {
  assertEquals(syncedOptedIn(true, false), false);
  assertEquals(syncedOptedIn(true, true), false);
});

Deno.test("a contact opted in here, or new from Resend, stays / becomes opted in", () => {
  assertEquals(syncedOptedIn(false, false), true);
});

Deno.test("re-subscribe through the newsletter form survives the next sync", () => {
  // hard bounce → resend-webhook sets opted_in = false here; Resend still says subscribed
  let optedIn = false;
  optedIn = syncedOptedIn(false, !optedIn);
  assertEquals(optedIn, false, "sync must not undo the bounce opt-out");
  // the person signs up again: forms-submit upserts opted_in = true
  optedIn = true;
  optedIn = syncedOptedIn(false, !optedIn);
  assertEquals(optedIn, true, "sync must keep the fresh opt-in");
});

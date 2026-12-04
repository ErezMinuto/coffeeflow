// deno test supabase/functions/marketing-advisor/conversion_setup_test.ts
import { assert, assertEquals } from "https://deno.land/std@0.168.0/testing/asserts.ts";
import { buildConversionSetupBlock, fetchConversionSetupBlock, type ConversionActionInfo } from "./conversion_setup.ts";

const NOW = new Date("2026-12-02T12:00:00Z");
const fresh = "2026-12-02T03:00:00.000Z";
const act = (name: string, category: string, primary: boolean, status = "ENABLED", synced_at = fresh): ConversionActionInfo =>
  ({ name, category, status, origin: "WEBSITE", primary_for_goal: primary, synced_at });

const ACTIONS = [
  act("minuto - GA4 (web) purchase", "PURCHASE", true),
  act("Purchase (GAds-PyourSite)", "PURCHASE", false),
  act("Add to cart (www.minuto.co.il/cart)", "ADD_TO_CART", false),
  act("Add to cart (GAds-PyourSite) 1", "ADD_TO_CART", false),
  act("Old removed purchase", "PURCHASE", true, "REMOVED"),
];

Deno.test("double counting is called out with campaign and both actions", () => {
  const block = buildConversionSetupBlock({
    actions: ACTIONS, errors: [], now: NOW,
    doubleCounts: [{ campaign_id: "1", campaign_name: "PMax beans", campaign_status: "ENABLED", purchase_actions: 2,
      action_names: ["Purchase (GAds-PyourSite)", "minuto - GA4 (web) purchase"] }],
    counted: [
      { campaign_id: "1", campaign_name: "PMax beans", campaign_status: "ENABLED", action_name: "Purchase (GAds-PyourSite)", category: "PURCHASE", counted_via: "custom goal: PYS" },
      { campaign_id: "1", campaign_name: "PMax beans", campaign_status: "ENABLED", action_name: "minuto - GA4 (web) purchase", category: "PURCHASE", counted_via: "custom goal: PYS" },
      { campaign_id: "2", campaign_name: "Paused one", campaign_status: "PAUSED", action_name: "x", category: "PURCHASE", counted_via: "goal: PURCHASE / WEBSITE" },
    ],
  });
  assert(block.includes("PURCHASES DOUBLE COUNTED"), block);
  assert(block.includes('"PMax beans" (ENABLED): 2 purchase actions — Purchase (GAds-PyourSite) + minuto - GA4 (web) purchase'), block);
  assert(block.includes("owner's decision"), "the advisor must not claim to change conversion actions");
  assert(block.includes("Purchase (GAds-PyourSite) (via custom goal)"), block);
  assert(!block.includes("Paused one"), "only ENABLED campaigns in the per-campaign list");
});

Deno.test("account list: enabled only, primary/secondary, duplicate categories flagged", () => {
  const block = buildConversionSetupBlock({ actions: ACTIONS, doubleCounts: [], counted: [], errors: [], now: NOW });
  assert(block.includes("No campaign counts more than one PURCHASE action"), block);
  assert(block.includes("minuto - GA4 (web) purchase — PURCHASE — Primary — WEBSITE"), block);
  assert(block.includes("Purchase (GAds-PyourSite) — PURCHASE — Secondary"), block);
  assert(!block.includes("Old removed purchase"), "removed actions are not listed");
  assert(block.includes("Tracked by more than one action: PURCHASE (2), ADD_TO_CART (2)"), block);
  assert(!block.includes("OUT OF DATE"), "fresh sync is not flagged");
});

Deno.test("stale sync is flagged (the 2026-10-10 freeze)", () => {
  const block = buildConversionSetupBlock({
    actions: [act("a", "PURCHASE", true, "ENABLED", "2026-10-10T20:24:04.280Z")],
    doubleCounts: [], counted: [], errors: [], now: NOW,
  });
  assert(block.includes("53 days ago, MAY BE OUT OF DATE"), block);
});

Deno.test("missing views / unreadable tables degrade to UNKNOWN, never a false all-clear", () => {
  const block = buildConversionSetupBlock({ actions: null, doubleCounts: null, counted: null, errors: ["double count: relation does not exist"], now: NOW });
  assert(block.includes("UNKNOWN"), block);
  assert(block.includes("not available yet"), block);
  assert(!block.includes("No campaign counts more than one"), "must not claim no double counting when it could not check");
  assert(block.includes("relation does not exist"), block);
  assertEquals(buildConversionSetupBlock({ actions: [], doubleCounts: [], counted: [], errors: [], now: NOW })
    .includes("No conversion actions synced yet"), true);
});

Deno.test("fetchConversionSetupBlock never throws when the client does", async () => {
  const throwing = { from: () => { throw new Error("boom"); } } as any;
  const block = await fetchConversionSetupBlock(throwing, NOW).catch((e) => `THREW ${e}`);
  assert(!block.startsWith("THREW"), block);
  assert(block.includes("UNKNOWN"), block);
});

import { assert, assertEquals } from "https://deno.land/std@0.168.0/testing/asserts.ts";
import {
  adjustItems, adjustQuoteBody, applyBulkPricing, type CatalogRow, convertBody, type OrderItem, poTotalMismatch, quoteMatches, findDoc, isWeizmannEmail, matchPo, matchPoForOrder, mflowDate, normalisePhone, normalisePoNumber,
  quoteBody, sellNotes, SHIPPING_PRODUCT_ID, totals, validateRequest, WEIZMANN_CONTACT_ID,
} from "./logic.ts";

const catalog: CatalogRow[] = [
  { product_id: 951915, name: "אריסטו 330 גרם", active: true, product_type: "variable", unit_id: 370, tax_id: null,
    variations: [{ variation_id: 2416768, name: "פולים שלמים", price_inc_tax: 59 }, { variation_id: 2416769, name: "לאספרסו", price_inc_tax: 59 }] },
  { product_id: 952007, name: "ונטו דלוקס 1 ק״ג", active: true, product_type: "single", unit_id: 370, tax_id: null,
    variations: [{ variation_id: null, name: "", price_inc_tax: 131 }] },
  { product_id: 1, name: "inactive", active: false, product_type: "single", unit_id: 370, tax_id: null, variations: [{ variation_id: null, name: "", price_inc_tax: 10 }] },
];
const good = {
  name: "נועה לוי", phone: "050-123-4567", email: "Noa.Levi@weizmann.ac.il", building: "זיסקינד", floor: "2", room: "214",
  items: [{ product_id: 951915, variation_id: 2416768, qty: 4 }],
};

Deno.test("phone: Israeli mobiles only, normalised", () => {
  assertEquals(normalisePhone("050-123-4567"), "0501234567");
  assertEquals(normalisePhone("+972 52 468 4939"), "0524684939");
  assertEquals(normalisePhone("08-9341234"), null);
  assertEquals(normalisePhone(123), null);
});

Deno.test("email: weizmann.ac.il and its subdomains only", () => {
  assert(isWeizmannEmail("a@weizmann.ac.il"));
  assert(isWeizmannEmail("a@mail.weizmann.ac.il"));
  assert(!isWeizmannEmail("a@notweizmann.ac.il"));
  assert(!isWeizmannEmail("a@weizmann.ac.il.evil.com"));
  assert(!isWeizmannEmail("a@gmail.com"));
});

Deno.test("totals: ₪30 shipping below ₪300, free from ₪300", () => {
  assertEquals(totals([{ qty: 4, unit_price: 59 }]), { subtotal: 236, shipping: 30, total: 266 });
  assertEquals(totals([{ qty: 3, unit_price: 100 }]), { subtotal: 300, shipping: 0, total: 300 });
  assertEquals(totals([{ qty: 1, unit_price: 299.99 }]).shipping, 30);
});

Deno.test("validateRequest: prices come from the catalog, not the browser", () => {
  const r = validateRequest({ ...good, items: [{ product_id: 951915, variation_id: 2416768, qty: 4, unit_price: 1 }] }, catalog);
  assert(r.ok);
  if (r.ok) {
    assertEquals(r.value.items[0].unit_price, 59);
    assertEquals(r.value.total, 266);
    assertEquals(r.value.requester_email, "noa.levi@weizmann.ac.il");
    assertEquals(r.value.requester_phone, "0501234567");
  }
});

Deno.test("validateRequest: rejects bad email, unknown/inactive product, wrong variation, bad qty, duplicates", () => {
  const bad = (patch: Record<string, unknown>) => validateRequest({ ...good, ...patch }, catalog);
  assertEquals(bad({ email: "x@gmail.com" }).ok, false);
  assertEquals(bad({ items: [{ product_id: 1, variation_id: null, qty: 1 }] }).ok, false);
  assertEquals(bad({ items: [{ product_id: 951915, variation_id: 999, qty: 1 }] }).ok, false);
  assertEquals(bad({ items: [{ product_id: 951915, variation_id: 2416768, qty: 0 }] }).ok, false);
  assertEquals(bad({ items: [{ product_id: 951915, variation_id: 2416768, qty: 1.5 }] }).ok, false);
  assertEquals(bad({ items: [{ product_id: 951915, variation_id: 2416768, qty: 1 }, { product_id: 951915, variation_id: 2416768, qty: 2 }] }).ok, false);
  assertEquals(bad({ items: [] }).ok, false);
  const r = bad({ room: "", phone: "1" });
  assert(!r.ok && r.errors.includes("room") && r.errors.includes("phone"));
});

Deno.test("sellNotes: the existing layout, escaped, PO appended", () => {
  const n = sellNotes({ requester_name: "א <b>", requester_phone: "0501234567", building: "זיסקינד", floor: "2", room: "214" }, "82600889");
  assertEquals(n, "<p>א &lt;b&gt;</p>\n<p>050-1234567</p>\n<p>מכון ויצמן, הרצל 234 רחובות<br />בניין זיסקינד קומה 2 חדר 214</p>\n<p>הזמנת רכש 82600889</p>");
  assert(!sellNotes({ requester_name: "a", requester_phone: "0501234567", building: "b", floor: "1", room: "2" }).includes("הזמנת רכש"));
});

Deno.test("mflowDate: d/m/Y H:i in Israel time", () => {
  assertEquals(mflowDate(new Date("2026-12-04T08:05:00Z")), "04/12/2026 10:05");
});

Deno.test("quoteBody: existing Weizmann contact, shipping line only below ₪300", () => {
  const r = validateRequest(good, catalog);
  assert(r.ok);
  if (!r.ok) return;
  const b = quoteBody(r.value, catalog, new Date("2026-12-04T08:05:00Z")) as any;
  assertEquals(b.contact_id, WEIZMANN_CONTACT_ID);
  assertEquals(b.doc_type, "quotation");
  assertEquals(b.final_total, 266);
  assertEquals(b.sell_items.length, 2);
  assertEquals(b.sell_items[0], { product_id: 951915, variation_id: 2416768, type: "variable", quantity: 4, unit_id: 370, unit_price: 59, is_tax_inclusive: true, tax_id: 328 });
  assertEquals(b.sell_items[1].product_id, SHIPPING_PRODUCT_ID);
  assertEquals(b.sell_items[1].unit_price, 30);
  assert(!("contact_name" in b) && !("change_contact_name" in b));

  const big = validateRequest({ ...good, items: [{ product_id: 952007, variation_id: null, qty: 3 }] }, catalog);
  assert(big.ok);
  if (!big.ok) return;
  const b2 = quoteBody(big.value, catalog, new Date()) as any;
  assertEquals(b2.sell_items.length, 1);
  assertEquals(b2.sell_items[0].type, "single");
  assert(!("variation_id" in b2.sell_items[0]));
  assertEquals(b2.final_total, 393);
});

Deno.test("convertBody: keeps line ids and prices, targets tax_invoice", () => {
  const sell = { final_total: 266, sell_items: [
    { id: 11, product_id: 951915, variation_id: 2416768, type: "variable", quantity: 4, unit_id: 370, unit_price_inc_tax: 59, tax_id: 328 },
    { id: 12, product_id: 972225, variation_id: null, type: "single", quantity: 1, unit_id: 370, unit_price_inc_tax: 30, tax_id: 328 },
  ] };
  const b = convertBody(sell, "<p>x</p>", new Date()) as any;
  assertEquals(b.converting_doc, true);
  assertEquals(b.doc_type, "tax_invoice");
  assertEquals(b.is_draft_request, false);
  assertEquals(b.final_total, 266);
  assertEquals(b.sell_items.map((l: any) => l.id), [11, 12]);
  assertEquals(b.sell_items[1].unit_price, 30);
  assert(!("variation_id" in b.sell_items[1]));
});

Deno.test("findDoc: newest live document of the kind", () => {
  const sell = { documents: [
    { id: 1, doc_type: 5, doc_type_label: "Quotation", document_no: "5288", doc_url: "q", status: "closed" },
    { id: 2, doc_type: 2, doc_type_label: "Tax Invoice", document_no: "2877", doc_url: "t", status: "open" },
    { id: 3, doc_type: 3, doc_type_label: "Receipt", document_no: "3296", doc_url: "r", status: "closed" },
  ] };
  assertEquals(findDoc(sell, "quotation"), { id: 1, no: "5288", url: "q" });
  assertEquals(findDoc(sell, "tax_invoice"), { id: 2, no: "2877", url: "t" });
  assertEquals(findDoc({ documents: [] }, "tax_invoice"), null);
});

Deno.test("matchPo: auto-match only on number + unique total + name", () => {
  const open = [
    { id: "a", requester_name: "ד״ר נועה לוי", total: 266 },
    { id: "b", requester_name: "אבי כהן", total: 702 },
    { id: "c", requester_name: "מיכל דוד", total: 702 },
  ];
  assertEquals(matchPo({ po_number: "4500871236", total: 266, requester_name: "נועה לוי" }, open).order_id, "a");
  assertEquals(matchPo({ po_number: "4500871236", total: 702, requester_name: "אבי כהן" }, open).order_id, "b");
  // same total, no name → review
  const m1 = matchPo({ po_number: "4500871236", total: 702, requester_name: null }, open);
  assertEquals(m1.order_id, null);
  assertEquals(m1.candidates.sort(), ["b", "c"]);
  // name differs → review even though the total is unique
  assertEquals(matchPo({ po_number: "1234567", total: 266, requester_name: "יונתן בר" }, open).order_id, null);
  // no PO number → never auto
  assertEquals(matchPo({ po_number: null, total: 266, requester_name: "נועה לוי" }, open).order_id, null);
  // no open quote with that total
  assertEquals(matchPo({ po_number: "1234567", total: 999, requester_name: "נועה לוי" }, open).candidates, []);
});

Deno.test("normalisePoNumber: digits only, sane length", () => {
  assertEquals(normalisePoNumber("PO 4500-871236"), "4500871236");
  assertEquals(normalisePoNumber(82600889), "82600889");
  assertEquals(normalisePoNumber("12"), null);
  assertEquals(normalisePoNumber(null), null);
});

Deno.test("capsules: ₪16 from 10 packs across all capsule types together, else ₪18", () => {
  const caps = (id: number): CatalogRow => ({
    product_id: id, name: `caps ${id}`, active: true, product_type: "single", unit_id: 370, tax_id: null,
    variations: [{ variation_id: null, name: "", price_inc_tax: 18 }], bulk_group: "capsules", bulk_min_qty: 10, bulk_price: 16,
  });
  const cat = [...catalog, caps(952674), caps(952673), caps(952671)];
  const order = (a: number, b: number, c: number) => validateRequest({ ...good, items: [
    ...(a ? [{ product_id: 952674, variation_id: null, qty: a }] : []),
    ...(b ? [{ product_id: 952673, variation_id: null, qty: b }] : []),
    ...(c ? [{ product_id: 952671, variation_id: null, qty: c }] : []),
    { product_id: 951915, variation_id: 2416768, qty: 1 },
  ] }, cat);
  const r1 = order(4, 3, 3);              // 10 packs together → ₪16 each
  assert(r1.ok);
  if (r1.ok) {
    assertEquals(r1.value.items.filter(i => i.product_id !== 951915).map(i => i.unit_price), [16, 16, 16]);
    assertEquals(r1.value.items.find(i => i.product_id === 951915)!.unit_price, 59);   // coffee untouched
    assertEquals(r1.value.subtotal, 10 * 16 + 59);
  }
  const r2 = order(4, 3, 2);              // 9 packs → ₪18
  assert(r2.ok);
  if (r2.ok) assertEquals(r2.value.items.filter(i => i.product_id !== 951915).map(i => i.unit_price), [18, 18, 18]);
  const r3 = order(10, 0, 0);             // one type alone reaching 10 also counts
  assert(r3.ok);
  if (r3.ok) assertEquals(r3.value.items[0].unit_price, 16);
});

Deno.test("applyBulkPricing never raises a price", () => {
  const row: CatalogRow = { product_id: 7, name: "x", active: true, product_type: "single", unit_id: 370, tax_id: null,
    variations: [{ variation_id: null, name: "", price_inc_tax: 10 }], bulk_group: "g", bulk_min_qty: 1, bulk_price: 12 };
  const out = applyBulkPricing([{ product_id: 7, variation_id: null, name: "x", variation_name: null, qty: 5, unit_price: 10 }], [row]);
  assertEquals(out[0].unit_price, 10);
});

Deno.test("matchPoForOrder: customer upload attaches on PO number + exact total; name not required", () => {
  const order = { id: "o1", requester_name: "נועה לוי", total: 266 };
  assertEquals(matchPoForOrder({ po_number: "4500871236", total: 266, requester_name: null }, order).order_id, "o1");
  assertEquals(matchPoForOrder({ po_number: "4500871236", total: 266, requester_name: "someone else" }, order).order_id, "o1");
  const wrongTotal = matchPoForOrder({ po_number: "4500871236", total: 270, requester_name: null }, order);
  assertEquals(wrongTotal.order_id, null);
  assertEquals(wrongTotal.candidates, ["o1"]);
  assertEquals(matchPoForOrder({ po_number: null, total: 266, requester_name: null }, order).order_id, null);
  assertEquals(matchPoForOrder({ po_number: "4500871236", total: null, requester_name: null }, order).order_id, null);
});

// ── PO smaller than the quote ───────────────────────────────────────────────
// The real case (2026-12-20): 2 filters + 1 tablets + ₪30 shipping quoted at ₪216,
// the PO says ₪153.99 (one filter).
const jura: OrderItem[] = [
  { product_id: 952221, variation_id: null, name: "פילטר", variation_name: null, qty: 2, unit_price: 62 },
  { product_id: 1220578, variation_id: null, name: "טבליות", variation_name: null, qty: 1, unit_price: 62 },
];

Deno.test("poTotalMismatch: rounding passes, ₪1 or more is a mismatch, unknown is not checked", () => {
  assert(!poTotalMismatch(784.02, 784));
  assert(!poTotalMismatch(153.99, 154));
  assert(poTotalMismatch(153.99, 216));
  assert(poTotalMismatch("471.58", 524));
  assert(!poTotalMismatch(null, 216));
  assert(!poTotalMismatch("", 216));
});

Deno.test("adjustItems: the real case lands on the PO total, shipping kept", () => {
  const r = adjustItems(jura, [{ product_id: 952221, variation_id: null, qty: 1 }], 153.99);
  assert(r.ok);
  if (r.ok) {
    assertEquals(r.value.items.map((i) => i.qty), [1, 1]);
    assertEquals([r.value.subtotal, r.value.shipping, r.value.total], [124, 30, 154]);
  }
});

Deno.test("adjustItems: only decreases, at least one line, total must equal the PO", () => {
  const up = adjustItems(jura, [{ product_id: 952221, variation_id: null, qty: 3 }], 216);
  assert(!up.ok);
  const none = adjustItems(jura, [{ product_id: 952221, qty: 0 }, { product_id: 1220578, qty: 0 }], 30);
  assert(!none.ok);
  const same = adjustItems(jura, [{ product_id: 952221, qty: 2 }], 216);
  assert(!same.ok);
  // Two filters, no tablets, is also ₪154: the total alone cannot tell which line
  // the PO dropped, so staff pick the lines from the PO itself.
  assert(adjustItems(jura, [{ product_id: 1220578, qty: 0 }], 153.99).ok);
  const off = adjustItems(jura, [{ product_id: 952221, qty: 0 }], 153.99); // tablets alone = 62+30 = 92
  assert(!off.ok);
  assert(!adjustItems(jura, [{ product_id: 999, qty: 0 }], 154).ok);
  assert(!adjustItems(jura, [{ product_id: 952221, qty: 1.5 }], 154).ok);
  assert(!adjustItems(jura, [{ product_id: 952221, qty: 1 }], null).ok);
  assert(!adjustItems(jura, [], 154).ok);
});

Deno.test("adjustItems: going below ₪300 adds ₪30 shipping; capsules keep the quoted ₪16", () => {
  const caps: OrderItem[] = [{ product_id: 5, variation_id: 50, name: "קפסולות", variation_name: "x", qty: 20, unit_price: 16 }];
  const r = adjustItems(caps, [{ product_id: 5, variation_id: 50, qty: 5 }], 110);
  assert(r.ok);
  if (r.ok) assertEquals([r.value.items[0].unit_price, r.value.shipping, r.value.total], [16, 30, 110]);
});

const mflowSell = {
  final_total: 216,
  sell_items: [
    { id: 11, product_id: 952221, variation_id: null, type: "single", quantity: "2.0000", unit_id: 370, unit_price_inc_tax: "62.0000", tax_id: 328 },
    { id: 12, product_id: 1220578, variation_id: null, type: "single", quantity: "1.0000", unit_id: 370, unit_price_inc_tax: "62.0000", tax_id: 328 },
    { id: 13, product_id: SHIPPING_PRODUCT_ID, variation_id: null, type: "single", quantity: "1.0000", unit_id: 370, unit_price_inc_tax: "30.0000", tax_id: 328 },
  ],
};

Deno.test("adjustQuoteBody: rewrites quantities on the same lines, stays a quotation", () => {
  const a = adjustItems(jura, [{ product_id: 952221, variation_id: null, qty: 1 }], 153.99);
  assert(a.ok);
  if (!a.ok) return;
  const r = adjustQuoteBody(mflowSell, jura, a.value, "notes", new Date("2026-12-20T10:00:00Z"));
  assert(r.ok);
  if (!r.ok) return;
  assertEquals(r.body.doc_type, "quotation");
  assertEquals(r.body.converting_doc, undefined);
  assertEquals(r.body.contact_id, WEIZMANN_CONTACT_ID);
  assertEquals(r.body.final_total, 154);
  const lines = r.body.sell_items as Record<string, unknown>[];
  assertEquals(lines.map((l) => [l.id, l.quantity, l.unit_price]), [[11, 1, 62], [12, 1, 62], [13, 1, 30]]);
});

Deno.test("adjustQuoteBody: a removed line is left out; shipping added when it becomes due", () => {
  const big: OrderItem[] = [
    { product_id: 1, variation_id: null, name: "a", variation_name: null, qty: 2, unit_price: 131 },
    { product_id: 2, variation_id: 7, name: "b", variation_name: "v", qty: 1, unit_price: 59 },
  ];
  const sell = { sell_items: [
    { id: 1, product_id: 1, variation_id: null, quantity: 2, unit_price_inc_tax: 131 },
    { id: 2, product_id: 2, variation_id: 7, quantity: 1, unit_price_inc_tax: 59 },
  ] };
  const a = adjustItems(big, [{ product_id: 2, variation_id: 7, qty: 0 }, { product_id: 1, qty: 1 }], 161);
  assert(a.ok);
  if (!a.ok) return;
  const r = adjustQuoteBody(sell, big, a.value, "n", new Date());
  assert(r.ok);
  if (!r.ok) return;
  const lines = r.body.sell_items as Record<string, unknown>[];
  assertEquals(lines.length, 2);
  assertEquals([lines[0].id, lines[0].quantity], [1, 1]);
  assertEquals([lines[1].id, lines[1].product_id, lines[1].unit_price], [undefined, SHIPPING_PRODUCT_ID, 30]);
});

Deno.test("adjustQuoteBody: refuses when MFlow is not what the order says", () => {
  const a = adjustItems(jura, [{ product_id: 952221, qty: 1 }], 154);
  assert(a.ok);
  if (!a.ok) return;
  const priced = structuredClone(mflowSell); priced.sell_items[0].unit_price_inc_tax = "59.0000";
  assert(!adjustQuoteBody(priced, jura, a.value, "n", new Date()).ok);
  const edited = structuredClone(mflowSell); edited.sell_items[0].quantity = "3.0000";
  assert(!adjustQuoteBody(edited, jura, a.value, "n", new Date()).ok);
  const extra = structuredClone(mflowSell); extra.sell_items.push({ ...extra.sell_items[0], id: 99, product_id: 4242 });
  assert(!adjustQuoteBody(extra, jura, a.value, "n", new Date()).ok);
  const missing = structuredClone(mflowSell); missing.sell_items.splice(1, 1);
  assert(!adjustQuoteBody(missing, jura, a.value, "n", new Date()).ok);
});

Deno.test("quoteMatches: checks total, quantities and shipping after the update", () => {
  const a = adjustItems(jura, [{ product_id: 952221, qty: 1 }], 154);
  assert(a.ok);
  if (!a.ok) return;
  const good = structuredClone(mflowSell); good.final_total = 154; good.sell_items[0].quantity = "1.0000";
  assertEquals(quoteMatches(good, a.value), null);
  assert(quoteMatches(mflowSell, a.value) !== null);                 // nothing changed
  const kept = structuredClone(good); kept.final_total = 216;
  assert(quoteMatches(kept, a.value) !== null);
  const noShip = structuredClone(good); noShip.sell_items.pop();
  assert(quoteMatches(noShip, a.value) !== null);
});

import { assert, assertEquals } from "https://deno.land/std@0.168.0/testing/asserts.ts";
import {
  applyBulkPricing, type CatalogRow, convertBody, findDoc, isWeizmannEmail, matchPo, matchPoForOrder, mflowDate, normalisePhone, normalisePoNumber,
  quoteBody, sellNotes, SHIPPING_PRODUCT_ID, shortfalls, stockAt, stockKey, stockManaged, totals, validateRequest, WEIZMANN_CONTACT_ID,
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

Deno.test("stock: managed flag read from either field, unknown stays null", () => {
  assertEquals(stockManaged({ enable_stock: 1 }), true);
  assertEquals(stockManaged({ enable_stock: 0 }), false);
  assertEquals(stockManaged({ manage_stock: true }), true);
  assertEquals(stockManaged({ name: "x" }), null);
  assertEquals(stockManaged(null), null);
});

Deno.test("stock: quantity at our location, single and variable", () => {
  const single = { success: true, data: { stocks: [{ location_id: 1, quantity: 9 }, { location_id: 707, quantity: "1.0000" }] } };
  assertEquals(stockAt(single, 707, null), 1);
  const variable = { data: { variations: [{ variation_id: 5, stocks: [{ location_id: 707, quantity: 3 }] }, { id: 6, stocks: [{ location_id: 707, quantity: -2 }] }] } };
  assertEquals(stockAt(variable, 707, 5), 3);
  assertEquals(stockAt(variable, 707, 6), 0);
  assertEquals(stockAt(variable, 707, 7), null);
  assertEquals(stockAt(single, 999, null), null);
  assertEquals(stockAt({}, 707, null), null);
});

Deno.test("stock: only lines above a known stock are short", () => {
  const items = [
    { product_id: 1, variation_id: null, qty: 2 },
    { product_id: 2, variation_id: 9, qty: 5 },
    { product_id: 3, variation_id: null, qty: 4 },
  ];
  const avail = new Map<string, number | null>([[stockKey(1, null), 1], [stockKey(2, 9), 5], [stockKey(3, null), null]]);
  assertEquals(shortfalls(items, avail), [{ product_id: 1, variation_id: null, available: 1 }]);
});

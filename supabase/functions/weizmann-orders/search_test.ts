import { assertEquals } from "https://deno.land/std@0.168.0/testing/asserts.ts";
import {
  catalogLines, cleanQuery, dedupeShop, isAvailable, keywordMatches, mergeResults, mflowList, orderFrequency, parseIds,
  pickMflowMatch, type ShopProduct, wooPrice,
} from "./search.ts";

const p = (woo_id: number, name: string, extra: Partial<ShopProduct> = {}): ShopProduct =>
  ({ woo_id, name, categories: null, sku: null, price: null, image_url: null, permalink: null, ...extra });

Deno.test("cleanQuery collapses whitespace and caps length", () => {
  assertEquals(cleanQuery("  מסיר   אבנית \n"), "מסיר אבנית");
  assertEquals(cleanQuery(42), "");
  assertEquals(cleanQuery("x".repeat(500)).length, 120);
});

Deno.test("dedupeShop keeps one row per woo_id, sorted, drops nameless", () => {
  const out = dedupeShop([p(3, "c"), p(1, "a"), p(3, "c2"), p(2, "")]);
  assertEquals(out.map((r) => r.woo_id), [1, 3]);
  assertEquals(out[1].name, "c");
});

Deno.test("catalogLines strips separators from names and categories", () => {
  assertEquals(catalogLines([p(5, "a|b\nc", { categories: ["ניקוי", "x|y"] })]), "5|a b c|ניקוי, x y");
});

Deno.test("parseIds keeps known ids in order, no duplicates, max 12", () => {
  const known = new Set([1, 2, 3]);
  assertEquals(parseIds('sure {"ids":[3,"1",9,3,2]}', known), [3, 1, 2]);
  assertEquals(parseIds("no json", known), []);
  assertEquals(parseIds('{"ids":"x"}', known), []);
  const many = new Set(Array.from({ length: 20 }, (_, i) => i));
  assertEquals(parseIds(JSON.stringify({ ids: [...many] }), many).length, 12);
});

Deno.test("keywordMatches: barcode first, then every word in the name", () => {
  const rows = [
    p(1, "מסיר אבנית אקולוגי למכונות קפה Eco Klear", { sku: "7290019907459" }),
    p(2, "נוזל מליטה להסרת אבנית", { sku: "4006508217700" }),
    p(3, "טבליות Eco Klear", {}),
  ];
  assertEquals(keywordMatches(rows, "7290019907459"), [1]);
  assertEquals(keywordMatches(rows, "eco klear"), [1, 3]);
  assertEquals(keywordMatches(rows, "אבנית"), [1, 2]);
  assertEquals(keywordMatches(rows, " "), []);
});

Deno.test("mergeResults puts AI picks first and dedupes", () => {
  assertEquals(mergeResults([5, 2], [2, 7]), [5, 2, 7]);
});

Deno.test("wooPrice parses text prices", () => {
  assertEquals(wooPrice("45.90"), 45.9);
  assertEquals(wooPrice(""), null);
  assertEquals(wooPrice("0"), null);
  assertEquals(wooPrice(null), null);
});

Deno.test("orderFrequency counts products across orders", () => {
  const m = orderFrequency([{ items: [{ product_id: 1 }, { product_id: 2 }] }, { items: [{ product_id: 1 }] }, { items: null }]);
  assertEquals(m.get(1), 2);
  assertEquals(m.get(2), 1);
});

Deno.test("mflowList finds the product list in the usual shapes", () => {
  const list = [{ id: 1, name: "a" }];
  assertEquals(mflowList({ data: list }), list);
  assertEquals(mflowList({ data: { list } }), list);
  assertEquals(mflowList({ data: { data: list } }), list);
  assertEquals(mflowList({ data: { message: "x" } }), []);
});

Deno.test("pickMflowMatch: unique SKU, else unique exact name, else null", () => {
  const list = [{ id: 10, sku: "111", name: "A" }, { id: 11, sku: "222", name: "B" }, { id: 12, sku: "333", name: "B" }];
  assertEquals(pickMflowMatch(list, "111", "zzz"), 10);
  assertEquals(pickMflowMatch(list, null, "A"), 10);
  assertEquals(pickMflowMatch(list, null, "B"), null);
  assertEquals(pickMflowMatch(list, "999", "nope"), null);
});

Deno.test("isAvailable: in stock and not hidden only", () => {
  assertEquals(isAvailable({ stock_status: "instock", catalog_visibility: "visible" }), true);
  assertEquals(isAvailable({ stock_status: "instock", catalog_visibility: "search" }), true);
  assertEquals(isAvailable({ stock_status: "instock", catalog_visibility: null }), true);
  assertEquals(isAvailable({ stock_status: "outofstock", catalog_visibility: "visible" }), false);
  assertEquals(isAvailable({ stock_status: "onbackorder", catalog_visibility: "visible" }), false);
  assertEquals(isAvailable({ stock_status: "instock", catalog_visibility: "hidden" }), false);
  assertEquals(isAvailable({ stock_status: null, catalog_visibility: "visible" }), false);
});

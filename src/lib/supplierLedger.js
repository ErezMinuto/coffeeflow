// The bookkeeper's SUPPLIERS ledger (כרטסת ספקים) vs card charges and bank
// payments: is every expense booked?
//
// From Oct 2026 the bookkeeper sends a suppliers ledger instead of the expense
// accounts ledger (Sept 2026, ledgerReconcile.js). Same Hashavshevet export and
// the same parser, but a different shape:
//   • one section per SUPPLIER (account_key = its ע.מ, or a 30xx code), not
//     per expense account (6002 קניות …)
//   • an invoice is a CREDIT to the supplier (negative), counter account = the
//     expense account (6002, 6201, 7011 …), amount INCLUDING VAT
//   • a payment is a DEBIT (positive), counter account = the bank (10011) or a
//     card (17113, 171131, 18177, 13757)
//   • a credit note is the opposite sign of an invoice; a reversal is +x / −x
// Purchases from merchants WITHOUT a supplier account (fuel, supermarkets,
// online subscriptions) are booked straight to an expense account and never
// appear in this ledger; those charges are listed apart, not as "not booked".

import { findReversals } from './ledgerReconcile';

const clean = (v) => (v == null ? '' : String(v).replace(/[‎‏]/g, '').trim());
const isExpenseAccount = (a) => /^[5-8]\d{3}$/.test(clean(a));       // 6002, 6201, 7011 …
const isMoneyAccount = (a) => /^1\d{4,5}$/.test(clean(a));          // 10011 bank, 17113 / 18177 / 13757 cards

/** 'suppliers' when the sections are suppliers, else 'expenses' (the Sept 2026 layout). */
export function ledgerKind(lines) {
  if (!lines?.length) return 'expenses';
  const expenseSections = lines.filter((l) => isExpenseAccount(l.account_key)).length;
  return expenseSections / lines.length < 0.5 ? 'suppliers' : 'expenses';
}

// Name matching between a card merchant / bank description and a supplier
// account. Stricter than ledgerReconcile.namesMatch: words that many Israeli
// company names share would join unrelated suppliers.
const STOP = new Set([
  'בע"מ', 'בעמ', "בע''מ", 'ltd', 'בע', 'מ', 'ושות', 'קפה', 'cafe', 'coffee', 'חברה', 'למסחר',
  'ציוד', 'שיווק', 'ושיווק', 'יבוא', 'הפצה', 'שרותי', 'שירותי', 'שירותים', 'מערכות', 'ישראל',
  'סחר', 'מוצרי', 'תעשיות', 'טכנולוגיות', 'אחזקות', 'השקעות', 'בית', 'הום', 'ובניו', 'צמרת',
  // branch towns in card merchant names ("יוניברס רחובות" is not the Rehovot water company)
  'רחובות', 'ציונה', 'תקוה', 'תקווה', 'גני', 'מזכרת', 'בתיה', 'ראשון', 'לציון', 'ראשל"צ', 'ראשלצ',
  'אביב', 'ירושלים', 'חיפה', 'אילת', 'נתניה', 'הרצליה', 'פתח', 'מודיעין', 'אשדוד', 'יבנה',
]);
const tokens = (s) => clean(s).toLowerCase()
  .replace(/["'״׳.,()\-–/*]/g, ' ').split(/\s+/)
  .filter((t) => t.length >= 3 && !STOP.has(t));
export function supplierNameMatch(merchant, supplierName) {
  const ts = new Set(tokens(supplierName));
  return tokens(merchant).some((t) => ts.has(t));
}

const dayDiff = (a, b) => (Date.parse(a) - Date.parse(b)) / 86400000;   // signed: a − b
const fits = (x, y) => Math.abs(x - y) <= 1;

/**
 * Ledger lines → the bookings an expense can be found in. Amounts are made
 * positive in the direction of an expense (an invoice or a payment out), so a
 * card charge or bank payment compares directly; a credit note / refund is
 * negative.
 *   invoices: counter = expense account, value = −amount (incl. VAT)
 *   payments: counter = bank / card,     value = +amount
 */
export function supplierBookings(lines) {
  const reversed = findReversals(lines);
  const out = [];
  lines.forEach((l, i) => {
    if (reversed.has(i) || !l.amount || !l.doc_date) return;
    const name = l.account_name || l.details || '';
    if (isExpenseAccount(l.counter_account)) out.push({ line: l, kind: 'invoice', value: -l.amount, name });
    else if (isMoneyAccount(l.counter_account)) out.push({ line: l, kind: 'payment', value: l.amount, name });
  });
  return out;
}

// 2–4 invoices of one supplier that add up to the amount (a card charge or a
// transfer that settles several invoices). The largest dozen only, to stay fast.
function findSum(cands, amount) {
  const g = cands.slice(0, 12);
  const search = (start, picked, sum) => {
    if (picked.length >= 2 && fits(sum, amount)) return picked;
    if (picked.length === 4) return null;
    for (let i = start; i < g.length; i++) {
      const r = search(i + 1, [...picked, g[i]], sum + g[i].value);
      if (r) return r;
    }
    return null;
  };
  return search(0, [], 0);
}

const groupBy = (arr, key) => {
  const m = new Map();
  for (const x of arr) { const k = key(x); if (!m.has(k)) m.set(k, []); m.get(k).push(x); }
  return m;
};

/**
 * Card charges vs a suppliers ledger. Each booking is used once.
 *   1. a card payment line of that card, same amount, ≤ 7 days
 *   2. a supplier whose name matches: one of its bookings of the same amount, or
 *      2–4 of its invoices adding up to it (dated 30 days before … 10 after)
 *   3. the name matches but no amount fits → `differs`, with that supplier's
 *      bookings around the date, for a person to look at
 *   4. no supplier by that name → `noAccount` (booked elsewhere, or not at all);
 *      an invoice of the same amount ≤ 3 days apart is offered as a `hint` only
 * charges: [{ card, txn_date, merchant, txn_amount }]; periods: [{ from, to }]
 * → { booked: [{ card, bookings, rule }], differs: [{ card, supplier, bookings }],
 *     noAccount: [{ card, hint }], outside }
 */
export function reconcileCardSuppliers(charges, ledgerLines, periods) {
  const bookings = supplierBookings(ledgerLines);
  const used = new Set();
  const inPeriod = (d) => !!d && periods.some((p) => d >= p.from && d <= p.to);
  const checkable = charges.filter((c) => inPeriod(c.txn_date));
  const done = new Map();   // charge → result
  const free = (b) => !used.has(b);

  // 1. paid with this card, booked as a payment
  for (const c of checkable) {
    const b = bookings
      .filter((x) => free(x) && x.kind === 'payment' && c.card && clean(x.line.counter_account).includes(c.card)
        && fits(x.value, c.txn_amount) && Math.abs(dayDiff(x.line.doc_date, c.txn_date)) <= 7)
      .sort((a, z) => Math.abs(dayDiff(a.line.doc_date, c.txn_date)) - Math.abs(dayDiff(z.line.doc_date, c.txn_date)))[0];
    if (b) { used.add(b); done.set(c, { card: c, bookings: [b], rule: 'card_payment' }); }
  }

  // 2. by supplier name
  const named = (c) => bookings.filter((x) => supplierNameMatch(c.merchant, x.name));
  for (const c of checkable) {
    if (done.has(c)) continue;
    const mine = named(c);
    if (!mine.length) continue;
    const near = (x, before, after) => { const d = dayDiff(c.txn_date, x.line.doc_date); return d >= -after && d <= before; };
    const single = mine
      .filter((x) => free(x) && fits(x.value, c.txn_amount) && near(x, 30, 10))   // a monthly bill can predate its charge
      .sort((a, z) => Math.abs(dayDiff(a.line.doc_date, c.txn_date)) - Math.abs(dayDiff(z.line.doc_date, c.txn_date)))[0];
    if (single) { used.add(single); done.set(c, { card: c, bookings: [single], rule: single.kind === 'payment' ? 'name_payment' : 'name_invoice' }); continue; }
    const pool = mine.filter((x) => free(x) && x.kind === 'invoice' && x.value > 0 && near(x, 30, 10))
      .sort((a, z) => z.value - a.value);
    let sum = null;
    for (const group of groupBy(pool, (x) => x.line.account_key).values()) { sum = findSum(group, c.txn_amount); if (sum) break; }
    if (sum) { sum.forEach((x) => used.add(x)); done.set(c, { card: c, bookings: sum, rule: 'name_sum' }); }
  }

  const booked = [], differs = [], noAccount = [];
  for (const c of checkable) {
    if (done.has(c)) { booked.push(done.get(c)); continue; }
    const mine = named(c);
    if (mine.length) {
      const around = mine.filter((x) => Math.abs(dayDiff(x.line.doc_date, c.txn_date)) <= 30)
        .sort((a, z) => String(a.line.doc_date).localeCompare(String(z.line.doc_date)));
      differs.push({ card: c, supplier: mine[0].name, bookings: around });
      continue;
    }
    const hint = bookings.find((x) => free(x) && x.kind === 'invoice' && fits(x.value, c.txn_amount)
      && Math.abs(dayDiff(x.line.doc_date, c.txn_date)) <= 3) || null;
    noAccount.push({ card: c, hint });
  }
  return { booked, differs, noAccount, outside: charges.filter((c) => !inPeriod(c.txn_date)) };
}

/**
 * Bank supplier payments vs a suppliers ledger. A digital transfer does not
 * name the payee, so most matches are by amount and date:
 *   1. named (a direct debit names the payee): a booking of that supplier, ±45 days
 *   2. a payment line of the same amount (the bookkeeper booked the transfer)
 *   3. an invoice of the same amount, dated 45 days before … 10 days after
 *   4. 2–4 invoices of ONE supplier adding up to it, same window
 * → { booked: [{ payment, bookings, rule }], notBooked, outside }
 */
export function reconcileBankSuppliers(payments, ledgerLines, periods) {
  const bookings = supplierBookings(ledgerLines);
  const used = new Set();
  const covered = (d) => periods.some((p) => d >= p.from && d <= p.to);
  const checkable = payments.filter((p) => covered(p.txn_date));
  const done = new Map();
  const inWindow = (x, p) => { const d = dayDiff(p.txn_date, x.line.doc_date); return d >= -10 && d <= 45; };
  const closest = (list, p) => list.sort((a, z) => Math.abs(dayDiff(a.line.doc_date, p.txn_date)) - Math.abs(dayDiff(z.line.doc_date, p.txn_date)))[0];

  const passes = [
    ['named', (x, p) => Math.abs(dayDiff(p.txn_date, x.line.doc_date)) <= 45 && supplierNameMatch(p.description, x.name)],
    ['payment', (x, p) => x.kind === 'payment' && inWindow(x, p)],
    ['invoice', (x, p) => x.kind === 'invoice' && inWindow(x, p)],
  ];
  for (const [rule, test] of passes) {
    for (const p of checkable) {
      if (done.has(p)) continue;
      const b = closest(bookings.filter((x) => !used.has(x) && fits(x.value, p.amount) && test(x, p)), p);
      if (b) { used.add(b); done.set(p, { payment: p, bookings: [b], rule }); }
    }
  }
  for (const p of checkable) {
    if (done.has(p)) continue;
    const pool = bookings.filter((x) => !used.has(x) && x.kind === 'invoice' && x.value > 0 && inWindow(x, p))
      .sort((a, z) => z.value - a.value);
    let sum = null;
    for (const group of groupBy(pool, (x) => x.line.account_key).values()) { sum = findSum(group, p.amount); if (sum) break; }
    if (sum) { sum.forEach((x) => used.add(x)); done.set(p, { payment: p, bookings: sum, rule: 'invoice_sum' }); }
  }
  return {
    booked: checkable.filter((p) => done.has(p)).map((p) => done.get(p)),
    notBooked: checkable.filter((p) => !done.has(p)),
    outside: payments.filter((p) => !covered(p.txn_date)),
  };
}

/**
 * Supplier-ledger lines as the invoice reconciler (ledgerReconcile.reconcile)
 * expects them: invoice lines positive (it compares with the invoice total),
 * payment lines dropped, the supplier's name in `details`. Every invoice line
 * here is a document, but this export leaves ס"ת empty, so it is marked as one
 * (the reconciler lists unmatched documents apart from bank/card imports).
 */
export function supplierLinesForInvoices(lines) {
  return supplierBookings(lines).filter((b) => b.kind === 'invoice')
    .map((b) => ({ ...b.line, amount: b.value, details: b.name, movement_type: b.line.movement_type || 'חס' }));
}

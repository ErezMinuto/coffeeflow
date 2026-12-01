import {
  ledgerKind, supplierNameMatch, supplierBookings, reconcileCardSuppliers, reconcileBankSuppliers, supplierLinesForInvoices,
} from './supplierLedger';

// Shaped like the Oct 2026 Hashavshevet suppliers ledger (כרטסת ספקים), made-up values.
let id = 0;
const L = (account_key, account_name, counter_account, doc_date, amount, ref2 = null) =>
  ({ id: ++id, account_key, account_name, counter_account, doc_date, amount, ref2, details: account_key, movement_type: null });

const LEDGER = [
  L('500000003', 'אספרסו קלאב בע"מ', '6002', '2026-10-13', -3560),             // invoice incl. VAT
  L('500000005', 'סי פרונטו חברה למסחר בע"מ', '6002', '2026-10-07', -21199),
  L('500000001', 'י.ל.מ ציוד לקפה בע"מ', '6002', '2026-10-15', -892),
  L('500000001', 'י.ל.מ ציוד לקפה בע"מ', '6002', '2026-10-15', -11002),        // 892 + 11002 = 11894
  L('500000002', 'המילטון חשמל ואלקטרוניקה', '17113', '2026-10-08', 4422.74),   // paid by card 7113
  L('500000009', 'אילומינה בע"מ', '17113', '2026-10-11', -399),                 // refund to the card
  L('500000008', 'הבאר השלישית תאגיד המים רחובות', '6203', '2026-10-14', -238.78),
  L('500000006', 'תפוז טרי בע"מ', '6002', '2026-10-29', -468),
  L('500000011', 'ספק פרטי א', '6201', '2026-10-19', -1680),
  L('500000010', 'ספק פרטי ב', '10011', '2026-10-11', 900),                      // bank payment
  L('500000004', 'או.אר. סייקלינג בע"מ', '7011', '2026-10-20', -38690, '77'),  // booked, reversed, booked again
  L('500000004', 'או.אר. סייקלינג בע"מ', '7011', '2026-10-20', 38690, '77'),
  L('500000004', 'או.אר. סייקלינג בע"מ', '7011', '2026-10-20', -38690, '77'),
  L('500000007', 'גילת טלקום בע"מ', '6201', '2026-10-05', -78.99),
];
const OCT = [{ from: '2026-10-01', to: '2026-10-31' }];
const charge = (merchant, txn_date, txn_amount, card = '7113') => ({ id: ++id, merchant, txn_date, txn_amount, card });

describe('ledgerKind', () => {
  test('supplier sections → suppliers', () => expect(ledgerKind(LEDGER)).toBe('suppliers'));
  test('expense-account sections (Sept 2026 layout) → expenses', () => {
    const exp = [
      { account_key: '6002', account_name: 'קניות', counter_account: '17113', amount: 46.68 },
      { account_key: '6201', account_name: 'אחזקת עסק', counter_account: '18177', amount: 30.5 },
    ];
    expect(ledgerKind(exp)).toBe('expenses');
  });
});

describe('supplierNameMatch', () => {
  test('a distinctive word joins card merchant and supplier', () => {
    expect(supplierNameMatch('MATHA READY', 'יקותיאל מור בע"מ MATHA READY')).toBe(true);
    expect(supplierNameMatch('אספרסו קלאב', 'אספרסו קלאב בע"מ')).toBe(true);
  });
  test('a town or a generic word does not', () => {
    expect(supplierNameMatch('יוניברס רחובות אמט"', 'הבאר השלישית תאגיד המים רחובות')).toBe(false);
    expect(supplierNameMatch('לוירון ציוד טכני בעמ', 'י.ל.מ ציוד לקפה בע"מ')).toBe(false);
  });
});

describe('supplierBookings', () => {
  const b = supplierBookings(LEDGER);
  test('invoices turn positive, payments keep their sign, reversals cancel', () => {
    expect(b.find((x) => x.line.account_key === '500000003')).toMatchObject({ kind: 'invoice', value: 3560 });
    expect(b.find((x) => x.line.account_key === '500000010')).toMatchObject({ kind: 'payment', value: 900 });
    expect(b.filter((x) => x.line.account_key === '500000004')).toHaveLength(1);
  });
});

describe('reconcileCardSuppliers', () => {
  const charges = {
    espresso: charge('אספרסו קלאב', '2026-10-13', 3560),
    hamilton: charge('המילטון חשמל', '2026-10-08', 4422.74),
    ylm: charge('י.ל.מ ציוד לקפה בע?מ', '2026-10-15', 11894),
    pronto: charge('סי פרונטו חברה למסחר', '2026-10-18', 22717),
    refund: charge('אילומינה בע"מ', '2026-10-11', -399),
    gilat: charge('גילת טלקום בע"מ', '2026-10-25', 78.99, '8177'),
    fuel: charge('פז YELLOW משה', '2026-10-29', 326.88),
    ariz: charge("אריז בע'מ-צמרת", '2026-10-29', 469),
    universe: charge('יוניברס רחובות אמט"', '2026-10-20', 152.49),
    november: charge('אספרסו קלאב', '2026-11-03', 1178),
  };
  const r = reconcileCardSuppliers(Object.values(charges), LEDGER, OCT);
  const rule = (c) => r.booked.find((b) => b.card === c)?.rule;

  test('same amount at a supplier of that name', () => expect(rule(charges.espresso)).toBe('name_invoice'));
  test('a card payment line of that card, any name', () => expect(rule(charges.hamilton)).toBe('card_payment'));
  test('several invoices of one supplier adding up', () => {
    expect(rule(charges.ylm)).toBe('name_sum');
    expect(r.booked.find((b) => b.card === charges.ylm).bookings).toHaveLength(2);
  });
  test('a refund matches a refund', () => expect(rule(charges.refund)).toBe('card_payment'));
  test('a monthly bill booked weeks before the charge', () => expect(rule(charges.gilat)).toBe('name_invoice'));
  test('supplier found, amount differs', () => {
    expect(r.differs.map((d) => d.card)).toEqual([charges.pronto]);
    expect(r.differs[0].supplier).toMatch(/פרונטו/);
  });
  test('no supplier account → separate list; same amount nearby is only a hint', () => {
    const na = new Map(r.noAccount.map((n) => [n.card, n.hint]));
    expect([...na.keys()]).toEqual(expect.arrayContaining([charges.fuel, charges.ariz, charges.universe]));
    expect(na.get(charges.ariz)?.name).toMatch(/תפוז/);
    expect(na.get(charges.fuel)).toBeNull();
    expect(r.booked.some((b) => b.card === charges.ariz)).toBe(false);
  });
  test('purchases outside the ledger period are not checked', () => expect(r.outside).toEqual([charges.november]));
  test('every charge lands in exactly one list', () => {
    const n = r.booked.length + r.differs.length + r.noAccount.length + r.outside.length;
    expect(n).toBe(Object.keys(charges).length);
  });
});

describe('reconcileBankSuppliers', () => {
  const pay = (description, txn_date, amount) => ({ id: ++id, description, txn_date, amount });
  const p = {
    paid: pay('העברה דיגיטל', '2026-10-11', 900),
    invoice: pay('העברה דיגיטל', '2026-10-18', 1680),
    sum: pay('העברה דיגיטל', '2026-10-20', 11894),
    unknown: pay('העברה דיגיטל', '2026-10-20', 9700),
    september: pay('העברה דיגיטל', '2026-09-28', 500),
  };
  const r = reconcileBankSuppliers(Object.values(p), LEDGER, OCT);
  const rule = (x) => r.booked.find((b) => b.payment === x)?.rule;
  test('the transfer itself is booked', () => expect(rule(p.paid)).toBe('payment'));
  test('the invoice is booked, the payment not yet', () => expect(rule(p.invoice)).toBe('invoice'));
  test('several invoices of one supplier', () => expect(rule(p.sum)).toBe('invoice_sum'));
  test('nothing fits → not booked', () => expect(r.notBooked).toEqual([p.unknown]));
  test('outside the period', () => expect(r.outside).toEqual([p.september]));
});

describe('supplierLinesForInvoices', () => {
  test('positive invoice lines named after the supplier; payments dropped', () => {
    const out = supplierLinesForInvoices(LEDGER);
    expect(out.every((l) => l.amount > 0)).toBe(true);
    expect(out.find((l) => l.account_key === '500000003')).toMatchObject({ amount: 3560, details: 'אספרסו קלאב בע"מ' });
    expect(out.some((l) => l.account_key === '500000010')).toBe(false);
  });
});

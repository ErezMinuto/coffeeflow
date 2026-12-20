import { lateInvoiceIds, nextMonthStart, monthsOf } from './invoiceLate';

const deliveries = [
  { id: 'nov5', created_at: '2026-11-05 14:37:11+00' },
  { id: 'dec9', created_at: '2026-12-09 14:09:08+00' },
];
const sent = [
  { invoice_date: '2026-10-20', delivery_id: 'nov5' },
  { invoice_date: '2026-11-10', delivery_id: 'dec9' },
];

test('a new package: an invoice whose month was already sent is late', () => {
  const rows = [{ id: 'a', invoice_date: '2026-10-31' }, { id: 'b', invoice_date: '2026-12-03' }, { id: 'c', invoice_date: null }];
  expect([...lateInvoiceIds(rows, sent, deliveries)]).toEqual(['a']);
});

test('downloading a package again counts only packages made before it', () => {
  // dec9 itself held November; only the November package before it matters.
  const rows = [{ id: 'n', invoice_date: '2026-11-10' }, { id: 'o', invoice_date: '2026-10-02' }];
  const current = deliveries[1];
  expect([...lateInvoiceIds(rows, sent, deliveries, current)]).toEqual(['o']);
  expect([...lateInvoiceIds(rows, sent, deliveries, deliveries[0])]).toEqual([]);
});

test('month helpers', () => {
  expect(nextMonthStart('2026-12')).toBe('2027-01-01');
  expect(nextMonthStart('2026-09')).toBe('2026-10-01');
  expect(monthsOf([{ invoice_date: '2026-11-02' }, { invoice_date: '2026-10-01' }, { invoice_date: '2026-11-30' }, {}])).toEqual(['2026-10', '2026-11']);
});

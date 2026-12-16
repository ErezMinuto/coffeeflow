import { monthPackages, packageLabel, packageFileName, monthLabel } from './invoiceDelivery';

const inv = (id, invoice_date, total_incl_vat = 100) => ({ id, invoice_date, total_incl_vat });

describe('monthPackages', () => {
  test('one package per month, oldest first, rows without a date left out', () => {
    const p = monthPackages(
      [inv('a', '2026-12-02'), inv('b', '2026-10-31', 50), inv('c', '2026-12-09'), inv('d', null)],
      [], [], '2026-12',
    );
    expect(p.map((x) => x.key)).toEqual(['2026-10', '2026-12']);
    expect(p[0].rows.map((r) => r.id)).toEqual(['b']);
    expect(p[0].total).toBe(50);
    expect(p[1].rows.map((r) => r.id)).toEqual(['a', 'c']);
  });

  test('a month with anything already sent is an addition', () => {
    const p = monthPackages([inv('a', '2026-10-31'), inv('b', '2026-11-03')], ['2026-10-02'], [], '2026-12');
    expect(p.find((x) => x.key === '2026-10').isAddition).toBe(true);
    expect(p.find((x) => x.key === '2026-11').isAddition).toBe(false);
  });

  test('counts invoices awaiting review per month and flags the running month', () => {
    const p = monthPackages([inv('a', '2026-11-03'), inv('b', '2026-12-01')],
      [], ['2026-11-10', '2026-11-20', '2026-12-01', null], '2026-12');
    expect(p[0].pending).toBe(2);
    expect(p[0].isCurrent).toBe(false);
    expect(p[1].pending).toBe(1);
    expect(p[1].isCurrent).toBe(true);
  });
});

describe('package names', () => {
  const base = { created_at: '2026-12-09T14:09:08Z' };
  test('main monthly package', () => {
    const dl = { ...base, period_month: '2026-11-01', addition_no: 0 };
    expect(packageLabel(dl)).toBe('11/2026 · חבילה חודשית');
    expect(packageFileName(dl)).toBe('חשבוניות-לרו״ח_2026-11.zip');
  });
  test('addition', () => {
    const dl = { ...base, period_month: '2026-11-01', addition_no: 2 };
    expect(packageLabel(dl)).toBe('11/2026 · תוספת 2');
    expect(packageFileName(dl)).toBe('חשבוניות-לרו״ח_2026-11_תוספת-2.zip');
  });
  test('older mixed package keeps its date name', () => {
    const dl = { ...base, period_month: null, addition_no: null };
    expect(packageLabel(dl)).toMatch('מעורבת');
    expect(packageFileName(dl)).toBe('חשבוניות-לרו״ח_2026-12-09.zip');
  });
  test('monthLabel', () => expect(monthLabel('2026-03')).toBe('03/2026'));
});

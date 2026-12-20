import { buildInvoiceXlsx, invoiceSheetXml, excelDate } from './invoiceXlsx';
import { readXlsxRows } from './ledgerReconcile';

// Made-up invoices.
const ROWS = [
  { id: 'a', invoice_date: '2026-10-13', supplier_name: 'אספרסו קלאב בע"מ', supplier_tax_id: '500000003', invoice_number: '00123',
    doc_type: 'tax_invoice', amount_before_vat: 3016.95, vat_amount: 543.05, total_incl_vat: '3560.00', currency: 'ILS',
    allocation_number: null, status: 'confirmed', uploaded_by_name: 'ערן', created_at: '2026-10-14T08:00:00Z' },
  { id: 'b', invoice_date: null, supplier_name: 'ספק <בדיקה> & "מרכאות"', supplier_tax_id: null, invoice_number: 'A-7',
    doc_type: 'receipt', amount_before_vat: null, vat_amount: null, total_incl_vat: 100, currency: 'USD',
    status: 'pending_review', uploaded_by_name: null, created_at: '2026-10-20T08:00:00Z' },
];

const blobToArrayBuffer = (blob) => new Promise((resolve, reject) => {
  const r = new FileReader();
  r.onload = () => resolve(r.result);
  r.onerror = () => reject(r.error);
  r.readAsArrayBuffer(blob);
});

describe('excelDate', () => {
  test('1900 date system serial days', () => {
    expect(excelDate('2026-10-13')).toBe(46308);
    expect(excelDate('1900-03-01')).toBe(61);
  });
  test('no date / bad date → null', () => {
    expect(excelDate(null)).toBeNull();
    expect(excelDate('13/10/2026')).toBeNull();
    expect(excelDate('0006-10-05')).toBeNull();
  });
});

describe('invoiceSheetXml', () => {
  const x = invoiceSheetXml(ROWS);
  test('right-to-left, frozen header, filters on the data rows', () => {
    expect(x).toContain('rightToLeft="1"');
    expect(x).toContain('state="frozen"');
    expect(x).toMatch(/<autoFilter ref="A1:[A-Z]+3"\/>/);
  });
  test('amounts are numbers, dates are serials, text is escaped', () => {
    expect(x).toContain('<c r="H2" s="3"><v>3560</v></c>');
    expect(x).toContain('<c r="A2" s="2"><v>46308</v></c>');
    expect(x).toContain('ספק &lt;בדיקה&gt; &amp; &quot;מרכאות&quot;');
    expect(x).not.toContain('<c r="A3"');        // no date → empty cell
  });
  test('invoice number keeps its leading zeros (text, not a number)', () => {
    expect(x).toMatch(/<c r="D2" t="inlineStr"[^>]*><is><t xml:space="preserve">00123<\/t>/);
  });
  test('totals row sums the money columns with a formula', () => {
    expect(x).toContain('<f>SUM(H2:H3)</f><v>3660</v>');
    expect(x).toContain('<f>SUM(F2:F3)</f><v>3016.95</v>');
  });
  test('the ledger column only when a booked set is given', () => {
    expect(x).not.toContain('נקלט בהנה״ח');
    expect(invoiceSheetXml(ROWS, { booked: new Set(['a']) })).toContain('נקלט בהנה״ח');
  });
  test('control characters are dropped (they make Excel refuse the file)', () => {
    expect(invoiceSheetXml([{ ...ROWS[0], supplier_name: 'a\u0001b' }])).toContain('>ab<');
  });
});

describe('buildInvoiceXlsx', () => {
  test('a workbook the project’s own xlsx reader opens, same values back', async () => {
    const blob = await buildInvoiceXlsx(ROWS, { booked: new Set(['a']), sheetName: 'חשבוניות 2026-10' });
    const rows = await readXlsxRows(await blobToArrayBuffer(blob));
    expect(rows[0]).toEqual(expect.arrayContaining(['תאריך', 'ספק', 'סה״כ כולל מע״מ', 'נקלט בהנה״ח']));
    expect(rows[1][1]).toBe('אספרסו קלאב בע"מ');
    expect(rows[1][3]).toBe('00123');
    expect(Number(rows[1][7])).toBe(3560);
    expect(rows[2][1]).toBe('ספק <בדיקה> & "מרכאות"');
    expect(rows[3][1]).toBe('סה״כ');
    expect(rows).toHaveLength(4);   // header, 2 invoices, totals
  });
  test('a bookkeeper package: invoice month, late mark and file name; totals follow the shifted columns', async () => {
    const blob = await buildInvoiceXlsx(ROWS, {
      withMonth: true, late: new Set(['a']), fileNames: new Map([['a', '2026-10/a.pdf']]), sheetName: 'סיכום-החבילה',
    });
    const rows = await readXlsxRows(await blobToArrayBuffer(blob));
    const col = (h) => rows[0].indexOf(h);
    expect(col('חודש החשבונית')).toBe(1);
    expect(rows[1][col('חודש החשבונית')]).toBe('10/2026');
    expect(rows[1][col('מחודש שכבר נשלח')]).toBe('כן');
    expect(rows[2][col('מחודש שכבר נשלח')] ?? null).toBeNull();
    expect(rows[1][col('קובץ')]).toBe('2026-10/a.pdf');
    expect(Number(rows[3][col('סה״כ כולל מע״מ')])).toBe(3660);
    expect(invoiceSheetXml(ROWS, { withMonth: true, late: new Set() })).toContain('<f>SUM(J2:J3)</f>');
  });
  test('an empty month still builds', async () => {
    const rows = await readXlsxRows(await blobToArrayBuffer(await buildInvoiceXlsx([])));
    expect(rows).toHaveLength(2);   // header + empty totals row
  });
});

// The month's supplier invoices as an Excel workbook (.xlsx).
//
// Written by hand with JSZip (already a dependency) instead of a spreadsheet
// library: one sheet, right-to-left, a bold frozen header with filters,
// amounts as numbers, dates as real Excel dates (dd/mm/yyyy), and a totals
// row with SUM formulas, so the bookkeeper can sort, filter and add up.

import { DOC_TYPE_LABELS } from './invoiceFiles';

// Styles, by index into cellXfs below.
const S = { text: 0, header: 1, date: 2, money: 3, totalLabel: 4, totalMoney: 5 };

const STATUS_LABELS = { confirmed: 'אושר', pending_review: 'ממתין לבדיקה' };

const monthOf = (d) => (d ? `${d.slice(5, 7)}/${d.slice(0, 4)}` : null);

// header, width, kind ('text' | 'date' | 'money'), value(row, ctx); onlyWith: shown only when that option is given
export const INVOICE_COLUMNS = [
  { header: 'תאריך', width: 12, kind: 'date', value: (r) => r.invoice_date },
  // In a package to the bookkeeper: which month the invoice belongs to, and
  // whether that month had already been sent before (a late invoice).
  { header: 'חודש החשבונית', width: 13, kind: 'text', value: (r) => monthOf(r.invoice_date), onlyWith: 'withMonth' },
  { header: 'מחודש שכבר נשלח', width: 15, kind: 'text', value: (r, ctx) => (ctx.late.has(r.id) ? 'כן' : null), onlyWith: 'late' },
  { header: 'ספק', width: 30, kind: 'text', value: (r) => r.supplier_name },
  { header: 'ח.פ / ע.מ', width: 13, kind: 'text', value: (r) => r.supplier_tax_id },
  { header: 'מספר חשבונית', width: 16, kind: 'text', value: (r) => r.invoice_number },
  { header: 'סוג מסמך', width: 16, kind: 'text', value: (r) => DOC_TYPE_LABELS[r.doc_type] || r.doc_type },
  { header: 'לפני מע״מ', width: 14, kind: 'money', value: (r) => r.amount_before_vat },
  { header: 'מע״מ', width: 12, kind: 'money', value: (r) => r.vat_amount },
  { header: 'סה״כ כולל מע״מ', width: 15, kind: 'money', value: (r) => r.total_incl_vat },
  { header: 'מטבע', width: 7, kind: 'text', value: (r) => r.currency || 'ILS' },
  { header: 'מספר הקצאה', width: 14, kind: 'text', value: (r) => r.allocation_number },
  { header: 'סטטוס', width: 13, kind: 'text', value: (r) => STATUS_LABELS[r.status] || r.status },
  { header: 'נקלט בהנה״ח', width: 12, kind: 'text', value: (r, ctx) => (ctx.booked ? (ctx.booked.has(r.id) ? 'כן' : '') : null), onlyWith: 'booked' },
  { header: 'הועלה ע״י', width: 18, kind: 'text', value: (r) => r.uploaded_by_name },
  { header: 'תאריך העלאה', width: 12, kind: 'date', value: (r) => (r.created_at ? String(r.created_at).slice(0, 10) : null) },
  // In a ZIP: the invoice's file inside it.
  { header: 'קובץ', width: 40, kind: 'text', value: (r, ctx) => ctx.fileNames.get(r.id), onlyWith: 'fileNames' },
];

/** The columns these options turn on. */
const columnsFor = (opts) => INVOICE_COLUMNS.filter((c) => !c.onlyWith || opts[c.onlyWith]);

// XML 1.0 forbids most control characters; a stray one makes Excel refuse the file.
const xml = (s) => String(s)
  // eslint-disable-next-line no-control-regex -- removing control characters is the point
  .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F￾￿]/g, '')
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

const colName = (i) => {
  let s = '';
  for (let n = i + 1; n > 0; n = Math.floor((n - 1) / 26)) s = String.fromCharCode(65 + ((n - 1) % 26)) + s;
  return s;
};

/** 'YYYY-MM-DD' → Excel serial day (1900 date system), or null. */
export function excelDate(iso) {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(iso ?? ''));
  if (!m) return null;
  const t = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  if (Number.isNaN(t) || Number(m[1]) < 1900) return null;
  return Math.round((t - Date.UTC(1899, 11, 30)) / 86400000);
}

const toNumber = (v) => {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
};

function cell(ref, value, kind, style) {
  if (kind === 'date') {
    const n = excelDate(value);
    if (n != null) return `<c r="${ref}" s="${style ?? S.date}"><v>${n}</v></c>`;
    kind = 'text';   // an unparseable date stays visible as text
  }
  if (kind === 'money') {
    const n = toNumber(value);
    return n == null ? '' : `<c r="${ref}" s="${style ?? S.money}"><v>${n}</v></c>`;
  }
  if (value === null || value === undefined || value === '') return '';
  return `<c r="${ref}" t="inlineStr" s="${style ?? S.text}"><is><t xml:space="preserve">${xml(value)}</t></is></c>`;
}

/** The sheet XML for these invoices. Exported for tests. */
export function invoiceSheetXml(rows, opts = {}) {
  const cols = columnsFor(opts);
  const ctx = opts;
  const last = colName(cols.length - 1);
  const out = [];

  out.push(`<row r="1">${cols.map((c, i) => cell(`${colName(i)}1`, c.header, 'text', S.header)).join('')}</row>`);
  rows.forEach((r, k) => {
    const n = k + 2;
    out.push(`<row r="${n}">${cols.map((c, i) => cell(`${colName(i)}${n}`, c.value(r, ctx), c.kind)).join('')}</row>`);
  });

  // Totals: SUM over the money columns, so a filtered or edited sheet stays right.
  const t = rows.length + 2;
  const labelAt = cols.findIndex((c) => c.header === 'ספק');
  const totals = cols.map((c, i) => {
    const ref = `${colName(i)}${t}`;
    if (i === labelAt) return cell(ref, 'סה״כ', 'text', S.totalLabel);
    if (c.kind !== 'money' || !rows.length) return '';
    const sum = rows.reduce((s, r) => s + (toNumber(c.value(r, ctx)) || 0), 0);
    return `<c r="${ref}" s="${S.totalMoney}"><f>SUM(${colName(i)}2:${colName(i)}${t - 1})</f><v>${Math.round(sum * 100) / 100}</v></c>`;
  });
  out.push(`<row r="${t}">${totals.join('')}</row>`);

  return '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
    + '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">'
    + `<dimension ref="A1:${last}${t}"/>`
    + '<sheetViews><sheetView rightToLeft="1" workbookViewId="0"><pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/></sheetView></sheetViews>'
    + '<sheetFormatPr defaultRowHeight="15"/>'
    + `<cols>${cols.map((c, i) => `<col min="${i + 1}" max="${i + 1}" width="${c.width}" customWidth="1"/>`).join('')}</cols>`
    + `<sheetData>${out.join('')}</sheetData>`
    + (rows.length ? `<autoFilter ref="A1:${last}${t - 1}"/>` : '')
    + '</worksheet>';
}

const STYLES = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
  + '<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">'
  + '<numFmts count="2"><numFmt numFmtId="164" formatCode="dd/mm/yyyy"/><numFmt numFmtId="165" formatCode="#,##0.00"/></numFmts>'
  + '<fonts count="2"><font><sz val="11"/><name val="Arial"/></font><font><b/><sz val="11"/><name val="Arial"/></font></fonts>'
  + '<fills count="3"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill>'
  + '<fill><patternFill patternType="solid"><fgColor rgb="FFEFEFEF"/><bgColor indexed="64"/></patternFill></fill></fills>'
  + '<borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders>'
  + '<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>'
  + '<cellXfs count="6">'
  + '<xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>'                                            // text
  + '<xf numFmtId="0" fontId="1" fillId="2" borderId="0" xfId="0" applyFont="1" applyFill="1"/>'                // header
  + '<xf numFmtId="164" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/>'                    // date
  + '<xf numFmtId="165" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/>'                    // money
  + '<xf numFmtId="0" fontId="1" fillId="0" borderId="0" xfId="0" applyFont="1"/>'                              // total label
  + '<xf numFmtId="165" fontId="1" fillId="0" borderId="0" xfId="0" applyFont="1" applyNumberFormat="1"/>'      // total money
  + '</cellXfs>'
  + '<cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles>'
  + '</styleSheet>';

/**
 * rows: supplier_invoices rows. Options, each adding a column:
 *   booked: Set of invoice ids found in the bookkeeper's ledger
 *   withMonth: true → the invoice's month
 *   late: Set of invoice ids whose month had already been sent
 *   fileNames: Map invoice id → its file name inside a ZIP
 * → Blob (.xlsx)
 */
export async function buildInvoiceXlsx(rows, { sheetName = 'חשבוניות', ...opts } = {}) {
  const { default: JSZip } = await import('jszip');
  const zip = new JSZip();
  // Sheet names: ≤ 31 chars, none of : \ / ? * [ ]
  const name = xml(String(sheetName).replace(/[:\\/?*[\]]/g, '-').slice(0, 31) || 'חשבוניות');
  zip.file('[Content_Types].xml', '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
    + '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">'
    + '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>'
    + '<Default Extension="xml" ContentType="application/xml"/>'
    + '<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>'
    + '<Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>'
    + '<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>'
    + '</Types>');
  zip.file('_rels/.rels', '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
    + '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
    + '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>'
    + '</Relationships>');
  zip.file('xl/workbook.xml', '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
    + '<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">'
    + '<bookViews><workbookView/></bookViews>'   // right-to-left lives on the sheet view; workbookView has no such attribute
    + `<sheets><sheet name="${name}" sheetId="1" r:id="rId1"/></sheets>`
    + (rows.length ? `<definedNames><definedName name="_xlnm._FilterDatabase" localSheetId="0" hidden="1">'${name.replace(/'/g, "''")}'!$A$1:$${colName(columnsFor(opts).length - 1)}$${rows.length + 1}</definedName></definedNames>` : '')
    + '</workbook>');
  zip.file('xl/_rels/workbook.xml.rels', '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
    + '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
    + '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>'
    + '<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>'
    + '</Relationships>');
  zip.file('xl/styles.xml', STYLES);
  zip.file('xl/worksheets/sheet1.xml', invoiceSheetXml(rows, opts));
  return zip.generateAsync({ type: 'blob', mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' });
}

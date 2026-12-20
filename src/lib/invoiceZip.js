// One ZIP of supplier invoices: the files (a folder per invoice month, since a
// delivery package mixes months) and an Excel summary (invoiceXlsx.js) with
// one row per invoice and the name of its file in the ZIP.
// Used for a delivery package to the bookkeeper and for a month's download.

import { supabase } from './supabase';
import { invoiceFileName } from './invoiceFiles';
import { buildInvoiceXlsx } from './invoiceXlsx';

const BUCKET = 'supplier-invoices';

/**
 * rows: supplier_invoices rows. onProgress(done, total) while files download.
 * indexName: the Excel file's name in the ZIP. booked / late: optional Sets of
 * invoice ids, each adding a column (see buildInvoiceXlsx). withMonth adds
 * the invoice's month.
 * → { blob, failed: [file names that could not be downloaded] }
 */
export async function buildInvoiceZip(rows, { indexName = 'סיכום.xlsx', onProgress, booked, late, withMonth } = {}) {
  const { default: JSZip } = await import('jszip');
  const zip = new JSZip();
  const used = new Set();
  const failed = [];
  const fileNames = new Map();

  for (let i = 0; i < rows.length; i++) {
    const inv = rows[i];
    const folder = inv.invoice_date ? inv.invoice_date.slice(0, 7) : 'ללא-תאריך';
    let name = `${folder}/${invoiceFileName(inv)}`;
    for (let n = 2; used.has(name); n++) name = `${folder}/${invoiceFileName(inv).replace(/(\.[^.]+)$/, `_${n}$1`)}`;
    used.add(name);
    fileNames.set(inv.id, name);
    const { data, error } = await supabase.storage.from(BUCKET).download(inv.file_path);
    if (error) failed.push(name); else zip.file(name, data);
    onProgress?.(i + 1, rows.length);
  }

  const sheetName = indexName.replace(/\.xlsx$/i, '');
  zip.file(indexName, await buildInvoiceXlsx(rows, { sheetName, booked, late, withMonth, fileNames }));

  return { blob: await zip.generateAsync({ type: 'blob' }), failed };
}

export function saveBlob(blob, filename) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url; a.download = filename; a.click();
  setTimeout(() => URL.revokeObjectURL(url), 10000);
}

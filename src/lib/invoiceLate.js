// Which invoices in a bookkeeper package are late: their month had already
// gone out in an EARLIER package. The Excel summary in the ZIP marks them, so
// the bookkeeper sees at once which invoices belong to a month they closed.

const monthKey = (d) => (d ? d.slice(0, 7) : null);

/** 'YYYY-MM' → first day of the next month, 'YYYY-MM-DD'. */
export function nextMonthStart(key) {
  const [y, m] = key.split('-').map(Number);
  return m === 12 ? `${y + 1}-01-01` : `${y}-${String(m + 1).padStart(2, '0')}-01`;
}

/** The distinct 'YYYY-MM' months of these rows, oldest first. */
export const monthsOf = (rows) => [...new Set(rows.map((r) => monthKey(r.invoice_date)).filter(Boolean))].sort();

/**
 * rows: the package's invoices. sent: { invoice_date, delivery_id } of invoices
 * already in some package (any month of rows). deliveries: { id, created_at }.
 * current: the package being re-downloaded, or null for a new one (then every
 * existing package is earlier).
 * → Set of ids of the late invoices in rows.
 */
export function lateInvoiceIds(rows, sent, deliveries, current = null) {
  const created = new Map(deliveries.map((d) => [d.id, d.created_at]));
  const earlier = (id) => {
    if (!current) return true;
    if (id === current.id) return false;
    const t = created.get(id);
    return t != null && new Date(t) < new Date(current.created_at);
  };
  const closed = new Set(sent.filter((s) => earlier(s.delivery_id)).map((s) => monthKey(s.invoice_date)));
  return new Set(rows.filter((r) => closed.has(monthKey(r.invoice_date))).map((r) => r.id));
}

// Delivery packages to the bookkeeper: one package per invoice month, and an
// invoice that arrives after its month went out goes in a separate addition
// (migration 20261216120000). Pure helpers, shared by DeliveryPanel and tests.

/** 'YYYY-MM' of an invoice date, or null. */
export const monthKey = (d) => (d ? d.slice(0, 7) : null);

/** '2026-11' → '11/2026' */
export const monthLabel = (key) => (key ? `${key.slice(5, 7)}/${key.slice(0, 4)}` : 'ללא תאריך');

/** 'YYYY-MM' of today in Israel. */
export const currentMonthKey = (now = new Date()) =>
  now.toLocaleDateString('sv-SE', { timeZone: 'Asia/Jerusalem' }).slice(0, 7);

/**
 * undelivered: confirmed rows not sent yet. sentDates: invoice_date of every
 * row already sent. pendingDates: invoice_date of every row awaiting review.
 * → one entry per month that has something to send, oldest first:
 *   { key, rows, total, isAddition, pending, isCurrent }
 * isAddition = something of that month already went out, so this package is
 * an addition (the server makes the final call when it numbers the package).
 */
export function monthPackages(undelivered, sentDates = [], pendingDates = [], nowKey = currentMonthKey()) {
  const sent = new Set(sentDates.map(monthKey).filter(Boolean));
  const pending = new Map();
  for (const d of pendingDates) {
    const k = monthKey(d);
    if (k) pending.set(k, (pending.get(k) || 0) + 1);
  }
  const byMonth = new Map();
  for (const r of undelivered) {
    const k = monthKey(r.invoice_date);
    if (!k) continue;                      // no date → cannot belong to a month
    if (!byMonth.has(k)) byMonth.set(k, []);
    byMonth.get(k).push(r);
  }
  return [...byMonth.keys()].sort().map((key) => {
    const rows = byMonth.get(key);
    return {
      key,
      rows,
      total: rows.reduce((s, r) => s + (Number(r.total_incl_vat) || 0), 0),
      isAddition: sent.has(key),
      pending: pending.get(key) || 0,
      isCurrent: key >= nowKey,
    };
  });
}

/** What a package is called on screen. */
export function packageLabel(dl) {
  if (!dl.period_month) return 'חבילה מעורבת (לפני חלוקה לחודשים)';
  const m = monthLabel(monthKey(dl.period_month));
  return dl.addition_no > 0 ? `${m} · תוספת ${dl.addition_no}` : `${m} · חבילה חודשית`;
}

/** ZIP file name of a package. */
export function packageFileName(dl) {
  if (!dl.period_month) return `חשבוניות-לרו״ח_${dl.created_at.slice(0, 10)}.zip`;
  const k = monthKey(dl.period_month);
  return dl.addition_no > 0 ? `חשבוניות-לרו״ח_${k}_תוספת-${dl.addition_no}.zip` : `חשבוניות-לרו״ח_${k}.zip`;
}

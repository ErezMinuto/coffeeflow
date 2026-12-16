import React, { useEffect, useState } from 'react';
import { AlertTriangle, ChevronDown, CircleCheck, Download } from 'lucide-react';
import { useApp } from '../../lib/context';
import { supabase } from '../../lib/supabase';
import { buildInvoiceZip, saveBlob } from '../../lib/invoiceZip';
import { monthPackages, monthLabel, packageLabel, packageFileName } from '../../lib/invoiceDelivery';

// ── Delivery packages to the bookkeeper (admin + bookkeeper) ────────────────
// One package per invoice month, so the bookkeeper can close a month. An
// invoice confirmed after its month already went out is sent in a separate
// addition for that month ("תוספת 1", "תוספת 2"…), never mixed into another
// month. The ZIP is built first; only then create_invoice_month_delivery
// (migration 20261216120000) marks its invoices as sent and numbers the
// package, and the file is saved under that name. Every package stays
// downloadable again.

const money = (v) => Number(v || 0).toLocaleString('he-IL', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const dateIL = (d) => (d ? d.slice(0, 10).split('-').reverse().join('/') : '—');
const nextMonth = (key) => {
  const [y, m] = key.split('-').map(Number);
  return m === 12 ? `${y + 1}-01-01` : `${y}-${String(m + 1).padStart(2, '0')}-01`;
};

export default function DeliveryPanel({ onDelivered }) {
  const { showToast, user } = useApp();
  const [state, setState] = useState({ loading: true });
  const [busy, setBusy] = useState(null);   // { key, progress: "3/40" } while building

  async function load() {
    try {
      const [{ data: undelivered, error: e1 }, { data: pendingRows, error: e2 }, { data: deliveries, error: e3 }] = await Promise.all([
        supabase.from('supplier_invoices').select('*').eq('status', 'confirmed').is('delivery_id', null)
          .order('invoice_date', { ascending: true, nullsFirst: true }).range(0, 4999),
        supabase.from('supplier_invoices').select('invoice_date').eq('status', 'pending_review').range(0, 4999),
        supabase.from('invoice_deliveries').select('*').order('created_at', { ascending: false }).limit(36),
      ]);
      if (e1 || e2 || e3) throw e1 || e2 || e3;
      // An impossible date (year 0006) cannot be written any more (constraint
      // 20261025b), so marking it sent would fail: hold it back until someone
      // fixes the date from its file. With no date, it belongs to no month.
      const bad = (undelivered || []).filter((r) => r.invoice_date && r.invoice_date < '2000-01-01');
      const noDate = (undelivered || []).filter((r) => !r.invoice_date);
      const good = (undelivered || []).filter((r) => r.invoice_date && !bad.includes(r));

      // Which of these months already had something sent → their package is an addition.
      const months = [...new Set(good.map((r) => r.invoice_date.slice(0, 7)))];
      const sentChecks = await Promise.all(months.map((k) =>
        supabase.from('supplier_invoices').select('id', { count: 'exact', head: true })
          .not('delivery_id', 'is', null).gte('invoice_date', `${k}-01`).lt('invoice_date', nextMonth(k))));
      const failedCheck = sentChecks.find((c) => c.error);
      if (failedCheck) throw failedCheck.error;
      const sentDates = months.filter((k, i) => sentChecks[i].count > 0).map((k) => `${k}-01`);

      setState({
        loading: false,
        packages: monthPackages(good, sentDates, (pendingRows || []).map((r) => r.invoice_date)),
        pendingTotal: (pendingRows || []).length,
        deliveries: deliveries || [], badDates: bad, noDate,
      });
    } catch (e) {
      setState({ loading: false, error: e.message });
    }
  }
  useEffect(() => { load(); }, []);

  async function sendMonth(pkg) {
    const { key, rows } = pkg;
    const lines = [
      `להוריד ${pkg.isAddition ? 'תוספת' : 'חבילה חודשית'} של ${monthLabel(key)} (${rows.length} חשבוניות) ולסמן אותן כנשלחו לרו״ח?`,
    ];
    if (pkg.pending) lines.push(`${pkg.pending} חשבוניות של החודש עוד ממתינות לאישור. אם יאושרו אחר כך הן יישלחו כתוספת.`);
    if (pkg.isCurrent) lines.push('החודש עוד לא נגמר. חשבוניות שיגיעו אחר כך יישלחו כתוספת.');
    if (!window.confirm(lines.join('\n\n'))) return;
    setBusy({ key, progress: `0/${rows.length}` });
    try {
      const { blob, failed } = await buildInvoiceZip(rows, {
        indexName: 'סיכום-החבילה.csv', onProgress: (d, t) => setBusy({ key, progress: `${d}/${t}` }),
      });
      if (failed.length) throw new Error(`${failed.length} קבצים לא ירדו (${failed.slice(0, 3).join(', ')}), החבילה לא סומנה. נסו שוב`);
      // Mark (and number) the package first, so the file gets its final name.
      const { data: d, error } = await supabase.rpc('create_invoice_month_delivery', {
        p_month: `${key}-01`,
        p_invoice_ids: rows.map((r) => r.id),
        p_created_by_name: user?.fullName || user?.primaryEmailAddress?.emailAddress || null,
      });
      if (error) throw new Error(`החבילה לא סומנה ולא ירדה: ${error.message}. אפשר ללחוץ שוב`);
      saveBlob(blob, packageFileName(d));
      if (d.invoice_count < rows.length) {
        showToast(`סומנו ${d.invoice_count} מתוך ${rows.length}: השאר כבר נשלחו בחבילה אחרת. הורידו את החבילה שוב מהרשימה למטה`, 'warning');
      } else {
        showToast(`${packageLabel(d)}: ${d.invoice_count} חשבוניות`);
      }
      onDelivered?.();
      load();
    } catch (e) {
      showToast(e.message, 'error');
    } finally {
      setBusy(null);
    }
  }

  async function downloadAgain(dl) {
    setBusy({ key: dl.id, progress: `0/${dl.invoice_count}` });
    try {
      const { data: rows, error } = await supabase.from('supplier_invoices').select('*')
        .eq('delivery_id', dl.id).order('invoice_date').range(0, 4999);
      if (error) throw error;
      const { blob, failed } = await buildInvoiceZip(rows || [], {
        indexName: 'סיכום-החבילה.csv', onProgress: (d, t) => setBusy({ key: dl.id, progress: `${d}/${t}` }),
      });
      saveBlob(blob, packageFileName(dl));
      if (failed.length) showToast(`${failed.length} קבצים לא ירדו`, 'warning');
    } catch (e) {
      showToast(e.message, 'error');
    } finally {
      setBusy(null);
    }
  }

  const head = (
    <div className="card-head">
      <h2>חבילה לרו״ח</h2>
    </div>
  );
  if (state.loading) return <section className="card flush">{head}<div className="empty-state">בטעינה…</div></section>;
  if (state.error) return <section className="card flush">{head}<div className="card-body"><div className="notice danger" role="alert">{state.error}</div></div></section>;

  const { packages } = state;

  return (
    <section className="card flush inv-delivery">
      {head}
      <div className="card-body">
        <p className="inv-lead">
          חבילה נפרדת לכל חודש, לפי תאריך החשבונית. חשבונית שאושרה אחרי שהחודש שלה כבר נשלח יוצאת בקובץ נפרד, כתוספת לאותו חודש.
        </p>

        {packages.length === 0 ? (
          <div className="inv-allgood">
            <CircleCheck size={18} aria-hidden="true" />
            <span>אין חשבוניות חדשות. הכל נשלח.</span>
          </div>
        ) : (
          <div className="inv-delivery-months">
            {packages.map((pkg) => (
              <div key={pkg.key} className="inv-delivery-row">
                <div className="inv-delivery-sum">
                  <div className="inv-delivery-total num">{monthLabel(pkg.key)} · {pkg.rows.length} חשבוניות · ₪{money(pkg.total)}</div>
                  <div className="inv-tags">
                    <span className={`tag${pkg.isAddition ? ' warn' : ''}`}>{pkg.isAddition ? 'תוספת לחודש שכבר נשלח' : 'חבילה חודשית'}</span>
                    {pkg.isCurrent && <span className="tag">החודש עוד לא נגמר</span>}
                    {pkg.pending > 0 && <span className="tag warn num">{pkg.pending} ממתינות לאישור</span>}
                  </div>
                </div>
                <button type="button" className="btn primary" disabled={!!busy} onClick={() => sendMonth(pkg)}>
                  <Download aria-hidden="true" />
                  {busy?.key === pkg.key ? `הכנת חבילה… ${busy.progress}` : `הורדת ${pkg.isAddition ? 'תוספת' : 'חבילה'} ${monthLabel(pkg.key)}`}
                </button>
              </div>
            ))}
          </div>
        )}
        {state.badDates.length > 0 && (
          <div className="notice danger inv-notice">
            <AlertTriangle size={16} aria-hidden="true" />
            <div>{state.badDates.length} חשבוניות עם תאריך לא תקין ({state.badDates.map((r) => `${r.supplier_name || ''} #${r.invoice_number || ''}`).join(', ')}) לא ייכנסו לחבילה עד שהתאריך יתוקן.</div>
          </div>
        )}
        {state.noDate.length > 0 && (
          <div className="notice danger inv-notice">
            <AlertTriangle size={16} aria-hidden="true" />
            <div>{state.noDate.length} חשבוניות מאושרות בלי תאריך ({state.noDate.map((r) => `${r.supplier_name || ''} #${r.invoice_number || ''}`).join(', ')}) לא שייכות לאף חודש. הוסיפו תאריך כדי לשלוח אותן.</div>
          </div>
        )}
        {state.pendingTotal > 0 && (
          <div className="inv-note">
            <span className="dot warn" aria-hidden="true" />
            <span>{state.pendingTotal} חשבוניות עדיין ממתינות לאישור. הן ייכנסו לחבילה של החודש שלהן אחרי שיאושרו.</span>
          </div>
        )}
      </div>

      {state.deliveries.length > 0 && (
        <details className="inv-section">
          <summary>
            <ChevronDown className="inv-chev" size={16} aria-hidden="true" />
            <span>חבילות שנשלחו</span>
            <span className="inv-count num">{state.deliveries.length}</span>
          </summary>
          <div className="inv-table-wrap">
            <table className="inv-table">
              <thead><tr>
                <th>נשלחה</th><th>חבילה</th><th>ע״י</th><th className="end">חשבוניות</th><th>טווח תאריכים</th><th className="end">סה״כ</th><th><span className="inv-sr">פעולות</span></th>
              </tr></thead>
              <tbody>
                {state.deliveries.map((dl) => (
                  <tr key={dl.id}>
                    <td className="num">{dateIL(dl.created_at)}</td>
                    <td>{packageLabel(dl)}</td>
                    <td className="inv-muted">{dl.created_by_name || ''}</td>
                    <td className="end num">{dl.invoice_count}</td>
                    <td className="num">{dateIL(dl.oldest_invoice)} – {dateIL(dl.newest_invoice)}</td>
                    <td className="end amt">{money(dl.total_incl_vat)}</td>
                    <td className="end">
                      <button type="button" className="btn ghost sm" disabled={!!busy} onClick={() => downloadAgain(dl)}>
                        <Download aria-hidden="true" />{busy?.key === dl.id ? busy.progress : 'הורדה שוב'}
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </details>
      )}
    </section>
  );
}

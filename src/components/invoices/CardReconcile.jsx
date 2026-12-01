import React, { useEffect, useRef, useState } from 'react';
import { ChevronDown, Trash2, Upload } from 'lucide-react';
import { useApp } from '../../lib/context';
import { supabase } from '../../lib/supabase';
import { checkCardAgainstLedgers, parseCardStatement, purchasesOfMonth, reconcileCard } from '../../lib/cardStatement';
import { ledgerKind } from '../../lib/supplierLedger';

// ── Credit-card statements (admin + bookkeeper) ─────────────────────────────
// Upload the card's monthly statement (Leumi "פרוט עסקאות לכרטיס", .xls); the
// lines are stored in statement_imports / statement_lines.
//
// The panel shows the PURCHASES MADE IN THE SELECTED MONTH, from every card
// statement that can hold them: a statement for billing month M covers ~mid
// M-1 to mid M, so October purchases sit in the October AND November
// statements. They are checked:
//   • first, against the bookkeeper's ledger for that month: was every charge
//     booked? Two ledger layouts: the suppliers ledger (from Oct 2026,
//     supplierLedger.js) and the expense accounts ledger (Sept 2026,
//     cardStatement.reconcileCardLedger). Detected from the lines.
//   • secondarily (collapsed), against supplier_invoices.

const money = (v) => (v == null || v === '' ? '—' : Number(v).toLocaleString('he-IL', { minimumFractionDigits: 2, maximumFractionDigits: 2 }));
const dateIL = (d) => (d ? d.split('-').reverse().join('/') : '—');
const shiftDays = (iso, n) => new Date(Date.parse(iso) + n * 86400000).toISOString().slice(0, 10);
const nextMonth = (ym) => {
  const [y, m] = ym.split('-').map(Number);
  return m === 12 ? `${y + 1}-01` : `${y}-${String(m + 1).padStart(2, '0')}`;
};
const monthBounds = (ym) => {
  const [y, m] = ym.split('-').map(Number);
  return [`${ym}-01`, `${ym}-${String(new Date(Date.UTC(y, m, 0)).getUTCDate()).padStart(2, '0')}`];
};
const mmyyyy = (ym) => `${ym.slice(5, 7)}/${ym.slice(0, 4)}`;
const KIND_LABEL = { invoice: 'חשבונית', payment: 'תשלום', line: 'תנועה' };

function Section({ title, count, tone, note, open = true, children }) {
  return (
    <details open={open} className="inv-section">
      <summary>
        <ChevronDown className="inv-chev" size={16} aria-hidden="true" />
        {tone && <span className={`dot ${tone}`} aria-hidden="true" />}
        <span>{title}</span>
        <span className="inv-count num">{count}</span>
      </summary>
      <div className="inv-section-body">
        {note && <p className="inv-section-note">{note}</p>}
        {children}
      </div>
    </details>
  );
}

const bookingText = (b) => `${b.name || ''} · ${KIND_LABEL[b.kind] || ''} ${dateIL(b.line.doc_date)} · ₪${money(b.value)}`;

export default function CardReconcile({ month }) {
  const { showToast, isAdmin, user } = useApp();
  const fileRef = useRef(null);
  const [state, setState] = useState({ loading: true, imports: [], rows: [] });
  const [busy, setBusy] = useState(false);

  async function load() {
    setState((s) => ({ ...s, loading: true }));
    try {
      const [first, last] = monthBounds(month);
      const billing = [month, nextMonth(month)];
      const { data: imports, error } = await supabase.from('statement_imports').select('*')
        .eq('kind', 'card').in('period_month', billing.map((m) => `${m}-01`)).order('period_month').order('account_label');
      if (error) throw error;
      if (!imports?.length) { setState({ loading: false, imports: [], rows: [] }); return; }

      const { data: lines, error: lErr } = await supabase.from('statement_lines').select('*')
        .in('import_id', imports.map((i) => i.id)).gte('txn_date', first).lte('txn_date', last).range(0, 9999);
      if (lErr) throw lErr;
      const label = Object.fromEntries(imports.map((i) => [i.id, i.account_label]));
      const rows = purchasesOfMonth(imports, lines || [], month).map((l) => ({
        ...l, card: label[l.import_id], txn_amount: Number(l.txn_amount),
        charge_amount: l.charge_amount == null ? null : Number(l.charge_amount),
      }));

      // A card whose statement for one of the two billing months is missing
      // shows only part of the month's purchases.
      const cards = [...new Set(imports.map((i) => i.account_label))].sort();
      const gaps = cards.flatMap((card) => billing
        .filter((m) => !imports.some((i) => i.account_label === card && i.period_month === `${m}-01`))
        .map((m) => ({ card, billing: m, part: m === month ? 'מתחילת החודש' : 'מסוף החודש' })));

      // The bookkeeper's ledgers covering the month; the newest import per period.
      const { data: limps, error: liErr } = await supabase.from('ledger_imports').select('*')
        .lte('period_from', last).gte('period_to', first).order('created_at', { ascending: false });
      if (liErr) throw liErr;
      const seen = new Set();
      const ledgerImps = (limps || []).filter((i) => {
        const k = `${i.period_from}|${i.period_to}`;
        if (seen.has(k)) return false;
        seen.add(k); return true;
      });
      let ledgers = [];
      if (ledgerImps.length) {
        const { data: ll, error: llErr } = await supabase.from('ledger_lines').select('*')
          .in('import_id', ledgerImps.map((i) => i.id)).range(0, 19999);
        if (llErr) throw llErr;
        ledgers = ledgerImps.map((i) => {
          const own = (ll || []).filter((l) => l.import_id === i.id).map((l) => ({ ...l, amount: Number(l.amount) }));
          return { ...i, lines: own, kind: ledgerKind(own) };
        });
      }
      const ledger = ledgers.length ? checkCardAgainstLedgers(rows, ledgers) : null;

      let invoices = [];
      if (rows.length) {
        const { data, error: iErr } = await supabase.from('supplier_invoices').select('*')
          .gte('invoice_date', shiftDays(first, -10)).lte('invoice_date', shiftDays(last, 7)).range(0, 9999);
        if (iErr) throw iErr;
        invoices = data || [];
      }
      setState({
        loading: false, imports, rows, gaps, ledger,
        ledgerKinds: [...new Set(ledgers.map((l) => l.kind))],
        invoiceCheck: reconcileCard(invoices, rows),
      });
    } catch (e) {
      setState({ loading: false, imports: [], rows: [] });
      showToast(e.message, 'error');
    }
  }

  useEffect(() => { load(); }, [month]); // eslint-disable-line react-hooks/exhaustive-deps

  async function importFiles(e) {
    const files = Array.from(e.target.files || []);
    e.target.value = '';
    if (!files.length) return;
    setBusy(true);
    try {
      for (const file of files) {
        let importId = null;
        try {
          const s = parseCardStatement(await file.text());
          const { data: same, error: sErr } = await supabase.from('statement_imports').select('id')
            .eq('kind', 'card').eq('account_label', s.card).eq('period_month', s.period_month);
          if (sErr) throw sErr;
          const msg = `כרטיס ${s.card}, חודש חיוב ${s.period_month.slice(5, 7)}/${s.period_month.slice(0, 4)}: ${s.lines.length} עסקאות`
            + (s.total_charged != null ? `, סה״כ חיוב ₪${money(s.total_charged)}` : '')
            + (same?.length ? '.\nכבר הועלה פירוט לכרטיס ולחודש הזה, והוא יוחלף.' : '.') + '\n\nלייבא?';
          if (!window.confirm(msg)) continue;

          const { data: imp, error: impErr } = await supabase.from('statement_imports').insert({
            kind: 'card', account_label: s.card, period_month: s.period_month, filename: file.name.slice(0, 200),
            line_count: s.lines.length, total_charged: s.total_charged,
            imported_by_name: user?.fullName || user?.primaryEmailAddress?.emailAddress || null,
          }).select('id').single();
          if (impErr) throw impErr;
          importId = imp.id;
          const { error: lErr } = await supabase.from('statement_lines').insert(s.lines.map((l) => ({ ...l, import_id: imp.id })));
          if (lErr) throw lErr;
          if (same?.length) {
            const { error } = await supabase.from('statement_imports').delete().in('id', same.map((x) => x.id));
            if (error) throw error;
          }
          importId = null;
          showToast(`כרטיס ${s.card}: יובאו ${s.lines.length} עסקאות (עסקאות החודש מופיעות בחודש שבו בוצעו)`);
        } catch (err) {
          if (importId) await supabase.from('statement_imports').delete().eq('id', importId);
          showToast(`${file.name}: ${err.message}`, 'error');
        }
      }
    } finally {
      setBusy(false);
      load();
    }
  }

  async function removeImport(i) {
    if (!window.confirm(`למחוק את פירוט כרטיס ${i.account_label} לחודש חיוב ${mmyyyy(i.period_month)}?`)) return;
    const { error } = await supabase.from('statement_imports').delete().eq('id', i.id);
    if (error) { showToast(error.message, 'error'); return; }
    load();
  }

  const { imports, rows, loading, ledger, gaps = [], invoiceCheck, ledgerKinds = [] } = state;
  const bySize = (list, get = (x) => x) => [...list].sort((a, b) => Math.abs(get(b).txn_amount) - Math.abs(get(a).txn_amount));
  const total = (list, get = (x) => x) => list.reduce((s, x) => s + get(x).txn_amount, 0);
  const notBooked = ledger ? bySize(ledger.notBooked) : [];
  const differs = ledger ? bySize(ledger.differs, (d) => d.card) : [];
  const noAccount = ledger ? bySize(ledger.noAccount, (n) => n.card) : [];
  const missingInv = invoiceCheck ? bySize(invoiceCheck.missing) : [];

  return (
    <section className="card flush">
      <div className="card-head inv-head">
        <h2>כרטיסי אשראי מול הנהלת החשבונות</h2>
        <div className="card-head-end inv-head-actions">
          <button type="button" className="btn sm" disabled={busy} onClick={() => fileRef.current?.click()}>
            <Upload aria-hidden="true" />{busy ? 'בייבוא…' : 'העלאת פירוט כרטיס'}
          </button>
        </div>
        <input ref={fileRef} type="file" multiple accept=".xls,.html,.htm" onChange={importFiles} hidden />
      </div>

      {loading && <div className="empty-state">בטעינה…</div>}

      {!loading && !imports.length && (
        <div className="card-body">
          <p className="inv-empty">
            אין פירוט כרטיס שמכיל עסקאות מ-{mmyyyy(month)}. עסקאות החודש נמצאות בפירוטים של חודשי החיוב {mmyyyy(month)} ו-{mmyyyy(nextMonth(month))}.
            באתר לאומי: פירוט עסקאות לכרטיס, בחירת החודש, ייצוא לאקסל. אפשר להעלות כמה כרטיסים יחד.
          </p>
        </div>
      )}

      {!loading && imports.length > 0 && (
        <>
          <div className="card-body">
            <p className="inv-meta">עסקאות שבוצעו ב-{mmyyyy(month)} ({rows.length}), מתוך הפירוטים:</p>
            <div className="inv-imports">
              {imports.map((i) => (
                <span key={i.id} className="inv-import num">
                  כרטיס {i.account_label}, חיוב {mmyyyy(i.period_month)}: {i.line_count} עסקאות{i.total_charged != null ? `, ₪${money(i.total_charged)}` : ''}
                  {isAdmin && (
                    <button type="button" className="btn-icon danger inv-import-del" title="מחיקה" aria-label={`מחיקת פירוט כרטיס ${i.account_label}`} onClick={() => removeImport(i)}>
                      <Trash2 aria-hidden="true" />
                    </button>
                  )}
                </span>
              ))}
            </div>
            {gaps.map((g) => (
              <div key={`${g.card}|${g.billing}`} className="inv-note">
                <span className="dot warn" aria-hidden="true" />
                <span>כרטיס {g.card}: לא הועלה פירוט לחודש חיוב {mmyyyy(g.billing)}, ולכן חסרות עסקאות {g.part}.</span>
              </div>
            ))}

            <div className="inv-sub">
              <h3>האם כל חיוב נקלט בהנהלת החשבונות?</h3>
              {!ledger && (
                <div className="inv-note">
                  <span className="dot warn" aria-hidden="true" />
                  <span>לא הועלתה כרטסת לחודש הזה, אין מול מה לבדוק. העלו אותה בחלק ״התאמה מול הנהלת חשבונות״.</span>
                </div>
              )}
              {ledger && (
                <>
                  <p className="inv-meta">
                    {ledgerKinds.includes('suppliers') ? 'כרטסת ספקים' : 'כרטסת הוצאות'}
                    {ledgerKinds.length > 1 ? ' וכרטסת הוצאות' : ''}
                  </p>
                  <div className="inv-tags inv-counts">
                    <span className="tag ok num">{ledger.booked.length} נקלטו</span>
                    {differs.length > 0 && <span className="tag warn num">{differs.length} ספק נמצא, הסכום שונה · ₪{money(total(differs, (d) => d.card))}</span>}
                    {noAccount.length > 0 && <span className="tag num">{noAccount.length} בלי כרטיס ספק · ₪{money(total(noAccount, (n) => n.card))}</span>}
                    {notBooked.length > 0 && <span className="tag danger num">{notBooked.length} לא נמצאו בכרטסת · ₪{money(total(notBooked))}</span>}
                  </div>
                  {ledger.outside.length > 0 && (
                    <div className="inv-note">
                      <span className="dot warn" aria-hidden="true" />
                      <span>{ledger.outside.length} עסקאות מתאריכים שהכרטסת שהועלתה לא מכסה, ולכן לא נבדקו.</span>
                    </div>
                  )}
                </>
              )}
            </div>
          </div>

          {notBooked.length > 0 && (
            <Section title="חיובים שלא נמצאו בכרטסת" count={notBooked.length} tone="danger" note="מהגדול לקטן.">
              <div className="inv-table-wrap">
                <table className="inv-table">
                  <thead><tr><th>תאריך</th><th>בית עסק</th><th>כרטיס</th><th className="end">סכום</th></tr></thead>
                  <tbody>
                    {notBooked.map((l) => (
                      <tr key={l.id}>
                        <td className="num">{dateIL(l.txn_date)}</td>
                        <td className="inv-strong">{l.merchant}</td>
                        <td className="inv-muted">{l.card}</td>
                        <td className="end amt">{money(l.txn_amount)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </Section>
          )}

          {differs.length > 0 && (
            <Section title="הספק נמצא בכרטסת, אבל לא בסכום של החיוב" count={differs.length} tone="warn"
              note="לידו מה שרשום לספק בכרטסת בטווח של חודש. ייתכן שהחיוב שילם כמה חשבוניות, או שחשבונית חסרה.">
              <div className="inv-table-wrap">
                <table className="inv-table">
                  <thead><tr><th>תאריך</th><th>בית עסק</th><th>כרטיס</th><th className="end">סכום</th><th>רשום בכרטסת</th></tr></thead>
                  <tbody>
                    {differs.map(({ card: l, supplier, bookings }) => (
                      <tr key={l.id}>
                        <td className="num">{dateIL(l.txn_date)}</td>
                        <td className="inv-strong">{l.merchant}</td>
                        <td className="inv-muted">{l.card}</td>
                        <td className="end amt">{money(l.txn_amount)}</td>
                        <td className="inv-hint num">
                          {supplier}: {bookings.filter((b) => b.value > 0).map((b) => `${KIND_LABEL[b.kind]} ${dateIL(b.line.doc_date)} ₪${money(b.value)}`).join(' · ') || 'אין רישום בחודש הזה'}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </Section>
          )}

          {noAccount.length > 0 && (
            <Section title="בתי עסק שאין להם כרטיס ספק" count={noAccount.length} tone="warn"
              note="לא נמצא ספק בשם הזה בכרטסת הספקים. רכישות כמו דלק, סופר ומנויים נרשמות לרוב ישירות לחשבון הוצאות ולכן לא מופיעות כאן. כדאי לוודא מול הנה״ח שנקלטו.">
              <div className="inv-table-wrap">
                <table className="inv-table">
                  <thead><tr><th>תאריך</th><th>בית עסק</th><th>כרטיס</th><th className="end">סכום</th><th>אולי</th></tr></thead>
                  <tbody>
                    {noAccount.map(({ card: l, hint }) => (
                      <tr key={l.id}>
                        <td className="num">{dateIL(l.txn_date)}</td>
                        <td className="inv-strong">{l.merchant}</td>
                        <td className="inv-muted">{l.card}</td>
                        <td className="end amt">{money(l.txn_amount)}</td>
                        <td className="inv-hint num">{hint ? bookingText(hint) : ''}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </Section>
          )}

          {ledger && ledger.booked.length > 0 && (
            <Section title="חיובים שנקלטו בכרטסת" count={ledger.booked.length} tone="ok" open={false}>
              <div className="inv-table-wrap">
                <table className="inv-table">
                  <thead><tr><th>תאריך</th><th>בית עסק</th><th className="end">סכום</th><th>נרשם בכרטסת</th></tr></thead>
                  <tbody>
                    {ledger.booked.map(({ card: l, bookings }) => (
                      <tr key={l.id}>
                        <td className="num">{dateIL(l.txn_date)}</td>
                        <td>{l.merchant}</td>
                        <td className="end amt">{money(l.txn_amount)}</td>
                        <td className="inv-hint num">{bookings.map(bookingText).join(' + ')}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </Section>
          )}

          {invoiceCheck && rows.length > 0 && (
            <Section title="בדיקה משנית: חשבוניות שהועלו למערכת" count={`${invoiceCheck.matches.length}/${rows.length}`} open={false}
              note={missingInv.length ? `${missingInv.length} חיובים בלי חשבונית במערכת · ₪${money(total(missingInv))}` : 'לכל החיובים יש חשבונית במערכת'}>
              {missingInv.length > 0 && (
                <div className="inv-table-wrap">
                  <table className="inv-table">
                    <thead><tr><th>תאריך</th><th>בית עסק</th><th>כרטיס</th><th>סוג</th><th className="end">סכום העסקה</th></tr></thead>
                    <tbody>
                      {missingInv.map((l) => (
                        <tr key={l.id}>
                          <td className="num">{dateIL(l.txn_date)}</td>
                          <td className="inv-strong">{l.merchant}</td>
                          <td className="inv-muted">{l.card}</td>
                          <td className="inv-muted inv-small">{l.details || l.txn_type}</td>
                          <td className="end amt">{money(l.txn_amount)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </Section>
          )}
        </>
      )}
    </section>
  );
}
